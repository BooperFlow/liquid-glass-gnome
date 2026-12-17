// Differences between the GNOME Shell releases this extension supports
// (48, 49, 50, 51), kept in one place.  Every helper picks the API by
// feature detection, never by version number, so a point release that
// back-ports a change keeps working.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

// ---- windows ---------------------------------------------------------------

// Mutter 49 replaced get_maximized() (flags) with get_maximize_flags(), and
// maximize()/unmaximize() lost their flags argument.

// MetaMaximizeFlags of `win`: 0 when it is not maximized in any direction
// (a side-tiled window is maximized vertically only).
export function maximizeFlags(win) {
    if (typeof win.get_maximize_flags === 'function')
        return win.get_maximize_flags();
    return win.get_maximized();
}

export function maximize(win) {
    if (typeof win.set_maximize_flags === 'function')
        win.maximize();
    else
        win.maximize(Meta.MaximizeFlags.BOTH);
}

// Unmaximizes in every direction (also undoes GNOME's side tiling).
export function unmaximize(win) {
    if (typeof win.set_unmaximize_flags === 'function')
        win.unmaximize();
    else
        win.unmaximize(Meta.MaximizeFlags.BOTH);
}

// Starts a pointer move of `win` from the press `event`.  Mutter 49 takes
// the event's sprite instead of its device and sequence.
export function beginMoveGrab(win, event, point) {
    const backend = global.stage.get_context?.().get_backend?.();
    if (backend?.get_sprite) {
        const sprite = backend.get_sprite(global.stage, event);
        return win.begin_grab_op(Meta.GrabOp.MOVING, sprite, event.get_time(), point);
    }
    return win.begin_grab_op(Meta.GrabOp.MOVING, event.get_device(),
        event.get_event_sequence(), event.get_time(), point);
}

// ---- animations ------------------------------------------------------------

// The desktop's "Animations" switch, and from GNOME 51 also "Reduce motion".
export function animationsOn() {
    const s = St.Settings.get();
    if (!s.enable_animations)
        return false;
    const reduce = St.ReducedMotion?.REDUCE;
    return reduce === undefined || s.reducedMotion !== reduce;
}

// BoxPointer input muting: booleans up to GNOME 50, Clutter actions with an
// `enabled` property from GNOME 51.
export function setMuted(bp, which, muted) {
    const key = which === 'keys' ? '_muteKeys' : '_muteInput';
    const cur = bp[key];
    if (cur instanceof GObject.Object && 'enabled' in cur)
        cur.enabled = muted;
    else
        bp[key] = muted;
}

export function isMuted(bp, which) {
    const cur = bp[which === 'keys' ? '_muteKeys' : '_muteInput'];
    if (cur instanceof GObject.Object && 'enabled' in cur)
        return cur.enabled;
    return !!cur;
}

// ---- workspaces ------------------------------------------------------------

// GNOME 50 counts workspace-update blocks in the window manager; calling
// the tracker directly would bypass that count.
export function blockWorkspaceUpdates(wm) {
    if (typeof wm.blockWorkspaceUpdates === 'function')
        wm.blockWorkspaceUpdates();
    else
        wm._workspaceTracker?.blockUpdates();
}

export function unblockWorkspaceUpdates(wm) {
    if (typeof wm.unblockWorkspaceUpdates === 'function')
        wm.unblockWorkspaceUpdates();
    else
        wm._workspaceTracker?.unblockUpdates();
}

// Driving the workspace SwipeTracker from our own mouse drag.  GNOME 49
// rewrote its gesture plumbing: the 48 touch callbacks are gone, the
// touchpad path takes their place (same history and velocity logic).
export class TrackerDrive {
    constructor(tracker) {
        this._t = tracker;
        this._new = typeof tracker._beginTouchpadGesture === 'function';
    }

    begin(time, x, y) {
        if (this._new)
            this._t._beginTouchpadGesture(null, time, x, y);
        else
            this._t._beginGesture(null, time, x, y);
    }

    update(time, delta) {
        const t = this._t;
        if (this._new)
            t._updateTouchpadGesture(null, time, delta, t.distance);
        else
            t._updateGesture(null, time, delta, t.distance);
    }

    end(time) {
        const t = this._t;
        // the tracker only records motion; without a final sample a drag
        // that stopped before release still looks like a fling
        t._history.append(time, 0);
        if (this._new) {
            t._history.trim(time);
            t._endGesture(t._history.calculateVelocity(), t.distance, false);
        } else {
            t._endTouchGesture(null, time, t.distance);
        }
    }

    cancel(time) {
        const t = this._t;
        if (this._new) {
            if (typeof t._cancelPanGesture === 'function') {
                t._cancelPanGesture();
            } else {
                t._cancelled = true;
                t._endGesture(0, t.distance, false);
            }
        } else {
            t._cancelTouchGesture(null, time, t.distance);
        }
    }
}

// ---- shader effects --------------------------------------------------------

// A fragment shader effect with float uniforms.  Up to GNOME 50 this is a
// Shell.GLSLEffect; GNOME 51 removed that class, and Clutter.ShaderEffect
// (which gained snippets and set_uniform_float there) takes its place.
// `decl`/`code` replace the whole fragment stage and sample `tex`.  `name` is
// the GObject type name: each shader needs a class of its own.
export function makeShaderEffectClass(decl, code, name = 'LiquidGlassShader') {
    if (Shell.GLSLEffect) {
        return GObject.registerClass({GTypeName: name},
            class LiquidGlassGLSLShader extends Shell.GLSLEffect {
                _init(params) {
                    super._init(params);
                    this._loc = {};
                }

                vfunc_build_pipeline() {
                    this.add_glsl_snippet(Cogl.SnippetHook.FRAGMENT, decl, code, true);
                }

                setUniform(uniform, values) {
                    let loc = this._loc[uniform];
                    if (loc === undefined)
                        loc = this._loc[uniform] = this.get_uniform_location(uniform);
                    this.set_uniform_float(loc, values.length, values);
                }
            });
    }

    return GObject.registerClass({GTypeName: name},
        class LiquidGlassClutterShader extends Clutter.ShaderEffect {
            vfunc_get_static_snippet() {
                const snippet = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, decl, null);
                snippet.set_replace(code);
                return snippet;
            }

            setUniform(uniform, values) {
                this.set_uniform_float(uniform, values.length, values);
            }
        });
}

// ---- misc ------------------------------------------------------------------

// From GNOME 50 panel buttons toggle their menu with a Clutter.ClickGesture
// that sees the press before the button's own event handler.  Buttons that
// handle clicks themselves switch it off.
export function disableButtonClickGesture(button) {
    button._clickGesture?.set_enabled?.(false);
}
