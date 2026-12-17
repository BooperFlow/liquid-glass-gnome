// Moving chosen windows to the neighbouring workspace.
//
//  * shift: windows of the apps marked `shift` in the rules go from the
//    active workspace to the one on the left/right — by a keyboard shortcut
//    or by the button shown in the overview (Super).
//  * clear: when an app marked `focus` launches, every other window of its
//    workspace goes to the neighbouring one, so the app gets a free desk.
//  * fullscreen: when any window comes to fill its monitor — becomes
//    fullscreen (opened so, or F11) or, with `fullscreen-maximized`, is
//    maximized over the whole work area — the other windows of its
//    workspace on the same monitor go to the neighbouring workspace — right
//    away (`fullscreen-action` = 'move') or after the user accepts an offer
//    shown over the window ('ask').
//
// Windows are moved with Meta.Window.change_workspace(), which also takes
// their transient dialogs along.  Windows that are on all workspaces
// (pinned, or on a secondary monitor with workspaces-only-on-primary) are
// never touched.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const MOVABLE_TYPES = [Meta.WindowType.NORMAL, Meta.WindowType.DIALOG, Meta.WindowType.UTILITY];
const BUTTON_MARGIN = 16;
const MAX_ICONS = 4;
const ICON_SIZE = 20;
const OFFER_TIMEOUT_MS = 10000;
const FADE_MS = 200;

export const LEFT = Meta.MotionDirection.LEFT;
export const RIGHT = Meta.MotionDirection.RIGHT;

// A top-level window that belongs to exactly one workspace.
export function isMovable(win) {
    return MOVABLE_TYPES.includes(win.get_window_type()) &&
        !win.get_transient_for() &&
        !win.is_skip_taskbar() &&
        !win.is_on_all_workspaces() &&
        !win.is_override_redirect?.();
}

// The workspace next to `from` in direction `dir`.  At the edge a new one
// is made when `create` is set and workspaces are dynamic (the shell
// removes it again once it is empty); otherwise null.
function neighbor(from, dir, create) {
    const to = from.get_neighbor(dir);
    if (to && to !== from)
        return to;
    if (!create || !Meta.prefs_get_dynamic_workspaces())
        return null;
    const wm = global.workspace_manager;
    const ws = wm.append_new_workspace(false, global.get_current_time());
    // appended at the end; for the other edge put it in front of `from`
    if (from.get_neighbor(dir) !== ws)
        wm.reorder_workspace(ws, from.index());
    return from.get_neighbor(dir) === ws ? ws : null;
}

function hasNeighbor(from, dir) {
    const to = from.get_neighbor(dir);
    return (to && to !== from) || Meta.prefs_get_dynamic_workspaces();
}

export class WorkspaceShift {
    // getRules: () => current rule array of the extension
    constructor(settings, getRules) {
        this._settings = settings;
        this._getRules = getRules;
        this._tracker = Shell.WindowTracker.get_default();
    }

    enable() {
        const mode = Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW;
        Main.wm.addKeybinding('shift-left', this._settings, Meta.KeyBindingFlags.NONE, mode,
            () => this.shift(LEFT));
        Main.wm.addKeybinding('shift-right', this._settings, Meta.KeyBindingFlags.NONE, mode,
            () => this.shift(RIGHT));

        this._button = new ShiftButton(this);
        Main.layoutManager.overviewGroup.add_child(this._button);

        this._laters = new Map();   // window → pending check
        this._filling = new Map();  // window → filled its monitor at last check
        for (const a of global.get_window_actors())
            this._watchFill(a.get_meta_window(), false);
        global.display.connectObject('window-created',
            (_d, win) => this._watchFill(win, true), this);
    }

    disable() {
        this._offer?.destroy();
        this._offer = null;
        Main.wm.removeKeybinding('shift-left');
        Main.wm.removeKeybinding('shift-right');
        global.display.disconnectObject(this);
        for (const a of global.get_window_actors())
            a.get_meta_window()?.disconnectObject(this);
        const laters = global.compositor.get_laters();
        for (const id of this._laters.values())
            laters.remove(id);
        this._laters.clear();
        this._filling.clear();
        this._button?.destroy();
        this._button = null;
        this._settings = null;
        this._getRules = null;
    }

    rulesChanged() {
        this._button?.sync();
    }

    _appId(win) {
        return this._tracker.get_window_app(win)?.get_id() ?? null;
    }

    // Windows of the `shift` apps on the active workspace, bottom to top.
    shiftWindows(ws = global.workspace_manager.get_active_workspace()) {
        const ids = new Set(this._getRules().filter(r => r.shift).map(r => r.app));
        if (!ids.size)
            return [];
        return global.display.sort_windows_by_stacking(
            ws.list_windows().filter(w => isMovable(w) && ids.has(this._appId(w))));
    }

    hasShiftApps() {
        return this._getRules().some(r => r.shift);
    }

    canShift(dir) {
        const from = global.workspace_manager.get_active_workspace();
        return this.shiftWindows(from).length > 0 && hasNeighbor(from, dir);
    }

    shift(dir) {
        const from = global.workspace_manager.get_active_workspace();
        const wins = this.shiftWindows(from);
        if (!wins.length)
            return;
        const to = neighbor(from, dir, true);
        if (!to)
            return;
        this._move(wins, to, this._settings.get_boolean('shift-follow'));
    }

    // Fullscreen, or (when enabled) maximized over the whole work area.
    isFilling(win) {
        if (win.is_fullscreen())
            return true;
        if (!this._settings?.get_boolean('fullscreen-maximized'))
            return false;
        return typeof win.get_maximize_flags === 'function'
            ? win.get_maximize_flags() === Meta.MaximizeFlags.BOTH
            : win.get_maximized() === Meta.MaximizeFlags.BOTH;
    }

    _watchFill(win, isNew) {
        if (!win || win.is_override_redirect?.())
            return;
        // the maximize properties are not there on every Mutter version;
        // size-changed covers maximizing everywhere
        for (const sig of ['notify::fullscreen', 'size-changed', 'shown',
            'notify::maximized-horizontally', 'notify::maximized-vertically']) {
            try {
                win.connectObject(sig, () => this._queueFill(win), this);
            } catch {}
        }
        win.connectObject('unmanaged', () => {
            win.disconnectObject(this);
            const id = this._laters.get(win);
            if (id)
                global.compositor.get_laters().remove(id);
            this._laters.delete(win);
            this._filling.delete(win);
        }, this);
        if (isNew)
            this._queueFill(win);   // may be mapped fullscreen/maximized already
        else
            this._filling.set(win, this.isFilling(win));
    }

    // Deferred so the app id and the workspace/monitor are settled, and so
    // an unmaximize + maximize within one frame (re-placing a window) does
    // not count as becoming maximized.  Acts only on the change from "not
    // filling" to "filling".
    _queueFill(win) {
        if (this._laters.has(win))
            return;
        const laters = global.compositor.get_laters();
        const id = laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._laters.delete(win);
            if (!this._settings || !win.get_compositor_private())
                return GLib.SOURCE_REMOVE;
            const filling = this.isFilling(win);
            const was = this._filling.get(win) ?? false;
            this._filling.set(win, filling);
            if (!filling || was)
                return GLib.SOURCE_REMOVE;
            const action = this._settings.get_string('fullscreen-action');
            if (action === 'move')
                this.clearFor(win, this._appId(win), true);
            else if (action === 'ask')
                this._offerFor(win);
            return GLib.SOURCE_REMOVE;
        });
        this._laters.set(win, id);
    }

    // `win` of `appId` has just launched (or became fullscreen): send every
    // other app's window on its workspace — only on its monitor when
    // `sameMonitor` — to the neighbouring one (the other side if there is
    // none).
    clearFor(win, appId, sameMonitor = false) {
        const others = this._othersOf(win, appId, sameMonitor);
        if (!others.length)
            return;
        const from = win.get_workspace();
        const dir = this._settings.get_string('clear-direction') === 'left' ? LEFT : RIGHT;
        const to = neighbor(from, dir, true) ??
            neighbor(from, dir === LEFT ? RIGHT : LEFT, true);
        if (to)
            this._move(others, to, false);
    }

    _othersOf(win, appId, sameMonitor) {
        const from = win.is_on_all_workspaces() ? null : win.get_workspace();
        if (!from)
            return [];
        const monitor = win.get_monitor();
        return global.display.sort_windows_by_stacking(
            from.list_windows().filter(w =>
                w !== win && isMovable(w) &&
                (!appId || this._appId(w) !== appId) &&
                (!sameMonitor || w.get_monitor() === monitor)));
    }

    // Offer to clear the monitor for a window that came to fill it.  Only
    // for a window the user is looking at.
    _offerFor(win) {
        if (win.minimized ||
            win.get_workspace() !== global.workspace_manager.get_active_workspace())
            return;
        const appId = this._appId(win);
        const count = this._othersOf(win, appId, true).length;
        this._offer?.destroy();
        this._offer = null;
        if (!count)
            return;
        const offer = new FullscreenOffer(win, this._tracker.get_window_app(win), count,
            () => this.clearFor(win, appId, true), () => this.isFilling(win));
        offer.connect('destroy', () => {
            if (this._offer === offer)
                this._offer = null;
        });
        this._offer = offer;
    }

    _move(wins, to, follow) {
        for (const w of wins)
            w.change_workspace(to);
        if (!follow)
            return;
        const time = global.get_current_time();
        const top = wins.findLast(w => !w.minimized);
        if (Main.overview.visible || !top)
            to.activate(time);
        else
            to.activate_with_focus(top, time);
    }
}

// Pill in the overview: [‹] [icons of the windows that would move] [›].
// It is visible in the window picker only (not in the app grid or while
// searching), placed on the row of the search entry at the far side of the
// primary monitor.
const ShiftButton = GObject.registerClass(
class ShiftButton extends St.BoxLayout {
    _init(shift) {
        super._init({
            style_class: 'app-placement-shift',
            reactive: true,
            opacity: 0,
            visible: false,
        });
        this.connect('destroy', () => this._onDestroy());
        this._shift = shift;
        this._wanted = false;
        this._settings = shift._settings;

        this._left = this._arrow('go-previous-symbolic', LEFT);
        this._apps = new St.BoxLayout({
            style_class: 'app-placement-shift-apps',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._right = this._arrow('go-next-symbolic', RIGHT);
        this.add_child(this._left);
        this.add_child(this._apps);
        this.add_child(this._right);

        this._settings.connectObject(
            'changed::overview-button', () => this.sync(), this);

        const wm = global.workspace_manager;
        wm.connectObject(
            'active-workspace-changed', () => this.sync(),
            'workspace-added', () => this._watchWorkspaces(),
            'workspace-removed', () => this._watchWorkspaces(),
            this);
        this._watchWorkspaces();

        Main.overview.connectObject(
            'showing', () => {
                this.sync();
                this._queueReposition();
            },
            this);
        Main.layoutManager.connectObject(
            'monitors-changed', () => this._queueReposition(), this);
        this.connectObject('notify::width', () => this._queueReposition(), this);

        const controls = Main.overview._overview?.controls;
        this._stateAdjustment = controls?._stateAdjustment ?? null;
        this._searchController = controls?._searchController ?? null;
        this._searchEntryBin = controls?._searchEntryBin ?? null;
        this._stateAdjustment?.connectObject('notify::value', () => this._updateOpacity(), this);
        this._searchController?.connectObject('notify::search-active', () => this._updateOpacity(), this);
        this._searchEntryBin?.connectObject('notify::allocation', () => this._queueReposition(), this);

        this.sync();
    }

    _arrow(iconName, dir) {
        const btn = new St.Button({
            style_class: 'app-placement-shift-arrow',
            can_focus: true,
            child: new St.Icon({icon_name: iconName, icon_size: 16}),
            accessible_name: dir === LEFT
                ? 'Перенести окна на стол слева' : 'Перенести окна на стол справа',
        });
        btn.connect('clicked', () => this._shift.shift(dir));
        return btn;
    }

    _watchWorkspaces() {
        const wm = global.workspace_manager;
        for (let i = 0; i < wm.n_workspaces; i++) {
            const ws = wm.get_workspace_by_index(i);
            ws.disconnectObject(this);
            ws.connectObject(
                'window-added', () => this._queueSync(),
                'window-removed', () => this._queueSync(),
                this);
        }
        this._queueSync();
    }

    _queueSync() {
        if (this._syncLater)
            return;
        this._syncLater = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._syncLater = 0;
            this.sync();
            return GLib.SOURCE_REMOVE;
        });
    }

    sync() {
        this._wanted = this._settings.get_boolean('overview-button') && this._shift.hasShiftApps();
        if (!this._wanted) {
            this.visible = false;
            return;
        }

        // one icon per app that has a movable window here
        this._apps.destroy_all_children();
        const seen = new Map();
        for (const w of this._shift.shiftWindows().reverse()) {
            const app = this._shift._tracker.get_window_app(w);
            if (app && !seen.has(app.get_id()))
                seen.set(app.get_id(), app);
        }
        const apps = [...seen.values()];
        if (!apps.length) {
            this._apps.add_child(new St.Label({
                text: 'Нет окон для переноса',
                style_class: 'app-placement-shift-empty',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        } else {
            for (const app of apps.slice(0, MAX_ICONS))
                this._apps.add_child(app.create_icon_texture(ICON_SIZE));
            if (apps.length > MAX_ICONS) {
                this._apps.add_child(new St.Label({
                    text: `+${apps.length - MAX_ICONS}`,
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }
        }
        this._left.reactive = this._shift.canShift(LEFT);
        this._right.reactive = this._shift.canShift(RIGHT);
        this._updateOpacity();
    }

    // 1 in the window picker, fading out towards the desktop and app grid.
    _updateOpacity() {
        let f = 1;
        if (this._stateAdjustment)
            f = Math.max(0, 1 - Math.abs(this._stateAdjustment.value - 1));
        if (this._searchController?.searchActive)
            f = 0;
        // hidden (and so not clickable) whenever it is fully transparent
        this.visible = this._wanted && f > 0;
        this.opacity = Math.round(255 * f);
    }

    _queueReposition() {
        if (this._posLater)
            return;
        this._posLater = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._posLater = 0;
            this._reposition();
            return GLib.SOURCE_REMOVE;
        });
    }

    _reposition() {
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return;
        const [, natW] = this.get_preferred_width(-1);
        const [, natH] = this.get_preferred_height(natW);
        let cy = mon.y + Main.panel.height + BUTTON_MARGIN + natH / 2;
        const bin = this._searchEntryBin;
        if (bin?.mapped) {
            const [, by] = bin.get_transformed_position();
            cy = by + bin.height / 2;
        }
        const rtl = Clutter.get_default_text_direction() === Clutter.TextDirection.RTL;
        const x = rtl ? mon.x + BUTTON_MARGIN : mon.x + mon.width - natW - BUTTON_MARGIN;
        this.set_position(Math.round(x), Math.round(cy - natH / 2));
    }

    _onDestroy() {
        const laters = global.compositor.get_laters();
        if (this._syncLater)
            laters.remove(this._syncLater);
        if (this._posLater)
            laters.remove(this._posLater);
        this._syncLater = this._posLater = 0;
        const wm = global.workspace_manager;
        for (let i = 0; i < wm.n_workspaces; i++)
            wm.get_workspace_by_index(i).disconnectObject(this);
        wm.disconnectObject(this);
        Main.overview.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        this._settings.disconnectObject(this);
        this._stateAdjustment?.disconnectObject(this);
        this._searchController?.disconnectObject(this);
        this._searchEntryBin?.disconnectObject(this);
    }
});


// "Move the other windows away?" — shown over a window that just came to
// fill its monitor (fullscreen or maximized), at the top of the monitor or
// of its work area.  It is top chrome, so it stays above a fullscreen
// window and gets input, but it never takes keyboard focus from the app.
// It goes away by itself after a while, when the window stops filling the
// monitor or closes, or when the workspace changes.
const FullscreenOffer = GObject.registerClass(
class FullscreenOffer extends St.BoxLayout {
    _init(win, app, count, onAccept, isFilling) {
        super._init({
            style_class: 'app-placement-offer',
            reactive: true,
            track_hover: true,
            opacity: 0,
        });
        this._win = win;

        if (app) {
            const icon = app.create_icon_texture(24);
            icon.y_align = Clutter.ActorAlign.CENTER;
            this.add_child(icon);
        }
        this.add_child(new St.Label({
            text: count === 1
                ? 'Перенести другое окно на соседний стол?'
                : `Перенести другие окна (${count}) на соседний стол?`,
            style_class: 'app-placement-offer-label',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const accept = new St.Button({
            label: 'Перенести',
            style_class: 'app-placement-offer-accept',
            y_align: Clutter.ActorAlign.CENTER,
        });
        accept.connect('clicked', () => {
            onAccept();
            this._dismiss();
        });
        this.add_child(accept);
        const close = new St.Button({
            style_class: 'app-placement-offer-close',
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 16}),
            accessible_name: 'Закрыть',
            y_align: Clutter.ActorAlign.CENTER,
        });
        close.connect('clicked', () => this._dismiss());
        this.add_child(close);

        Main.layoutManager.addTopChrome(this);
        this.connect('destroy', () => this._onDestroy());
        // a fullscreen window may be scanned out directly; like the shell's
        // OSD, force compositing so the offer is actually visible
        global.compositor.disable_unredirect();
        this._unredirectDisabled = true;

        const check = () => {
            if (!isFilling())
                this._dismiss();
            else
                this._reposition();
        };
        for (const sig of ['notify::fullscreen', 'size-changed',
            'notify::maximized-horizontally', 'notify::maximized-vertically']) {
            try {
                win.connectObject(sig, check, this);
            } catch {}
        }
        win.connectObject('unmanaged', () => this._dismiss(), this);
        global.workspace_manager.connectObject(
            'active-workspace-changed', () => this._dismiss(), this);
        Main.layoutManager.connectObject(
            'monitors-changed', () => this._dismiss(), this);
        this.connect('notify::width', () => this._reposition());

        this._reposition();
        this.ease({opacity: 255, duration: FADE_MS, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        this._armTimeout();
    }

    _reposition() {
        const mon = Main.layoutManager.monitors[this._win.get_monitor()] ??
            Main.layoutManager.primaryMonitor;
        if (!mon)
            return;
        const [, natW] = this.get_preferred_width(-1);
        // over a maximized window keep clear of the top bar
        const y = this._win.is_fullscreen()
            ? mon.y + BUTTON_MARGIN * 2
            : Main.layoutManager.getWorkAreaForMonitor(mon.index).y + BUTTON_MARGIN;
        this.set_position(Math.round(mon.x + (mon.width - natW) / 2), y);
    }

    // auto-dismiss, but not while the pointer is on it
    _armTimeout() {
        this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, OFFER_TIMEOUT_MS, () => {
            this._timeoutId = 0;
            if (this.hover)
                this._armTimeout();
            else
                this._dismiss();
            return GLib.SOURCE_REMOVE;
        });
    }

    _dismiss() {
        if (this._dismissing)
            return;
        this._dismissing = true;
        this.reactive = false;
        this.ease({
            opacity: 0,
            duration: FADE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: () => this.destroy(),
        });
    }

    _onDestroy() {
        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = 0;
        this._win.disconnectObject(this);
        global.workspace_manager.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        if (this._unredirectDisabled)
            global.compositor.enable_unredirect();
        this._unredirectDisabled = false;
        // addTopChrome tracks the actor and untracks it on destroy
    }
});
