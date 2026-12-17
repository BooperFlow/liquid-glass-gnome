// Liquid Glass — Apple's Liquid Glass material for GNOME Shell 48–51
// (version differences live in lib/compat.js).
//
// Everything this extension does is undone in disable(): glass actors are
// destroyed, patched methods restored, moved widgets put back, style
// classes removed, and the stylesheet is unloaded by the shell.

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {GlassManager} from './lib/glass.js';
import {PanelModule} from './lib/panel.js';
import {DockModule} from './lib/dock.js';
import {OverlaysModule} from './lib/overlays.js';
import {TrayModule} from './lib/tray.js';
import {CubeModule} from './lib/cube.js';
import {NotificationsModule} from './lib/notifications.js';
import {FilesModule, FilesCss} from './lib/files.js';
import {MotionModule} from './lib/motion.js';
import {SwitchingModule} from './lib/switching.js';
import {WeatherModule} from './lib/weather.js';
import {KittyConf} from './lib/kitty.js';
import {TerminalModule} from './lib/terminal.js';
import {ClipboardModule} from './lib/clipboard.js';
import {NotificationIconsModule} from './lib/notifIcons.js';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const MATERIAL_KEYS = [
    'blur-strength', 'refraction-strength', 'dispersion-strength',
    'tint-strength', 'highlight-strength', 'shadow-strength', 'vibrancy-strength',
];

// Keys the modules follow themselves, without a full rebuild.
const LIVE_KEYS = [
    'tray-position', 'tray-show-all', 'tray-new-visible',
    'tray-pinned', 'tray-hidden', 'tray-known', 'files-blur',
    'super-tab-workspaces', 'alt-tab-windows', 'window-menu-halves',
];

// The weather, clipboard and notification icons follow their own keys; only
// switching them on/off rebuilds.
const OWN_PREFIXES = ['weather-', 'clipboard-', 'notif-icons-'];
const isOwnModuleKey = key => OWN_PREFIXES.some(p => key.startsWith(p)) && !key.endsWith('-enabled');

// Keys that only change the GTK stylesheet of Files.
const FILES_CSS_KEYS = ['files-opacity', 'files-floating-sidebar', 'apps-opacity'];

export default class LiquidGlassExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._syncFilesCss();
        this._syncKitty();
        this._build();
        this._settings.connectObject('changed', (_s, key) => {
            if (MATERIAL_KEYS.includes(key)) {
                this._glass._readStrength();
                this._glass._backdrops.forEach(b => b.applyStyle());
                this._files()?.applyStyle();
                this._glass.queueSync();
            } else if (FILES_CSS_KEYS.includes(key)) {
                this._syncFilesCss();
            } else if (key === 'kitty-opacity') {
                this._syncKitty();
            } else if (!LIVE_KEYS.includes(key) && !isOwnModuleKey(key)) {
                if (key === 'files-glass' || key === 'apps-glass')
                    this._syncFilesCss();
                if (key === 'kitty-glass')
                    this._syncKitty();
                this._teardown();
                this._build();
            }
        }, this);
    }

    _build() {
        const s = this._settings;
        this._glass = new GlassManager(s);
        this._modules = [];
        const add = (Module, key) => {
            if (typeof key === 'function' ? !key() : key && !s.get_boolean(key))
                return;
            try {
                this._modules.push(new Module(this._glass, s, this));
            } catch (e) {
                logError(e, `liquid-glass: ${Module.name}`);
            }
        };
        add(PanelModule);
        add(OverlaysModule);
        add(DockModule, 'dock-enabled');
        add(TrayModule, 'tray-enabled');
        add(WeatherModule, 'weather-enabled');
        add(NotificationIconsModule, 'notif-icons-enabled');
        add(ClipboardModule, 'clipboard-enabled');
        add(CubeModule, () => s.get_string('workspace-animation') !== 'gnome');
        add(NotificationsModule, 'notification-groups');
        add(FilesModule, () => s.get_boolean('files-glass') || s.get_boolean('kitty-glass') ||
            s.get_string('apps-glass') !== 'off');
        add(TerminalModule, 'kitty-terminal');
        // after the modules whose methods it wraps again
        add(MotionModule, 'liquid-motion');
        add(SwitchingModule);

        // the Files glass follows the shell's colour scheme like the rest
        this._glass._iface.connectObject('changed::color-scheme',
            () => this._files()?.applyStyle(), this);
    }

    _files() {
        return this._modules?.find(m => m instanceof FilesModule);
    }

    // The GTK half of the app glass: present exactly while the extension
    // is on and Files or other apps have glass.
    _syncFilesCss() {
        try {
            const s = this._settings;
            if (s.get_boolean('files-glass') || s.get_string('apps-glass') !== 'off')
                FilesCss.install(this._settings);
            else
                FilesCss.uninstall();
        } catch (e) {
            logError(e, 'liquid-glass: files css');
        }
    }

    // The same for kitty: its configuration is translucent only while there
    // is glass behind it.
    _syncKitty() {
        try {
            if (this._settings.get_boolean('kitty-glass'))
                KittyConf.install(this._settings);
            else
                KittyConf.uninstall();
        } catch (e) {
            logError(e, 'liquid-glass: kitty.conf');
        }
    }

    _teardown() {
        for (const m of (this._modules ?? []).reverse()) {
            try {
                m.destroy();
            } catch (e) {
                logError(e, 'liquid-glass: teardown');
            }
        }
        this._modules = [];
        this._glass?._iface.disconnectObject(this);
        this._glass?.destroy();
        this._glass = null;
    }

    disable() {
        this._settings?.disconnectObject(this);
        this._teardown();
        // The screen lock disables extensions too; keep Files' stylesheet
        // then, or every lock would leave open Files windows without glass.
        if (!Main.sessionMode.isLocked) {
            try {
                FilesCss.uninstall();
            } catch (e) {
                logError(e, 'liquid-glass: files css');
            }
            try {
                KittyConf.uninstall();
            } catch (e) {
                logError(e, 'liquid-glass: kitty.conf');
            }
        }
        this._settings = null;
    }
}
