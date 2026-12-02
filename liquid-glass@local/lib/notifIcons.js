// Notifications as app icons in the top bar, like Android's status bar: one
// icon per app with notifications in the list, newest first, with a count,
// "+N" past the limit.  Left click opens the notification list (or the
// newest notification of that app), middle click dismisses that app's
// notifications.  Everything else is a setting: which notifications count,
// where, how many, size, colour or monochrome, apps left out, Do Not
// Disturb, and GNOME's own dot by the clock.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import {disableButtonClickGesture} from './compat.js';
import {T} from './l10n.js';

// the app id the notification settings use, or the title for others
export const sourceKey = source => {
    const id = source.policy?.id;
    return id && id !== 'generic' ? id : source.title ?? '';
};

const NotifButton = GObject.registerClass(
class LiquidGlassNotifIconsButton extends PanelMenu.Button {
    _init(module) {
        super._init(0.5, T.nNotifications, true);
        this._module = module;
        disableButtonClickGesture(this);
        this.add_style_class_name('lg-notif-icons');
        this.box = new St.BoxLayout({style_class: 'lg-notif-icons-box', y_align: Clutter.ActorAlign.CENTER});
        this.add_child(this.box);
    }

    vfunc_event(event) {
        if (event.type() === Clutter.EventType.BUTTON_RELEASE ||
            event.type() === Clutter.EventType.TOUCH_END) {
            this._module._click(event);
            return Clutter.EVENT_STOP;
        }
        return super.vfunc_event(event);
    }
});

export class NotificationIconsModule {
    constructor(glass, settings) {
        this._settings = settings;
        this._notifSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
        this._sources = new Set();
        this._shown = [];

        this._button = new NotifButton(this);
        this._place();

        const tray = Main.messageTray;
        tray.connectObject(
            'source-added', (_t, s) => this._watch(s),
            'source-removed', (_t, s) => this._unwatch(s), this);
        tray.getSources().forEach(s => this._watch(s));

        settings.connectObject('changed', (_s, key) => {
            if (key === 'notif-icons-position')
                this._place();
            if (key.startsWith('notif-icons-'))
                this._queue();
        }, this);
        this._notifSettings.connectObject('changed::show-banners', () => this._queue(), this);
        this._render();
    }

    _place() {
        const panel = Main.panel;
        const c = this._button.container;
        c.get_parent()?.remove_child(c);
        const pos = this._settings.get_string('notif-icons-position');
        const clock = panel.statusArea.dateMenu?.container;
        const clockBox = clock?.get_parent();
        if (pos === 'left') {
            panel._leftBox.add_child(c);
        } else if (pos === 'center') {
            const kids = panel._centerBox.get_children();
            const i = kids.indexOf(clock);
            panel._centerBox.insert_child_at_index(c, i >= 0 ? i : kids.length);
        } else if (pos === 'clock' && clockBox) {
            clockBox.insert_child_at_index(c, clockBox.get_children().indexOf(clock));
        } else {
            const box = panel._rightBox;
            const qs = panel.statusArea.quickSettings?.container;
            const i = box.get_children().indexOf(qs);
            box.insert_child_at_index(c, i >= 0 ? i : 0);
        }
    }

    _watch(source) {
        if (this._sources.has(source))
            return;
        this._sources.add(source);
        source.connectObject('notify::count', () => this._queue(),
            'notify::icon', () => this._queue(),
            'notify::title', () => this._queue(), this);
        this._queue();
    }

    _unwatch(source) {
        if (!this._sources.delete(source))
            return;
        source.disconnectObject(this);
        this._queue();
    }

    // many notifications at once: one redraw
    _queue() {
        if (this._idle)
            return;
        this._idle = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._idle = 0;
            this._render();
            return GLib.SOURCE_REMOVE;
        });
    }

    _visibleSources() {
        const s = this._settings;
        const unseen = s.get_string('notif-icons-which') === 'unseen';
        const hidden = new Set(s.get_strv('notif-icons-hidden'));
        const latest = src => Math.max(0, ...src.notifications.map(n => n.datetime?.to_unix() ?? 0));
        return [...this._sources]
            .map(src => ({src, n: unseen ? src.unseenCount : src.count}))
            .filter(x => x.n > 0 && !hidden.has(sourceKey(x.src)))
            .sort((a, b) => latest(b.src) - latest(a.src));
    }

    _render() {
        if (!this._button)
            return;
        const s = this._settings;
        const box = this._button.box;
        box.destroy_all_children();

        const dnd = !this._notifSettings.get_boolean('show-banners');
        const all = this._visibleSources();
        const max = Math.max(1, s.get_int('notif-icons-max'));
        const size = s.get_int('notif-icons-size');
        const mono = s.get_string('notif-icons-style') === 'mono';
        const counts = s.get_boolean('notif-icons-count');
        this._shown = all.slice(0, max);

        for (const {src, n} of this._shown) {
            const cell = new St.Widget({
                layout_manager: new Clutter.BinLayout(),
                style_class: 'lg-notif-icon-cell',
                y_align: Clutter.ActorAlign.CENTER,
            });
            const icon = new St.Icon({
                gicon: src.icon ?? null,
                fallback_icon_name: 'application-x-executable-symbolic',
                icon_size: size,
                style_class: 'lg-notif-icon',
            });
            if (mono)
                icon.add_effect(new Clutter.DesaturateEffect({factor: 1}));
            cell.add_child(icon);
            if (counts && n > 1) {
                cell.add_child(new St.Label({
                    text: n > 99 ? '99+' : `${n}`,
                    style_class: 'lg-notif-count',
                    x_align: Clutter.ActorAlign.END,
                    y_align: Clutter.ActorAlign.START,
                }));
            }
            cell._lgSource = src;
            box.add_child(cell);
        }
        if (all.length > max) {
            box.add_child(new St.Label({
                text: `+${all.length - max}`,
                style_class: 'lg-notif-more',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }

        this._button.visible = this._shown.length > 0 && !(dnd && s.get_boolean('notif-icons-hide-dnd'));
        const total = all.reduce((sum, x) => sum + x.n, 0);
        this._button.accessible_name = `${T.nNotifications}: ${total}`;

        // GNOME's own dot by the clock says the same; its Do Not Disturb
        // icon does not, so that one stays
        const dot = s.get_boolean('notif-icons-hide-dot') && !dnd;
        const dateMenu = Main.panel.statusArea.dateMenu;
        if (dot)
            dateMenu?.add_style_class_name('lg-hide-msg-dot');
        else
            dateMenu?.remove_style_class_name('lg-hide-msg-dot');
    }

    _click(event) {
        const button = event.type() === Clutter.EventType.TOUCH_END ? Clutter.BUTTON_PRIMARY : event.get_button();
        const [x, y] = event.get_coords();
        const cell = this._button.box.get_children().find(c => {
            const [cx, cy] = c.get_transformed_position();
            const [w, h] = c.get_transformed_size();
            return c._lgSource && x >= cx && x < cx + w && y >= cy && y < cy + h;
        });
        const src = cell?._lgSource ?? this._shown[0]?.src;

        if (button === Clutter.BUTTON_MIDDLE) {
            // dismiss that app's notifications
            if (src)
                [...src.notifications].filter(n => !n.resident).forEach(n => n.destroy());
            return;
        }
        if (button === Clutter.BUTTON_PRIMARY && this._settings.get_string('notif-icons-click') === 'app' && src) {
            const newest = [...src.notifications]
                .sort((a, b) => (b.datetime?.to_unix() ?? 0) - (a.datetime?.to_unix() ?? 0))[0];
            if (newest) {
                newest.activate();
                Main.overview.hide();
                return;
            }
        }
        Main.panel.statusArea.dateMenu?.menu.toggle();
    }

    destroy() {
        if (this._idle)
            GLib.source_remove(this._idle);
        this._idle = 0;
        Main.messageTray.disconnectObject(this);
        for (const s of this._sources)
            s.disconnectObject(this);
        this._sources.clear();
        this._settings.disconnectObject(this);
        this._notifSettings.disconnectObject(this);
        this._notifSettings.run_dispose();
        Main.panel.statusArea.dateMenu?.remove_style_class_name('lg-hide-msg-dot');
        this._button.destroy();
        this._button = null;
    }
}
