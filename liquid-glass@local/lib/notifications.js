// Clearer notification stacks in the notification list.
//
// GNOME groups notifications per app.  Stock, an expanded group's header is
// a bare title plus a small round icon button, and a collapsed stack gives
// no hint how many notifications it hides.  Here:
//   * the expanded group header shows the app's icon, name and count, with
//     labelled "Свернуть" (collapse) and "Очистить" (clear) buttons;
//   * a collapsed stack carries a "+N" badge next to the app name;
//   * app icons in message headers are shown in colour, not as glyphs;
//   * close / expand / action buttons get distinct, larger targets (CSS).

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageList from 'resource:///org/gnome/shell/ui/messageList.js';

function pluralNotifications(n) {
    const m10 = n % 10, m100 = n % 100;
    if (m10 === 1 && m100 !== 11)
        return `${n} уведомление`;
    if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14))
        return `${n} уведомления`;
    return `${n} уведомлений`;
}

function labelledButton(styleClass, iconName, text) {
    const box = new St.BoxLayout({style_class: 'lg-group-button-box', y_align: Clutter.ActorAlign.CENTER});
    box.add_child(new St.Icon({icon_name: iconName, style_class: 'lg-group-button-icon'}));
    box.add_child(new St.Label({text, y_align: Clutter.ActorAlign.CENTER}));
    return new St.Button({
        style_class: `lg-group-button ${styleClass}`,
        child: box,
        can_focus: true,
        y_align: Clutter.ActorAlign.CENTER,
    });
}

export class NotificationsModule {
    constructor() {
        this._inj = new InjectionManager();
        this._groups = new Set();
        const self = this;

        Main.layoutManager.uiGroup.add_style_class_name('lg-notif');

        const proto = MessageList.NotificationMessageGroup.prototype;
        this._inj.overrideMethod(proto, '_updateStackedMessagesFade', orig => function (...args) {
            const ret = orig.apply(this, args);
            try {
                self._decorate(this);
            } catch (e) {
                logError(e, 'liquid-glass notifications');
            }
            return ret;
        });

        // groups that already exist
        const view = Main.panel.statusArea.dateMenu?._messageList?._messageView;
        view?._notificationSourceToGroup?.forEach(g => this._decorate(g));
    }

    _count(group) {
        return group._notificationToMessage?.size ?? 0;
    }

    _decorate(group) {
        if (!group._lgDecor) {
            const header = group._headerBox;
            const title = header.get_first_child();
            const icon = new St.Icon({
                style_class: 'lg-group-icon',
                fallback_icon_name: 'application-x-executable-symbolic',
                y_align: Clutter.ActorAlign.CENTER,
            });
            const iconBinding = group.source.bind_property('icon', icon, 'gicon',
                GObject.BindingFlags.SYNC_CREATE);
            header.insert_child_at_index(icon, 0);

            const count = new St.Label({style_class: 'lg-group-count', y_align: Clutter.ActorAlign.CENTER});
            header.insert_child_above(count, title);

            const collapse = group._unexpandButton;
            const collapseBox = new St.BoxLayout({style_class: 'lg-group-button-box', y_align: Clutter.ActorAlign.CENTER});
            collapseBox.add_child(new St.Icon({icon_name: 'group-collapse-symbolic', style_class: 'lg-group-button-icon'}));
            collapseBox.add_child(new St.Label({text: 'Свернуть', y_align: Clutter.ActorAlign.CENTER}));
            collapse.set_child(collapseBox);
            collapse.add_style_class_name('lg-group-button');
            collapse.add_style_class_name('lg-group-collapse');
            collapse.x_expand = true;
            collapse.x_align = Clutter.ActorAlign.END;

            const clear = labelledButton('lg-group-clear', 'edit-clear-all-symbolic', 'Очистить');
            clear.connect('clicked', () => group.close());
            header.add_child(clear);

            group._lgDecor = {icon, iconBinding, count, clear};
            group.connectObject(
                'notify::expanded', () => this._decorate(group),
                'destroy', () => this._groups.delete(group),
                this);
            this._groups.add(group);
        }

        const n = this._count(group);
        const {count} = group._lgDecor;
        count.text = `${n}`;
        count.accessible_name = pluralNotifications(n);

        // "+N" badge on the top card of a collapsed stack
        const items = group.get_children().filter(c => c.child instanceof MessageList.Message);
        const collapsed = !group.expanded && n > 1;
        items.forEach((item, idx) => {
            const message = item.child;
            const badge = this._badgeFor(message);
            const show = collapsed && idx === 0;
            badge.visible = show;
            if (show)
                badge.text = `+${n - 1}`;
            if (collapsed && idx === 0)
                message.add_style_class_name('lg-stack-top');
            else
                message.remove_style_class_name('lg-stack-top');
            // Glass cards are translucent: in a collapsed stack the text and
            // buttons of the cards underneath would show through the top
            // one.  Only their edges should peek out.
            const content = message.get_child();
            const opacity = collapsed && idx > 0 ? 0 : 255;
            if (content && content.opacity !== opacity) {
                content.remove_transition('opacity');
                content.ease({
                    opacity,
                    duration: opacity ? 200 : 0,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            }
        });
    }

    _badgeFor(message) {
        if (message._lgBadge)
            return message._lgBadge;
        const headerContent = message._header?.get_child_at_index(1);
        const badge = new St.Label({
            style_class: 'lg-stack-badge',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        if (headerContent)
            headerContent.insert_child_at_index(badge, 1);
        message._lgBadge = badge;
        return badge;
    }

    _undecorate(group) {
        const d = group._lgDecor;
        if (!d)
            return;
        group.disconnectObject(this);
        d.iconBinding.unbind();
        d.icon.destroy();
        d.count.destroy();
        d.clear.destroy();
        const collapse = group._unexpandButton;
        collapse.set_child(null);
        collapse.icon_name = 'group-collapse-symbolic';
        collapse.remove_style_class_name('lg-group-button');
        collapse.remove_style_class_name('lg-group-collapse');
        for (const item of group.get_children()) {
            const message = item.child;
            if (message?._lgBadge) {
                message._lgBadge.destroy();
                delete message._lgBadge;
            }
            message?.remove_style_class_name?.('lg-stack-top');
            const content = message?.get_child?.();
            if (content) {
                content.remove_transition('opacity');
                content.opacity = 255;
            }
        }
        delete group._lgDecor;
    }

    destroy() {
        this._inj.clear();
        for (const g of this._groups)
            this._undecorate(g);
        this._groups.clear();
        Main.layoutManager.uiGroup.remove_style_class_name('lg-notif');
    }
}
