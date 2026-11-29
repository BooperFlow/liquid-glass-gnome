// Workspace switch animations.  Switching workspaces (keyboard, touchpad,
// or dragging the desktop / the empty top bar with the mouse) either
//   * "cube":  rotates the workspaces as the faces of a cube, or
//   * "macos": slides them like macOS Spaces — full screens edge to edge
//              with a thin dark seam, the outgoing one dimming, and a long
//              decelerating ease instead of GNOME's quick slide.
//
// With "limit swipe" on, a single swipe or drag can only ever reach the
// neighbouring workspace, however far or fast you drag.
//
// Implementation: GNOME lays the workspaces out side by side inside a
// MonitorGroup and animates its `progress`.  We counter that sliding and
// instead place every workspace ourselves: a cube face rotated by
// (its position - progress) × 90°, or a flat page offset by that many
// screen widths.

import Clutter from 'gi://Clutter';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {WorkspaceAnimationController} from 'resource:///org/gnome/shell/ui/workspaceAnimation.js';

const DRAG_THRESHOLD = 10;      // px before a press becomes a drag
const ZOOM_OUT = 0.32;          // how far the cube backs off mid-turn (× face size)
const SHADE = 0.38;             // darkening of a face turned 90° away
const DRAG_SPEED = 1.6;         // a face turns after ~60% of a screen width
const MAC_GAP = 28;             // dark seam between Spaces, logical px
const MAC_SHADE = 0.22;         // dimming of the Space sliding away

// GNOME animates keyboard switches with 250 ms ease-out-cubic; these
// replace it (gesture endings keep the tracker's velocity-based timing).
const STOCK_DURATION = 250;
const TIMING = {
    cube: {duration: 400, mode: Clutter.AnimationMode.EASE_OUT_CUBIC},
    macos: {duration: 480, mode: Clutter.AnimationMode.EASE_OUT_QUINT},
};

export class CubeModule {
    constructor(glass, settings) {
        this._settings = settings;
        this._style = settings.get_string('workspace-animation') === 'macos' ? 'macos' : 'cube';
        this._inj = new InjectionManager();
        this._drag = null;
        const self = this;

        this._inj.overrideMethod(WorkspaceAnimationController.prototype,
            '_prepareWorkspaceSwitch', orig => function (...args) {
                const had = !!this._switchData;
                orig.apply(this, args);
                if (!had && this._switchData) {
                    try {
                        self._decorate(this._switchData);
                    } catch (e) {
                        logError(e, 'liquid-glass cube');
                    }
                }
            });

        // dragging into a screen corner must not fire the hot corner
        this._inj.overrideMethod(Main.overview, 'shouldToggleByCornerOrButton',
            orig => function (...args) {
                return self._drag ? false : orig.apply(this, args);
            });

        this._tracker = Main.wm._workspaceAnimation._swipeTracker;
        this._origLongSwipes = this._tracker.allowLongSwipes;
        const limit = settings.get_boolean('cube-limit-swipe');
        this._tracker.allowLongSwipes = !limit;
        if (limit) {
            // Bounds around the workspace that is actually active, not around
            // wherever a still-running animation happens to be: chaining
            // quick drags can't sneak past the neighbour either.
            this._tracker._getBounds = function (pos) {
                const pts = this._snapPoints;
                if (!pts.length)
                    return [pos, pos];
                const sd = Main.wm._workspaceAnimation._switchData;
                const ws = global.workspace_manager.get_active_workspace();
                let i = -1;
                if (sd?.baseMonitorGroup) {
                    const cur = sd.baseMonitorGroup.getWorkspaceProgress(ws);
                    i = pts.findIndex(p => Math.abs(p - cur) < 0.001);
                }
                if (i < 0)
                    i = this._findClosestPoint(pos);
                return [pts[Math.max(0, i - 1)], pts[Math.min(pts.length - 1, i + 1)]];
            };
        }

        if (settings.get_boolean('cube-desktop-drag')) {
            const bg = Main.layoutManager._backgroundGroup;
            this._bgReactive = bg.reactive;
            bg.reactive = true;
            bg.connectObject('captured-event',
                (actor, event) => this._onDragEvent(actor, event, false), this);
            this._bg = bg;
        }
        if (settings.get_boolean('cube-panel-drag')) {
            Main.panel.connectObject('captured-event',
                (actor, event) => this._onDragEvent(actor, event, true), this);
            this._panelDrag = true;
        }
    }

    // ---- rendering ----
    // Clutter projects the whole stage around the stage centre, so on a
    // monitor that is off to one side the cube would be seen at an angle.
    // A z-shear moves the vanishing point to this monitor's centre:
    // projecting (x + (c - m)·z/f) around c equals projecting x around m.
    _perspectiveFix(monitor) {
        const persp = global.stage.get_perspective();
        const fovy = persp?.fovy ?? 60;
        const f = (global.stage.height / 2) / Math.tan(fovy * Math.PI / 360);
        const sx = (global.stage.width / 2 - (monitor.x + monitor.width / 2)) / f;
        const sy = (global.stage.height / 2 - (monitor.y + monitor.height / 2)) / f;
        if (Math.abs(sx) < 1e-4 && Math.abs(sy) < 1e-4)
            return null;
        return new Graphene.Matrix().init_from_float([
            1, 0, 0, 0,
            0, 1, 0, 0,
            sx, sy, 1, 0,
            0, 0, 0, 1,
        ]);
    }

    _decorate(switchData) {
        for (const m of switchData.monitors) {
            m.add_style_class_name(this._style === 'cube' ? 'lg-cube' : 'lg-spaces');
            const fix = this._style === 'cube' ? this._perspectiveFix(m._monitor) : null;
            if (fix)
                m.set_child_transform(fix);
            // retime keyboard-driven switches
            const timing = TIMING[this._style];
            const ease = m.ease_property;
            m.ease_property = function (name, value, params) {
                if (name === 'progress' && params?.duration === STOCK_DURATION)
                    params = {...params, ...timing};
                return ease.call(this, name, value, params);
            };
            for (const g of m._workspaceGroups) {
                const shade = new Clutter.BrightnessContrastEffect();
                g.add_effect_with_name('lg-cube-shade', shade);
                g._lgShade = shade;
                g.clip_to_allocation = false;
            }
            m.connectObject('notify::progress', () => this._update(m), this);
            this._update(m);
        }
    }

    _update(m) {
        if (this._style === 'macos') {
            this._updateSpaces(m);
            return;
        }
        const vertical = global.workspace_manager.layout_rows === -1;
        const c = m._container;
        // cancel the sideways slide; progress still lives in c.x / c.y
        c.translation_x = -c.x;
        c.translation_y = -c.y;

        const size = vertical ? m._monitor.height : m._monitor.width;
        const p = m.progress;
        const frac = Math.abs(p - Math.round(p));
        const back = Math.sin(Math.PI * Math.min(frac, 0.5)) * size * ZOOM_OUT;
        const rtl = !vertical && m.get_text_direction() === Clutter.TextDirection.RTL;

        let front = null;
        let best = Infinity;
        for (const g of m._workspaceGroups) {
            const rel = m._getWorkspaceGroupProgress(g) - p;
            const dist = Math.abs(rel);
            g.translation_x = -g.x;
            g.translation_y = -g.y;
            g.visible = dist < 0.999;
            if (!g.visible)
                continue;
            g.set_pivot_point(0.5, 0.5);
            g.pivot_point_z = -size / 2;
            if (vertical)
                g.rotation_angle_x = -rel * 90;
            else
                g.rotation_angle_y = (rtl ? -rel : rel) * 90;
            g.translation_z = -back;
            const dim = -SHADE * Math.min(1, dist);
            g._lgShade?.set_brightness_full(dim, dim, dim);
            g._lgShade && (g._lgShade.enabled = dist > 0.002);
            if (dist < best) {
                best = dist;
                front = g;
            }
        }
        // painter's order: the face nearest the viewer goes last
        if (front)
            c.set_child_above_sibling(front, null);
    }

    _updateSpaces(m) {
        const vertical = global.workspace_manager.layout_rows === -1;
        const c = m._container;
        c.translation_x = -c.x;
        c.translation_y = -c.y;

        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const step = (vertical ? m._monitor.height : m._monitor.width) + MAC_GAP * scale;
        const rtl = !vertical && m.get_text_direction() === Clutter.TextDirection.RTL;
        const p = m.progress;
        for (const g of m._workspaceGroups) {
            const rel = m._getWorkspaceGroupProgress(g) - p;
            const dist = Math.abs(rel);
            g.visible = dist < 1;
            if (!g.visible)
                continue;
            const off = Math.round(rel * step);
            g.translation_x = -g.x + (vertical ? 0 : rtl ? -off : off);
            g.translation_y = -g.y + (vertical ? off : 0);
            const dim = -MAC_SHADE * Math.min(1, dist);
            g._lgShade?.set_brightness_full(dim, dim, dim);
            g._lgShade && (g._lgShade.enabled = dist > 0.002);
        }
    }

    // ---- mouse dragging ----
    _onDragEvent(actor, event, isPanel) {
        const type = event.type();

        if (type === Clutter.EventType.BUTTON_PRESS) {
            if (event.get_button() !== Clutter.BUTTON_PRIMARY || this._drag)
                return Clutter.EVENT_PROPAGATE;
            if (Main.actionMode !== Shell.ActionMode.NORMAL || !this._tracker.enabled)
                return Clutter.EVENT_PROPAGATE;
            // on the top bar only its empty background counts
            if (isPanel && global.stage.get_event_actor(event) !== Main.panel)
                return Clutter.EVENT_PROPAGATE;
            const [x, y] = event.get_coords();
            this._drag = {
                actor, isPanel, x0: x, y0: y, lastX: x, lastY: y,
                started: false,
                grab: global.stage.grab(actor),
            };
            return Clutter.EVENT_STOP;
        }

        const d = this._drag;
        if (!d || d.actor !== actor)
            return Clutter.EVENT_PROPAGATE;

        if (type === Clutter.EventType.MOTION) {
            const [x, y] = event.get_coords();
            const horiz = global.workspace_manager.layout_rows !== -1;
            if (!d.started) {
                const dx = x - d.x0;
                const dy = y - d.y0;
                if (Math.hypot(dx, dy) < DRAG_THRESHOLD)
                    return Clutter.EVENT_STOP;
                const along = horiz ? Math.abs(dx) >= Math.abs(dy) : Math.abs(dy) >= Math.abs(dx);
                if (!along) {
                    // not a cube drag: on the top bar fall back to GNOME's
                    // "drag the maximised window down from the bar"
                    this._endDrag();
                    if (d.isPanel)
                        this._dragWindow(d, event);
                    return Clutter.EVENT_STOP;
                }
                d.started = true;
                this._tracker._beginGesture(null, event.get_time(), d.x0, d.y0);
            }
            const delta = horiz ? x - d.lastX : y - d.lastY;
            d.lastX = x;
            d.lastY = y;
            // Spaces follow the pointer 1:1, the cube turns a bit faster
            const speed = this._style === 'cube' ? DRAG_SPEED : 1;
            this._tracker._updateGesture(null, event.get_time(), -delta * speed, this._tracker.distance);
            return Clutter.EVENT_STOP;
        }

        if (type === Clutter.EventType.BUTTON_RELEASE) {
            this._endDrag();
            if (d.started) {
                const time = event.get_time();
                // the tracker only records motion; without a final sample a
                // drag that stopped before release still looks like a fling
                this._tracker._history.append(time, 0);
                this._tracker._endTouchGesture(null, time, this._tracker.distance);
            }
            return Clutter.EVENT_STOP;
        }

        if (type === Clutter.EventType.KEY_PRESS &&
            event.get_key_symbol() === Clutter.KEY_Escape) {
            this._endDrag();
            if (d.started)
                this._tracker._cancelTouchGesture(null, event.get_time(), this._tracker.distance);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _endDrag() {
        this._drag?.grab?.dismiss();
        this._drag = null;
    }

    _dragWindow(d, event) {
        const win = Main.panel._getDraggableWindowForPosition?.(d.x0);
        if (!win)
            return;
        win.begin_grab_op(Meta.GrabOp.MOVING, event.get_device(),
            event.get_event_sequence(), event.get_time(),
            new Graphene.Point({x: d.x0, y: d.y0}));
    }

    destroy() {
        this._endDrag();
        this._inj.clear();
        delete this._tracker._getBounds;
        this._tracker.allowLongSwipes = this._origLongSwipes;
        if (this._bg) {
            this._bg.disconnectObject(this);
            this._bg.reactive = this._bgReactive;
            this._bg = null;
        }
        if (this._panelDrag)
            Main.panel.disconnectObject(this);
        // a switch that is animating right now finishes as a plain slide
        const sd = Main.wm._workspaceAnimation._switchData;
        for (const m of sd?.monitors ?? []) {
            m.disconnectObject(this);
            delete m.ease_property;
            m.set_child_transform(null);
            m._container.translation_x = m._container.translation_y = 0;
            for (const g of m._workspaceGroups) {
                g.remove_effect_by_name('lg-cube-shade');
                g.rotation_angle_x = g.rotation_angle_y = 0;
                g.translation_x = g.translation_y = g.translation_z = 0;
                g.clip_to_allocation = true;
                g.visible = true;
            }
        }
    }
}
