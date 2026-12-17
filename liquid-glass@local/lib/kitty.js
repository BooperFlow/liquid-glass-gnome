// Liquid Glass for the kitty terminal.  Like the rest of the app glass it has
// two halves:
//
//  * KittyConf: a generated liquid-glass.conf, included at the end of the
//    user's kitty.conf, that makes the terminal's background translucent.
//    Running kitty windows reload it at once.
//
//  * KittyChrome: what kitty cannot do itself.  On GNOME it draws its own
//    window frame: an opaque title bar, square corners and a square shadow,
//    each a subsurface of its own.  Here the title bar's background is turned
//    into the same translucent layer as the terminal, the corners are rounded
//    and the shadow is replaced by the one the glass draws.  The text itself
//    never goes through an effect (that would soften it at fractional
//    scales): the terminal's surface only gets a mask.

import Cogl from 'gi://Cogl';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

import {makeShaderEffectClass} from './compat.js';

const CORNER = 2.6;   // superellipse exponent, the same as the glass

// ---------------------------------------------------------------------------
// Title bar: plain background colour -> translucent, text and buttons stay.
// ---------------------------------------------------------------------------
const TITLE_DECL = `
uniform sampler2D tex;
uniform vec4 u_bar;      /* width, height, corner radius, background opacity */
`;

const TITLE_CODE = `
vec2 uv = cogl_tex_coord_in[0].xy;
vec4 c = texture2D(tex, uv);
/* nothing is ever drawn in the bottom left corner: that is the background
   (the texture may have an empty margin of a pixel or two) */
vec3 k = texture2D(tex, vec2(4.5 / u_bar.x, 1.0 - 4.5 / u_bar.y)).rgb;
/* the least opaque colour that gives c when laid over k */
vec3 d = c.rgb - k;
vec3 room = max(mix(k, vec3(1.0) - k, step(vec3(0.0), d)), vec3(0.004));
vec3 q = abs(d) / room;
float a = clamp(max(q.r, max(q.g, q.b)), 0.0, 1.0);
vec4 fg = vec4(max(c.rgb - (1.0 - a) * k, vec3(0.0)), a);
vec4 col = fg + (1.0 - a) * vec4(k, 1.0) * u_bar.w;
/* rounded top corners */
vec2 px = uv * u_bar.xy;
float r = u_bar.z;
vec2 m = max(vec2(r) - vec2(min(px.x, u_bar.x - px.x), px.y), vec2(0.0));
float l = pow(pow(m.x, ${CORNER}) + pow(m.y, ${CORNER}), 1.0 / ${CORNER});
float cov = r > 0.0 ? clamp(r - l + 0.5, 0.0, 1.0) : 1.0;
cogl_color_out = col * cov * c.a * cogl_color_in.a;
`;

const TitleShader = makeShaderEffectClass(TITLE_DECL, TITLE_CODE, 'LiquidGlassTitleShader');

const TitleEffect = GObject.registerClass(
class LiquidGlassTitleEffect extends TitleShader {
    _init(params) {
        super._init(params);
        this._key = '';
        this.setBar([1, 1, 0, 1]);
    }

    setBar(values) {
        const key = values.map(v => v.toFixed(3)).join(',');
        if (key === this._key)
            return;
        this._key = key;
        this.setUniform('u_bar', values);
        this.queue_repaint();
    }
});

// Alpha mask of a w×h surface with rounded corners of r px, the top ones
// only when `top` (no title bar above).
function cornerMask(w, h, r, top) {
    const data = new Uint8Array(w * h).fill(255);
    const n = Math.min(Math.ceil(r), w >> 1, h >> 1);
    for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
            const l = ((r - x - 0.5) ** CORNER + (r - y - 0.5) ** CORNER) ** (1 / CORNER);
            const v = Math.round(255 * Math.max(0, Math.min(1, r - l + 0.5)));
            if (!(v < 255))
                continue;
            const rows = top ? [y, h - 1 - y] : [h - 1 - y];
            for (const row of rows) {
                data[row * w + x] = v;
                data[row * w + w - 1 - x] = v;
            }
        }
    }
    return maskTexture(w, h, data);
}

function maskTexture(w, h, data) {
    const ctx = global.stage.context.get_backend().get_cogl_context();
    return Cogl.Texture2D.new_from_data(ctx, w, h, Cogl.PixelFormat.A_8, w, data);
}

// A mask cannot be taken off again from JS (null is refused): one that hides
// nothing does the same.
const noMask = () => maskTexture(1, 1, new Uint8Array([255]));

export class KittyChrome {
    constructor(actor) {
        this._actor = actor;
        this._title = null;
        this._effect = null;
        this._hidden = new Set();   // shadow surfaces made invisible
        this._content = null;       // the terminal's MetaShapedTexture
        this._mask = '';
        this._maskable = true;
    }

    // `bar`: height of the title bar; `radius`: 0 when maximized.
    sync(bar, radius, opacity) {
        const content = this._actor.get_texture();
        let main = null;
        for (const c of this._actor.get_children())
            main ??= c.get_children().find(s => s.content && s.content === content) ?? null;
        if (!main)
            return;
        // only the window's own surfaces: the glass is a child of the actor too
        const surfaces = main.get_parent().get_children();

        let title = null;
        for (const s of surfaces) {
            if (s === main)
                continue;
            if (bar > 0 && Math.abs(s.y + bar) < 1 && Math.abs(s.height - bar) < 1 &&
                Math.abs(s.width - main.width) < 2)
                title = s;
            else if (s.y >= main.height || s.x >= main.width || s.y < -bar || s.x < 0)
                this._hide(s);
        }
        this._setTitle(title);
        this._effect?.setBar([title.width, title.height, radius, opacity]);
        this._setMask(content, main, radius, !title);
    }

    // Invisible surfaces still take the pointer: resizing keeps working.
    _hide(surface) {
        if (!this._hidden.has(surface)) {
            this._hidden.add(surface);
            surface.connectObject('destroy', () => this._hidden.delete(surface), this);
        }
        if (surface.opacity !== 0)
            surface.opacity = 0;
    }

    _setTitle(title) {
        if (title === this._title)
            return;
        if (this._title) {
            this._title.disconnectObject(this);
            this._title.remove_effect(this._effect);
        }
        this._title = title;
        this._effect = null;
        if (title) {
            this._effect = new TitleEffect();
            title.add_effect_with_name('lg-kitty-title', this._effect);
            title.connectObject('destroy', () => {
                this._title = null;
                this._effect = null;
            }, this);
        }
    }

    _setMask(content, main, radius, top) {
        const tex = content.get_texture();
        if (!tex || !this._maskable)
            return;
        const w = tex.get_width(), h = tex.get_height();
        const r = radius * w / Math.max(1, main.width);
        const key = r > 0 ? `${w}x${h} ${r.toFixed(2)} ${top}` : '';
        if (key === this._mask && content === this._content)
            return;
        try {
            content.set_mask_texture(key ? cornerMask(w, h, r, top) : noMask());
            main.queue_redraw();
        } catch (e) {
            // square corners then, everything else still works
            this._maskable = false;
            logError(e, 'liquid-glass: kitty corners');
        }
        this._mask = key;
        this._content = content;
    }

    // `gone`: the window is being destroyed, its surfaces with it.
    destroy(gone = false) {
        for (const s of this._hidden) {
            s.disconnectObject(this);
            s.opacity = 255;
        }
        this._hidden.clear();
        this._setTitle(null);
        if (!gone && this._mask) {
            this._content.set_mask_texture(noMask());
            this._actor.queue_redraw();
        }
        this._content = null;
    }
}

// ---------------------------------------------------------------------------
// kitty.conf
// ---------------------------------------------------------------------------
const BEGIN = '# liquid-glass:begin — managed by the Liquid Glass extension, do not edit';
const END = '# liquid-glass:end';
const CONF = 'liquid-glass.conf';
const RELOAD_MS = 400;

const confFile = name => Gio.File.new_for_path(
    GLib.build_filenamev([GLib.get_user_config_dir(), 'kitty', name]));

function read(file) {
    try {
        const [, bytes] = file.load_contents(null);
        return new TextDecoder().decode(bytes);
    } catch (e) {
        if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
            return null;
        throw e;   // unreadable is not the same as missing: never overwrite it
    }
}

// Writes through symlinks, so a kitty.conf kept in a dotfiles repository
// stays one.
function write(file, text) {
    GLib.mkdir_with_parents(file.get_parent().get_path(), 0o755);
    file.replace_contents(new TextEncoder().encode(text), null, false, Gio.FileCreateFlags.NONE, null);
}

// The kitty program, or null when it is not installed.
export function findKitty() {
    const own = GLib.build_filenamev([GLib.get_home_dir(), '.local', 'kitty.app', 'bin', 'kitty']);
    return GLib.find_program_in_path('kitty') ??
        (GLib.file_test(own, GLib.FileTest.IS_EXECUTABLE) ? own : null);
}

export function isKittyProcess(pid) {
    if (!(pid > 0))
        return false;
    try {
        const [, bytes] = GLib.file_get_contents(`/proc/${pid}/comm`);
        return new TextDecoder().decode(bytes).trim() === 'kitty';
    } catch {
        return false;
    }
}

let reloadId = 0;

// SIGUSR1 makes a running kitty read its configuration again.
function reloadSoon() {
    if (reloadId)
        GLib.source_remove(reloadId);
    reloadId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RELOAD_MS, () => {
        reloadId = 0;
        reloadNow();
        return GLib.SOURCE_REMOVE;
    });
}

function reloadNow() {
    const pids = new Set(global.get_window_actors()
        .map(a => a.meta_window?.get_pid() ?? 0).filter(isKittyProcess));
    if (pids.size)
        GLib.spawn_async(null, ['kill', '-USR1', ...[...pids].map(String)], null, GLib.SpawnFlags.SEARCH_PATH, null);
}

export const KittyConf = {
    install(settings) {
        if (!findKitty())
            return;
        const text = `# Generated by the Liquid Glass GNOME Shell extension.  Overwritten on every
# change of its settings and removed when the glass is turned off.
background_opacity ${settings.get_double('kitty-opacity').toFixed(2)}
dynamic_background_opacity yes
`;
        let changed = false;
        const conf = confFile(CONF);
        if (read(conf) !== text) {
            write(conf, text);
            changed = true;
        }
        const main = confFile('kitty.conf');
        const cur = read(main) ?? '';
        if (!cur.includes(BEGIN)) {
            // last, so it wins over the user's own background_opacity
            const gap = cur === '' || cur.endsWith('\n') ? '' : '\n';
            write(main, `${cur}${gap}${BEGIN}\ninclude ${CONF}\n${END}\n`);
            changed = true;
        }
        if (changed)
            reloadSoon();
    },

    uninstall() {
        const main = confFile('kitty.conf');
        const cur = read(main);
        let changed = false;
        if (cur?.includes(BEGIN)) {
            const from = cur.indexOf(BEGIN);
            const end = cur.indexOf(END, from);
            if (end >= 0) {
                const rest = cur.slice(0, from) + cur.slice(end + END.length).replace(/^\n/, '');
                if (rest.trim() === '')
                    main.delete(null);
                else
                    write(main, rest);
                changed = true;
            }
        }
        const conf = confFile(CONF);
        if (conf.query_exists(null)) {
            conf.delete(null);
            changed = true;
        }
        if (reloadId) {
            GLib.source_remove(reloadId);
            reloadId = 0;
        }
        if (changed)
            reloadNow();
    },
};
