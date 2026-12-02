// Monitor profiles: when a remembered monitor is connected, the windows of
// the apps listed in its profile move onto it and are placed as set there;
// while it is connected, new windows of those apps open on it; when it is
// disconnected, the windows go back where they were (or by the app's main
// rule).
//
// Profiles live in the `monitor-profiles` key as JSON:
//   [{id, name, vendor, product, serial,        // EDID identity
//     match: 'model' | 'serial',                 // any unit of the model / this unit
//     onConnect: bool,                           // move open windows when it appears
//     newWindows: 'off' | 'launch' | 'every',    // new windows open on it
//     onDisconnect: 'restore' | 'rule' | 'none',
//     apps: [{app, x, y, w, h, maximize, keep}]}] // keep: only move, keep geometry
//
// "Where it was" is the window's *home*: its last place on a monitor that is
// not its profile monitor.  It is tracked continuously, because by the time
// the shell hears about a new monitor Mutter has already moved windows that
// used to be on it back there.  Changes made by Mutter while the monitor
// layout changes are not taken as a new home.
//
// The monitors seen last time and the homes are kept at module level, so
// they survive the extension being disabled on the lock screen: a monitor
// plugged in while the screen was locked is still handled after unlocking.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';

import {getMonitors, matches, monitorKey} from './displayConfig.js';

const SETTLE_MS = 1200;   // let the new layout, panels and work areas settle
const SNAP_MS = 500;      // home is taken once a window stops moving

const state = {
    seen: null,            // Set of monitorKey() last time we looked
    home: new Map(),       // window stable id → {connector, workspace, geo}
    moved: new Map(),      // window stable id → {key, appId} of windows we put on a profile monitor
};

function stableId(win) {
    return String(win.get_id());
}

export class MonitorProfiles {
    // placer: {placeAt(win, monFn, geo), placeByRule(win) → bool,
    //          isPlaceable(win), isMaximized(win)}
    constructor(settings, placer) {
        this._settings = settings;
        this._placer = placer;
        this._tracker = Shell.WindowTracker.get_default();
        this._active = [];
        this._profiles = [];
        this._dirty = new Set();
        this._changing = true;   // until the first look at the monitors
    }

    enable() {
        this._cancellable = new Gio.Cancellable();
        this._load();
        this._settings.connectObject(
            'changed::monitor-profiles', () => this._load(),
            'changed::profile-request', () => this._onRequest(),
            this);
        // Mutter relocates windows right before it emits this; drop the
        // snapshots those moves queued
        global.backend.get_monitor_manager().connectObject('monitors-changed', () => {
            this._changing = true;
            this._dropSnaps();
            this._queueRefresh(SETTLE_MS);
        }, this);
        for (const a of global.get_window_actors())
            this._track(a.get_meta_window());
        global.display.connectObject('window-created', (_d, win) => this._track(win), this);
        this._queueRefresh(0);
    }

    disable() {
        this._cancellable?.cancel();
        this._cancellable = null;
        if (this._timeout)
            GLib.source_remove(this._timeout);
        this._timeout = 0;
        this._dropSnaps();
        this._settings.disconnectObject(this);
        global.backend.get_monitor_manager().disconnectObject(this);
        global.display.disconnectObject(this);
        for (const a of global.get_window_actors())
            a.get_meta_window()?.disconnectObject(this);
        this._settings = null;
        this._placer = null;
    }

    _load() {
        try {
            const parsed = JSON.parse(this._settings.get_string('monitor-profiles'));
            this._profiles = Array.isArray(parsed)
                ? parsed.filter(p => p && typeof p.id === 'string' && typeof p.vendor === 'string' &&
                    Array.isArray(p.apps))
                : [];
        } catch (e) {
            console.warn(`app-placement: bad monitor-profiles JSON, ignoring: ${e.message}`);
            this._profiles = [];
        }
        // a new app in a profile: take the home of its open windows
        if (!this._changing) {
            for (const a of global.get_window_actors())
                this._snap(a.get_meta_window());
        }
    }

    // Monitor index of a connector right now, -1 when it is gone.
    indexOf(connector) {
        const n = global.display.get_n_monitors();
        const idx = global.backend.get_monitor_manager().get_monitor_for_connector(String(connector));
        return idx >= 0 && idx < n ? idx : -1;
    }

    _monitorAt(index) {
        return this._active.find(m => this.indexOf(m.connector) === index) ?? null;
    }

    _appId(win) {
        return this._tracker.get_window_app(win)?.get_id() ?? null;
    }

    _inProfiles(appId) {
        return !!appId && this._profiles.some(p => p.apps.some(a => a.app === appId));
    }

    // ---- home tracking ----

    _track(win) {
        if (!win)
            return;
        const queue = () => this._queueSnap(win);
        win.connectObject(
            'position-changed', queue,
            'size-changed', queue,
            'workspace-changed', queue,
            'shown', queue,
            'unmanaged', () => {
                win.disconnectObject(this);
                this._dirty.delete(win);
                state.home.delete(stableId(win));
            },
            this);
    }

    _queueSnap(win) {
        if (this._changing)
            return;
        this._dirty.add(win);
        if (this._snapTimeout)
            GLib.source_remove(this._snapTimeout);
        this._snapTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SNAP_MS, () => {
            this._snapTimeout = 0;
            const wins = [...this._dirty];
            this._dirty.clear();
            if (!this._changing)
                wins.forEach(w => this._snap(w));
            return GLib.SOURCE_REMOVE;
        });
    }

    _dropSnaps() {
        if (this._snapTimeout)
            GLib.source_remove(this._snapTimeout);
        this._snapTimeout = 0;
        this._dirty.clear();
    }

    // Remember where a window of a profile app is, unless it is on one of
    // its profile monitors right now.
    _snap(win) {
        if (!win || !win.get_compositor_private() || !this._placer.isPlaceable(win))
            return;
        const appId = this._appId(win);
        if (!this._inProfiles(appId))
            return;
        const mon = this._monitorAt(win.get_monitor());
        if (!mon || this._profiles.some(p => matches(p, mon) && p.apps.some(a => a.app === appId)))
            return;
        const rec = this._placeOf(win, mon.connector);
        if (rec)
            state.home.set(stableId(win), rec);
    }

    _placeOf(win, connector) {
        const wa = win.get_work_area_for_monitor(win.get_monitor());
        if (!wa || wa.width <= 0 || wa.height <= 0)
            return null;
        const fr = win.get_frame_rect();
        return {
            connector,
            workspace: win.is_on_all_workspaces() ? -1 : win.get_workspace()?.index() ?? -1,
            geo: {
                x: (fr.x - wa.x) / wa.width,
                y: (fr.y - wa.y) / wa.height,
                w: fr.width / wa.width,
                h: fr.height / wa.height,
                maximize: this._placer.isMaximized(win),
            },
        };
    }

    // ---- monitor changes ----

    _queueRefresh(delay) {
        if (this._timeout)
            GLib.source_remove(this._timeout);
        this._timeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._timeout = 0;
            this._refresh().catch(e => logError(e, 'app-placement: monitors'));
            return GLib.SOURCE_REMOVE;
        });
    }

    async _refresh() {
        const cancellable = this._cancellable;
        let list;
        try {
            list = await getMonitors(cancellable);
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                logError(e, 'app-placement: DisplayConfig');
            this._changing = false;
            return;
        }
        // another change came in meanwhile: its own refresh follows
        if (cancellable.is_cancelled() || this._timeout)
            return;
        this._active = list;

        const now = new Map(list.map(m => [monitorKey(m), m]));
        const before = state.seen;
        state.seen = new Set(now.keys());

        const live = new Set(global.get_window_actors().map(a => stableId(a.get_meta_window())));
        for (const map of [state.home, state.moved]) {
            for (const id of map.keys()) {
                if (!live.has(id))
                    map.delete(id);
            }
        }

        // the first look in this shell session finds nothing "plugged in";
        // new windows are handled as they open
        if (before) {
            for (const key of before) {
                if (!now.has(key))
                    this._restoreFrom(key);
            }
            for (const [key, mon] of now) {
                if (before.has(key))
                    continue;
                for (const profile of this._profiles) {
                    if (profile.onConnect !== false && matches(profile, mon))
                        this._apply(profile, mon);
                }
            }
        }

        this._changing = false;
        for (const a of global.get_window_actors()) {
            const win = a.get_meta_window();
            if (!state.moved.has(stableId(win)))
                this._snap(win);
        }
    }

    // The first connected monitor a profile matches.
    _monitorFor(profile) {
        return this._active.find(m => matches(profile, m) && this.indexOf(m.connector) >= 0) ?? null;
    }

    // Move every window of the profile's apps onto its monitor.  Returns the
    // number of windows moved.
    _apply(profile, mon) {
        const monFn = () => this.indexOf(mon.connector);
        const appSystem = Shell.AppSystem.get_default();
        let count = 0;
        for (const entry of profile.apps) {
            const app = appSystem.lookup_app(entry.app);
            for (const win of app?.get_windows() ?? []) {
                if (!this._placer.isPlaceable(win))
                    continue;
                this._noteMove(win, mon, entry.app);
                this._placer.placeAt(win, monFn, entry);
                count++;
            }
        }
        return count;
    }

    // Before a window goes onto the profile monitor `mon`: take its home
    // now (a pending snapshot may not have run yet).
    _noteMove(win, mon, appId) {
        this._dirty.delete(win);
        this._snap(win);
        state.moved.set(stableId(win), {key: monitorKey(mon), appId});
    }

    // The monitor `key` went away: put back the windows we had moved there.
    _restoreFrom(key) {
        const [, vendor, product, serial] = key.split('|');
        const gone = {vendor, product, serial};
        const wins = new Map(global.get_window_actors()
            .map(a => a.get_meta_window())
            .map(w => [stableId(w), w]));
        for (const [id, rec] of [...state.moved]) {
            if (rec.key !== key)
                continue;
            state.moved.delete(id);
            const win = wins.get(id);
            if (!win)
                continue;

            const profile = this._profiles.find(p => matches(p, gone) && p.apps.some(a => a.app === rec.appId));
            const how = profile?.onDisconnect ?? 'restore';
            if (how === 'none')
                continue;
            if (how === 'rule' && this._placer.placeByRule(win))
                continue;
            const home = state.home.get(id);
            if (!home) {
                // opened right on that monitor: its main rule, if any
                this._placer.placeByRule(win);
                continue;
            }
            const monFn = () => {
                const i = home.connector ? this.indexOf(home.connector) : -1;
                return i >= 0 ? i : global.display.get_primary_monitor();
            };
            this._placer.placeAt(win, monFn, home.geo);
            if (home.workspace >= 0 && !win.is_on_all_workspaces() &&
                home.workspace < global.workspace_manager.n_workspaces)
                win.change_workspace_by_index(home.workspace, false);
        }
    }

    // A window that just opened: put it on a connected profile monitor that
    // lists its app.  Returns false when no profile applies.
    placeNew(win, appId, launch) {
        for (const profile of this._profiles) {
            const when = profile.newWindows ?? 'launch';
            if (when === 'off' || (when === 'launch' && !launch))
                continue;
            const entry = profile.apps.find(a => a.app === appId);
            if (!entry)
                continue;
            const mon = this._monitorFor(profile);
            if (!mon)
                continue;
            state.moved.set(stableId(win), {key: monitorKey(mon), appId});
            this._placer.placeAt(win, () => this.indexOf(mon.connector), entry);
            return true;
        }
        return false;
    }

    // "Apply now" from the preferences: profile id in `profile-request`.
    _onRequest() {
        const id = this._settings.get_string('profile-request');
        if (!id)
            return;
        const settings = this._settings;
        settings.set_string('profile-request', '');
        const profile = this._profiles.find(p => p.id === id);
        const mon = profile && this._monitorFor(profile);
        if (!mon) {
            settings.set_string('capture-status', 'nomonitor:');
            return;
        }
        const n = this._apply(profile, mon);
        settings.set_string('capture-status', `applied:${n}`);
    }
}
