// Liquid Glass for app windows: Files (Nautilus), and every other GTK 4
// (libadwaita) app, either as a whole window of glass like Files or with
// just its header bar of glass.
//
// Two halves that only look right together:
//
//  * Shell side (this module): every Files window, and every menu, popover
//    and tooltip it opens (those are separate popup surfaces on Wayland),
//    gets a glass backdrop as the bottom-most child of its MetaWindowActor, so it follows the window
//    through moves, open/close/minimise animations, workspace switches and
//    overview previews for free.  The backdrop holds clones of what lies
//    below the window (the wallpaper and the window actors stacked under
//    it), frosted by Shell.BlurEffect and run through the same lens shader
//    as the rest of the shell glass.  Cloning the windows below one by one,
//    instead of the whole window group, keeps the window out of its own
//    backdrop.
//
//  * App side (FilesCss below): a GTK 4 stylesheet, scoped to
//    `window.nautilus-window`, that makes the window's backgrounds and its
//    popovers translucent so the backdrop shows through.  GTK reads user CSS only at
//    startup, so a change needs Files to be restarted.
//
//  * Other apps (setting `apps-glass`): 'window' treats them like Files,
//    scoped to `window.background.csd` (any libadwaita window); 'header'
//    gives them glass only as a strip along the top edge (HEADER px,
//    libadwaita's header bar height), and the stylesheet makes just that
//    strip of the window translucent.
//
//  * The kitty terminal (setting `kitty-glass`) is a whole window of glass
//    too; its side of it is in kitty.js.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {maximizeFlags} from './compat.js';
import {GlassEffect} from './glass.js';
import {KittyChrome, isKittyProcess} from './kitty.js';

const APP_IDS = ['org.gnome.Nautilus'];
const WINDOW_RADIUS = 15;  // libadwaita's --window-radius

// Material of a window-sized pane: heavy frosting, a gentle lens along the
// rim, no shadow (GTK already draws the window's own).
const MATERIAL = {blur: 34, refract: 14, bezel: 22, disp: 0.06, sheen: 0.7, rim: 0.40, tint: 0.10, sat: 1.7};
// Material of menus, popovers and tooltips: the shell's menu glass, a bit
// clearer because GTK adds a translucent layer of its own on top.
const POPUP_MATERIAL = {blur: 26, refract: 12, bezel: 14, disp: 0.08, sheen: 0.8, rim: 0.45, tint: 0.30, sat: 1.6};
// Material of a header bar strip: like the Files window.
const HEADER_MATERIAL = MATERIAL;
// libadwaita's header bar (min-height 47px); the stylesheet below makes
// exactly this much of a window translucent.
export const HEADER = 47;
const TINT = {dark: [0.10, 0.10, 0.11], light: [0.97, 0.97, 0.98]};

// libadwaita's `popover > contents` radius; the stylesheet below gives
// tooltips the same one (the shader clamps it to a capsule when short).
const POPUP_RADIUS = 15;
// GTK's popover tail (TAIL_HEIGHT in gtkpopover.c): the popup surface
// includes it, the glass must not.
const ARROW = 12;

const POPUP_TYPES = [
    Meta.WindowType.DROPDOWN_MENU, Meta.WindowType.POPUP_MENU,
    Meta.WindowType.MENU, Meta.WindowType.COMBO, Meta.WindowType.TOOLTIP,
];

function isFiles(win) {
    if (!win || win.get_window_type() !== Meta.WindowType.NORMAL)
        return false;
    const id = win.get_gtk_application_id() ?? win.get_wm_class();
    return APP_IDS.includes(id) || APP_IDS.includes(win.get_wm_class());
}

// A popup (menu, popover, tooltip) opened by a window `isOwner` accepts,
// possibly from another popup: its transient chain ends at that window.
function isPopupOf(win, isOwner) {
    if (!win || !POPUP_TYPES.includes(win.get_window_type()))
        return false;
    let parent = win.get_transient_for();
    for (let i = 0; parent && i < 8; i++) {
        if (isOwner(parent))
            return true;
        if (!POPUP_TYPES.includes(parent.get_window_type()))
            return false;
        parent = parent.get_transient_for();
    }
    return false;
}

// GTK 3's Adwaita: windows have 8 px top corners and title bars
// (headerbar, min-height 46px + 1px border) of the same height as
// libadwaita's.
const GTK3_RADIUS = 8;
// A GTK 3 title bar is mostly coloured by the shell's glass under it, so
// `apps-opacity` takes effect at once, without restarting the app (GTK reads
// its stylesheet only at startup).  The stylesheet adds just a thin layer of
// the theme's colour (GTK3_LAYER, constant); the glass is tinted with about
// the same colour (Adwaita's title bar shaded like that layer) so the two
// add up to the setting.
const GTK3_LAYER = 0.15;
const GTK3_TINT = {dark: [0.185, 0.185, 0.19], light: [0.865, 0.86, 0.855]};

// kitty's own shadow is square: the glass draws this one instead, in a margin
// around the window.
const KITTY_PAD = 28;
const KITTY_SHADOW = [0.34, 24, 4, 0];

const HEADER_TYPES = [
    Meta.WindowType.NORMAL, Meta.WindowType.DIALOG, Meta.WindowType.MODAL_DIALOG,
];

// Which GTK a process has loaded, by pid: {gtk: 4, 3 or 0, webkit} (cached;
// pids of exited clients are dropped when the cache grows).
const _libs = new Map();
function libsOf(pid) {
    if (!(pid > 0))
        return {gtk: 0, webkit: false};
    let v = _libs.get(pid);
    if (v === undefined) {
        const maps = readText(`/proc/${pid}/maps`) ?? '';
        v = {
            gtk: maps.includes('/libgtk-4.so') ? 4 : maps.includes('/libgtk-3.so') ? 3 : 0,
            webkit: /\/libwebkit2?gtk-/.test(maps),
        };
        if (_libs.size > 256)
            _libs.clear();
        _libs.set(pid, v);
    }
    return v;
}

function gtkOf(pid) {
    return libsOf(pid).gtk;
}

function isGtk4Process(pid) {
    return gtkOf(pid) === 4;
}

// A window of a native Wayland GTK application, which is how libadwaita
// apps show up.  (GTK 3 apps match too; they ignore the GTK 4 stylesheet,
// stay opaque and simply cover their glass.)  GTK 4 windows that do not
// come from a GtkApplication have no app id but read the stylesheet all
// the same (the file chooser and other portal dialogs, online accounts
// sign-in): they are told by the GTK 4 library in their process, or they
// would be translucent with nothing frosted behind them.
function isGtkApp(win) {
    return !!win && HEADER_TYPES.includes(win.get_window_type()) &&
        win.get_client_type() === Meta.WindowClientType.WAYLAND &&
        (!!win.get_gtk_application_id() || isGtk4Process(win.get_pid()));
}

// A window of a GTK 3 application (Terminal, Tauri and other WebKitGTK
// apps): only its title bar can be glass, whatever `apps-glass` says
// (GTK 3 widgets paint solid backgrounds of their own), and its menus
// stay solid.  It needs a GTK app id, or WebKitGTK in the process: Tauri
// and other WebKitGTK apps often have no GApplication and so no app id,
// but use GTK's own title bar.  Others without an id draw their own title
// bars (Qt apps load GTK 3 for their dialogs, so do Firefox and Electron).
function isGtk3App(win) {
    if (!win || win.get_window_type() !== Meta.WindowType.NORMAL ||
        win.get_client_type() !== Meta.WindowClientType.WAYLAND)
        return false;
    const libs = libsOf(win.get_pid());
    return libs.gtk === 3 && (!!win.get_gtk_application_id() || libs.webkit);
}

function isKitty(win) {
    return win.get_window_type() === Meta.WindowType.NORMAL &&
        win.get_client_type() === Meta.WindowClientType.WAYLAND &&
        isKittyProcess(win.get_pid());
}

function kindOf(win, module) {
    if (module.kitty && isKitty(win))
        return 'kitty';
    const files = w => module.files && isFiles(w);
    const app = w => module.apps !== 'off' && !files(w) && isGtkApp(w) &&
        gtkOf(w.get_pid()) !== 3;
    if (files(win))
        return 'window';
    if (isPopupOf(win, files))
        return 'popup';
    if (module.apps !== 'off' && isGtk3App(win))
        return 'gtk3';
    if (app(win))
        return module.apps === 'window' ? 'window' : 'header';
    if (module.apps === 'window' && isPopupOf(win, app))
        return 'popup';
    return null;
}

class WindowGlass {
    constructor(module, actor, kind) {
        this._module = module;
        this._actor = actor;
        this._win = actor.meta_window;
        this._popup = kind === 'popup';
        this._gtk3 = kind === 'gtk3';
        this._kitty = kind === 'kitty' ? new KittyChrome(actor) : null;
        this._header = kind === 'header' || this._gtk3;
        this._focused = undefined;
        this._radius = kind === 'gtk3' ? GTK3_RADIUS : WINDOW_RADIUS;
        this._material = this._popup ? POPUP_MATERIAL
            : this._header ? HEADER_MATERIAL : MATERIAL;
        // Popups open where the pointer is (context menus) or next to the
        // button that was just clicked (popovers with a tail); see _arrow.
        this._pointer = global.get_pointer();
        this._arrowSide = undefined;
        this._below = [];   // sources currently cloned, bottom to top
        this._clones = [];

        this.backdrop = new Clutter.Actor({
            name: 'lg-files-glass',
            reactive: false,
            clip_to_allocation: true,
        });
        this._stack = new Clutter.Actor();
        this.backdrop.add_child(this._stack);

        // the first effect is the outermost one: the lens samples the
        // already-frosted backdrop
        this._glass = new GlassEffect();
        this.backdrop.add_effect_with_name('lg-glass', this._glass);
        this._blur = new Shell.BlurEffect({mode: Shell.BlurMode.ACTOR, radius: 8, brightness: 1.0});
        this.backdrop.add_effect_with_name('lg-blur', this._blur);

        actor.insert_child_at_index(this.backdrop, 0);
        actor.connectObject('destroy', () => module._forget(actor), this);
        this.applyStyle();
    }

    applyStyle() {
        const m = this._module;
        const s = m.strength;
        const mat = this._material;
        const radius = Math.max(0, Math.round(mat.blur * s.blur * m.blur));
        if (this._blur.radius !== radius)
            this._blur.radius = radius;
        this._blur.enabled = radius > 0;
        const scheme = m.dark ? 'dark' : 'light';
        let tint = [...TINT[scheme], Math.min(1, mat.tint * s.tint)];
        if (this._gtk3) {
            // what the stylesheet's layer leaves to reach the setting; an
            // inactive window is a little clearer, like GTK's :backdrop
            const want = m.appsOpacity * (this._focused === false ? 0.85 : 1);
            const rest = 1 - (1 - want) / (1 - GTK3_LAYER);
            tint = [...GTK3_TINT[scheme], Math.max(0, Math.min(1, rest))];
        }
        this._glass.setUniforms({
            u_tint: tint,
            u_light: [-0.6, -0.8, mat.sheen * s.highlight, mat.rim * s.highlight * (m.dark ? 1 : 0.85)],
            u_shadow: [0, 0, 0, 0],
        });
        this._shadow = undefined;
    }

    // What the window currently covers: the wallpaper and every visible
    // window actor stacked below it, bottom to top.
    _sourcesBelow() {
        const out = [];
        const bg = Main.layoutManager._backgroundGroup;
        for (const child of global.window_group.get_children()) {
            if (child === this._actor)
                break;
            if (child === bg)
                out.push(child);
            else if (child instanceof Meta.WindowActor && child.visible &&
                     !child.meta_window?.minimized)
                out.push(child);
        }
        return out;
    }

    _rebuild(sources) {
        this._clones.forEach(c => c.destroy());
        this._clones = sources.map(source => {
            const c = new Clutter.Clone({source});
            this._stack.add_child(c);
            return c;
        });
        this._below = sources;
    }

    // Which side of a popup surface carries the popover tail, if any.  Mutter
    // does not expose the popup's anchor, so this goes by the pointer at the
    // moment the popup appeared: a popover with a tail points at the button
    // that was clicked, which lies just outside one edge of the surface; a
    // context menu opens right at the pointer and has no tail.  Tooltips
    // (no shadow, so the surface is exactly the frame) never have one.  When
    // the guess is not possible (menus opened from the keyboard), the glass
    // simply covers the whole surface.
    _arrow(f, b) {
        if (b.x === f.x && b.y === f.y && b.width === f.width && b.height === f.height)
            return null;
        const [px, py] = this._pointer;
        const near = d => d >= 3 && d <= 64;
        const inX = px >= f.x && px <= f.x + f.width;
        const inY = py >= f.y && py <= f.y + f.height;
        if (inX && near(f.y - py))
            return 'top';
        if (inX && near(py - (f.y + f.height)))
            return 'bottom';
        if (inY && near(f.x - px))
            return 'left';
        if (inY && near(px - (f.x + f.width)))
            return 'right';
        return null;
    }

    sync() {
        const a = this._actor;
        const w = this._win;
        if (!a.visible)
            return;
        // a full-screen window has no header bar
        const hidden = this._header && w.is_fullscreen();
        if (this.backdrop.visible === hidden)
            this.backdrop.visible = !hidden;
        if (hidden)
            return;
        if (this._gtk3 && this._focused !== w.appears_focused) {
            this._focused = w.appears_focused;
            this.applyStyle();
        }

        const sources = this._sourcesBelow();
        if (sources.length !== this._below.length ||
            sources.some((s, i) => s !== this._below[i]))
            this._rebuild(sources);

        // frame rect in the window actor's own coordinates; a header bar is
        // only the top strip of it
        const f = w.get_frame_rect();
        const b = w.get_buffer_rect();
        const flat = maximizeFlags(w) !== 0 || w.is_fullscreen();
        // room around the window for the shadow of the glass
        const pad = this._kitty && !flat ? KITTY_PAD : 0;
        const x = f.x - b.x - pad, y = f.y - b.y - pad;
        const bw = f.width + 2 * pad;
        const bh = (this._header ? Math.min(HEADER, f.height) : f.height) + 2 * pad;
        if (this.backdrop.x !== x || this.backdrop.y !== y)
            this.backdrop.set_position(x, y);
        if (this.backdrop.width !== bw || this.backdrop.height !== bh)
            this.backdrop.set_size(bw, bh);

        // the stack lives in window-group coordinates
        if (this._stack.x !== pad - f.x || this._stack.y !== pad - f.y)
            this._stack.set_position(pad - f.x, pad - f.y);
        for (let i = 0; i < this._clones.length; i++) {
            const c = this._clones[i];
            const s = this._below[i];
            let sx = s.x, sy = s.y, sw = s.width, sh = s.height;
            if (s === Main.layoutManager._backgroundGroup)
                [sx, sy, sw, sh] = [0, 0, global.stage.width, global.stage.height];
            // only what the window actually covers needs painting
            const hit = sx < f.x - pad + bw && sx + sw > f.x - pad &&
                        sy < f.y - pad + bh && sy + sh > f.y - pad;
            if (c.visible !== hit)
                c.visible = hit;
            if (c.x !== sx || c.y !== sy)
                c.set_position(sx, sy);
            if (c.width !== sw || c.height !== sh)
                c.set_size(sw, sh);
        }

        let radius, rect = [pad, pad, f.width, f.height];
        if (this._popup) {
            radius = POPUP_RADIUS;
            if (this._arrowSide === undefined && f.width > 0 && f.height > 0)
                this._arrowSide = this._arrow(f, b);
            switch (this._arrowSide) {
            case 'top': rect = [0, ARROW, f.width, f.height - ARROW]; break;
            case 'bottom': rect = [0, 0, f.width, f.height - ARROW]; break;
            case 'left': rect = [ARROW, 0, f.width - ARROW, f.height]; break;
            case 'right': rect = [0, 0, f.width - ARROW, f.height]; break;
            }
        } else {
            radius = flat ? 0 : this._radius;
        }
        if (this._kitty) {
            this._kitty.sync(b.y - f.y, radius, this._module.kittyOpacity);
            if (this._shadow !== pad) {
                this._shadow = pad;
                const [a, ...rest] = KITTY_SHADOW;
                this._glass.setUniforms({
                    u_shadow: pad ? [Math.min(1, a * this._module.strength.shadow), ...rest] : [0, 0, 0, 0],
                });
            }
        }
        const s = this._module.strength;
        const mat = this._material;
        // a header strip shows the top of the window's shape: the shape runs
        // on below the strip, so it has no bottom edge
        this._glass.setUniforms({
            u_size: [bw, bh],
            u_rect: rect,
            u_shape: [radius, mat.bezel, mat.refract * s.refraction, mat.disp * s.dispersion],
            u_tone: [1 + (mat.sat - 1) * s.vibrancy, this._module.dark ? 0.86 : 1.04, 2.6, 0],
        });
    }

    // The window is being destroyed, its surfaces and the backdrop with it.
    forget() {
        this._kitty?.destroy(true);
    }

    destroy() {
        this._actor.disconnectObject(this);
        this._kitty?.destroy();
        this._clones = [];
        this._below = [];
        this.backdrop.destroy();
    }
}

export class FilesModule {
    constructor(glass, settings) {
        this._manager = glass;
        this._settings = settings;
        this._items = new Map();   // MetaWindowActor -> WindowGlass
        this.files = settings.get_boolean('files-glass');
        this.apps = settings.get_string('apps-glass');
        this.kitty = settings.get_boolean('kitty-glass');
        this._readBlur();
        this._readAppsOpacity();
        this._readKittyOpacity();

        global.display.connectObject('window-created', (_d, win) => this._watch(win), this);
        for (const a of global.get_window_actors())
            this._watch(a.meta_window);

        settings.connectObject('changed::files-blur', () => {
            this._readBlur();
            this.applyStyle();
        }, 'changed::apps-opacity', () => {
            this._readAppsOpacity();
            this.applyStyle();
        }, 'changed::kitty-opacity', () => {
            this._readKittyOpacity();
        }, this);

        this._stageId = global.stage.connect('before-update', () => this._syncAll());
    }

    get strength() {
        return this._manager.strength;
    }

    get dark() {
        return this._manager.dark;
    }

    get blur() {
        return this._blurScale;
    }

    get appsOpacity() {
        return this._appsOpacity;
    }

    _readAppsOpacity() {
        this._appsOpacity = this._settings.get_double('apps-opacity');
    }

    _readKittyOpacity() {
        this.kittyOpacity = this._settings.get_double('kitty-opacity');
    }

    _readBlur() {
        this._blurScale = this._settings.get_double('files-blur');
    }

    // Called by the extension when material settings or the colour scheme
    // change.
    applyStyle() {
        this._items.forEach(g => g.applyStyle());
    }

    _watch(win) {
        if (!win)
            return;
        // On Wayland the app id arrives after the window is created, and the
        // actor only once it is shown.
        const tryAdd = () => {
            const actor = win.get_compositor_private();
            if (!actor || this._items.has(actor))
                return;
            const kind = kindOf(win, this);
            if (kind)
                this._items.set(actor, new WindowGlass(this, actor, kind));
        };
        tryAdd();
        win.connectObject(
            'shown', tryAdd,
            'notify::wm-class', tryAdd,
            'notify::gtk-application-id', tryAdd,
            'notify::transient-for', tryAdd,
            this);
    }

    _forget(actor) {
        const g = this._items.get(actor);
        if (!g)
            return;
        this._items.delete(actor);
        g.forget();
        actor.meta_window?.disconnectObject?.(this);
    }

    _syncAll() {
        for (const g of this._items.values()) {
            try {
                g.sync();
            } catch (e) {
                logError(e, 'liquid-glass: files sync');
            }
        }
    }

    destroy() {
        global.stage.disconnect(this._stageId);
        global.display.disconnectObject(this);
        this._settings.disconnectObject(this);
        for (const a of global.get_window_actors())
            a.meta_window?.disconnectObject(this);
        for (const g of this._items.values())
            g.destroy();
        this._items.clear();
    }
}

// ---------------------------------------------------------------------------
// GTK side.  The stylesheet lives in its own file next to the user's
// gtk.css, which only gets an @import line between markers, so whatever the
// user keeps in gtk.css is never touched.
// ---------------------------------------------------------------------------
const BEGIN = '/* liquid-glass:begin — managed by the Liquid Glass extension, do not edit */';
const END = '/* liquid-glass:end */';
const CSS_NAME = 'liquid-glass-files.css';
const CSS3_NAME = 'liquid-glass.css';

function gtkDir(version = '4.0') {
    return GLib.build_filenamev([GLib.get_user_config_dir(), `gtk-${version}`]);
}

function readText(path) {
    try {
        const [, bytes] = GLib.file_get_contents(path);
        return new TextDecoder().decode(bytes);
    } catch {
        return null;
    }
}

function writeText(path, text) {
    if (readText(path) === text)
        return;
    GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
    GLib.file_set_contents(path, text);
}

// A whole window of glass, like Files: translucent window and views, the
// header bar and sidebars see-through, menus with a thin tinted layer.
// `W` selects the windows.
function windowCss(W, bg, pop, head = bg) {
    const h = `${HEADER}px`;
    return `
${W} {
  --window-bg-color: alpha(@window_bg_color, ${bg.toFixed(2)});
  --view-bg-color: transparent;
  --headerbar-bg-color: transparent;
  --headerbar-backdrop-color: transparent;
  --headerbar-shade-color: transparent;
  --sidebar-bg-color: transparent;
  --sidebar-backdrop-color: transparent;
  --secondary-sidebar-bg-color: transparent;
  --secondary-sidebar-backdrop-color: transparent;
  background-color: var(--window-bg-color);
}
${head === bg ? '' : `
/* the header bar is clearer glass than the rest of the window */
${W}:not(.fullscreen) {
  background-color: transparent;
  background-image: linear-gradient(to bottom, alpha(@window_bg_color, ${head.toFixed(2)}) ${h}, var(--window-bg-color) ${h});
}
`}
/* toolbar buttons: small capsules of clear glass */
${W} headerbar button:not(.suggested-action):not(.destructive-action):hover {
  background-color: alpha(currentColor, 0.08);
  box-shadow: inset 0 1px alpha(white, 0.10);
}

/* menus, popovers and tooltips are separate surfaces: the shell puts its
 * glass under each of them, so they only keep a thin tinted layer.  The
 * popover tail is not drawn — the glass pane floats next to its button. */
${W} popover > contents {
  background-color: alpha(@popover_bg_color, ${pop.toFixed(2)});
  border-color: transparent;
  box-shadow: inset 0 1px alpha(white, 0.10),
              0 1px 5px 1px alpha(black, 0.09), 0 2px 14px 3px alpha(black, 0.05);
}
${W} popover > arrow {
  background: none;
  border-color: transparent;
  box-shadow: none;
}
${W} popover.menu separator {
  background-color: alpha(currentColor, 0.12);
}
${W} tooltip.background {
  background-color: alpha(@popover_bg_color, ${pop.toFixed(2)});
  color: @popover_fg_color;
  border-color: transparent;
  border-radius: 15px;
  padding: 6px 12px;
  box-shadow: inset 0 1px alpha(white, 0.10);
}

/* what is drawn inside popovers, and dialogs (they are part of the window
 * surface, with no glass of their own behind them), stays solid */
${W} popover,
${W} dialog,
${W} floating-sheet {
  --window-bg-color: @window_bg_color;
  --view-bg-color: @view_bg_color;
  --headerbar-bg-color: @headerbar_bg_color;
  --headerbar-backdrop-color: @headerbar_backdrop_color;
  --headerbar-shade-color: @headerbar_shade_color;
  --sidebar-bg-color: @sidebar_bg_color;
  --sidebar-backdrop-color: @sidebar_backdrop_color;
  --secondary-sidebar-bg-color: @secondary_sidebar_bg_color;
  --secondary-sidebar-backdrop-color: @secondary_sidebar_backdrop_color;
}
`;
}

// Only the header bar of glass: the top HEADER px of the window are a thin
// tinted layer (the shell's glass strip lies right under them), everything
// below stays as it was.  `background` is a shorthand on purpose: in a
// theme without these colours the whole declaration is dropped and the
// window keeps its own background.
function headerCss(W, tint) {
    const h = `${HEADER}px`;
    return `
${W} {
  background: linear-gradient(to bottom, alpha(@headerbar_bg_color, ${tint.toFixed(2)}) ${h}, @window_bg_color ${h});
}
${W}:backdrop {
  background: linear-gradient(to bottom, alpha(@headerbar_backdrop_color, ${tint.toFixed(2)}) ${h}, @window_bg_color ${h});
}
${W} headerbar,
${W} headerbar:backdrop,
${W} toolbarview > .top-bar.raised,
${W} toolbarview > .top-bar.raised:backdrop {
  background-color: transparent;
}
/* sidebars reach up to the top edge: see-through there too */
${W} .sidebar-pane {
  background: linear-gradient(to bottom, transparent ${h}, var(--sidebar-bg-color) ${h});
}
${W} .sidebar-pane:backdrop {
  background: linear-gradient(to bottom, transparent ${h}, var(--sidebar-backdrop-color) ${h});
}
${W} .sidebar-pane .sidebar-pane {
  background: none;
}
/* header bars inside popovers and dialogs keep their colour */
${W} popover headerbar, ${W} dialog headerbar, ${W} floating-sheet headerbar, ${W} sheet headerbar,
${W} dialog toolbarview > .top-bar.raised, ${W} floating-sheet toolbarview > .top-bar.raised {
  background-color: var(--headerbar-bg-color);
}
${W} popover headerbar:backdrop, ${W} dialog headerbar:backdrop,
${W} floating-sheet headerbar:backdrop, ${W} sheet headerbar:backdrop {
  background-color: var(--headerbar-backdrop-color);
}
`;
}

function css(settings) {
    const pct = v => `${Math.round(v * 100)}%`;
    const files = settings.get_boolean('files-glass');
    const apps = settings.get_string('apps-glass');
    // menus need to stay readable over busy content: a little more opaque
    // than the window, still following its setting
    const popOf = bg => Math.min(0.9, 0.25 + bg * 0.45);
    let out = `/* Liquid Glass for GTK 4 apps — generated by the Liquid Glass GNOME Shell
 * extension (liquid-glass@local).  Overwritten on every change of its
 * settings and removed when the extension is turned off: edit the settings,
 * not this file. */
`;

    if (files) {
        // The setting is how dense the content (the file grid) is, so text
        // stays readable; the header bar and the sidebar stay clearer glass
        // at any setting, or a dense window would look like a plain one.
        // even the densest setting stays glass: at most ~70 % opaque
        const density = 0.05 + settings.get_double('files-opacity') * 0.7;
        const bg = density * 0.55;
        const view = (density - bg) / (1 - bg);
        const floating = settings.get_boolean('files-floating-sidebar');
        const sidebar = floating
            ? `
/* sidebar: a pane of glass floating inside the window, like Finder */
window.nautilus-window .sidebar-pane {
  margin: 8px 0 8px 8px;
  border-radius: 12px;
  background-color: alpha(@sidebar_bg_color, ${(density * 0.45).toFixed(2)});
  box-shadow: inset 0 1px alpha(white, 0.14), inset 0 0 0 1px alpha(white, 0.06),
              0 1px 3px alpha(black, 0.10), 0 4px 14px alpha(black, 0.10);
}
window.nautilus-window .sidebar-pane:backdrop {
  background-color: alpha(@sidebar_backdrop_color, ${(density * 0.38).toFixed(2)});
}
`
            : `
window.nautilus-window .sidebar-pane {
  background-color: alpha(@sidebar_bg_color, ${(density * 0.5).toFixed(2)});
}
window.nautilus-window .sidebar-pane:backdrop {
  background-color: alpha(@sidebar_backdrop_color, ${(density * 0.42).toFixed(2)});
}
`;
        out += `
/* ===== Files — content density ${pct(settings.get_double('files-opacity'))} (${pct(density)} opaque) ===== */
${windowCss('window.nautilus-window', bg, popOf(density))}
/* the files themselves: the tab view below the header bar gets the rest of
 * the density, so it adds up to the setting there */
window.nautilus-window tabview {
  background-color: alpha(@view_bg_color, ${view.toFixed(2)});
}
${sidebar}`;
    }

    if (apps !== 'off') {
        const bg = settings.get_double('apps-opacity');
        // Files has its own section when it is on.  The title bars mutter
        // draws for X11 windows are GTK 4 windows too (.ssd-frame) but have
        // no glass behind them: they keep their colour.
        const W = `window.background.csd:not(.ssd-frame)${files ? ':not(.nautilus-window)' : ''}`;
        if (apps === 'window') {
            out += `
/* ===== Every other libadwaita window: glass — opacity ${pct(bg)} ===== */
${windowCss(W, bg, popOf(bg), bg * 0.5)}
${W} .sidebar-pane {
  background-color: alpha(@sidebar_bg_color, ${(bg * 0.6).toFixed(2)});
}
${W} .sidebar-pane:backdrop {
  background-color: alpha(@sidebar_backdrop_color, ${(bg * 0.5).toFixed(2)});
}
${W} .sidebar-pane .sidebar-pane {
  background-color: transparent;
}
`;
        } else {
            out += `
/* ===== Every other libadwaita window: glass header bar — opacity ${pct(bg)} ===== */
${headerCss(`${W}:not(.fullscreen)`, bg)}`;
        }
    }
    return out;
}

// GTK 3 apps (Terminal, WebKitGTK and Tauri apps): only the title bar is
// glass.  GTK 3 paints the window background only below the title bar, so
// making the title bar a thin tinted layer is enough, as long as GTK does
// not tell the compositor the window is opaque: it does that when the
// window background is a solid colour, and mutter then draws the title bar
// without blending (a flat grey).  The same colour as an image keeps the
// window looking the same without that.  The title bar itself is only a
// thin constant layer: its density comes from the tint of the glass the
// shell puts under it (see GTK3_LAYER), so it follows the setting live.
// The shell puts its
// glass strip (HEADER px, a little taller than a GTK 3 title bar, the rest
// hidden under the solid content) right under it.  Message dialogs and
// dialogs are other CSS nodes and keep their look.
function gtk3Css() {
    const a = GTK3_LAYER;
    const W = 'window.background.csd:not(.popup):not(.fullscreen)';
    const T = `${W} > headerbar.titlebar, ${W} > .titlebar:not(headerbar) headerbar`;
    const Tb = `${W} > headerbar.titlebar:backdrop, ${W} > .titlebar:not(headerbar) headerbar:backdrop`;
    const B = `${W} > headerbar.titlebar button:not(.suggested-action):not(.destructive-action):not(.titlebutton)`;
    return `/* Liquid Glass for GTK 3 apps: glass title bars — generated by the Liquid
 * Glass GNOME Shell extension (liquid-glass@local).  Overwritten on every
 * change of its settings and removed when the extension is turned off. */

${W} {
  background-color: transparent;
  background-image: image(@theme_bg_color);
}
${T} {
  background-color: alpha(shade(@theme_bg_color, 0.88), ${a.toFixed(2)});
  background-image: none;
  border-color: alpha(black, 0.18);
  box-shadow: inset 0 1px alpha(white, 0.10);
}
${Tb} {
  background-color: alpha(shade(@theme_bg_color, 0.88), ${(a * 0.85).toFixed(2)});
  background-image: none;
  border-color: alpha(black, 0.12);
}
/* toolbar buttons: flat, like libadwaita's */
${B} {
  background-image: none;
  background-color: transparent;
  border-color: transparent;
  box-shadow: none;
  text-shadow: none;
}
${B}:hover {
  background-color: alpha(currentColor, 0.08);
  box-shadow: inset 0 1px alpha(white, 0.10);
}
${B}:active, ${B}:checked {
  background-color: alpha(currentColor, 0.16);
}
`;
}

// One generated stylesheet next to a gtk.css that imports it between
// markers; whatever the user keeps in gtk.css is never touched.
class Sheet {
    constructor(version, name) {
        this.dir = () => gtkDir(version);
        this.name = name;
    }

    path() {
        return GLib.build_filenamev([this.dir(), this.name]);
    }

    install(text) {
        writeText(this.path(), text);
        const main = GLib.build_filenamev([this.dir(), 'gtk.css']);
        const cur = readText(main) ?? '';
        if (cur.includes(BEGIN))
            return;
        const block = `${BEGIN}\n@import url("${this.name}");\n${END}\n`;
        // @import must come before any rule, so the block goes first
        writeText(main, block + cur);
    }

    // Takes the import out of gtk.css (deleting gtk.css if nothing else is
    // left in it) and removes the stylesheet.
    uninstall() {
        const main = GLib.build_filenamev([this.dir(), 'gtk.css']);
        const cur = readText(main);
        if (cur !== null && cur.includes(BEGIN)) {
            const re = new RegExp(`${escape(BEGIN)}[\\s\\S]*?${escape(END)}\\n?`, 'g');
            const rest = cur.replace(re, '');
            if (rest.trim() === '')
                GLib.unlink(main);
            else
                writeText(main, rest);
        }
        if (GLib.file_test(this.path(), GLib.FileTest.EXISTS))
            GLib.unlink(this.path());
    }
}

const GTK4_SHEET = new Sheet('4.0', CSS_NAME);
const GTK3_SHEET = new Sheet('3.0', CSS3_NAME);

export const FilesCss = {
    path: () => GTK4_SHEET.path(),

    // Writes the stylesheets and makes sure gtk.css imports them.
    install(settings) {
        GTK4_SHEET.install(css(settings));
        if (settings.get_string('apps-glass') !== 'off')
            GTK3_SHEET.install(gtk3Css());
        else
            GTK3_SHEET.uninstall();
    },

    uninstall() {
        GTK4_SHEET.uninstall();
        GTK3_SHEET.uninstall();
    },
};

function escape(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
