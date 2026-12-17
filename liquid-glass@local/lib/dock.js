// A floating glass Dock on the primary monitor, built from GNOME's own Dash
// so favourites, running indicators, drag-and-drop, app menus and tooltips
// all behave like the stock overview dash.  Like the macOS Dock (with
// auto-hide off) it reserves its space, so maximised windows stop above it.
//
// With auto-hide on it behaves like the macOS Dock with "Automatically hide
// and show the Dock": it sits below the screen edge, slides up when the
// pointer reaches the bottom edge and slides away once the pointer leaves
// (never while one of its menus is open or something is being dragged).
// In "pressure" reveal mode touching the edge is not enough: the pointer has
// to be pushed on past it, like the shell's hot corner (a pressure barrier).

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Dash from 'resource:///org/gnome/shell/ui/dash.js';
import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';
import * as Layout from 'resource:///org/gnome/shell/ui/layout.js';

// time window in which the push has to add up to the threshold
const PRESSURE_TIMEOUT = 1000;

// Dash's constructor connects to a few singletons with plain connect() and
// never disconnects.  Record those handlers so we can clean up after it.
function createTrackedDash() {
    const recorded = [];
    const emitters = [
        Shell.AppSystem.get_default(),
        AppFavorites.getAppFavorites(),
        Main.overview,
    ];
    for (const em of emitters) {
        const orig = em.connect;
        em.connect = function (...args) {
            const id = orig.apply(this, args);
            recorded.push([em, id]);
            return id;
        };
    }
    let dash;
    try {
        dash = new Dash.Dash();
    } finally {
        for (const em of emitters)
            delete em.connect;
    }
    return [dash, recorded];
}

export class DockModule {
    constructor(glass, settings) {
        this._glass = glass;
        this._settings = settings;

        [this._dash, this._signals] = createTrackedDash();
        this._dash.add_style_class_name('lg-dock');

        this._box = new St.Widget({
            name: 'lgDockBox',
            layout_manager: new Clutter.BinLayout(),
            reactive: false,
        });
        // _inner is what we fade for the overview; _box is tracked chrome
        // (struts, fullscreen) and keeps its size so the work area is stable
        this._inner = new St.Widget({layout_manager: new Clutter.BinLayout()});
        this._inner.add_child(this._dash);
        this._box.add_child(this._inner);

        this._height = 0;
        this._autohide = settings.get_boolean('dock-autohide');
        Main.layoutManager.addChrome(this._box, {
            affectsStruts: !this._autohide && settings.get_boolean('dock-reserve-space'),
            trackFullscreen: true,
        });

        this._dash.showAppsButton.connectObject('notify::checked', () => {
            if (!this._dash.showAppsButton.checked)
                return;
            this._dash.showAppsButton.checked = false;
            if (Main.overview.visible)
                Main.overview.hide();
            else
                Main.overview.showApps();
        }, this);

        this._dash.connectObject('notify::width', () => this._place(), this);
        this._dash.connectObject('notify::height', () => this._place(), this);
        Main.layoutManager.connectObject('monitors-changed', () => this._place(), this);
        Main.overview.connectObject(
            'showing', () => this._setShown(false),
            'hiding', () => this._setShown(true),
            'hidden', () => this._setShown(true, false),
            this);

        this._glass.attach(this._dash._background, 'dock');
        if (this._autohide)
            this._setupAutohide();
        this._place();
        if (Main.overview.visibleTarget)
            this._setShown(false, false);
    }

    // ---- auto-hide ----
    _setupAutohide() {
        this._pressure = null;
        if (this._settings.get_string('dock-reveal-mode') === 'pressure' &&
            (global.backend.capabilities & Meta.BackendCapabilities.BARRIERS)) {
            this._pressure = new Layout.PressureBarrier(
                this._settings.get_int('dock-pressure-threshold'),
                PRESSURE_TIMEOUT,
                Shell.ActionMode.NORMAL);
            this._pressure.connect('trigger', () => this._reveal());
        }

        // a thin strip along the bottom edge: wakes the Dock up on hover,
        // or in pressure mode only keeps it up while the pointer rests there
        this._edge = new St.Widget({
            name: 'lgDockEdge',
            reactive: true,
            track_hover: true,
        });
        Main.layoutManager.addChrome(this._edge, {trackFullscreen: true});
        Main.layoutManager.uiGroup.set_child_below_sibling(this._edge, this._box);
        this._edge.connectObject('notify::hover', () => {
            if (this._edge.hover && !this._pressure)
                this._reveal();
            else
                this._queueHide();
        }, this);

        this._box.track_hover = true;
        this._box.connectObject('notify::hover', () => {
            if (this._box.hover)
                this._cancelHide();
            else
                this._queueHide();
        }, this);

        this._dragging = false;
        Main.overview.connectObject(
            'item-drag-begin', () => {
                this._dragging = true;
                this._reveal();
            },
            'item-drag-end', () => {
                this._dragging = false;
                this._queueHide();
            },
            'item-drag-cancelled', () => {
                this._dragging = false;
                this._queueHide();
            },
            this);

        this._revealed = true;
        this._hide(false);
    }

    _destroyBarrier() {
        if (!this._barrier)
            return;
        this._pressure.removeBarrier(this._barrier);
        this._barrier.destroy();
        this._barrier = null;
    }

    _updateBarrier(mon, dockX, dockW) {
        if (!this._pressure)
            return;
        const y = mon.y + mon.height;
        // Whole bottom edge, like macOS -- unless another monitor continues
        // below it: a barrier there would stop the pointer crossing over,
        // so then only the stretch under the Dock pushes.
        const below = Main.layoutManager.monitors.some(m =>
            m !== mon && m.y === y && m.x < mon.x + mon.width && m.x + m.width > mon.x);
        const [x1, x2] = below ? [dockX, dockX + dockW] : [mon.x, mon.x + mon.width];
        const b = this._barrier;
        if (b && b.x1 === x1 && b.x2 === x2 && b.y1 === y)
            return;
        this._destroyBarrier();
        if (x2 <= x1)
            return;
        this._barrier = new Meta.Barrier({
            backend: global.backend,
            x1, x2, y1: y, y2: y,
            directions: Meta.BarrierDirection.NEGATIVE_Y,
        });
        this._pressure.addBarrier(this._barrier);
    }

    // The height _place() gave the Dock, not the box's own: that one reads 0
    // while the overview keeps the box invisible, and a Dock that hides then
    // (its apps button was clicked) would come back still on screen.
    _hiddenOffset() {
        return this._height + 4;
    }

    _reveal() {
        this._cancelHide();
        if (this._revealed)
            return;
        this._revealed = true;
        this._box.reactive = true;
        this._inner.remove_transition('translation-y');
        this._inner.ease({
            translation_y: 0,
            duration: 260,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    _hide(animate = true) {
        this._cancelHide();
        if (!this._revealed)
            return;
        this._revealed = false;
        this._box.reactive = false;
        this._inner.remove_transition('translation-y');
        this._inner.ease({
            translation_y: this._hiddenOffset(),
            duration: animate ? 220 : 0,
            mode: Clutter.AnimationMode.EASE_IN_CUBIC,
        });
    }

    _mustStay() {
        return this._box.hover || this._edge.hover || this._dragging ||
            Main.actionMode === Shell.ActionMode.POPUP ||
            this._dash._dashContainer?.get_children?.().some(c => c.child?._menu?.isOpen);
    }

    _queueHide() {
        if (!this._revealed || this._hideId)
            return;
        // re-checked until nothing holds the Dock open any more
        this._hideId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 450, () => {
            if (this._mustStay())
                return GLib.SOURCE_CONTINUE;
            this._hideId = 0;
            this._hide();
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelHide() {
        if (this._hideId)
            GLib.source_remove(this._hideId);
        this._hideId = 0;
    }

    _place() {
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return;
        const size = this._settings.get_int('dock-icon-size');
        // The Dash chooses its icon size from the space it is given.
        const extra = 46;  // background padding + item padding, see dash.js
        this._dash.setMaxSize(mon.width - 64, size + extra);
        const [, natW] = this._dash.get_preferred_width(-1);
        const [, natH] = this._dash.get_preferred_height(natW);
        if (natH > 0)
            this._height = natH;
        const x = Math.round(mon.x + (mon.width - natW) / 2);
        const y = mon.y + mon.height - natH;
        if (this._box.x !== x || this._box.y !== y)
            this._box.set_position(x, y);
        if (this._box.width !== natW || this._box.height !== natH)
            this._box.set_size(natW, natH);
        if (this._edge) {
            this._edge.set_position(mon.x, mon.y + mon.height - 2);
            this._edge.set_size(mon.width, 2);
            this._updateBarrier(mon, x, natW);
            if (!this._revealed) {
                this._inner.remove_transition('translation-y');
                this._inner.translation_y = this._hiddenOffset();
            }
        }
    }

    _setShown(shown, animate = true) {
        const a = this._inner;
        if (shown && a.visible && a.opacity === 255)
            return;
        a.remove_transition('opacity');
        if (shown)
            a.show();
        a.ease({
            opacity: shown ? 255 : 0,
            duration: animate ? 200 : 0,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (!shown)
                    a.hide();
            },
        });
    }

    destroy() {
        this._cancelHide();
        if (this._pressure) {
            this._destroyBarrier();
            this._pressure.destroy();
            this._pressure = null;
        }
        if (this._edge) {
            this._edge.disconnectObject(this);
            Main.layoutManager.removeChrome(this._edge);
            this._edge.destroy();
            this._edge = null;
        }
        this._box.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        Main.overview.disconnectObject(this);
        for (const [em, id] of this._signals) {
            try {
                em.disconnect(id);
            } catch {}
        }
        this._signals = [];
        Main.ctrlAltTabManager.removeGroup(this._dash);
        this._glass.detach(this._dash._background);
        Main.layoutManager.removeChrome(this._box);
        this._box.destroy();
        this._dash = null;
    }
}
