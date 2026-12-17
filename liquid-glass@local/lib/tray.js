// System tray for apps that show a status icon (StatusNotifierItem, a.k.a.
// AppIndicator: Telegram, Discord, Steam, Nextcloud, KeePassXC, ...).
//
// It works like the Windows notification area:
//   * icons sit in the top bar (left, centre or right);
//   * a chevron opens the overflow flyout with the icons you hid;
//   * each icon's menu ends with "hide in overflow" / "show on panel";
//   * left click opens the app, right click its menu, middle click the
//     secondary action, scrolling is passed to the app, hovering shows its
//     tooltip, and an icon that wants attention is marked (also on the
//     chevron when it is hidden).
//
// We are both the StatusNotifierWatcher (the registry apps talk to) and the
// host that shows the icons.  If something else already owns the watcher
// name, we only act as a host for it.

import Clutter from 'gi://Clutter';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {disableButtonClickGesture} from './compat.js';

const WATCHER_NAME = 'org.kde.StatusNotifierWatcher';
const WATCHER_PATH = '/StatusNotifierWatcher';
const ITEM_IFACE = 'org.kde.StatusNotifierItem';
const MENU_IFACE = 'com.canonical.dbusmenu';
const DEFAULT_ITEM_PATH = '/StatusNotifierItem';

const ICON_SIZE = 18;
const TOOLTIP_DELAY = 450;
const OVERFLOW_COLUMNS = 5;

const WATCHER_XML = `<node>
  <interface name="org.kde.StatusNotifierWatcher">
    <method name="RegisterStatusNotifierItem"><arg type="s" direction="in" name="service"/></method>
    <method name="RegisterStatusNotifierHost"><arg type="s" direction="in" name="service"/></method>
    <property name="RegisteredStatusNotifierItems" type="as" access="read"/>
    <property name="IsStatusNotifierHostRegistered" type="b" access="read"/>
    <property name="ProtocolVersion" type="i" access="read"/>
    <signal name="StatusNotifierItemRegistered"><arg type="s"/></signal>
    <signal name="StatusNotifierItemUnregistered"><arg type="s"/></signal>
    <signal name="StatusNotifierHostRegistered"/>
    <signal name="StatusNotifierHostUnregistered"/>
  </interface>
</node>`;

function dbusCall(bus, path, iface, method, params, replyType, cancellable = null) {
    return new Promise((resolve, reject) => {
        Gio.DBus.session.call(bus, path, iface, method, params,
            replyType ? new GLib.VariantType(replyType) : null,
            Gio.DBusCallFlags.NONE, 5000, cancellable,
            (conn, res) => {
                try {
                    resolve(conn.call_finish(res));
                } catch (e) {
                    reject(e);
                }
            });
    });
}

function isCancelled(e) {
    return e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
}

// "org.kde.StatusNotifierItem-1-1", ":1.42/StatusNotifierItem", "/path"
function parseService(service, sender) {
    if (service.startsWith('/'))
        return [sender, service];
    const slash = service.indexOf('/');
    if (slash > 0)
        return [service.slice(0, slash), service.slice(slash)];
    return [service, DEFAULT_ITEM_PATH];
}

function stripMnemonic(label) {
    return (label ?? '').replace(/__/g, '\u0000').replace(/_/g, '').replace(/\u0000/g, '_');
}

// SNI pixmaps are ARGB32 in network byte order; turn the best one into a
// PNG-backed GIcon so it can go into an St.Icon like any other icon.
function iconFromPixmaps(pixmaps, size) {
    if (!pixmaps?.length)
        return null;
    const sorted = [...pixmaps].sort((a, b) => a.w - b.w);
    const best = sorted.find(p => p.w >= size) ?? sorted[sorted.length - 1];
    const {w, h, bytes} = best;
    const src = bytes.toArray?.() ?? bytes.get_data();
    if (w <= 0 || h <= 0 || src.length < w * h * 4)
        return null;
    const out = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h * 4; i += 4) {
        out[i] = src[i + 1];
        out[i + 1] = src[i + 2];
        out[i + 2] = src[i + 3];
        out[i + 3] = src[i];
    }
    const pixbuf = GdkPixbuf.Pixbuf.new_from_bytes(new GLib.Bytes(out),
        GdkPixbuf.Colorspace.RGB, true, 8, w, h, w * 4);
    const [ok, png] = pixbuf.save_to_bufferv('png', [], []);
    return ok ? Gio.BytesIcon.new(new GLib.Bytes(png)) : null;
}

function readPixmaps(variant) {
    if (!variant)
        return [];
    const list = [];
    for (let i = 0; i < variant.n_children(); i++) {
        const c = variant.get_child_value(i);
        list.push({
            w: c.get_child_value(0).get_int32(),
            h: c.get_child_value(1).get_int32(),
            bytes: c.get_child_value(2).get_data_as_bytes(),
        });
    }
    return list;
}

let _iconTheme = null;
function iconFromName(name, themePath) {
    if (!name)
        return null;
    if (name.startsWith('/')) {
        const f = Gio.File.new_for_path(name);
        return f.query_exists(null) ? new Gio.FileIcon({file: f}) : null;
    }
    if (themePath) {
        try {
            const theme = new St.IconTheme();
            theme.append_search_path(themePath);
            const info = theme.lookup_icon(name, ICON_SIZE * 2, 0);
            const file = info?.get_filename();
            if (file)
                return new Gio.FileIcon({file: Gio.File.new_for_path(file)});
        } catch {}
        for (const ext of ['png', 'svg', 'xpm']) {
            const f = Gio.File.new_for_path(`${themePath}/${name}.${ext}`);
            if (f.query_exists(null))
                return new Gio.FileIcon({file: f});
        }
    }
    _iconTheme ??= new St.IconTheme();
    if (_iconTheme.has_icon(name))
        return new Gio.ThemedIcon({name});
    return null;
}

// ---------------------------------------------------------------------------
// The registry.  Calls onAdded(bus, path) / onRemoved(key).
// ---------------------------------------------------------------------------
class Watcher {
    constructor(onAdded, onRemoved) {
        this._onAdded = onAdded;
        this._onRemoved = onRemoved;
        this._items = new Map();     // key -> name watch id
        this._hostMode = false;
        this._subs = [];
        this._cancellable = new Gio.Cancellable();

        // exported for the whole lifetime, so it is already there when the
        // name comes to us and apps rush to register
        this._dbus = Gio.DBusExportedObject.wrapJSObject(WATCHER_XML, this);
        try {
            this._dbus.export(Gio.DBus.session, WATCHER_PATH);
        } catch {
            // Another extension in this very shell (AppIndicator Support) is
            // the watcher.  It shares our bus connection, so asking for the
            // name would "succeed"; be a host for it instead.
            this._exported = false;
            this._becomeHost();
            return;
        }
        this._exported = true;
        this._ownId = Gio.bus_own_name_on_connection(Gio.DBus.session,
            WATCHER_NAME, Gio.BusNameOwnerFlags.NONE,
            () => this._becomeWatcher(),
            () => this._becomeHost());
    }

    // ---- D-Bus interface ----
    get RegisteredStatusNotifierItems() {
        return [...this._items.keys()];
    }

    get IsStatusNotifierHostRegistered() {
        return true;
    }

    get ProtocolVersion() {
        return 0;
    }

    RegisterStatusNotifierHostAsync(_params, invocation) {
        invocation.return_value(null);
    }

    RegisterStatusNotifierItemAsync([service], invocation) {
        const [bus, path] = parseService(service, invocation.get_sender());
        this._add(bus, path);
        invocation.return_value(null);
    }

    // ---- bookkeeping ----
    _add(bus, path) {
        const key = `${bus}${path}`;
        if (this._items.has(key))
            return;
        const watchId = this._hostMode ? 0 : Gio.bus_watch_name_on_connection(
            Gio.DBus.session, bus, Gio.BusNameWatcherFlags.NONE,
            null, () => this._remove(key));
        this._items.set(key, watchId);
        if (!this._hostMode) {
            this._dbus.emit_signal('StatusNotifierItemRegistered',
                new GLib.Variant('(s)', [key]));
        }
        this._onAdded(bus, path, key);
    }

    _remove(key) {
        if (!this._items.has(key))
            return;
        const watchId = this._items.get(key);
        if (watchId)
            Gio.bus_unwatch_name(watchId);
        this._items.delete(key);
        if (!this._hostMode) {
            this._dbus.emit_signal('StatusNotifierItemUnregistered',
                new GLib.Variant('(s)', [key]));
        }
        this._onRemoved(key);
    }

    // We own the name: at startup, or because the watcher we were hosting
    // for went away and we were next in the queue.
    _becomeWatcher() {
        if (!this._dbus)
            return;
        if (this._hostMode) {
            for (const id of this._subs)
                Gio.DBus.session.signal_unsubscribe(id);
            this._subs = [];
            for (const key of [...this._items.keys()])
                this._remove(key);
            this._hostMode = false;
        }
        // apps re-register when they see the new owner of the name
        this._dbus.emit_signal('StatusNotifierHostRegistered', null);
    }

    // Someone else is the watcher (another tray extension, a KDE daemon):
    // show what it has registered.
    async _becomeHost() {
        if (this._hostMode || !this._dbus)
            return;
        this._hostMode = true;
        for (const key of [...this._items.keys()])
            this._remove(key);
        const conn = Gio.DBus.session;
        const sub = (signal, fn) => this._subs.push(conn.signal_subscribe(
            null, WATCHER_NAME, signal, WATCHER_PATH, null,
            Gio.DBusSignalFlags.NONE,
            (_c, _sender, _path, _iface, _sig, params) => fn(params.deepUnpack()[0])));
        sub('StatusNotifierItemRegistered', s => this._add(...parseService(s, null)));
        sub('StatusNotifierItemUnregistered', s => {
            const [bus, path] = parseService(s, null);
            this._remove(`${bus}${path}`);
        });
        try {
            // optional: AppIndicator Support answers NotSupported
            await dbusCall(WATCHER_NAME, WATCHER_PATH, WATCHER_NAME,
                'RegisterStatusNotifierHost',
                new GLib.Variant('(s)', [conn.get_unique_name()]), null, this._cancellable);
        } catch (e) {
            if (isCancelled(e))
                return;
        }
        try {
            const reply = await dbusCall(WATCHER_NAME, WATCHER_PATH,
                'org.freedesktop.DBus.Properties', 'Get',
                new GLib.Variant('(ss)', [WATCHER_NAME, 'RegisteredStatusNotifierItems']),
                '(v)', this._cancellable);
            for (const s of reply.deepUnpack()[0].deepUnpack())
                this._add(...parseService(s, null));
        } catch (e) {
            if (!isCancelled(e))
                console.warn(`liquid-glass tray: host mode: ${e.message}`);
        }
    }

    destroy() {
        this._cancellable.cancel();
        for (const id of this._subs)
            Gio.DBus.session.signal_unsubscribe(id);
        this._subs = [];
        for (const watchId of this._items.values()) {
            if (watchId)
                Gio.bus_unwatch_name(watchId);
        }
        this._items.clear();
        if (this._ownId)
            Gio.bus_unown_name(this._ownId);
        this._ownId = 0;
        if (this._exported)
            this._dbus.unexport();
        this._dbus = null;
    }
}

// ---------------------------------------------------------------------------
// com.canonical.dbusmenu, rendered into a PopupMenu.
// ---------------------------------------------------------------------------
class DBusMenu {
    constructor(bus, path, onChanged) {
        this._bus = bus;
        this._path = path;
        this._onChanged = onChanged;
        this._cancellable = new Gio.Cancellable();
        this._revision = -1;
        this.layout = null;
        this._subs = ['LayoutUpdated', 'ItemsPropertiesUpdated'].map(sig =>
            Gio.DBus.session.signal_subscribe(bus, MENU_IFACE, sig, path, null,
                Gio.DBusSignalFlags.NONE, () => this._queueRefresh()));
    }

    _queueRefresh() {
        if (this._refreshId)
            return;
        this._refreshId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60, () => {
            this._refreshId = 0;
            this.refresh().catch(() => {});
            return GLib.SOURCE_REMOVE;
        });
    }

    static _parse(v) {
        while (v.get_type_string() === 'v')
            v = v.get_variant();
        const id = v.get_child_value(0).get_int32();
        const props = v.get_child_value(1).recursiveUnpack();
        const kids = v.get_child_value(2);
        const children = [];
        for (let i = 0; i < kids.n_children(); i++)
            children.push(DBusMenu._parse(kids.get_child_value(i)));
        return {id, props, children};
    }

    async refresh() {
        const reply = await dbusCall(this._bus, this._path, MENU_IFACE, 'GetLayout',
            new GLib.Variant('(iias)', [0, -1, []]), '(u(ia{sv}av))', this._cancellable);
        this._revision = reply.get_child_value(0).get_uint32();
        this.layout = DBusMenu._parse(reply.get_child_value(1));
        this._onChanged();
    }

    async aboutToShow(id) {
        try {
            const reply = await dbusCall(this._bus, this._path, MENU_IFACE, 'AboutToShow',
                new GLib.Variant('(i)', [id]), '(b)', this._cancellable);
            return reply.deepUnpack()[0];
        } catch {
            return false;
        }
    }

    event(id, type = 'clicked') {
        dbusCall(this._bus, this._path, MENU_IFACE, 'Event',
            new GLib.Variant('(isvu)', [id, type, new GLib.Variant('i', 0),
                global.get_current_time()]), null, this._cancellable).catch(() => {});
    }

    destroy() {
        this._cancellable.cancel();
        if (this._refreshId)
            GLib.source_remove(this._refreshId);
        this._refreshId = 0;
        this._subs.forEach(id => Gio.DBus.session.signal_unsubscribe(id));
        this._subs = [];
    }
}

function menuIcon(props) {
    if (props['icon-data']?.length)
        return Gio.BytesIcon.new(new GLib.Bytes(props['icon-data']));
    if (props['icon-name'])
        return new Gio.ThemedIcon({name: props['icon-name']});
    return null;
}

function fillMenu(menu, nodes, dbusMenu, depth = 0) {
    for (const node of nodes) {
        const p = node.props;
        if (p.visible === false)
            continue;
        if (p.type === 'separator') {
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            continue;
        }
        const label = stripMnemonic(p.label);
        const icon = menuIcon(p);
        const isSub = p['children-display'] === 'submenu' || node.children.length > 0;

        if (isSub && depth === 0) {
            const sub = new PopupMenu.PopupSubMenuMenuItem(label, !!icon);
            if (icon)
                sub.icon.gicon = icon;
            sub.setSensitive(p.enabled !== false);
            fillMenu(sub.menu, node.children, dbusMenu, depth + 1);
            sub.menu.connect('open-state-changed', (_m, open) => {
                if (open) {
                    dbusMenu.aboutToShow(node.id);
                    dbusMenu.event(node.id, 'opened');
                }
            });
            menu.addMenuItem(sub);
            continue;
        }
        if (isSub) {
            // shell menus nest one level deep; flatten anything deeper
            const head = new PopupMenu.PopupMenuItem(label, {reactive: false});
            head.add_style_class_name('lg-tray-menu-heading');
            menu.addMenuItem(head);
            fillMenu(menu, node.children, dbusMenu, depth + 1);
            continue;
        }

        const item = icon
            ? new PopupMenu.PopupImageMenuItem(label, icon)
            : new PopupMenu.PopupMenuItem(label);
        item.setSensitive(p.enabled !== false);
        if (p['toggle-type'] === 'checkmark' || p['toggle-type'] === 'radio') {
            const on = p['toggle-state'] === 1;
            const mark = p['toggle-type'] === 'radio' ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.CHECK;
            item.setOrnament(on ? mark : PopupMenu.Ornament.NO_DOT);
        }
        item.connect('activate', () => dbusMenu.event(node.id, 'clicked'));
        menu.addMenuItem(item);
    }
}

// ---------------------------------------------------------------------------
// One icon on the panel.
// ---------------------------------------------------------------------------
const TrayButton = GObject.registerClass(
class LiquidGlassTrayButton extends PanelMenu.Button {
    _init(item) {
        super._init(0.5, item.title || item.id, false);
        this._item = item;
        // clicks are ours (vfunc_event): left activates, right opens the menu
        disableButtonClickGesture(this);
        this.add_style_class_name('lg-tray-button');
        this.icon = new St.Icon({
            style_class: 'lg-tray-icon',
            icon_size: ICON_SIZE,
            fallback_icon_name: 'image-missing-symbolic',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this.icon);
    }

    vfunc_event(event) {
        return this._item.handleEvent(event, this) ?? super.vfunc_event(event);
    }
});

class TrayItem {
    constructor(tray, bus, path, key) {
        this._tray = tray;
        this.key = key;
        this.path = path;
        this._wellKnown = bus;
        this.bus = null;
        this.ready = false;
        this.props = {};
        this._cancellable = new Gio.Cancellable();
        this._subs = [];

        this.button = new TrayButton(this);
        this.button.container.add_style_class_name('lg-tray-slot');
        this.menu = this.button.menu;
        this.menu.actor.add_style_class_name('lg-tray-menu');
        this.menu.connect('open-state-changed', (_m, open) => {
            if (open)
                this._onMenuOpening();
        });
        Main.panel.menuManager.addMenu(this.menu);
        this._buildMenu();

        this._init().catch(e => {
            if (!isCancelled(e))
                console.warn(`liquid-glass tray: ${key}: ${e.message}`);
        });
    }

    get id() {
        return this.props.Id || this._wellKnown;
    }

    get title() {
        const tip = this.props.ToolTip;
        return this.props.Title || tip?.[2] || this.props.Id || '';
    }

    get tooltip() {
        const tip = this.props.ToolTip;
        const title = tip?.[2] || this.props.Title || this.props.Id || '';
        const body = (tip?.[3] ?? '').replace(/<[^>]*>/g, '').trim();
        return body && body !== title ? `${title}\n${body}` : title;
    }

    get needsAttention() {
        return this.props.Status === 'NeedsAttention';
    }

    get passive() {
        return this.props.Status === 'Passive';
    }

    async _init() {
        // resolve to the unique name so signal matching is reliable
        if (this._wellKnown.startsWith(':')) {
            this.bus = this._wellKnown;
        } else {
            const r = await dbusCall('org.freedesktop.DBus', '/org/freedesktop/DBus',
                'org.freedesktop.DBus', 'GetNameOwner',
                new GLib.Variant('(s)', [this._wellKnown]), '(s)', this._cancellable);
            this.bus = r.deepUnpack()[0];
        }
        this._subs.push(Gio.DBus.session.signal_subscribe(this.bus, null, null,
            this.path, null, Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, iface, signal, params) => {
                if (iface === 'org.freedesktop.DBus.Properties')
                    this._queueRefresh();
                else if (signal === 'NewStatus')
                    this._setStatus(params.deepUnpack()[0]);
                else if (signal.startsWith('New'))
                    this._queueRefresh();
            }));
        await this._refresh();
    }

    _queueRefresh() {
        if (this._refreshId)
            return;
        this._refreshId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, () => {
            this._refreshId = 0;
            this._refresh().catch(e => {
                if (!isCancelled(e))
                    console.warn(`liquid-glass tray: ${this.key}: ${e.message}`);
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    async _refresh() {
        const reply = await dbusCall(this.bus, this.path, 'org.freedesktop.DBus.Properties',
            'GetAll', new GLib.Variant('(s)', [ITEM_IFACE]), '(a{sv})', this._cancellable);
        const dict = reply.get_child_value(0);
        const props = {};
        for (let i = 0; i < dict.n_children(); i++) {
            const entry = dict.get_child_value(i);
            const name = entry.get_child_value(0).get_string()[0];
            const value = entry.get_child_value(1).get_variant();
            if (name.endsWith('Pixmap'))
                props[name] = readPixmaps(value);
            else if (name === 'ToolTip')
                props[name] = value.n_children() >= 4
                    ? [null, null, value.get_child_value(2).get_string()[0], value.get_child_value(3).get_string()[0]]
                    : null;
            else
                props[name] = value.recursiveUnpack();
        }
        this.props = props;

        if (props.Menu && props.Menu !== '/' && props.Menu !== this._menuPath) {
            this._dbusMenu?.destroy();
            this._menuPath = props.Menu;
            this._dbusMenu = new DBusMenu(this.bus, props.Menu, () => this._rebuildMenu());
            this._dbusMenu.refresh().catch(e => {
                if (!isCancelled(e))
                    console.warn(`liquid-glass tray: ${this.key} menu: ${e.message}`);
            });
        }
        this._updateIcon();
        this.button.accessible_name = this.title;
        const wasReady = this.ready;
        this.ready = true;
        this._tray.itemChanged(this, !wasReady);
    }

    _setStatus(status) {
        if (this.props.Status === status)
            return;
        this.props.Status = status;
        this._updateIcon();
        this._tray.itemChanged(this, false);
    }

    _updateIcon() {
        const p = this.props;
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        let gicon = null;
        if (this.needsAttention) {
            gicon = iconFromName(p.AttentionIconName, p.IconThemePath) ??
                iconFromPixmaps(p.AttentionIconPixmap, ICON_SIZE * scale);
        }
        gicon ??= iconFromName(p.IconName, p.IconThemePath) ??
            iconFromPixmaps(p.IconPixmap, ICON_SIZE * scale);
        this.gicon = gicon ?? new Gio.ThemedIcon({name: 'application-x-executable-symbolic'});
        this.button.icon.gicon = this.gicon;
        this.tile?.icon && (this.tile.icon.gicon = this.gicon);
        if (this.needsAttention)
            this.button.add_style_class_name('lg-attention');
        else
            this.button.remove_style_class_name('lg-attention');
    }

    // ---- input ----
    handleEvent(event, actor) {
        const type = event.type();
        if (type === Clutter.EventType.BUTTON_PRESS) {
            const [x, y] = event.get_coords();
            this._tray.hideTooltip();
            switch (event.get_button()) {
            case Clutter.BUTTON_PRIMARY:
                this.activate(x, y, actor);
                return Clutter.EVENT_STOP;
            case Clutter.BUTTON_MIDDLE:
                this._call('SecondaryActivate', x, y);
                return Clutter.EVENT_STOP;
            case Clutter.BUTTON_SECONDARY:
                this.toggleMenu(actor);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_STOP;
        }
        if (type === Clutter.EventType.TOUCH_BEGIN) {
            this.toggleMenu(actor);
            return Clutter.EVENT_STOP;
        }
        if (type === Clutter.EventType.SCROLL) {
            let dx = 0, dy = 0;
            switch (event.get_scroll_direction()) {
            case Clutter.ScrollDirection.UP: dy = -1; break;
            case Clutter.ScrollDirection.DOWN: dy = 1; break;
            case Clutter.ScrollDirection.LEFT: dx = -1; break;
            case Clutter.ScrollDirection.RIGHT: dx = 1; break;
            case Clutter.ScrollDirection.SMOOTH:
                [dx, dy] = event.get_scroll_delta();
                break;
            }
            if (dy)
                this._scroll(Math.round(dy * 120), 'vertical');
            if (dx)
                this._scroll(Math.round(dx * 120), 'horizontal');
            return Clutter.EVENT_STOP;
        }
        return null;
    }

    _call(method, x, y) {
        return dbusCall(this.bus, this.path, ITEM_IFACE, method,
            new GLib.Variant('(ii)', [Math.round(x), Math.round(y)]), null, this._cancellable);
    }

    _scroll(delta, orientation) {
        dbusCall(this.bus, this.path, ITEM_IFACE, 'Scroll',
            new GLib.Variant('(is)', [delta, orientation]), null, this._cancellable).catch(() => {});
    }

    async activate(x, y, actor) {
        if (this.props.ItemIsMenu && this._dbusMenu) {
            this.toggleMenu(actor);
            return;
        }
        try {
            await this._call('Activate', x, y);
        } catch (e) {
            if (isCancelled(e))
                return;
            // libappindicator items have no Activate: show the menu instead
            if (this._dbusMenu)
                this.toggleMenu(actor);
            else
                this._call('ContextMenu', x, y).catch(() => {});
        }
    }

    toggleMenu(actor) {
        if (this.menu.isOpen) {
            this.menu.close();
            return;
        }
        // in the overflow flyout the panel button is hidden: hang the menu
        // off the chevron instead
        this.menu.sourceActor = actor?.is_mapped() && actor !== this.tile
            ? actor : this._tray.anchorFor(this);
        this.menu.open(true);
    }

    async _onMenuOpening() {
        if (!this._dbusMenu)
            return;
        const changed = await this._dbusMenu.aboutToShow(0);
        if (changed || !this._dbusMenu.layout)
            await this._dbusMenu.refresh().catch(() => {});
    }

    _buildMenu() {
        this._section = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._section);
        this._sep = new PopupMenu.PopupSeparatorMenuItem();
        this.menu.addMenuItem(this._sep);
        this._pin = new PopupMenu.PopupImageMenuItem('', 'view-pin-symbolic');
        this._pin.add_style_class_name('lg-tray-pin-item');
        this._pin.connect('activate', () =>
            this._tray.setOnPanel(this, !this._tray.isOnPanel(this)));
        this.menu.addMenuItem(this._pin);
        this.refreshMenu();
    }

    _rebuildMenu() {
        this._section.removeAll();
        const nodes = this._dbusMenu?.layout?.children ?? [];
        fillMenu(this._section, nodes, this._dbusMenu);
        this._sep.visible = nodes.length > 0;
    }

    refreshMenu() {
        const onPanel = this._tray.isOnPanel(this);
        this._pin.label.text = onPanel ? 'Скрыть в меню переполнения' : 'Показывать на панели';
        this._pin.setIcon(onPanel ? 'go-up-symbolic' : 'view-pin-symbolic');
    }

    destroy() {
        this._cancellable.cancel();
        if (this._refreshId)
            GLib.source_remove(this._refreshId);
        this._refreshId = 0;
        this._subs.forEach(id => Gio.DBus.session.signal_unsubscribe(id));
        this._subs = [];
        this._dbusMenu?.destroy();
        this._dbusMenu = null;
        this.tile?.destroy();
        this.tile = null;
        this.button.destroy();
    }
}

// ---------------------------------------------------------------------------
export class TrayModule {
    constructor(glass, settings, ext) {
        this._glass = glass;
        this._settings = settings;
        this._ext = ext;
        this._items = new Map();
        this._pills = settings.get_boolean('panel-pills');

        this._box = new St.BoxLayout({
            style_class: 'lg-tray',
            y_align: Clutter.ActorAlign.FILL,
            visible: false,
        });

        // the chevron that opens the overflow flyout (Windows' "^")
        this._chevron = new PanelMenu.Button(0.5, 'Скрытые значки', false);
        this._chevron.add_style_class_name('lg-tray-chevron');
        this._chevronIcon = new St.Icon({
            icon_name: 'pan-down-symbolic',
            style_class: 'system-status-icon',
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
        });
        this._chevron.add_child(this._chevronIcon);
        this._chevron.menu.actor.add_style_class_name('lg-tray-overflow');
        this._buildOverflowMenu();
        this._chevron.menu.connect('open-state-changed', (_m, open) => {
            this._chevronIcon.ease({
                rotation_angle_z: open ? 180 : 0,
                duration: 180,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
            if (open)
                this._fillOverflow();
        });
        Main.panel.menuManager.addMenu(this._chevron.menu);
        this._box.add_child(this._chevron.container);
        this._attachPill(this._chevron);

        this._tooltip = new St.Label({style_class: 'lg-tray-tooltip', visible: false});
        Main.layoutManager.uiGroup.add_child(this._tooltip);

        this._placeBox();
        settings.connectObject(
            'changed::tray-position', () => this._placeBox(),
            'changed::tray-show-all', () => this._sync(),
            'changed::tray-new-visible', () => this._sync(),
            'changed::tray-pinned', () => this._sync(),
            'changed::tray-hidden', () => this._sync(),
            this);

        this._watcher = new Watcher(
            (bus, path, key) => this._addItem(bus, path, key),
            key => this._removeItem(key));
    }

    _attachPill(button) {
        if (!this._pills)
            return;
        this._glass.attach(button, 'pill', {
            radius: (w, h) => h / 2,
            visibleWhen: () => button.hover || button.menu?.isOpen,
        });
        button.connectObject('notify::hover', () => this._glass.queueSync(), this);
        button.menu?.connectObject?.('open-state-changed', () => this._glass.queueSync(), this);
    }

    _placeBox() {
        const pos = this._settings.get_string('tray-position');
        const panel = Main.panel;
        this._box.get_parent()?.remove_child(this._box);
        if (pos === 'left') {
            panel._leftBox.add_child(this._box);
        } else if (pos === 'center') {
            panel._centerBox.add_child(this._box);
        } else {
            panel._rightBox.insert_child_at_index(this._box, 0);
        }
        this._box.remove_style_class_name('lg-tray-left');
        this._box.remove_style_class_name('lg-tray-center');
        this._box.remove_style_class_name('lg-tray-right');
        this._box.add_style_class_name(`lg-tray-${pos}`);
    }

    // ---- items ----
    _addItem(bus, path, key) {
        if (this._items.has(key))
            return;
        const item = new TrayItem(this, bus, path, key);
        this._items.set(key, item);
        item.button.container.hide();
        this._box.add_child(item.button.container);
        this._attachPill(item.button);
        item.button.connectObject('notify::hover', () => {
            if (item.button.hover)
                this._queueTooltip(item, item.button);
            else
                this.hideTooltip();
        }, this);
    }

    _removeItem(key) {
        const item = this._items.get(key);
        if (!item)
            return;
        this._items.delete(key);
        this.hideTooltip();
        item.destroy();
        this._sync();
    }

    itemChanged(item, first) {
        if (first)
            this._remember(item);
        this._sync();
    }

    _remember(item) {
        const known = this._settings.get_strv('tray-known');
        const entry = `${item.id}\t${item.title}`;
        const idx = known.findIndex(k => k.split('\t')[0] === item.id);
        if (idx >= 0 && known[idx] === entry)
            return;
        if (idx >= 0)
            known[idx] = entry;
        else
            known.push(entry);
        this._settings.set_strv('tray-known', known);
    }

    isOnPanel(item) {
        const s = this._settings;
        if (s.get_boolean('tray-show-all'))
            return true;
        if (s.get_strv('tray-pinned').includes(item.id))
            return true;
        if (s.get_strv('tray-hidden').includes(item.id))
            return false;
        if (item.passive)
            return false;
        return s.get_boolean('tray-new-visible');
    }

    setOnPanel(item, onPanel) {
        const s = this._settings;
        const pinned = s.get_strv('tray-pinned').filter(id => id !== item.id);
        const hidden = s.get_strv('tray-hidden').filter(id => id !== item.id);
        (onPanel ? pinned : hidden).push(item.id);
        s.set_strv('tray-pinned', pinned);
        s.set_strv('tray-hidden', hidden);
    }

    anchorFor(item) {
        return this.isOnPanel(item) && item.button.is_mapped() ? item.button : this._chevron;
    }

    _sync() {
        let nPanel = 0, nOverflow = 0, attention = false;
        for (const item of this._items.values()) {
            if (!item.ready) {
                item.button.container.hide();
                continue;
            }
            const show = this.isOnPanel(item);
            item.button.container.visible = show;
            if (show) {
                nPanel++;
            } else {
                nOverflow++;
                attention ||= item.needsAttention;
            }
            item.refreshMenu();
        }
        this._chevron.container.visible = nOverflow > 0;
        if (attention)
            this._chevron.add_style_class_name('lg-attention');
        else
            this._chevron.remove_style_class_name('lg-attention');
        this._box.visible = nPanel + nOverflow > 0;
        if (this._chevron.menu.isOpen)
            this._fillOverflow();
        if (nOverflow === 0)
            this._chevron.menu.close();
    }

    // ---- overflow flyout ----
    _buildOverflowMenu() {
        const menu = this._chevron.menu;
        this._gridItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        this._gridItem.add_style_class_name('lg-tray-grid-item');
        this._grid = new St.Widget({
            style_class: 'lg-tray-grid',
            layout_manager: new Clutter.GridLayout({orientation: Clutter.Orientation.HORIZONTAL}),
            x_expand: true,
        });
        this._gridItem.add_child(this._grid);
        menu.addMenuItem(this._gridItem);
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const hint = new PopupMenu.PopupMenuItem(
            'ЛКМ — открыть · ПКМ — меню · СКМ — доп. действие', {reactive: false});
        hint.add_style_class_name('lg-tray-hint');
        menu.addMenuItem(hint);
        const prefs = new PopupMenu.PopupImageMenuItem('Настроить значки…', 'emblem-system-symbolic');
        prefs.connect('activate', () => {
            try {
                this._ext?.openPreferences();
            } catch (e) {
                logError(e, 'liquid-glass tray');
            }
        });
        menu.addMenuItem(prefs);
    }

    _fillOverflow() {
        this._grid.destroy_all_children();
        const layout = this._grid.layout_manager;
        let i = 0;
        for (const item of this._items.values()) {
            if (!item.ready || this.isOnPanel(item))
                continue;
            const icon = new St.Icon({gicon: item.gicon, icon_size: 24, style_class: 'lg-tray-tile-icon'});
            const tile = new St.Button({
                style_class: 'lg-tray-tile',
                child: icon,
                can_focus: true,
                track_hover: true,
                button_mask: St.ButtonMask.ONE | St.ButtonMask.TWO | St.ButtonMask.THREE,
                accessible_name: item.title,
            });
            if (item.needsAttention)
                tile.add_style_class_name('lg-attention');
            tile.icon = icon;
            tile.connect('destroy', () => {
                if (item.tile === tile)
                    item.tile = null;
            });
            item.tile = tile;
            tile.connect('button-press-event', (_a, event) => {
                const button = event.get_button();
                const [x, y] = event.get_coords();
                this.hideTooltip();
                if (button === Clutter.BUTTON_SECONDARY) {
                    this._chevron.menu.close();
                    item.toggleMenu(this._chevron);
                } else if (button === Clutter.BUTTON_MIDDLE) {
                    item._call('SecondaryActivate', x, y).catch(() => {});
                } else {
                    this._chevron.menu.close();
                    item.activate(x, y, this._chevron);
                }
                return Clutter.EVENT_STOP;
            });
            tile.connect('key-press-event', (_a, event) => {
                const sym = event.get_key_symbol();
                if (sym === Clutter.KEY_Return || sym === Clutter.KEY_space || sym === Clutter.KEY_KP_Enter) {
                    this._chevron.menu.close();
                    item.activate(0, 0, this._chevron);
                    return Clutter.EVENT_STOP;
                }
                if (sym === Clutter.KEY_Menu) {
                    this._chevron.menu.close();
                    item.toggleMenu(this._chevron);
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            });
            tile.connect('scroll-event', (_a, event) => item.handleEvent(event, tile) ?? Clutter.EVENT_PROPAGATE);
            tile.connect('notify::hover', () => {
                if (tile.hover)
                    this._queueTooltip(item, tile);
                else
                    this.hideTooltip();
            });
            layout.attach(tile, i % OVERFLOW_COLUMNS, Math.floor(i / OVERFLOW_COLUMNS), 1, 1);
            i++;
        }
    }

    // ---- tooltips ----
    _queueTooltip(item, actor) {
        this.hideTooltip();
        this._tooltipId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TOOLTIP_DELAY, () => {
            this._tooltipId = 0;
            const text = item.tooltip;
            if (!text || !actor.is_mapped() || !actor.hover || item.menu.isOpen)
                return GLib.SOURCE_REMOVE;
            const tip = this._tooltip;
            tip.text = text;
            const ui = Main.layoutManager.uiGroup;
            ui.set_child_above_sibling(tip, null);
            const [ax, ay] = actor.get_transformed_position();
            const [aw, ah] = actor.get_transformed_size();
            const [, tw] = tip.get_preferred_width(-1);
            const mon = Main.layoutManager.findMonitorForActor(actor) ?? Main.layoutManager.primaryMonitor;
            const x = Math.max(mon.x + 6, Math.min(ax + aw / 2 - tw / 2, mon.x + mon.width - tw - 6));
            tip.set_position(Math.round(x), Math.round(ay + ah + 6));
            tip.opacity = 0;
            tip.show();
            tip.ease({opacity: 255, duration: 120, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            return GLib.SOURCE_REMOVE;
        });
    }

    hideTooltip() {
        if (this._tooltipId)
            GLib.source_remove(this._tooltipId);
        this._tooltipId = 0;
        if (this._tooltip?.visible) {
            this._tooltip.remove_all_transitions();
            this._tooltip.hide();
        }
    }

    destroy() {
        this._settings.disconnectObject(this);
        this.hideTooltip();
        this._watcher.destroy();
        this._watcher = null;
        for (const item of this._items.values()) {
            item.button.disconnectObject(this);
            item.menu.disconnectObject?.(this);
            this._glass.detach(item.button);
            item.destroy();
        }
        this._items.clear();
        this._chevron.disconnectObject(this);
        this._chevron.menu.disconnectObject?.(this);
        this._glass.detach(this._chevron);
        this._chevron.destroy();
        this._tooltip.destroy();
        this._box.destroy();
    }
}
