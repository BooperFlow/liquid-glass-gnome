// Connected monitors and their EDID identity, read from Mutter's
// org.gnome.Mutter.DisplayConfig.  Used by both the shell side and the
// preferences window (only Gio, no Shell/Gtk imports).
//
// A monitor is identified by vendor (PNP id, e.g. "DEL"), product
// ("DELL U2720Q") and serial.  A profile matches either any monitor of the
// same model (vendor + product) or only that one unit (+ serial).

import Gio from 'gi://Gio';

// Serials that do not tell units apart.
function usefulSerial(serial) {
    return !!serial && !/^(0x)?0*$/i.test(serial) && serial !== 'unknown';
}

export function hasSerial(mon) {
    return usefulSerial(mon?.serial);
}

// Key of a physical monitor plugged into a connector right now.
export function monitorKey(mon) {
    return [mon.connector, mon.vendor, mon.product, mon.serial].join('|');
}

export function matches(profile, mon) {
    if (!profile || !mon || profile.vendor !== mon.vendor || profile.product !== mon.product)
        return false;
    if (profile.match === 'serial' && usefulSerial(profile.serial))
        return profile.serial === mon.serial;
    return true;
}

// Human readable "Dell 27\" · DEL DELL U2720Q".
export function describe(mon) {
    const model = [mon.vendor, mon.product].filter(Boolean).join(' ');
    return mon.name && mon.name !== model ? `${mon.name} · ${model}` : model || mon.connector;
}

// Resolves to [{connector, vendor, product, serial, name, builtin}] of the
// monitors that are in use (part of a logical monitor), in DisplayConfig
// order.  Rejects on D-Bus errors.
export function getMonitors(cancellable = null) {
    return new Promise((resolve, reject) => {
        Gio.DBus.session.call(
            'org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig',
            'org.gnome.Mutter.DisplayConfig', 'GetCurrentState',
            null, null, Gio.DBusCallFlags.NONE, 3000, cancellable,
            (conn, res) => {
                try {
                    const [, monitors, logical] = conn.call_finish(res).deepUnpack();
                    const used = new Set();
                    for (const lm of logical) {
                        for (const spec of lm[5])
                            used.add(spec.deepUnpack?.()[0] ?? spec[0]);
                    }
                    const list = [];
                    for (const [spec, , props] of monitors) {
                        const [connector, vendor, product, serial] = spec;
                        if (!used.has(connector))
                            continue;
                        list.push({
                            connector, vendor, product, serial,
                            name: props['display-name']?.deepUnpack?.() ?? props['display-name'] ?? '',
                            builtin: !!(props['is-builtin']?.deepUnpack?.() ?? props['is-builtin']),
                        });
                    }
                    resolve(list);
                } catch (e) {
                    reject(e);
                }
            });
    });
}
