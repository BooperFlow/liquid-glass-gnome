// Top bar, macOS Tahoe style: fully transparent menu bar, items get a
// clear-glass capsule while hovered or open, the focused app's name on the
// left (with its app menu), the clock on the far right.

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import {AppMenu} from 'resource:///org/gnome/shell/ui/appMenu.js';

const AppNameButton = GObject.registerClass(
class LiquidGlassAppName extends PanelMenu.Button {
    _init() {
        super._init(0.0, 'Liquid Glass App Name', false);
        this.add_style_class_name('lg-app-name');
        this._label = new St.Label({
            style_class: 'lg-app-name-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._label);
        this.label_actor = this._label;

        this._appMenu = new AppMenu(this, St.Side.TOP);
        this.setMenu(this._appMenu);

        this._tracker = Shell.WindowTracker.get_default();
        this._tracker.connectObject('notify::focus-app', () => this._sync(), this);
        Main.overview.connectObject(
            'showing', () => this._sync(),
            'hidden', () => this._sync(),
            this);
        this._sync();
    }

    _sync() {
        const app = Main.overview.visible ? null : this._tracker.focus_app;
        this._appMenu.setApp(app);
        if (app) {
            this._label.text = app.get_name();
            this.show();
        } else {
            this._label.text = '';
            this.hide();
        }
    }

    _onDestroy() {
        this._tracker.disconnectObject(this);
        Main.overview.disconnectObject(this);
        super._onDestroy();
    }
});

export class PanelModule {
    constructor(glass, settings) {
        this._glass = glass;
        this._settings = settings;
        this._buttons = new Set();
        const panel = Main.panel;

        if (settings.get_boolean('panel-transparent'))
            panel.add_style_class_name('lg-panel');

        // the system indicators (network, sound, battery) may keep their
        // capsule at rest, as one highlighted group
        this._statusPill = settings.get_boolean('panel-status-pill');
        this._hoverPills = settings.get_boolean('panel-pills');

        if (this._hoverPills) {
            for (const box of [panel._leftBox, panel._centerBox, panel._rightBox]) {
                box.get_children().forEach(c => this._watchContainer(c));
                box.connectObject('child-added', (_b, c) => this._watchContainer(c), this);
            }
        } else if (this._statusPill) {
            const qs = panel.statusArea.quickSettings;
            if (qs)
                this._watchContainer(qs.container);
        }

        if (settings.get_boolean('panel-clock-right'))
            this._moveClock();

        if (settings.get_boolean('panel-app-name')) {
            this._appName = new AppNameButton();
            panel.addToStatusArea('lg-app-name', this._appName, 1, 'left');
            this._watchContainer(this._appName.container);
        }
    }

    _watchContainer(container) {
        // status-area items live inside a bin container; find the button
        const button = container.child ?? container.get_first_child?.();
        if (!button || this._buttons.has(button) ||
            !button.has_style_class_name?.('panel-button'))
            return;
        this._buttons.add(button);
        const menu = button.menu;
        const always = this._statusPill && button === Main.panel.statusArea.quickSettings;
        this._glass.attach(button, 'pill', {
            radius: (w, h) => h / 2,
            // ...and while its menu is still flowing back into it.  Mapped,
            // not visible: the Quick Settings box pointer starts out visible
            // inside a hidden container, which lit its capsule until the
            // menu was opened once.
            visibleWhen: () => always || button.hover || button.has_style_pseudo_class('checked') ||
                (menu && (menu.isOpen || menu._boxPointer?.mapped)),
        });
        button.connectObject(
            'notify::hover', () => this._glass.queueSync(),
            'destroy', () => this._buttons.delete(button),
            this);
        menu?.connectObject?.('open-state-changed', () => this._glass.queueSync(), this);
    }

    _moveClock() {
        const dm = Main.panel.statusArea.dateMenu;
        if (!dm)
            return;
        const c = dm.container;
        const from = c.get_parent();
        if (from !== Main.panel._centerBox)
            return;
        this._clockOrigin = {parent: from, index: from.get_children().indexOf(c)};
        from.remove_child(c);
        Main.panel._rightBox.add_child(c);
        dm.add_style_class_name('lg-clock');
    }

    _restoreClock() {
        if (!this._clockOrigin)
            return;
        const dm = Main.panel.statusArea.dateMenu;
        const c = dm.container;
        c.get_parent()?.remove_child(c);
        const {parent, index} = this._clockOrigin;
        parent.insert_child_at_index(c, Math.min(index, parent.get_n_children()));
        dm.remove_style_class_name('lg-clock');
        this._clockOrigin = null;
    }

    destroy() {
        const panel = Main.panel;
        for (const box of [panel._leftBox, panel._centerBox, panel._rightBox])
            box.disconnectObject(this);
        for (const b of this._buttons) {
            b.disconnectObject(this);
            b.menu?.disconnectObject?.(this);
            this._glass.detach(b);
        }
        this._buttons.clear();
        this._restoreClock();
        if (this._appName) {
            this._appName.destroy();
            this._appName = null;
        }
        panel.remove_style_class_name('lg-panel');
    }
}
