// Liquid motion: how glass appears and goes away.
//
//  * Menus (top bar, Control Center, Dock and context menus) flow out of
//    the thing that opened them.  The menu starts as exactly the source's
//    shape (the top-bar capsule, the Dock icon, the pointer), grows to its
//    size on a springy curve, stretching along the direction it pours in a
//    little before it widens, and stays melted into the source by a liquid
//    bridge (a smooth union in the glass shader) that thins out and snaps as
//    it settles.  Closing pulls it back in the same way.
//  * OSDs, the app/window switcher, modal dialogs and notification banners
//    appear like a drop of jelly: a short squash-and-stretch spring.
//
// Everything follows the desktop's "Animations" switch (and, from GNOME
// 51, "Reduce motion"); off, the stock animations are used.  All methods
// are restored on disable.

import Clutter from 'gi://Clutter';
import Graphene from 'gi://Graphene';
import St from 'gi://St';

import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as OsdWindow from 'resource:///org/gnome/shell/ui/osdWindow.js';
import * as SwitcherPopup from 'resource:///org/gnome/shell/ui/switcherPopup.js';

import {animationsOn, isMuted, setMuted} from './compat.js';
import {shapeOf} from './glass.js';

const OPEN_MS = 460;
const CLOSE_MS = 230;
const POP_MS = 420;
const BRIDGE = 28;        // widest liquid bridge, px

// Damped spring from 0 to 1 with a soft start and about 9 % overshoot.
function spring(t) {
    if (t <= 0)
        return 0;
    if (t >= 1)
        return 1;
    const a = 7, b = 9;
    return 1 - Math.exp(-a * t) * (Math.cos(b * t) + a / b * Math.sin(b * t));
}

function smooth(e0, e1, x) {
    const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
    return t * t * (3 - 2 * t);
}

// Like the shell's own ease(): honours the debug slow-down factor.
function scaled(ms) {
    return ms * St.Settings.get().slow_down_factor;
}

// Origin of `actor`'s parent in stage coordinates.
function parentOrigin(actor) {
    const p = actor.get_parent();
    if (!p)
        return {x: 0, y: 0};
    const o = p.apply_transform_to_point(new Graphene.Point3D({x: 0, y: 0, z: 0}));
    return {x: o.x, y: o.y};
}

// ---------------------------------------------------------------------------
// A menu's box pointer flowing out of (or back into) its source.
// ---------------------------------------------------------------------------
class Flow {
    constructor(module, bp) {
        this._module = module;
        this._bp = bp;
        this._box = bp.bin?.get_child?.() ?? bp.bin?.child ?? null;
        this._source = bp._sourceActor;
        this._tl = null;
        this._amount = 0;   // how far out the menu is, 0 = inside its source
    }

    get valid() {
        return !!(this._box && this._source?.mapped);
    }

    // Geometry at rest: the box relative to the box pointer, and the
    // source's shape, both in the box pointer's parent's coordinates.
    _measure() {
        const bp = this._bp;
        bp.set_pivot_point(0, 0);
        bp.scale_x = bp.scale_y = 1;
        bp.translation_x = bp.translation_y = 0;
        bp.get_allocation_box();   // lays the stage out if it has to
        const [w, h] = this._box.get_size();
        const o = this._box.apply_relative_transform_to_point(bp,
            new Graphene.Point3D({x: 0, y: 0, z: 0}));
        this._rest = {x: o.x, y: o.y, w: Math.max(1, w), h: Math.max(1, h)};
        this._radius = this._box.get_theme_node().get_border_radius(St.Corner.TOPLEFT);
    }

    _sourceRect() {
        const s = shapeOf(this._source, null);
        const o = parentOrigin(this._bp);
        return {x: s.x - o.x, y: s.y - o.y, w: s.w, h: s.h};
    }

    // Lays the menu out `ex`/`ey` of the way from its source to its place.
    _apply(ex, ey, bridge, content) {
        const bp = this._bp;
        const r = this._rest;
        const S = this._sourceRect();
        // the box pointer positions itself in its allocation, not x/y
        const a = bp.get_allocation_box();
        const E = {x: a.x1 + r.x, y: a.y1 + r.y, w: r.w, h: r.h};
        const lerp = (a, b, e) => a + (b - a) * e;
        const w = Math.max(1, lerp(S.w, E.w, ex));
        const h = Math.max(1, lerp(S.h, E.h, ey));
        const x = lerp(S.x + S.w / 2, E.x + E.w / 2, ex) - w / 2;
        const y = lerp(S.y + S.h / 2, E.y + E.h / 2, ey) - h / 2;
        const sx = w / r.w, sy = h / r.h;
        bp.scale_x = sx;
        bp.scale_y = sy;
        bp.translation_x = x - a.x1 - sx * r.x;
        bp.translation_y = y - a.y1 - sy * r.y;

        this._box._lgFlow = {
            source: this._source,
            bridge,
            mix: Math.min(1, Math.max(0, Math.min(ex, ey))),
            radius: this._radius,
        };
        const op = Math.round(255 * content);
        for (const c of this._box.get_children())
            c.opacity = op;
        this._module.glass?.queueSync();
    }

    _reset() {
        const bp = this._bp;
        bp.scale_x = bp.scale_y = 1;
        bp.translation_x = bp.translation_y = 0;
        if (this._box) {
            delete this._box._lgFlow;
            for (const c of this._box.get_children())
                c.opacity = 255;
        }
        this._module.glass?.queueSync();
    }

    _run(duration, frame, done) {
        this.stop(false);
        const tl = new Clutter.Timeline({actor: this._bp, duration: scaled(duration)});
        tl.connect('new-frame', () => frame(tl.get_progress()));
        tl.connect('completed', () => {
            this._tl = null;
            frame(1);
            done();
        });
        this._tl = tl;
        frame(0);
        tl.start();
    }

    open(onComplete) {
        const bp = this._bp;
        bp.remove_all_transitions();
        bp.opacity = 255;
        setMuted(bp, 'keys', false);
        bp.show();
        this._measure();
        // the shorter, the snappier: a small menu pours out quicker
        const from = this._amount;
        this._run(OPEN_MS, t => {
            const ey = from + (1 - from) * spring(Math.min(1, t * 1.18));
            const ex = from + (1 - from) * spring(Math.max(0, (t - 0.05) / 0.95));
            this._amount = Math.min(ex, ey);
            this._apply(ex, ey,
                BRIDGE * (1 - smooth(0.4, 0.9, t)),
                smooth(0.22, 0.6, t));
        }, () => {
            this._amount = 1;
            this._reset();
            setMuted(bp, 'input', false);
            this._module._flowDone(this);
            onComplete?.();
        });
    }

    close(onComplete) {
        const bp = this._bp;
        setMuted(bp, 'input', true);
        setMuted(bp, 'keys', true);
        bp.remove_all_transitions();
        if (!this._tl)
            this._measure();
        const from = this._amount || 1;
        this._run(CLOSE_MS, t => {
            // it narrows a moment before it is drawn up
            const ex = from * (1 - Math.pow(t, 1.5));
            const ey = from * (1 - Math.pow(t, 2.2));
            this._amount = Math.min(ex, ey);
            this._apply(ex, ey,
                BRIDGE * smooth(0.0, 0.45, t),
                1 - smooth(0.0, 0.35, t));
        }, () => {
            this._amount = 0;
            bp.hide();
            bp.opacity = 0;
            this._reset();
            this._module._flowDone(this);
            onComplete?.();
        });
    }

    // Stops where it is; `reset` puts the menu back to its plain state.
    stop(reset = true) {
        if (this._tl) {
            const tl = this._tl;
            this._tl = null;
            tl.stop();
        }
        if (reset)
            this._reset();
    }
}

// ---------------------------------------------------------------------------
export class MotionModule {
    constructor(glass, settings) {
        this.glass = glass;
        this._inj = new InjectionManager();
        this._flows = new Map();   // BoxPointer -> Flow
        this._pops = new Map();    // actor -> Clutter.Timeline
        const module = this;

        // ---- menus ----
        this._inj.overrideMethod(BoxPointer.BoxPointer.prototype, 'open', orig =>
            function (animate, onComplete) {
                module._flows.get(this)?.stop();
                if (!(animate & BoxPointer.PopupAnimation.SLIDE) || !animationsOn())
                    return orig.call(this, animate, onComplete);
                let flow = module._flows.get(this);
                if (!flow)
                    flow = new Flow(module, this);
                // a menu whose source is not on screen has nothing to flow
                // out of
                if (!flow.valid)
                    return orig.call(this, animate, onComplete);
                module._flows.set(this, flow);
                try {
                    flow.open(onComplete);
                } catch (e) {
                    logError(e, 'liquid-glass: menu flow');
                    flow.stop();
                    module._flows.delete(this);
                    orig.call(this, BoxPointer.PopupAnimation.NONE, onComplete);
                }
                return undefined;
            });

        this._inj.overrideMethod(BoxPointer.BoxPointer.prototype, 'close', orig =>
            function (animate, onComplete) {
                let flow = module._flows.get(this);
                if (!flow && this.visible)
                    flow = new Flow(module, this);
                if (!this.visible || !(animate & BoxPointer.PopupAnimation.SLIDE) ||
                    !animationsOn() || !flow.valid) {
                    if (module._flows.get(this)) {
                        flow.stop();
                        module._flows.delete(this);
                    }
                    return orig.call(this, animate, onComplete);
                }
                module._flows.set(this, flow);
                try {
                    flow.close(onComplete);
                } catch (e) {
                    logError(e, 'liquid-glass: menu flow');
                    flow.stop();
                    module._flows.delete(this);
                    orig.call(this, BoxPointer.PopupAnimation.NONE, onComplete);
                }
                return undefined;
            });

        // ---- drops of jelly ----
        this._inj.overrideMethod(OsdWindow.OsdWindow.prototype, 'show', orig =>
            function (...args) {
                const was = this.visible;
                const ret = orig.apply(this, args);
                if (!was && this.visible)
                    module.pop(this._hbox, {from: [0.62, 0.5]});
                return ret;
            });

        this._inj.overrideMethod(SwitcherPopup.SwitcherPopup.prototype, '_showImmediately', orig =>
            function (...args) {
                const pending = this._initialDelayTimeoutId !== 0;
                const ret = orig.apply(this, args);
                if (pending && this._switcherList)
                    module.pop(this._switcherList, {from: [0.86, 0.7]});
                return ret;
            });

        this._inj.overrideMethod(ModalDialog.ModalDialog.prototype, '_fadeOpen', orig =>
            function (...args) {
                const ret = orig.apply(this, args);
                if (this._shouldFadeIn && this.dialogLayout?._dialog)
                    module.pop(this.dialogLayout._dialog, {from: [0.86, 0.78]});
                return ret;
            });

        // a banner is squeezed out of the top edge, like a drop
        this._inj.overrideMethod(MessageTray.MessageTray.prototype, '_showNotification', orig =>
            function (...args) {
                const ret = orig.apply(this, args);
                if (this._banner)
                    module.pop(this._banner, {from: [0.5, 0.35], pivot: [0.5, 0]});
                return ret;
            });
    }

    _flowDone(flow) {
        for (const [bp, f] of this._flows) {
            if (f === flow)
                this._flows.delete(bp);
        }
    }

    // Springs `actor` from the scale `from` to its own size, the vertical a
    // little ahead of the horizontal, so it wobbles like jelly.
    pop(actor, {from = [0.8, 0.8], pivot = [0.5, 0.5], duration = POP_MS} = {}) {
        if (!actor || !animationsOn())
            return;
        this._pops.get(actor)?.stop();
        const [px, py] = actor.pivot_point ? [actor.pivot_point.x, actor.pivot_point.y] : [0, 0];
        actor.set_pivot_point(pivot[0], pivot[1]);
        const tl = new Clutter.Timeline({actor, duration: scaled(duration)});
        const frame = t => {
            const ey = spring(Math.min(1, t * 1.15));
            const ex = spring(Math.max(0, (t - 0.04) / 0.96));
            actor.scale_x = from[0] + (1 - from[0]) * ex;
            actor.scale_y = from[1] + (1 - from[1]) * ey;
            this.glass?.queueSync();
        };
        const finish = () => {
            if (this._pops.get(actor) !== tl)
                return;
            this._pops.delete(actor);
            actor.scale_x = actor.scale_y = 1;
            actor.set_pivot_point(px, py);
            actor.disconnectObject(this);
        };
        tl.connect('new-frame', () => frame(tl.get_progress()));
        tl.connect('stopped', finish);
        actor.connectObject('destroy', () => {
            this._pops.delete(actor);
            tl.stop();
        }, this);
        this._pops.set(actor, tl);
        frame(0);
        tl.start();
    }

    destroy() {
        this._inj.clear();
        for (const [bp, flow] of this._flows) {
            flow.stop();
            // a menu caught half way: settle it where its state says
            if (isMuted(bp, 'input') && bp.visible) {
                bp.hide();
                bp.opacity = 0;
            }
        }
        this._flows.clear();
        for (const tl of [...this._pops.values()])
            tl.stop();
        this._pops.clear();
        this.glass = null;
    }
}
