// Glass for transient shell surfaces: menus, Control Center (quick
// settings), notification banners, OSDs, the app/window switchers, modal
// dialogs, app folders, and the overview's dash and search field.
//
// Most of these are created on demand, so we wrap the method that shows
// them (restored on disable) and attach glass the first time they appear.

import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as SwitcherPopup from 'resource:///org/gnome/shell/ui/switcherPopup.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as AppDisplay from 'resource:///org/gnome/shell/ui/appDisplay.js';
import * as OsdWindow from 'resource:///org/gnome/shell/ui/osdWindow.js';
import * as WorkspaceSwitcherPopup from 'resource:///org/gnome/shell/ui/workspaceSwitcherPopup.js';

export class OverlaysModule {
    constructor(glass, settings) {
        this._glass = glass;
        this._inj = new InjectionManager();
        const g = glass;
        const after = (proto, name, fn) => {
            this._inj.overrideMethod(proto, name, orig => function (...args) {
                const ret = orig.apply(this, args);
                try {
                    fn(this);
                } catch (e) {
                    logError(e, `liquid-glass: ${name}`);
                }
                return ret;
            });
        };

        if (settings.get_boolean('glass-menus')) {
            const attachMenu = menu => {
                const box = menu.box;
                if (!box)
                    return;
                const isControl = box.has_style_class_name('quick-settings');
                if (isControl)
                    attachControl(menu);
                else
                    g.attach(box, 'menu');
            };
            // Control Center: the drop-down panels (Wi-Fi, Bluetooth, power
            // mode, sound output...) are QuickToggleMenus living in an
            // overlay that is a sibling of the panel's boxpointer, inside
            // the menu's fixed 0x0 actor.  Hosting the glass in that actor
            // stacks it as: panel glass, panel, drop-down glass, drop-downs.
            const attachControl = menu => {
                if (menu._overlay) {
                    menu.actor._lgHost = true;
                    this._controlActors.add(menu.actor);
                }
                g.attach(menu.box, 'control');
                for (const child of menu._overlay?.get_children() ?? []) {
                    const sub = child._delegate?.box;
                    if (sub?.has_style_class_name('quick-toggle-menu'))
                        g.attach(sub, 'submenu');
                }
            };
            this._controlActors = new Set();
            after(PopupMenu.PopupMenu.prototype, 'open', attachMenu);
            // menus that are already open right now
            Main.panel.menuManager._menus?.forEach?.(m => m.isOpen && attachMenu(m));
        }

        if (settings.get_boolean('glass-notifications')) {
            after(MessageTray.MessageTray.prototype, '_showNotification', tray => {
                if (tray._banner)
                    g.attach(tray._banner, 'notification');
            });
        }

        if (settings.get_boolean('glass-osd')) {
            after(OsdWindow.OsdWindow.prototype, 'show', osd => {
                g.attach(osd._hbox, 'osd');
            });
        }

        if (settings.get_boolean('glass-switcher')) {
            after(SwitcherPopup.SwitcherPopup.prototype, 'show', popup => {
                if (popup._switcherList)
                    g.attach(popup._switcherList, 'switcher');
            });
            after(WorkspaceSwitcherPopup.WorkspaceSwitcherPopup.prototype, 'display', popup => {
                if (popup._list)
                    g.attach(popup._list, 'switcher');
            });
        }

        if (settings.get_boolean('glass-dialogs')) {
            after(ModalDialog.ModalDialog.prototype, 'open', dialog => {
                const box = dialog.dialogLayout?._dialog;
                if (!box)
                    return;
                // Host the glass inside the dialog so the dimming lightbox
                // stays on top of the desktop but under the glass.
                dialog._lgHost = true;
                g.attach(box, 'dialog');
            });
            after(AppDisplay.AppFolderDialog.prototype, 'popup', dialog => {
                g.attach(dialog._viewBox, 'folder');
            });
        }

        if (settings.get_boolean('glass-overview')) {
            const ov = Main.overview;
            g.attach(ov.dash._background, 'dock');
            ov.dash.add_style_class_name('lg-dock');
            if (ov.searchEntry)
                g.attach(ov.searchEntry, 'search');
            this._overviewDash = ov.dash;
            this._search = ov.searchEntry;
        }
    }

    destroy() {
        this._inj.clear();
        if (this._overviewDash) {
            this._glass.detach(this._overviewDash._background);
            this._overviewDash.remove_style_class_name('lg-dock');
        }
        if (this._search)
            this._glass.detach(this._search);
        this._controlActors?.forEach(a => delete a._lgHost);
        this._controlActors?.clear();
        // Dialog hosts: the flag is harmless once glass is gone, but tidy up.
        Main.layoutManager.modalDialogGroup.get_children()
            .forEach(d => delete d._lgHost);
    }
}
