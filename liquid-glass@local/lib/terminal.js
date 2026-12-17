// kitty in place of GNOME Terminal.
//
// "Open in Terminal" in Files (and some other programs) does not ask for the
// default terminal: it talks to GNOME Terminal over D-Bus.  This module takes
// GNOME Terminal's name on the session bus, speaks the two calls it needs and
// opens kitty.  Nothing is installed or changed on disk: the name goes back
// as soon as the module is gone.  While GNOME Terminal still has windows open
// it keeps the name; the module gets it when the last one closes.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GnomeDesktop from 'gi://GnomeDesktop';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {findKitty} from './kitty.js';

const NAME = 'org.gnome.Terminal';
const FACTORY_PATH = '/org/gnome/Terminal/Factory0';
const FACTORY = `<node><interface name="org.gnome.Terminal.Factory0">
  <method name="CreateInstance">
    <arg type="a{sv}" name="options" direction="in"/>
    <arg type="o" name="receiver" direction="out"/>
  </method>
</interface></node>`;
const RECEIVER = `<node><interface name="org.gnome.Terminal.Terminal0">
  <method name="Exec">
    <arg type="a{sv}" name="options" direction="in"/>
    <arg type="aay" name="arguments" direction="in"/>
  </method>
  <signal name="ChildExited"><arg type="i" name="exit_code"/></signal>
</interface></node>`;

// A caller that never sends Exec must not leave its receiver around.
const UNUSED_S = 30;

// Variables that belong to the terminal the caller runs in, or to a launch.
const OWN_VARS = /^(TERM|TERMINFO|COLORTERM|VTE_VERSION|WINDOWID|GNOME_TERMINAL_.*|KITTY_.*|DESKTOP_STARTUP_ID|XDG_ACTIVATION_TOKEN|GIO_LAUNCHED_.*)=/;

// D-Bus byte strings ("ay", nul-terminated) as text.
function text(variant) {
    return new TextDecoder().decode(variant.get_data_as_bytes().toArray()).replace(/\0.*$/s, '');
}

function texts(variant) {
    const out = [];
    for (let i = 0; i < variant.n_children(); i++)
        out.push(text(variant.get_child_value(i)));
    return out;
}

const option = (options, key, type) =>
    options.lookup_value(key, type ? new GLib.VariantType(type) : null);

export class TerminalModule {
    constructor() {
        this._kitty = findKitty();
        this._receivers = new Map();   // object path -> {object, timeout}
        this._nameId = 0;
        if (!this._kitty)
            return;
        this._factory = Gio.DBusExportedObject.wrapJSObject(FACTORY, {
            CreateInstanceAsync: (_p, invocation) => this._createInstance(invocation),
        });
        this._factory.export(Gio.DBus.session, FACTORY_PATH);
        this._nameId = Gio.DBus.session.own_name(NAME, Gio.BusNameOwnerFlags.NONE, null, null);
    }

    _createInstance(invocation) {
        const options = invocation.get_parameters().get_child_value(0);
        const token = option(options, 'activation-token', 's')?.get_string()[0] ?? null;
        const title = option(options, 'title', 's')?.get_string()[0] ?? null;

        const path = `/org/gnome/Terminal/screen/${GLib.uuid_string_random().replaceAll('-', '_')}`;
        const object = Gio.DBusExportedObject.wrapJSObject(RECEIVER, {
            ExecAsync: (_p, call) => this._exec(path, token, title, call),
        });
        object.export(Gio.DBus.session, path);
        const timeout = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, UNUSED_S, () => {
            this._receivers.get(path).timeout = 0;
            this._drop(path);
            return GLib.SOURCE_REMOVE;
        });
        this._receivers.set(path, {object, timeout});
        invocation.return_value(new GLib.Variant('(o)', [path]));
    }

    _drop(path) {
        const r = this._receivers.get(path);
        if (!r)
            return;
        this._receivers.delete(path);
        if (r.timeout)
            GLib.source_remove(r.timeout);
        r.object.unexport();
    }

    _exec(path, token, title, invocation) {
        const r = this._receivers.get(path);
        if (r?.timeout) {
            GLib.source_remove(r.timeout);
            r.timeout = 0;
        }
        let pid;
        try {
            const params = invocation.get_parameters();
            const options = params.get_child_value(0);
            const cwd = option(options, 'cwd', 'ay');
            const environ = option(options, 'environ', 'aay');
            pid = this._spawn(texts(params.get_child_value(1)), {
                cwd: cwd ? text(cwd) : '',
                environ: environ ? texts(environ) : [],
                token, title,
            });
        } catch (e) {
            logError(e, 'liquid-glass: kitty');
            this._drop(path);
            invocation.return_dbus_error('org.gnome.Terminal.Error.Failed', e.message);
            return;
        }
        invocation.return_value(null);
        GLib.child_watch_add(GLib.PRIORITY_DEFAULT, pid, (_pid, status) => {
            // `gnome-terminal --wait` waits for this
            const code = (status & 0x7f) === 0 ? (status >> 8) & 0xff : 1;
            this._receivers.get(path)?.object.emit_signal('ChildExited', new GLib.Variant('(i)', [code]));
            this._drop(path);
        });
    }

    _spawn(command, {cwd, environ, token, title}) {
        const argv = [this._kitty];
        if (cwd)
            argv.push('--directory', cwd);
        if (title)
            argv.push('--title', title);
        if (command.length)
            argv.push('--', ...command);

        const context = global.create_app_launch_context(0, -1);
        let env = context.get_environment();
        for (const entry of environ) {
            const eq = entry.indexOf('=');
            if (eq > 0 && !OWN_VARS.test(entry))
                env = GLib.environ_setenv(env, entry.slice(0, eq), entry.slice(eq + 1), true);
        }
        // lets the new window take the focus
        const info = Shell.AppSystem.get_default().lookup_app('kitty.desktop')?.get_app_info();
        const id = token ?? (info ? context.get_startup_notify_id(info, []) : null);
        if (id) {
            env = GLib.environ_setenv(env, 'XDG_ACTIVATION_TOKEN', id, true);
            env = GLib.environ_setenv(env, 'DESKTOP_STARTUP_ID', id, true);
        }

        const flags = GLib.SpawnFlags.DO_NOT_REAP_CHILD;
        const pid = Shell.util_spawn_async(null, argv, env, flags);
        // a scope of its own, like every app: trouble in the terminal must
        // not count as the shell's
        GnomeDesktop.start_systemd_scope('kitty', pid, null, null, null, () => {});
        Main.overview.hide();
        return pid;
    }

    destroy() {
        if (this._nameId)
            Gio.DBus.session.unown_name(this._nameId);
        this._nameId = 0;
        this._factory?.unexport();
        for (const path of [...this._receivers.keys()])
            this._drop(path);
    }
}
