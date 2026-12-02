// Clipboard history in the top bar, like Clipboard Indicator: a glass menu
// with everything copied (text and images), search, pinned items, a private
// mode and a keyboard shortcut.  Choosing an item puts it back on the
// clipboard and, if asked, pastes it into the focused window.
//
// Copies from password managers (marked with x-kde-passwordManagerHint, as
// KeePassXC and others do) are never recorded.
//
// History: ~/.cache/liquid-glass/clipboard (history.json and the images).
// Without "remember after restart" only images are written there, and the
// folder is emptied at the next login.

import Clutter from 'gi://Clutter';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {T} from './l10n.js';

const CLIP = St.ClipboardType.CLIPBOARD;
const DIR = GLib.build_filenamev([GLib.get_user_cache_dir(), 'liquid-glass', 'clipboard']);
const HISTORY = GLib.build_filenamev([DIR, 'history.json']);
const MAX_TEXT = 1 << 20;        // longer copies are not recorded
const MAX_IMAGE = 32 << 20;
const PREVIEW = 80;
const SECRET_HINT = 'x-kde-passwordManagerHint';
const TEXT_TYPES = ['text/plain;charset=utf-8', 'UTF8_STRING', 'text/plain', 'STRING', 'TEXT'];
const IMAGE_TYPES = {
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp',
    'image/gif': 'gif', 'image/bmp': 'bmp',
};

// Survives disable/enable (the screen lock does that).
const memo = {entries: null};

const keyOf = e => (e.kind === 'text' ? `t:${e.text}` : `i:${e.hash}`);
const imagePath = e => GLib.build_filenamev([DIR, `${e.hash}.${IMAGE_TYPES[e.mime] ?? 'img'}`]);

function preview(e) {
    if (e.kind === 'image')
        return e.w ? T.cImageSize(e.w, e.h) : T.cImage;
    const one = e.text.replace(/\s+/g, ' ').trim();
    return one.length > PREVIEW ? `${one.slice(0, PREVIEW - 1)}…` : one;
}

function removeFile(path) {
    try {
        Gio.File.new_for_path(path).delete(null);
    } catch (e) {
    }
}

function emptyDir() {
    try {
        const dir = Gio.File.new_for_path(DIR);
        const en = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = en.next_file(null)))
            removeFile(GLib.build_filenamev([DIR, info.get_name()]));
        en.close(null);
    } catch (e) {
    }
}

// ---------------------------------------------------------------------------
const ClipboardButton = GObject.registerClass(
class LiquidGlassClipboardButton extends PanelMenu.Button {
    _init() {
        super._init(0.5, T.clipboard, false);
        this.add_style_class_name('lg-clipboard');
        this.icon = new St.Icon({
            icon_name: 'edit-paste-symbolic',
            style_class: 'system-status-icon',
        });
        this.add_child(this.icon);
        this.menu.actor.add_style_class_name('lg-clip-popup');
        this.menu.box.add_style_class_name('lg-clip-menu');
    }
});

// ---------------------------------------------------------------------------
export class ClipboardModule {
    constructor(glass, settings, ext) {
        this._settings = settings;
        this._ext = ext;
        this._clipboard = St.Clipboard.get_default();
        this._selection = global.display.get_selection();
        this._sources = {};
        this._seq = 0;

        this._entries = memo.entries ?? this._load();
        memo.entries = this._entries;

        this._button = new ClipboardButton();
        Main.panel.menuManager.addMenu(this._button.menu);
        this._button.menu.connectObject('open-state-changed', (_m, open) => {
            if (!open)
                return;
            if (this._entry)
                this._entry.text = '';
            this._buildMenu();
            // the menu takes the key focus as it opens; take it after
            this._later('focus', 0, () => this._entry?.grab_key_focus());
        }, this);
        this._place();
        this._sync();
        // PopupMenu.open() refuses an empty menu: fill it now, again on opening
        this._buildMenu();

        this._selection.connectObject('owner-changed', (_s, type) => this._onOwnerChanged(type), this);
        settings.connectObject('changed', (_s, key) => this._onSetting(key), this);

        Main.wm.addKeybinding('clipboard-shortcut', settings, Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW, () => this._button.menu.toggle());
    }

    _place() {
        const panel = Main.panel;
        const c = this._button.container;
        c.get_parent()?.remove_child(c);
        // just before the system menu, like the other status icons
        const box = panel._rightBox;
        const qs = panel.statusArea.quickSettings?.container;
        const i = box.get_children().indexOf(qs);
        box.insert_child_at_index(c, i >= 0 ? i : 0);
    }

    _onSetting(key) {
        if (!key.startsWith('clipboard-'))
            return;
        if (key === 'clipboard-keep') {
            if (this._settings.get_boolean('clipboard-keep'))
                this._save();
            else
                removeFile(HISTORY);
        } else if (key === 'clipboard-history-size') {
            this._trim();
            this._changed();
        }
        this._sync();
    }

    _sync() {
        const priv = this._settings.get_boolean('clipboard-private');
        this._button.icon.opacity = priv ? 110 : 255;
        this._button.accessible_name = priv ? `${T.clipboard} (${T.cPrivate})` : T.clipboard;
    }

    _later(name, ms, fn) {
        if (this._sources[name])
            GLib.source_remove(this._sources[name]);
        this._sources[name] = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            delete this._sources[name];
            fn();
            return GLib.SOURCE_REMOVE;
        });
    }

    // ---- history on disk ----
    _load() {
        if (!this._settings.get_boolean('clipboard-keep')) {
            emptyDir();
            return [];
        }
        let entries = [];
        try {
            const [, bytes] = GLib.file_get_contents(HISTORY);
            entries = JSON.parse(new TextDecoder().decode(bytes));
        } catch (e) {
            return [];
        }
        entries = entries.filter(e => (e.kind === 'text' && typeof e.text === 'string' && e.text) ||
            (e.kind === 'image' && /^[0-9a-f]{64}$/.test(e.hash ?? '') && IMAGE_TYPES[e.mime] &&
                GLib.file_test(imagePath(e), GLib.FileTest.EXISTS)));
        // images nothing refers to any more
        const used = new Set(entries.filter(e => e.kind === 'image').map(imagePath));
        try {
            const en = Gio.File.new_for_path(DIR).enumerate_children('standard::name',
                Gio.FileQueryInfoFlags.NONE, null);
            let info;
            while ((info = en.next_file(null))) {
                const p = GLib.build_filenamev([DIR, info.get_name()]);
                if (p !== HISTORY && !used.has(p))
                    removeFile(p);
            }
            en.close(null);
        } catch (e) {
        }
        return entries;
    }

    _save() {
        if (!this._settings.get_boolean('clipboard-keep'))
            return;
        try {
            GLib.mkdir_with_parents(DIR, 0o700);
            GLib.file_set_contents(HISTORY, JSON.stringify(this._entries));
        } catch (e) {
            logError(e, 'liquid-glass clipboard: save');
        }
    }

    _changed() {
        this._later('save', 1000, () => this._save());
        if (this._button.menu.isOpen) {
            this._buildMenu();
            this._entry.grab_key_focus();
        }
    }

    // ---- recording ----
    _onOwnerChanged(type) {
        if (type !== Meta.SelectionType.SELECTION_CLIPBOARD ||
            this._settings.get_boolean('clipboard-private'))
            return;
        const mimes = this._selection.get_mimetypes(Meta.SelectionType.SELECTION_CLIPBOARD);
        if (!mimes.length || mimes.includes(SECRET_HINT))
            return;
        const seq = ++this._seq;
        if (mimes.some(m => TEXT_TYPES.includes(m) || m.startsWith('text/plain'))) {
            this._clipboard.get_text(CLIP, (_c, text) => {
                if (seq === this._seq && !this._destroyed && text && text.trim() && text.length <= MAX_TEXT)
                    this._add({kind: 'text', text});
            });
            return;
        }
        const mime = Object.keys(IMAGE_TYPES).find(m => mimes.includes(m));
        if (!mime || !this._settings.get_boolean('clipboard-images'))
            return;
        this._clipboard.get_content(CLIP, mime, (_c, bytes) => {
            if (seq !== this._seq || this._destroyed || !bytes)
                return;
            const size = bytes.get_size();
            if (!size || size > MAX_IMAGE)
                return;
            const hash = GLib.compute_checksum_for_bytes(GLib.ChecksumType.SHA256, bytes);
            this._addImage({kind: 'image', hash, mime}, bytes);
        });
    }

    _addImage(e, bytes) {
        const path = imagePath(e);
        if (GLib.file_test(path, GLib.FileTest.EXISTS)) {
            this._add(e);
            return;
        }
        try {
            GLib.mkdir_with_parents(DIR, 0o700);
        } catch (err) {
        }
        Gio.File.new_for_path(path).replace_contents_bytes_async(bytes, null, false,
            Gio.FileCreateFlags.PRIVATE, null, (f, res) => {
                try {
                    f.replace_contents_finish(res);
                } catch (err) {
                    logError(err, 'liquid-glass clipboard: image');
                    return;
                }
                if (this._destroyed)
                    return;
                try {
                    const [, w, h] = GdkPixbuf.Pixbuf.get_file_info(path);
                    Object.assign(e, {w, h});
                } catch (err) {
                }
                this._add(e);
            });
    }

    _add(e) {
        const key = keyOf(e);
        const i = this._entries.findIndex(x => keyOf(x) === key);
        if (i >= 0) {
            const old = this._entries.splice(i, 1)[0];
            e = {...old, ...e, pinned: old.pinned};
        }
        this._entries.unshift(e);
        this._trim();
        this._changed();
    }

    // drops the oldest unpinned entries over the history size
    _trim() {
        const max = Math.max(1, this._settings.get_int('clipboard-history-size'));
        let n = 0;
        const dropped = [];
        this._entries = this._entries.filter(e => {
            if (e.pinned || ++n <= max)
                return true;
            dropped.push(e);
            return false;
        });
        memo.entries = this._entries;
        dropped.forEach(e => this._forgetImage(e));
    }

    _forgetImage(e) {
        if (e.kind === 'image' && !this._entries.some(x => x.kind === 'image' && x.hash === e.hash))
            removeFile(imagePath(e));
    }

    _remove(e) {
        this._entries = this._entries.filter(x => x !== e);
        memo.entries = this._entries;
        this._forgetImage(e);
        this._changed();
    }

    _clear() {
        const dropped = this._entries.filter(e => !e.pinned);
        this._entries = this._entries.filter(e => e.pinned);
        memo.entries = this._entries;
        dropped.forEach(e => this._forgetImage(e));
        this._changed();
    }

    // ---- choosing ----
    _choose(e) {
        this._button.menu.close();
        if (e.kind === 'text') {
            this._clipboard.set_text(CLIP, e.text);
        } else {
            try {
                const [, data] = GLib.file_get_contents(imagePath(e));
                this._clipboard.set_content(CLIP, e.mime, new GLib.Bytes(data));
            } catch (err) {
                logError(err, 'liquid-glass clipboard: image');
                this._remove(e);
                return;
            }
        }
        // the copy we just made comes back through owner-changed and moves
        // the entry to the top
        if (this._settings.get_boolean('clipboard-paste-on-select'))
            this._later('paste', 120, () => this._paste());
    }

    // Ctrl+V into the focused window (Ctrl+Shift+V in a terminal)
    _paste() {
        if (!this._keyboard) {
            const seat = global.stage.context.get_backend().get_default_seat();
            this._keyboard = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        }
        const terminal = Main.inputMethod.content_purpose === Clutter.InputContentPurpose.TERMINAL;
        const keys = terminal
            ? [Clutter.KEY_Control_L, Clutter.KEY_Shift_L, Clutter.KEY_v]
            : [Clutter.KEY_Control_L, Clutter.KEY_v];
        const t = GLib.get_monotonic_time();
        for (const k of keys)
            this._keyboard.notify_keyval(t, k, Clutter.KeyState.PRESSED);
        for (const k of keys.reverse())
            this._keyboard.notify_keyval(t, k, Clutter.KeyState.RELEASED);
    }

    // ---- menu ----
    _buildMenu() {
        const menu = this._button.menu;
        const query = this._entry?.text ?? '';
        menu.removeAll();
        this._items = [];

        const searchItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false,
            style_class: 'lg-clip-search-item'});
        this._entry = new St.Entry({
            style_class: 'lg-clip-search',
            hint_text: T.cSearch,
            can_focus: true,
            x_expand: true,
            primary_icon: new St.Icon({icon_name: 'edit-find-symbolic', style_class: 'lg-clip-search-icon'}),
        });
        this._entry.text = query;
        this._entry.clutter_text.connect('text-changed', () => this._filter());
        this._entry.clutter_text.connect('key-press-event', (_a, event) => {
            const k = event.get_key_symbol();
            const first = this._items.find(it => it.visible);
            if ((k === Clutter.KEY_Down || k === Clutter.KEY_Tab) && first) {
                first.grab_key_focus();
                return Clutter.EVENT_STOP;
            }
            if ((k === Clutter.KEY_Return || k === Clutter.KEY_KP_Enter) && first) {
                this._choose(first._lgEntry);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        searchItem.add_child(this._entry);
        menu.addMenuItem(searchItem);

        const list = new PopupMenu.PopupMenuSection();
        const scroll = new St.ScrollView({
            style_class: 'lg-clip-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
        });
        scroll.set_child(list.actor);
        const holder = new PopupMenu.PopupMenuSection();
        holder.actor.add_child(scroll);
        menu.addMenuItem(holder);
        this._scroll = scroll;

        // pinned first, each part newest first
        const ordered = [...this._entries.filter(e => e.pinned), ...this._entries.filter(e => !e.pinned)];
        const current = this._entries[0];
        for (const e of ordered) {
            const item = this._itemFor(e, e === current);
            list.addMenuItem(item);
            this._items.push(item);
        }
        this._empty = new PopupMenu.PopupMenuItem('', {reactive: false, can_focus: false});
        this._empty.add_style_class_name('lg-clip-empty');
        list.addMenuItem(this._empty);

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const priv = new PopupMenu.PopupSwitchMenuItem(T.cPrivate,
            this._settings.get_boolean('clipboard-private'));
        priv.connect('toggled', (_i, state) => this._settings.set_boolean('clipboard-private', state));
        menu.addMenuItem(priv);
        const clear = new PopupMenu.PopupMenuItem(T.cClear);
        clear.setSensitive(this._entries.some(e => !e.pinned));
        clear.connect('activate', () => this._clear());
        menu.addMenuItem(clear);
        const prefs = new PopupMenu.PopupMenuItem(T.cSettings);
        prefs.connect('activate', () => this._ext?.openPreferences());
        menu.addMenuItem(prefs);

        this._filter();
    }

    _itemFor(e, current) {
        const item = new PopupMenu.PopupBaseMenuItem({style_class: 'lg-clip-item'});
        item._lgEntry = e;
        if (e.kind === 'image') {
            item.add_child(new St.Icon({
                gicon: new Gio.FileIcon({file: Gio.File.new_for_path(imagePath(e))}),
                style_class: 'lg-clip-thumb',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }
        const label = new St.Label({
            text: preview(e),
            style_class: current ? 'lg-clip-text lg-clip-current' : 'lg-clip-text',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        item.add_child(label);
        item.label_actor = label;

        const action = (icon, name, fn) => {
            const b = new St.Button({
                style_class: 'lg-clip-action',
                can_focus: true,
                accessible_name: name,
                child: new St.Icon({icon_name: icon, style_class: 'popup-menu-icon'}),
                y_align: Clutter.ActorAlign.CENTER,
            });
            b.connect('clicked', fn);
            item.add_child(b);
            return b;
        };
        const pin = action(e.pinned ? 'starred-symbolic' : 'non-starred-symbolic',
            e.pinned ? T.cUnpin : T.cPin, () => {
                e.pinned = !e.pinned;
                this._changed();
            });
        if (e.pinned)
            pin.add_style_class_name('lg-clip-pinned');
        action('window-close-symbolic', T.cDelete, () => this._remove(e));

        item.connect('activate', () => this._choose(e));
        // focus moving through a long list keeps the item in sight
        item.connect('key-focus-in', () => this._ensureVisible(item));
        return item;
    }

    _ensureVisible(item) {
        const adj = this._scroll?.vadjustment;
        if (!adj)
            return;
        const box = item.get_allocation_box();
        if (box.y1 < adj.value)
            adj.value = box.y1;
        else if (box.y2 > adj.value + adj.page_size)
            adj.value = box.y2 - adj.page_size;
    }

    _filter() {
        const q = (this._entry?.text ?? '').trim().toLowerCase();
        let shown = 0;
        for (const item of this._items ?? []) {
            const e = item._lgEntry;
            const hay = e.kind === 'text' ? e.text.toLowerCase() : preview(e).toLowerCase();
            item.visible = !q || hay.includes(q);
            if (item.visible)
                shown++;
        }
        if (this._empty) {
            this._empty.visible = !shown;
            this._empty.label.text = this._entries.length ? T.cNoMatches : T.cEmpty;
        }
    }

    destroy() {
        this._destroyed = true;
        Main.wm.removeKeybinding('clipboard-shortcut');
        for (const id of Object.values(this._sources))
            GLib.source_remove(id);
        this._sources = {};
        this._save();
        this._selection.disconnectObject(this);
        this._settings.disconnectObject(this);
        this._keyboard?.run_dispose();
        this._keyboard = null;
        this._button.menu.disconnectObject(this);
        this._button.destroy();
        this._button = null;
    }
}
