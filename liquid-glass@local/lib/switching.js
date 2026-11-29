// Keyboard switching, split by modifier:
//
//   Super+Tab (Shift: back)  goes to the next workspace, wrapping around,
//                            with GNOME's workspace indicator;
//   Alt+Tab   (Shift: back)  switches between windows, like Windows: every
//                            window on its own, with its preview.
//
// The window menu (right click on a title bar, Alt+Space) also gets
// "Top half" / "Bottom half": the window fills that half of the work area
// of its monitor.
//
// Nothing is written to the user's keyboard settings: both chords stay
// bound to "Switch applications" (GNOME's default) and only the shell's
// handler of that binding is replaced, so it can tell which modifier was
// held.  Other combinations keep GNOME's behaviour, and disabling restores
// the stock handlers.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as AltTab from 'resource:///org/gnome/shell/ui/altTab.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {WindowMenu} from 'resource:///org/gnome/shell/ui/windowMenu.js';
import {WorkspaceSwitcherPopup} from 'resource:///org/gnome/shell/ui/workspaceSwitcherPopup.js';

import {
    blockWorkspaceUpdates, maximizeFlags, unblockWorkspaceUpdates, unmaximize,
} from './compat.js';

// Wayland clients answer a resize a little later and some restore their
// own size first: check once more after this delay.
const SETTLE_MS = 250;

const BINDINGS = [
    'switch-applications', 'switch-applications-backward',
    'switch-windows', 'switch-windows-backward',
];

// The window switcher, also stepped by the "Switch applications" chord
// that opened it (Alt+Tab held down, Tab pressed again).
const WindowSwitcher = GObject.registerClass(
class LiquidGlassWindowSwitcher extends AltTab.WindowSwitcherPopup {
    _keyPressHandler(keysym, action) {
        const A = Meta.KeyBindingAction;
        if (action === A.SWITCH_APPLICATIONS)
            action = A.SWITCH_WINDOWS;
        else if (action === A.SWITCH_APPLICATIONS_BACKWARD)
            action = A.SWITCH_WINDOWS_BACKWARD;
        return super._keyPressHandler(keysym, action);
    }
});

export class SwitchingModule {
    constructor(_glass, settings) {
        this._settings = settings;
        const handler = this._onBinding.bind(this);
        for (const name of BINDINGS)
            Main.wm.setCustomKeybindingHandler(name, Shell.ActionMode.NORMAL, handler);

        this._timeouts = new Set();
        this._grabIds = new Map();
        const module = this;
        const build = this._origBuildMenu = WindowMenu.prototype._buildMenu;
        WindowMenu.prototype._buildMenu = function (window) {
            build.call(this, window);
            try {
                if (module._settings?.get_boolean('window-menu-halves'))
                    module._addHalves(this, window);
            } catch (e) {
                logError(e, 'liquid-glass: window menu');
            }
        };
    }

    // Right after "Maximize"/"Restore" (the third item of GNOME's menu).
    _addHalves(menu, window) {
        const type = window.get_window_type();
        const usable = window.allows_move() && window.allows_resize() &&
            type !== Meta.WindowType.DOCK && type !== Meta.WindowType.DESKTOP &&
            type !== Meta.WindowType.SPLASHSCREEN;
        const pos = Math.min(3, menu._getMenuItems().length);
        const halves = [['Верхняя половина экрана', false], ['Нижняя половина экрана', true]];
        halves.forEach(([label, bottom], i) => {
            const item = menu.addAction(label, () => this._tileHalf(window, bottom));
            menu.moveMenuItem(item, pos + i);
            if (!usable)
                item.setSensitive(false);
        });
    }

    _halfRect(window, bottom) {
        const wa = window.get_work_area_for_monitor(window.get_monitor());
        const top = Math.floor(wa.height / 2);
        return bottom
            ? {x: wa.x, y: wa.y + top, width: wa.width, height: wa.height - top}
            : {x: wa.x, y: wa.y, width: wa.width, height: top};
    }

    _tileHalf(window, bottom) {
        if (window.is_fullscreen())
            window.unmake_fullscreen();
        // also clears GNOME's side tiling (a vertical maximize)
        if (maximizeFlags(window))
            unmaximize(window);
        const r = this._halfRect(window, bottom);
        window.move_resize_frame(true, r.x, r.y, r.width, r.height);
        window.activate(global.get_current_time());

        // (Mutter has no get_grab_op() for JS: watch for a grab instead)
        let grabbed = false;
        const grabId = global.display.connect('grab-op-begin', (_d, w) => {
            if (w === window)
                grabbed = true;
        });
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            SETTLE_MS * St.Settings.get().slow_down_factor, () => {
                this._timeouts?.delete(id);
                this._grabIds?.delete(id);
                global.display.disconnect(grabId);
                // the user already took it elsewhere: leave it alone
                if (grabbed || !window.get_compositor_private() ||
                    maximizeFlags(window) || window.is_fullscreen())
                    return GLib.SOURCE_REMOVE;
                const want = this._halfRect(window, bottom);
                const fr = window.get_frame_rect();
                const off = (a, b) => Math.abs(a - b) > 2;
                if (off(fr.x, want.x) || off(fr.y, want.y) ||
                    off(fr.width, want.width) || off(fr.height, want.height))
                    window.move_resize_frame(true, want.x, want.y, want.width, want.height);
                return GLib.SOURCE_REMOVE;
            });
        this._timeouts.add(id);
        this._grabIds.set(id, grabId);
    }

    _onBinding(display, window, event, binding) {
        const name = binding.get_name();
        // (Meta.VirtualModifier is not introspectable: use the real mask)
        const SUPER = Clutter.ModifierType.SUPER_MASK | Clutter.ModifierType.MOD4_MASK;
        const isSuper = (binding.get_mask() & SUPER) !== 0;
        const apps = name.startsWith('switch-applications');
        try {
            if (isSuper && this._settings.get_boolean('super-tab-workspaces')) {
                this._switchWorkspace(binding.is_reversed());
                return;
            }
            if (!isSuper && apps && this._settings.get_boolean('alt-tab-windows')) {
                this._switchWindows(binding);
                return;
            }
        } catch (e) {
            logError(e, 'liquid-glass: switching');
        }
        Main.wm._startSwitcher(display, window, event, binding);
    }

    _switchWindows(binding) {
        // GNOME does the same: never two switchers at once
        Main.wm._workspaceSwitcherPopup?.destroy();
        const popup = new WindowSwitcher();
        if (!popup.show(binding.is_reversed(), 'switch-windows', binding.get_mask()))
            popup.destroy();
    }

    _switchWorkspace(backward) {
        const wm = global.workspace_manager;
        let n = wm.get_n_workspaces();
        // with dynamic workspaces the last one is the spare empty one
        if (Meta.prefs_get_dynamic_workspaces() && n > 1 &&
            wm.get_workspace_by_index(n - 1).list_windows()
                .every(w => w.is_on_all_workspaces()))
            n--;
        if (n < 2)
            return;
        const cur = wm.get_active_workspace_index();
        const next = (((cur + (backward ? -1 : 1)) % n) + n) % n;
        const ws = wm.get_workspace_by_index(next);
        Main.wm.actionMoveWorkspace(ws);

        if (!Main.overview.visible) {
            // the same bookkeeping as GNOME's own keyboard switch
            const w = Main.wm;
            if (!w._workspaceSwitcherPopup) {
                blockWorkspaceUpdates(w);
                const popup = new WorkspaceSwitcherPopup();
                w._workspaceSwitcherPopup = popup;
                popup.connect('destroy', () => {
                    unblockWorkspaceUpdates(w);
                    if (w._workspaceSwitcherPopup === popup)
                        w._workspaceSwitcherPopup = null;
                    w._isWorkspacePrepended = false;
                });
            }
            Main.wm._workspaceSwitcherPopup.display(next);
        }
    }

    destroy() {
        WindowMenu.prototype._buildMenu = this._origBuildMenu;
        this._timeouts.forEach(id => GLib.source_remove(id));
        this._grabIds.forEach(grabId => global.display.disconnect(grabId));
        this._timeouts = null;
        this._grabIds = null;
        const stock = Main.wm._startSwitcher.bind(Main.wm);
        for (const name of BINDINGS)
            Main.wm.setCustomKeybindingHandler(name, Shell.ActionMode.NORMAL, stock);
        this._settings = null;
    }
}
