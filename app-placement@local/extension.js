// App Placement — chosen apps open at a remembered size and place.
//
// Rules live in the `rules` key as JSON:
//   [{app: 'org.gnome.TextEditor.desktop',   // desktop file id
//     monitor: 'primary' | '<connector>',     // e.g. 'HDMI-2'
//     x, y, w, h: 0..1,                       // fractions of the work area
//     maximize: bool,
//     mode: 'launch' | 'every',               // first window / every window
//     place: bool,                            // apply the geometry (default true)
//     shift: bool,                            // moved by the shortcut / overview button
//     focus: bool}]                           // on launch, others leave its workspace
//
// Geometry is stored relative to the monitor's work area, so it survives
// resolution, scale and panel/dock changes.  A rule whose monitor is not
// connected right now falls back to the primary monitor — a window never
// ends up on a screen that does not exist — and the result is always
// clamped to stay fully on screen.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {WorkspaceShift} from './lib/workspaceShift.js';
import {MonitorProfiles} from './lib/monitorProfiles.js';

const SETTLE_MS = 250;   // Wayland clients may still resize right after mapping

function clamp(v, lo, hi) {
    return Math.min(Math.max(v, lo), hi);
}

function num(v, dflt) {
    v = Number(v);
    return Number.isFinite(v) ? v : dflt;
}

// Mutter 49 replaced get_maximized() with get_maximize_flags(), and
// maximize()/unmaximize() lost their flags argument (GNOME 48 vs 49+).
function maximizeFlags(win) {
    return typeof win.get_maximize_flags === 'function'
        ? win.get_maximize_flags() : win.get_maximized();
}

function maximize(win) {
    if (typeof win.set_maximize_flags === 'function')
        win.maximize();
    else
        win.maximize(Meta.MaximizeFlags.BOTH);
}

function unmaximize(win) {
    if (typeof win.set_unmaximize_flags === 'function')
        win.unmaximize();
    else
        win.unmaximize(Meta.MaximizeFlags.BOTH);
}

export default class AppPlacementExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._tracker = Shell.WindowTracker.get_default();
        this._handled = new WeakSet();
        this._timeouts = new Set();
        this._loadRules();
        this._shift = new WorkspaceShift(this._settings, () => this._rules ?? []);
        this._shift.enable();
        this._profiles = new MonitorProfiles(this._settings, {
            placeAt: (win, monFn, geo) => this._placeAt(win, monFn, geo),
            placeByRule: win => this._placeByRule(win),
            isPlaceable: win => this._isPlaceable(win),
            isMaximized: win => maximizeFlags(win) === Meta.MaximizeFlags.BOTH,
        });
        this._profiles.enable();

        this._settings.connectObject(
            'changed::rules', () => this._loadRules(),
            'changed::capture-request', () => this._onCaptureRequest(),
            this);
        global.display.connectObject('window-created',
            (_d, win) => this._onWindowCreated(win), this);
    }

    disable() {
        global.display.disconnectObject(this);
        this._settings.disconnectObject(this);
        this._shift.disable();
        this._shift = null;
        this._profiles.disable();
        this._profiles = null;
        for (const id of this._timeouts)
            GLib.source_remove(id);
        this._timeouts.clear();
        for (const a of global.get_window_actors()) {
            a.disconnectObject(this);
            a.get_meta_window()?.disconnectObject(this);
        }
        this._settings = null;
        this._tracker = null;
        this._rules = null;
        this._handled = null;
    }

    _loadRules() {
        try {
            const parsed = JSON.parse(this._settings.get_string('rules'));
            this._rules = Array.isArray(parsed) ? parsed.filter(r => r && typeof r.app === 'string') : [];
        } catch (e) {
            console.warn(`app-placement: bad rules JSON, ignoring: ${e.message}`);
            this._rules = [];
        }
        this._shift?.rulesChanged();
    }

    _ruleFor(app) {
        if (!app)
            return null;
        const id = app.get_id();
        return this._rules.find(r => r.app === id) ?? null;
    }

    _isPlaceable(win) {
        return win.get_window_type() === Meta.WindowType.NORMAL &&
            !win.get_transient_for() &&
            !win.is_skip_taskbar() &&
            !win.is_override_redirect?.();
    }

    _onWindowCreated(win) {
        if (!this._isPlaceable(win))
            return;
        const actor = win.get_compositor_private();
        if (!actor)
            return;
        // The app id (Wayland app_id / WM_CLASS) is reliable once the window
        // is shown; placing then also avoids fighting the initial configure.
        // 'first-frame' alone is not enough: on Wayland (mutter 48, at least
        // headless) it is never emitted, while the window's 'shown' is.
        const run = () => {
            actor.disconnectObject(this);
            win.disconnectObject(this);
            this._onFirstFrame(win);
        };
        actor.connectObject('first-frame', run, this);
        win.connectObject('shown', run, this);
    }

    _onFirstFrame(win) {
        if (!this._handled || this._handled.has(win))
            return;
        this._handled.add(win);
        const app = this._tracker.get_window_app(win);
        if (!app)
            return;
        const rule = this._ruleFor(app);

        // First window of a launch: no other normal window of this app
        // exists yet.
        const launch = !app.get_windows().some(w => w !== win && this._isPlaceable(w));

        // a connected monitor's profile wins over the app's own rule
        const placed = this._profiles.placeNew(win, app.get_id(), launch);
        if (!placed && rule && rule.place !== false && ((rule.mode ?? 'launch') === 'every' || launch))
            this._place(win, rule);
        if (rule?.focus && launch)
            this._shift.clearFor(win, app.get_id());
    }

    // The app's own rule placement; false when it has none.
    _placeByRule(win) {
        const rule = this._ruleFor(this._tracker.get_window_app(win));
        if (!rule || rule.place === false)
            return false;
        this._place(win, rule);
        return true;
    }

    _place(win, rule) {
        this._placeAt(win, () => this._resolveMonitor(rule.monitor), rule);
    }

    // Put `win` on monitor monFn() at geometry `geo` ({x, y, w, h} fractions
    // of the work area, `maximize`, or `keep`: only change the monitor).
    // monFn is asked again when settling; -1 means the monitor is gone.
    _placeAt(win, monFn, geo) {
        const mon = monFn();
        if (mon < 0)
            return;
        if (win.is_fullscreen?.() || geo.keep) {
            if (win.get_monitor() !== mon)
                win.move_to_monitor(mon);
            return;
        }

        const wa = win.get_work_area_for_monitor(mon);
        if (!wa || wa.width <= 0 || wa.height <= 0)
            return;

        if (maximizeFlags(win))
            unmaximize(win);

        if (win.get_monitor() !== mon)
            win.move_to_monitor(mon);

        if (geo.maximize) {
            maximize(win);
            return;
        }

        const rect = this._targetRect(geo, wa);
        win.move_resize_frame(true, rect.x, rect.y, rect.width, rect.height);
        this._settle(win, monFn, geo, 0);
    }

    // Re-check after the client has answered the configure.  Clients may
    // restore their own size after the first frame, or refuse a size below
    // their minimum — in which case Mutter keeps the old position too.  Then
    // we keep the client's size and just put it where it belongs, clamped so
    // it stays fully inside the work area.
    _settle(win, monFn, rule, attempt) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SETTLE_MS, () => {
            this._timeouts?.delete(id);
            if (!this._handled || !win.get_compositor_private())
                return GLib.SOURCE_REMOVE;
            // the user already grabbed it: leave it alone
            if (global.display.get_grab_op?.() && global.display.get_focus_window() === win)
                return GLib.SOURCE_REMOVE;
            if (maximizeFlags(win) || win.is_fullscreen?.())
                return GLib.SOURCE_REMOVE;

            const mon = monFn();
            if (mon < 0)
                return GLib.SOURCE_REMOVE;
            const wa = win.get_work_area_for_monitor(mon);
            const want = this._targetRect(rule, wa);
            const fr = win.get_frame_rect();
            const off = (a, b) => Math.abs(a - b) > 2;
            const sizeOff = off(fr.width, want.width) || off(fr.height, want.height);

            if (win.get_monitor() !== mon)
                win.move_to_monitor(mon);

            if (sizeOff && attempt === 0) {
                // once more with the full request (late client restore)
                win.move_resize_frame(true, want.x, want.y, want.width, want.height);
                this._settle(win, monFn, rule, 1);
            } else {
                // client insists on its own size: keep it, fix the position
                const x = clamp(want.x, wa.x, Math.max(wa.x, wa.x + wa.width - fr.width));
                const y = clamp(want.y, wa.y, Math.max(wa.y, wa.y + wa.height - fr.height));
                if (off(fr.x, x) || off(fr.y, y))
                    win.move_frame(true, x, y);
            }
            return GLib.SOURCE_REMOVE;
        });
        this._timeouts.add(id);
    }

    // Monitor index for a rule; anything unknown or disconnected → primary.
    _resolveMonitor(spec) {
        const n = global.display.get_n_monitors();
        const primary = clamp(global.display.get_primary_monitor(), 0, Math.max(0, n - 1));
        if (!spec || spec === 'primary')
            return primary;
        const idx = global.backend.get_monitor_manager().get_monitor_for_connector(String(spec));
        return idx >= 0 && idx < n ? idx : primary;
    }

    _targetRect(rule, wa) {
        let w = Math.round(clamp(num(rule.w, 0.6), 0.05, 1) * wa.width);
        let h = Math.round(clamp(num(rule.h, 0.6), 0.05, 1) * wa.height);
        w = clamp(w, 50, wa.width);
        h = clamp(h, 50, wa.height);
        let x = wa.x + Math.round(clamp(num(rule.x, 0.2), 0, 1) * wa.width);
        let y = wa.y + Math.round(clamp(num(rule.y, 0.2), 0, 1) * wa.height);
        // keep it fully inside the work area
        x = clamp(x, wa.x, wa.x + wa.width - w);
        y = clamp(y, wa.y, wa.y + wa.height - h);
        return {x, y, width: w, height: h};
    }

    // ---- "take from open window" (requested by the preferences window) ----
    async _onCaptureRequest() {
        const request = this._settings.get_string('capture-request');
        if (!request)
            return;
        // 'app.desktop' for a rule, 'profile:<id>:app.desktop' for an app of
        // a monitor profile
        let appId = request, profileId = null;
        if (request.startsWith('profile:')) {
            const parts = request.split(':');
            profileId = parts[1];
            appId = parts.slice(2).join(':');
        }
        const settings = this._settings;
        try {
            const app = Shell.AppSystem.get_default().lookup_app(appId);
            const win = app?.get_windows().find(w => this._isPlaceable(w));
            if (!win) {
                settings.set_string('capture-status', `none:${appId}`);
                return;
            }
            const mon = win.get_monitor();
            const wa = win.get_work_area_for_monitor(mon);
            const maximized = maximizeFlags(win) === Meta.MaximizeFlags.BOTH;
            const fr = win.get_frame_rect();
            const geo = {
                x: clamp((fr.x - wa.x) / wa.width, 0, 1),
                y: clamp((fr.y - wa.y) / wa.height, 0, 1),
                w: clamp(fr.width / wa.width, 0.05, 1),
                h: clamp(fr.height / wa.height, 0.05, 1),
            };
            for (const k of Object.keys(geo))
                geo[k] = Math.round(geo[k] * 1000) / 1000;

            if (profileId) {
                const profiles = JSON.parse(settings.get_string('monitor-profiles'));
                const entry = profiles.find(p => p.id === profileId)?.apps?.find(a => a.app === appId);
                if (!entry) {
                    settings.set_string('capture-status', `error:${appId}`);
                    return;
                }
                Object.assign(entry, geo, {maximize: maximized, keep: false});
                settings.set_string('monitor-profiles', JSON.stringify(profiles));
                settings.set_string('capture-status', `ok:${appId}`);
                return;
            }

            const monitorSpec = mon === global.display.get_primary_monitor()
                ? 'primary' : (await this._connectorFor(mon)) ?? 'primary';
            if (!this._settings)
                return;

            const rules = [...this._rules];
            const i = rules.findIndex(r => r.app === appId);
            const rule = {
                ...(i >= 0 ? rules[i] : {app: appId, mode: 'launch'}),
                ...geo,
                monitor: monitorSpec,
                maximize: maximized,
            };
            if (i >= 0)
                rules[i] = rule;
            else
                rules.push(rule);
            settings.set_string('rules', JSON.stringify(rules));
            settings.set_string('capture-status', `ok:${appId}`);
        } catch (e) {
            logError(e, 'app-placement: capture');
            settings.set_string('capture-status', `error:${appId}`);
        } finally {
            settings.set_string('capture-request', '');
        }
    }

    // Connector name ("HDMI-2") of a monitor index, via Mutter's DisplayConfig.
    _connectorFor(index) {
        const m = Main.layoutManager.monitors[index];
        if (!m)
            return Promise.resolve(null);
        return new Promise(resolve => {
            Gio.DBus.session.call(
                'org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig',
                'org.gnome.Mutter.DisplayConfig', 'GetCurrentState',
                null, null, Gio.DBusCallFlags.NONE, 2000, null,
                (conn, res) => {
                    try {
                        const [, , logical] = conn.call_finish(res).deepUnpack();
                        for (const lm of logical) {
                            const [x, y, , , , monitors] = lm;
                            if (x === m.x && y === m.y && monitors.length) {
                                resolve(monitors[0][0]);
                                return;
                            }
                        }
                    } catch (e) {
                        logError(e, 'app-placement: DisplayConfig');
                    }
                    resolve(null);
                });
        });
    }
}
