// Liquid Glass — core material.
//
// Every glass surface is a GlassBackdrop: a clipped actor placed directly
// below the widget it decorates.  It holds a Clutter.Clone of whatever is
// behind the shell chrome (the window group, or our own overview wallpaper),
// which is first frosted by Shell.BlurEffect and then run through a GLSL
// lens shader that does what Apple's material does: refracts the backdrop
// along a convex rim, splits it slightly into colours, tints it, and draws
// the specular edge highlights and a soft drop shadow — all in one pass.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {makeShaderEffectClass} from './compat.js';

const SHADER_DECLARATIONS = `
uniform sampler2D tex;
uniform vec2 u_size;     /* backdrop size, px                              */
uniform vec4 u_rect;     /* glass shape inside the backdrop: x, y, w, h    */
uniform vec4 u_shape;    /* corner radius, bezel width, refraction, disp.  */
uniform vec4 u_tint;     /* rgb, amount                                    */
uniform vec4 u_tone;     /* saturation, brightness, corner exponent, -     */
uniform vec4 u_light;    /* light dir xy, sheen, rim                       */
uniform vec4 u_shadow;   /* opacity, size, y offset, -                     */
uniform vec4 u_blob;     /* liquid source shape: x, y, w, h                */
uniform vec4 u_flow;     /* source radius, bridge width, on, -             */

/* Rounded box SDF with superellipse corners (Apple's "continuous" corner). */
float lg_sd(vec2 p, vec2 b, float r, float n) {
    vec2 q = abs(p) - b + vec2(r);
    vec2 m = max(q, vec2(0.0));
    float l = pow(pow(m.x, n) + pow(m.y, n), 1.0 / n);
    return min(max(q.x, q.y), 0.0) + l - r;
}

/* The shape a surface flows out of (the top-bar capsule of a menu...), or
   far away when nothing flows. */
float lg_blob(vec2 px) {
    if (u_flow.z < 0.5)
        return 1.0e4;
    vec2 bh = u_blob.zw * 0.5;
    return lg_sd(px - u_blob.xy - bh, bh, min(u_flow.x, min(bh.x, bh.y)), 2.0);
}

/* The glass shape; while flowing it is melted into the source shape by a
   smooth union, which draws the liquid bridge between them. */
float lg_shape(vec2 px, vec2 c, vec2 hb, float r, float n) {
    float d = lg_sd(px - c, hb, r, n);
    float k = u_flow.y;
    if (u_flow.z > 0.5 && k > 0.0) {
        float db = lg_blob(px);
        float h = max(k - abs(d - db), 0.0) / k;
        d = min(d, db) - h * h * k * 0.25;
    }
    return d;
}
`;

const SHADER_CODE = `
vec2 px = cogl_tex_coord_in[0].xy * u_size;
vec2 hb = u_rect.zw * 0.5;
vec2 c = u_rect.xy + hb;
float r = min(u_shape.x, min(hb.x, hb.y));
float n = u_tone.z;
float d = lg_shape(px, c, hb, r, n);
/* the source keeps its own glass: never paint over it */
float mask = smoothstep(0.0, 1.5, lg_blob(px));
float cov = clamp(0.5 - d, 0.0, 1.0) * mask;

vec3 col = vec3(0.0);
if (cov > 0.0) {
    /* outward surface normal of the slab, from the SDF gradient */
    vec2 g = vec2(lg_shape(px + vec2(1.0, 0.0), c, hb, r, n) - lg_shape(px - vec2(1.0, 0.0), c, hb, r, n),
                  lg_shape(px + vec2(0.0, 1.0), c, hb, r, n) - lg_shape(px - vec2(0.0, 1.0), c, hb, r, n));
    vec2 nrm = g / max(length(g), 0.0001);

    /* convex bezel: 0 on the rim, 1 where the glass becomes flat */
    float bezel = max(min(u_shape.y, min(hb.x, hb.y)), 1.0);
    float t = clamp(-d / bezel, 0.0, 1.0);
    float k = 1.0 - t;
    float slope = k * k * (1.0 + 0.6 * k);

    /* refraction: a convex rim bends the view ray inwards, so the rim shows
       (compressed, magnified) backdrop from further inside the shape */
    vec2 off = -nrm * slope * u_shape.z;
    vec2 lim = vec2(0.5) / u_size;
    vec2 uvR = clamp((px + off * (1.0 + u_shape.w)) / u_size, lim, vec2(1.0) - lim);
    vec2 uvG = clamp((px + off) / u_size, lim, vec2(1.0) - lim);
    vec2 uvB = clamp((px + off * (1.0 - u_shape.w)) / u_size, lim, vec2(1.0) - lim);
    col = vec3(texture2D(tex, uvR).r, texture2D(tex, uvG).g, texture2D(tex, uvB).b);

    /* vibrancy: boost colour, then tint for legibility */
    float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = mix(vec3(lum), col, u_tone.x) * u_tone.y;
    col = mix(col, u_tint.rgb, u_tint.a);

    /* lighting: Apple lights the glass along one diagonal, so both the edge
       facing the light and the opposite edge catch a highlight */
    vec2 L = normalize(u_light.xy);
    float facing = dot(nrm, L);
    float spec = pow(abs(facing), 1.6);
    float rim = 1.0 - smoothstep(0.0, 1.35, -d);
    float rim2 = (1.0 - smoothstep(1.0, 3.2, -d)) * (1.0 - rim);
    float sheen = exp(-max(-d, 0.0) / (bezel * 0.5)) * k;
    col += vec3(rim * (0.22 + 0.78 * spec) * u_light.w);
    col += vec3(rim2 * spec * u_light.w * 0.22);
    col += vec3(sheen * spec * u_light.z * 0.35);
    col += vec3(slope * u_light.z * 0.05);
    col = clamp(col, 0.0, 1.0);
}

/* soft, slightly dropped shadow outside the shape */
float ds = lg_shape(px - vec2(0.0, u_shadow.z), c, hb, r, n);
float sh = u_shadow.x * pow(1.0 - clamp(ds / max(u_shadow.y, 1.0), 0.0, 1.0), 2.2) * mask;
float a = cov + sh * (1.0 - cov);
cogl_color_out = vec4(col * cov, a) * cogl_color_in.a;
`;

const UNIFORMS = ['u_size', 'u_rect', 'u_shape', 'u_tint', 'u_tone', 'u_light', 'u_shadow', 'u_blob', 'u_flow'];

const GlassShader = makeShaderEffectClass(SHADER_DECLARATIONS, SHADER_CODE);

export const GlassEffect = GObject.registerClass(
class LiquidGlassEffect extends GlassShader {
    _init(params) {
        super._init(params);
        this._vals = {};
        // Every uniform gets a value of this effect's own.  The GL program
        // is shared by all glass, and a uniform this effect never set keeps
        // whatever another one left there: window glass (which never flows)
        // picked up a menu's liquid-bridge uniforms while it animated and
        // cut see-through holes at the tops of windows.
        for (const u of UNIFORMS)
            this.setUniforms({[u]: u === 'u_size' ? [1, 1] : [0, 0, 0, 0]});
    }

    // Returns true when something actually changed.
    setUniforms(values) {
        let changed = false;
        for (const [name, v] of Object.entries(values)) {
            const key = v.map(x => x.toFixed(3)).join(',');
            if (this._vals[name] === key)
                continue;
            this._vals[name] = key;
            this.setUniform(name, v);
            changed = true;
        }
        if (changed)
            this.queue_repaint();
        return changed;
    }
});

// ---------------------------------------------------------------------------
// Material presets.  Units are logical pixels.  `blur` is the frosting,
// `refract` the maximal rim displacement, `bezel` how far the lens reaches
// into the shape.  Tints are per colour scheme.
// ---------------------------------------------------------------------------
const PRESETS = {
    // capsule behind a hovered/open top-bar item: Apple's "clear" glass
    pill:         {blur: 4,  refract: 7,  bezel: 9,  disp: 0.10, sheen: 0.8, rim: 0.42, shadow: 0.0,  shadowSize: 0,  tint: 0.12, sat: 1.35, inset: [3, 3]},
    dock:         {blur: 10, refract: 16, bezel: 18, disp: 0.12, sheen: 1.0, rim: 0.55, shadow: 0.22, shadowSize: 18, tint: 0.18, sat: 1.45},
    menu:         {blur: 26, refract: 12, bezel: 14, disp: 0.08, sheen: 0.8, rim: 0.42, shadow: 0.32, shadowSize: 22, tint: 0.46, sat: 1.6},
    control:      {blur: 30, refract: 16, bezel: 22, disp: 0.08, sheen: 0.9, rim: 0.45, shadow: 0.32, shadowSize: 24, tint: 0.40, sat: 1.6},
    // drop-down panel inside the Control Center, floating over its grid
    submenu:      {blur: 28, refract: 12, bezel: 16, disp: 0.08, sheen: 0.9, rim: 0.48, shadow: 0.30, shadowSize: 18, tint: 0.44, sat: 1.6},
    notification: {blur: 24, refract: 12, bezel: 16, disp: 0.08, sheen: 0.9, rim: 0.45, shadow: 0.30, shadowSize: 20, tint: 0.40, sat: 1.6},
    osd:          {blur: 20, refract: 14, bezel: 18, disp: 0.10, sheen: 1.0, rim: 0.50, shadow: 0.25, shadowSize: 20, tint: 0.30, sat: 1.5},
    switcher:     {blur: 26, refract: 16, bezel: 20, disp: 0.10, sheen: 1.0, rim: 0.50, shadow: 0.30, shadowSize: 26, tint: 0.36, sat: 1.6},
    dialog:       {blur: 30, refract: 16, bezel: 22, disp: 0.08, sheen: 0.9, rim: 0.45, shadow: 0.36, shadowSize: 30, tint: 0.48, sat: 1.6},
    search:       {blur: 10, refract: 10, bezel: 12, disp: 0.10, sheen: 0.9, rim: 0.50, shadow: 0.0,  shadowSize: 0,  tint: 0.14, sat: 1.4},
    folder:       {blur: 30, refract: 20, bezel: 28, disp: 0.08, sheen: 0.9, rim: 0.45, shadow: 0.30, shadowSize: 30, tint: 0.30, sat: 1.5},
};

const TINT = {
    dark:  [0.10, 0.10, 0.11],
    light: [0.97, 0.97, 0.98],
};

const PAD = 40;           // room around the shape for shadow + rim sampling
const FADE_MS = 160;

// A backdrop's size is rounded up to this grid and shrinks only once it has
// been too big for a while.  The blur and the lens each keep offscreen
// buffers of the backdrop's size and allocate new ones whenever it changes;
// a menu pouring out would otherwise do that on every frame, which is what
// made the first animation after a long idle stutter (the GPU driver has
// dropped its buffer cache and clocked down by then).
const SIZE_GRID = 64;
const SHRINK_AFTER_US = 700 * 1000;

// Longest step, in ms, an animation takes in one frame.  A frame that took
// longer (the GPU waking up, buffers being allocated) only advances it this
// much, so the motion pauses for an instant instead of skipping ahead.
const MAX_STEP_MS = 34;

// Calls onFrame(t) with t going 0..1 over `duration` ms (scaled by the
// debug slow-down factor) on `actor`'s frame clock, then onEnd(true); a
// stop() before that calls onEnd(false).
export function animate(actor, duration, onFrame, onEnd) {
    const slow = St.Settings.get().slow_down_factor;
    const total = Math.max(1, duration * slow);
    const maxStep = MAX_STEP_MS * slow;
    const tl = new Clutter.Timeline({actor, duration: 1000, repeat_count: -1});
    let elapsed = 0;
    let ended = false;
    const end = completed => {
        if (ended)
            return;
        ended = true;
        tl.stop();
        onEnd?.(completed);
    };
    tl.connect('new-frame', () => {
        elapsed += Math.min(tl.get_delta(), maxStep);
        const t = Math.min(1, elapsed / total);
        onFrame(t);
        if (t >= 1)
            end(true);
    });
    tl.start();
    return {stop: () => end(false)};
}

function gridUp(v) {
    return Math.ceil(v / SIZE_GRID) * SIZE_GRID;
}

// Containers whose own size never depends on their children, so a
// free-floating backdrop can live in them without disturbing layout.
function isHost(actor) {
    const lm = Main.layoutManager;
    return actor === lm.uiGroup || actor === lm.overviewGroup ||
        actor === lm.modalDialogGroup || actor === global.stage ||
        actor === global.top_window_group || actor?._lgHost === true;
}

// Returns [anchor, host]: the backdrop goes into `host`, right below
// `anchor` (the child of host that contains the target).
function findHost(target) {
    let anchor = target;
    let host = target.get_parent();
    while (host && !isHost(host)) {
        anchor = host;
        host = host.get_parent();
    }
    return host ? [anchor, host] : [null, null];
}

// The glass shape of `actor` in `host` coordinates (the stage when null):
// the shape of its own glass when it has some, else its box as a capsule.
export function shapeOf(actor, host) {
    const b = actor._lgBackdrop;
    const inset = b ? b._opts.inset ?? b._p?.inset ?? [0, 0] : [0, 0];
    const [w, h] = actor.get_size();
    const p1 = actor.apply_relative_transform_to_point(host,
        new Graphene.Point3D({x: inset[0], y: inset[1], z: 0}));
    const p2 = actor.apply_relative_transform_to_point(host,
        new Graphene.Point3D({x: w - inset[0], y: h - inset[1], z: 0}));
    const sw = Math.max(1, p2.x - p1.x);
    const sh = Math.max(1, p2.y - p1.y);
    let r = b?._opts.radius;
    if (typeof r === 'function')
        r = r(sw, sh);
    else if (r === undefined)
        r = Math.min(sw, sh) / 2;
    return {x: p1.x, y: p1.y, w: sw, h: sh, r: Math.min(r, Math.min(sw, sh) / 2)};
}

export const GlassBackdrop = GObject.registerClass(
class LiquidGlassBackdrop extends Clutter.Actor {
    _init(manager, target, preset, opts = {}) {
        super._init({
            name: 'lg-backdrop',
            reactive: false,
            clip_to_allocation: true,
            visible: false,
        });
        this._manager = manager;
        this._target = target;
        this._presetName = preset;
        this._opts = opts;
        this._presence = opts.visibleWhen ? 0 : 1;
        this._wanted = !opts.visibleWhen;
        this._fade = null;

        this._clone = new Clutter.Clone({source: manager.source});
        this.add_child(this._clone);

        // order matters: the first effect is the outermost one, so the lens
        // samples the already-frosted backdrop
        this._glass = new GlassEffect();
        this.add_effect_with_name('lg-glass', this._glass);
        this._blur = new Shell.BlurEffect({mode: Shell.BlurMode.ACTOR, radius: 8, brightness: 1.0});
        this.add_effect_with_name('lg-blur', this._blur);

        target.add_style_class_name('lg-glass');
        target.connectObject(
            'destroy', () => this.destroy(),
            'notify::allocation', () => manager.queueSync(),
            'notify::mapped', () => manager.queueSync(),
            this);

        this.connect('destroy', () => this._onDestroy());
        this._reparent();
        this.applyStyle();
    }

    get target() {
        return this._target;
    }

    setSource(source) {
        if (this._clone.source !== source)
            this._clone.source = source;
    }

    applyStyle() {
        const m = this._manager;
        const p = PRESETS[this._presetName] ?? PRESETS.menu;
        const s = m.strength;
        const dark = m.dark;
        const radius = Math.max(0, (p.blur * s.blur) | 0);
        if (radius !== this._blur.radius)
            this._blur.radius = radius;
        this._blur.enabled = radius > 0;
        const tint = TINT[dark ? 'dark' : 'light'];
        this._p = p;
        this._static = {
            u_tint: [...tint, Math.min(1, p.tint * s.tint * (dark ? 1 : 1.1))],
            u_light: [-0.6, -0.8, p.sheen * s.highlight, p.rim * s.highlight * (dark ? 1 : 0.85)],
            u_shadow: [p.shadow * s.shadow, p.shadowSize, p.shadowSize * 0.3, 0],
        };
        this._lastKey = null;
        this._glass.setUniforms(this._static);
    }

    _reparent() {
        const [anchor, host] = findHost(this._target);
        if (!host) {
            if (this.get_parent())
                this.get_parent().remove_child(this);
            this._anchor = this._host = null;
            return;
        }
        if (this.get_parent() !== host) {
            this.get_parent()?.remove_child(this);
            host.insert_child_below(this, anchor);
        } else if (!this._isBelow(anchor)) {
            host.set_child_below_sibling(this, anchor);
        }
        this._anchor = anchor;
        this._host = host;
    }

    // Several backdrops can share an anchor (every top-bar pill sits under
    // the panel box).  Any place in the run of backdrops directly below the
    // anchor is fine; insisting on the slot right below it makes them swap
    // places every frame, which relayouts the uiGroup and redraws the whole
    // stage forever.
    _isBelow(anchor) {
        for (let s = anchor.get_previous_sibling(); s instanceof GlassBackdrop;
            s = s.get_previous_sibling()) {
            if (s === this)
                return true;
        }
        return false;
    }

    _setWanted(wanted) {
        if (wanted === this._wanted)
            return;
        this._wanted = wanted;
        this._fade?.stop();
        const from = this._presence;
        const to = wanted ? 1 : 0;
        // the timeline needs a mapped actor to tick; when fading in we are
        // still hidden, so jump-start visibility
        if (wanted)
            this.show();
        this._fade = animate(this, FADE_MS, t => {
            this._presence = from + (to - from) * t;
            this._manager.queueSync();
        }, completed => {
            if (!completed)
                return;
            this._presence = to;
            this._fade = null;
            this._manager.queueSync();
        });
    }

    _hide() {
        this._shrinkAt = 0;
        if (this.visible && !this._fade)
            this.hide();
    }

    // Size for a shape that needs `w` x `h`: see SIZE_GRID.
    _sizeFor(w, h) {
        // our own record: before the first set_size() the actor reports
        // the fixed layout's extent of the clone, not a size of ours
        let [aw, ah] = this._size ?? [0, 0];
        if (w > aw || h > ah) {
            this._shrinkAt = 0;
            return [Math.max(aw, gridUp(w)), Math.max(ah, gridUp(h))];
        }
        const [gw, gh] = [gridUp(w), gridUp(h)];
        if (gw >= aw && gh >= ah) {
            this._shrinkAt = 0;
            return [aw, ah];
        }
        const now = GLib.get_monotonic_time();
        if (!this._shrinkAt) {
            this._shrinkAt = now + SHRINK_AFTER_US;
        } else if (now >= this._shrinkAt) {
            this._shrinkAt = 0;
            [aw, ah] = [gw, gh];
        }
        return [aw, ah];
    }

    sync() {
        const t = this._target;
        if (this._opts.visibleWhen)
            this._setWanted(!!this._opts.visibleWhen());

        // We run before the frame's layout pass.  If the target has a
        // relayout pending (a menu item was clicked, a submenu is
        // expanding...), its allocation is stale and has_allocation() is
        // false; get_allocation_box() lays the stage out now, so we follow
        // the target in the same frame instead of hiding for a frame or
        // trailing one behind.
        if (t.is_mapped())
            t.get_allocation_box();

        if (!t.is_mapped() || !t.has_allocation()) {
            this._hide();
            return;
        }

        const [anchor, host] = findHost(t);
        if (host !== this._host || anchor !== this._anchor ||
            !this._isBelow(anchor))
            this._reparent();
        if (!this._host)
            return;

        // effective opacity of the target relative to our host
        let op = 1;
        for (let a = t; a && a !== this._host; a = a.get_parent())
            op *= a.opacity / 255;
        op *= this._presence;
        if (op <= 0.003) {
            this._hide();
            return;
        }

        const [w, h] = t.get_size();
        const inset = this._opts.inset ?? this._p.inset ?? [0, 0];
        const p1 = t.apply_relative_transform_to_point(this._host,
            new Graphene.Point3D({x: inset[0], y: inset[1], z: 0}));
        const p2 = t.apply_relative_transform_to_point(this._host,
            new Graphene.Point3D({x: w - inset[0], y: h - inset[1], z: 0}));
        const sw = Math.max(1, p2.x - p1.x);
        const sh = Math.max(1, p2.y - p1.y);
        const scale = w > 0 ? sw / Math.max(1, w - 2 * inset[0]) : 1;

        let radius = this._opts.radius;
        if (radius === undefined) {
            const node = t.get_theme_node();
            radius = node.get_border_radius(St.Corner.TOPLEFT) * scale;
        } else if (typeof radius === 'function') {
            radius = radius(sw, sh);
        }
        // flowing out of a source (motion.js): the shape melts into the
        // source's, and the corners go from the source's to its own
        const flow = t._lgFlow;
        const blob = flow?.source?.mapped ? shapeOf(flow.source, this._host) : null;
        if (blob && flow.radius !== undefined)
            radius = blob.r + (flow.radius - blob.r) * flow.mix;

        radius = Math.min(radius, Math.min(sw, sh) / 2);
        const capsule = radius >= Math.min(sw, sh) / 2 - 0.5;

        let x0 = p1.x, y0 = p1.y, x1 = p1.x + sw, y1 = p1.y + sh;
        if (blob) {
            x0 = Math.min(x0, blob.x);
            y0 = Math.min(y0, blob.y);
            x1 = Math.max(x1, blob.x + blob.w);
            y1 = Math.max(y1, blob.y + blob.h);
        }
        const bx = Math.floor(x0) - PAD;
        const by = Math.floor(y0) - PAD;
        // the shape is placed by the uniforms, so the backdrop may be larger
        const [bw, bh] = this._sizeFor(Math.ceil(x1 - bx) + PAD + 1,
            Math.ceil(y1 - by) + PAD + 1);

        if (this.x !== bx || this.y !== by)
            this.set_position(bx, by);
        if (this._size?.[0] !== bw || this._size?.[1] !== bh) {
            this._size = [bw, bh];
            this.set_size(bw, bh);
        }

        // align the clone so it shows exactly what lies behind us on stage
        const origin = this._host.apply_transform_to_point(
            new Graphene.Point3D({x: bx, y: by, z: 0}));
        const cx = -Math.round(origin.x);
        const cy = -Math.round(origin.y);
        if (this._clone.x !== cx || this._clone.y !== cy)
            this._clone.set_position(cx, cy);
        // a Clone scales its source into its own allocation; the window
        // group reports no preferred size, so pin it to the source's size
        const src = this._clone.source;
        let [srcW, srcH] = src ? src.get_size() : [0, 0];
        if (srcW < 1 || srcH < 1)
            [srcW, srcH] = [global.stage.width, global.stage.height];
        if (this._clone.width !== srcW || this._clone.height !== srcH)
            this._clone.set_size(srcW, srcH);

        const s = this._manager.strength;
        const p = this._p;
        this._glass.setUniforms({
            u_size: [bw, bh],
            u_rect: [p1.x - bx, p1.y - by, sw, sh],
            u_shape: [radius, p.bezel, p.refract * s.refraction, p.disp * s.dispersion],
            u_tone: [1 + (p.sat - 1) * s.vibrancy, this._manager.dark ? 0.86 : 1.04, capsule ? 2.0 : 2.6, 0],
            u_blob: blob ? [blob.x - bx, blob.y - by, blob.w, blob.h] : [0, 0, 0, 0],
            u_flow: blob ? [blob.r, flow.bridge, 1, 0] : [0, 0, 0, 0],
        });

        const opacity = Math.round(op * 255);
        if (this.opacity !== opacity)
            this.opacity = opacity;
        if (!this.visible)
            this.show();
    }

    _onDestroy() {
        this._fade?.stop();
        this._fade = null;
        if (this._target) {
            this._target.disconnectObject(this);
            this._target.remove_style_class_name('lg-glass');
            if (this._target._lgBackdrop === this)
                delete this._target._lgBackdrop;
        }
        this._manager._forget(this);
        this._target = null;
    }
});

// ---------------------------------------------------------------------------
// Overview wallpaper: macOS shows the (dimmed, softened) desktop picture
// behind Mission Control / Launchpad.  It is also what overview glass
// refracts.
// ---------------------------------------------------------------------------
class OverviewWallpaper {
    constructor() {
        this.actor = new St.Widget({name: 'lg-overview-wallpaper', reactive: false});
        this._group = new Meta.BackgroundGroup();
        this.actor.add_child(this._group);
        this._blur = new Shell.BlurEffect({mode: Shell.BlurMode.ACTOR, radius: 36, brightness: 0.72});
        this.actor.add_effect(this._blur);
        this._bgManagers = [];
        const og = Main.layoutManager.overviewGroup;
        og.insert_child_at_index(this.actor, 0);
        this._build();
        Main.layoutManager.connectObject('monitors-changed', () => this._build(), this);
    }

    async _build() {
        const Background = await import('resource:///org/gnome/shell/ui/background.js');
        if (!this._group)
            return;
        this._bgManagers.forEach(m => m.destroy());
        this._bgManagers = [];
        this._group.destroy_all_children();
        for (let i = 0; i < Main.layoutManager.monitors.length; i++) {
            this._bgManagers.push(new Background.BackgroundManager({
                container: this._group,
                monitorIndex: i,
                vignette: false,
            }));
        }
    }

    destroy() {
        Main.layoutManager.disconnectObject(this);
        this._bgManagers.forEach(m => m.destroy());
        this._bgManagers = [];
        this.actor.destroy();
        this._group = null;
    }
}

// ---------------------------------------------------------------------------
export class GlassManager {
    constructor(settings) {
        this._settings = settings;
        this._backdrops = new Set();
        this._iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._readStrength();
        this.dark = this._isDark();

        this._wallpaper = settings.get_boolean('overview-wallpaper')
            ? new OverviewWallpaper() : null;
        this._inOverview = Main.overview.visible;

        // The window group is allocated 0x0 by design, and a Clone scales
        // its source into its own box, so give it the stage's size for the
        // lifetime of the extension (removed again in destroy()).
        this._wgSize = new Clutter.BindConstraint({
            source: global.stage,
            coordinate: Clutter.BindCoordinate.SIZE,
        });
        global.window_group.add_constraint_with_name('lg-size', this._wgSize);

        const ui = Main.layoutManager.uiGroup;
        ui.add_style_class_name('lg-on');
        this._syncSchemeClass();

        this._iface.connectObject('changed::color-scheme', () => {
            this.dark = this._isDark();
            this._syncSchemeClass();
            this._backdrops.forEach(b => b.applyStyle());
            this.queueSync();
        }, this);

        Main.overview.connectObject(
            'showing', () => this._setOverview(true),
            'hidden', () => this._setOverview(false),
            this);

        this._stageId = global.stage.connect('before-update', () => this._syncAll());
        this._laterId = 0;
    }

    _readStrength() {
        const g = k => this._settings.get_double(k);
        this.strength = {
            blur: g('blur-strength'),
            refraction: g('refraction-strength'),
            dispersion: g('dispersion-strength'),
            tint: g('tint-strength'),
            highlight: g('highlight-strength'),
            shadow: g('shadow-strength'),
            vibrancy: g('vibrancy-strength'),
        };
    }

    _isDark() {
        return this._iface.get_string('color-scheme') !== 'prefer-light';
    }

    _syncSchemeClass() {
        const ui = Main.layoutManager.uiGroup;
        if (this.dark) {
            ui.add_style_class_name('lg-dark');
            ui.remove_style_class_name('lg-light');
        } else {
            ui.add_style_class_name('lg-light');
            ui.remove_style_class_name('lg-dark');
        }
    }

    get source() {
        if (this._inOverview && this._wallpaper)
            return this._wallpaper.actor;
        return global.window_group;
    }

    _setOverview(inOverview) {
        this._inOverview = inOverview;
        const src = this.source;
        this._backdrops.forEach(b => b.setSource(src));
    }

    attach(target, preset, opts = {}) {
        if (!target || target._lgBackdrop)
            return target?._lgBackdrop ?? null;
        const b = new GlassBackdrop(this, target, preset, opts);
        target._lgBackdrop = b;
        this._backdrops.add(b);
        this.queueSync();
        return b;
    }

    detach(target) {
        target?._lgBackdrop?.destroy();
    }

    _forget(b) {
        this._backdrops.delete(b);
    }

    queueSync() {
        if (this._laterId)
            return;
        const laters = global.compositor.get_laters();
        this._laterId = laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._laterId = 0;
            this._syncAll();
            return GLib.SOURCE_REMOVE;
        });
    }

    _syncAll() {
        for (const b of this._backdrops) {
            try {
                b.sync();
            } catch (e) {
                logError(e, 'liquid-glass: sync');
            }
        }
    }

    destroy() {
        if (this._laterId) {
            global.compositor.get_laters().remove(this._laterId);
            this._laterId = 0;
        }
        global.stage.disconnect(this._stageId);
        Main.overview.disconnectObject(this);
        this._iface.disconnectObject(this);
        [...this._backdrops].forEach(b => b.destroy());
        this._backdrops.clear();
        this._wallpaper?.destroy();
        this._wallpaper = null;
        global.window_group.remove_constraint(this._wgSize);
        this._wgSize = null;
        const ui = Main.layoutManager.uiGroup;
        ui.remove_style_class_name('lg-on');
        ui.remove_style_class_name('lg-dark');
        ui.remove_style_class_name('lg-light');
    }
}
