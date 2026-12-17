// Weather in the top bar: current conditions as an icon and temperature,
// and a glass menu with details, an hourly strip, a week and the official
// warnings.
//
// Data: Deutscher Wetterdienst through Bright Sky (api.brightsky.dev, no
// key): measured values of the nearest DWD station, the MOSMIX forecast and
// DWD warnings for the municipality.  Where no DWD source is near enough
// (Bright Sky answers 404) the DWD ICON model through Open-Meteo.
//
// Location: fixed by the user, or automatic: GeoClue (as GNOME's own
// weather does) when location services are on, otherwise roughly by IP.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import Soup from 'gi://Soup?version=3.0';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {T} from './l10n.js';

const BRIGHTSKY = 'https://api.brightsky.dev';
const OPEN_METEO = 'https://api.open-meteo.com/v1/forecast';
const IP_GEO = 'https://get.geojs.io/v1/ip/geo.json';
const DWD_WARNINGS = 'https://www.dwd.de/DE/wetter/warnungen_gemeinden/warnWetter_node.html';

const DAYS = 7;
const HOURS = 24;
const AUTO_TTL = 3 * 3600e3;        // re-locate by IP at most this often
const OPEN_REFRESH = 10 * 60e3;     // opening the menu refreshes older data
const RETRY_MIN = [1, 2, 5, 10, 15];

// Survives disable/enable (the screen lock does that), so unlocking shows
// the last forecast at once instead of fetching it again.
const memo = {data: null, key: '', at: 0, auto: null, autoAt: 0};

// [icon, description]; keys are Bright Sky's icon names plus 'drizzle'.
const L = T.looks;
const LOOKS = {
    'clear-day': ['weather-clear-symbolic', L.clear],
    'clear-night': ['weather-clear-night-symbolic', L.clear],
    'partly-cloudy-day': ['weather-few-clouds-symbolic', L.partlyCloudy],
    'partly-cloudy-night': ['weather-few-clouds-night-symbolic', L.partlyCloudy],
    'cloudy': ['weather-overcast-symbolic', L.cloudy],
    'fog': ['weather-fog-symbolic', L.fog],
    'wind': ['weather-windy-symbolic', L.wind],
    'drizzle': ['weather-showers-scattered-symbolic', L.drizzle],
    'rain': ['weather-showers-symbolic', L.rain],
    'sleet': ['weather-showers-symbolic', L.sleet],
    'snow': ['weather-snow-symbolic', L.snow],
    'hail': ['weather-showers-symbolic', L.hail],
    'thunderstorm': ['weather-storm-symbolic', L.thunderstorm],
};
const look = key => LOOKS[key] ?? LOOKS.cloudy;

const SEVERITY = {
    minor: {rank: 1, color: '#ffcc00', label: T.severity.minor},
    moderate: {rank: 2, color: '#ff9500', label: T.severity.moderate},
    severe: {rank: 3, color: '#ff3b30', label: T.severity.severe},
    extreme: {rank: 4, color: '#bf5af2', label: T.severity.extreme},
};
const severity = s => SEVERITY[s] ?? SEVERITY.minor;

const COMPASS = T.compass;

class HttpError extends Error {
    constructor(status, url) {
        super(`HTTP ${status}`);
        this.status = status;
        this.url = url;
    }
}

// ---- conversions -----------------------------------------------------------

function normIcon(icon, condition, precip) {
    let k = icon || (['rain', 'sleet', 'snow', 'hail', 'thunderstorm', 'fog'].includes(condition)
        ? condition : 'cloudy');
    if (k === 'rain' && precip != null && precip < 0.5)
        k = 'drizzle';
    return k;
}

// WMO weather code (Open-Meteo) to the same keys
function wmoIcon(code, day) {
    const dn = day ? 'day' : 'night';
    if (code <= 1)
        return `clear-${dn}`;
    if (code === 2)
        return `partly-cloudy-${dn}`;
    if (code === 3)
        return 'cloudy';
    if (code === 45 || code === 48)
        return 'fog';
    if ([56, 57, 66, 67].includes(code))
        return 'sleet';
    if ((code >= 51 && code <= 55) || code === 61 || code === 80)
        return 'drizzle';
    if ((code >= 61 && code <= 65) || (code >= 80 && code <= 82))
        return 'rain';
    if ((code >= 71 && code <= 77) || code === 85 || code === 86)
        return 'snow';
    if (code >= 95)
        return 'thunderstorm';
    return 'cloudy';
}

// What it feels like: wind chill when cold, apparent temperature (Steadman,
// as the Australian BoM uses it) when warm.
function feelsLike(t, rh, kmh) {
    if (t == null)
        return null;
    if (t <= 10 && kmh != null && kmh > 4.8) {
        const v = kmh ** 0.16;
        return 13.12 + 0.6215 * t - 11.37 * v + 0.3965 * t * v;
    }
    if (t >= 20 && rh != null) {
        const e = rh / 100 * 6.105 * Math.exp(17.27 * t / (237.7 + t));
        return t + 0.33 * e - 0.70 * (kmh ?? 0) / 3.6 - 4.0;
    }
    return t;
}

// Sunrise and sunset (ms) of the local day containing `ms`, after
// V. Agafonkin's SunCalc; null in polar day or night.
function sunTimes(ms, lat, lon) {
    const rad = Math.PI / 180, day = 864e5, J1970 = 2440588, J2000 = 2451545, J0 = 0.0009;
    const e = rad * 23.4397;
    const noon = new Date(ms);
    noon.setHours(12, 0, 0, 0);
    const d = noon.valueOf() / day - 0.5 + J1970 - J2000;
    const lw = rad * -lon, phi = rad * lat;
    const n = Math.round(d - J0 - lw / (2 * Math.PI));
    const ds = J0 + lw / (2 * Math.PI) + n;
    const M = rad * (357.5291 + 0.98560028 * ds);
    const L = M + rad * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M)) +
        rad * 102.9372 + Math.PI;
    const dec = Math.asin(Math.sin(L) * Math.sin(e));
    const transit = a => J2000 + a + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L);
    const jnoon = transit(ds);
    const cosW = (Math.sin(-0.833 * rad) - Math.sin(phi) * Math.sin(dec)) / (Math.cos(phi) * Math.cos(dec));
    if (cosW < -1 || cosW > 1)
        return null;
    const jset = transit(J0 + (Math.acos(cosW) + lw) / (2 * Math.PI) + n);
    const jrise = jnoon - (jset - jnoon);
    const toMs = j => (j + 0.5 - J1970) * day;
    return {rise: toMs(jrise), set: toMs(jset)};
}

// a colour for a temperature, for the week's range bars
const TEMP_STOPS = [[-15, [94, 92, 230]], [-5, [10, 132, 255]], [5, [100, 210, 255]],
    [13, [48, 209, 88]], [20, [255, 214, 10]], [27, [255, 159, 10]], [34, [255, 69, 58]]];
function tempColor(t) {
    let [lo, hi] = [TEMP_STOPS[0], TEMP_STOPS[TEMP_STOPS.length - 1]];
    for (let i = 0; i < TEMP_STOPS.length - 1; i++) {
        if (t >= TEMP_STOPS[i][0] && t <= TEMP_STOPS[i + 1][0]) {
            [lo, hi] = [TEMP_STOPS[i], TEMP_STOPS[i + 1]];
            break;
        }
    }
    const f = hi[0] === lo[0] ? 0 : Math.min(1, Math.max(0, (t - lo[0]) / (hi[0] - lo[0])));
    const c = lo[1].map((v, i) => Math.round(v + (hi[1][i] - v) * f));
    return `#${c.map(v => v.toString(16).padStart(2, '0')).join('')}`;
}

const dayKey = ms => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
};

function fmtClock(ms) {
    return GLib.DateTime.new_from_unix_local(Math.floor(ms / 1000)).format('%H:%M');
}

// in the interface language (LC_TIME may be another one)
const weekday = ms => T.weekdays[new Date(ms).getDay()];
const decimal = (v, digits) => v.toFixed(digits).replace('.', T.decimal);

// The icon that best describes a day: precipitation and storms win over
// clouds when they last a while, otherwise the most common daytime sky.
function dayIcon(hours) {
    const daytime = hours.filter(h => {
        const hr = new Date(h.time).getHours();
        return hr >= 8 && hr <= 19;
    });
    const pool = daytime.length ? daytime : hours;
    const count = {};
    for (const h of pool) {
        const k = h.icon.replace(/-(day|night)$/, '').replace('drizzle', 'rain');
        count[k] = (count[k] ?? 0) + 1;
    }
    if (count.thunderstorm)
        return 'thunderstorm';
    const wet = ['hail', 'snow', 'sleet', 'rain'].filter(k => (count[k] ?? 0) >= 2)
        .sort((a, b) => count[b] - count[a]);
    if (wet.length) {
        if (wet[0] !== 'rain')
            return wet[0];
        const sum = pool.reduce((s, h) => s + (h.precip ?? 0), 0);
        return sum < 1 ? 'drizzle' : 'rain';
    }
    const dry = ['fog', 'wind', 'cloudy', 'partly-cloudy', 'clear']
        .filter(k => count[k]).sort((a, b) => count[b] - count[a]);
    const k = dry[0] ?? 'cloudy';
    return k === 'clear' || k === 'partly-cloudy' ? `${k}-day` : k;
}

function locKey(loc) {
    return `${loc.lat.toFixed(2)},${loc.lon.toFixed(2)}`;
}

function wrapLabel(text, style_class) {
    const l = new St.Label({text, style_class, x_expand: true});
    l.clutter_text.line_wrap = true;
    l.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
    l.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
    return l;
}

// ---------------------------------------------------------------------------
// The panel button
// ---------------------------------------------------------------------------
const WeatherButton = GObject.registerClass(
class LiquidGlassWeatherButton extends PanelMenu.Button {
    _init() {
        super._init(0.5, T.weather, false);
        this.add_style_class_name('lg-weather');
        const box = new St.BoxLayout({style_class: 'lg-weather-box', y_align: Clutter.ActorAlign.CENTER});
        this.icon = new St.Icon({
            icon_name: 'weather-overcast-symbolic',
            style_class: 'system-status-icon lg-weather-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.label = new St.Label({
            text: '…',
            style_class: 'lg-weather-temp',
            y_align: Clutter.ActorAlign.CENTER,
        });
        // the conditions in words, when the setting asks for them
        this.text = new St.Label({
            style_class: 'lg-weather-text',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this.badge = new St.Widget({
            style_class: 'lg-weather-badge',
            y_align: Clutter.ActorAlign.START,
            visible: false,
        });
        box.add_child(this.icon);
        box.add_child(this.label);
        box.add_child(this.text);
        box.add_child(this.badge);
        this.add_child(box);
        this.box = box;
        this.label_actor = this.label;
        this.menu.actor.add_style_class_name('lg-weather-popup');
        this.menu.box.add_style_class_name('lg-weather-menu');
    }
});

// ---------------------------------------------------------------------------
// The module
// ---------------------------------------------------------------------------
export class WeatherModule {
    constructor(glass, settings, ext) {
        this._settings = settings;
        this._ext = ext;
        this._cancellable = new Gio.Cancellable();
        this._session = new Soup.Session({
            user_agent: 'liquid-glass-gnome-weather',
            timeout: 20,
        });
        this._data = null;
        this._error = null;
        this._failures = 0;
        this._busy = false;
        this._sources = {};

        this._button = new WeatherButton();
        Main.panel.menuManager.addMenu(this._button.menu);
        this._button.menu.connectObject('open-state-changed', (_m, open) => {
            if (!open)
                return;
            this._updateFooter();
            if (!this._busy && Date.now() - (this._data?.fetched ?? 0) > OPEN_REFRESH)
                this._refresh(true);
        }, this);
        this._place();

        settings.connectObject('changed', (_s, key) => this._onSetting(key), this);

        this._monitor = Gio.NetworkMonitor.get_default();
        this._monitor.connectObject('network-changed', (_m, available) => {
            if (memo.auto?.via === 'ip')
                memo.autoAt = 0;  // the public IP may have changed with the network
            if (available && (this._error || Date.now() - (this._data?.fetched ?? 0) > 5 * 60e3))
                this._later('net', 5, () => this._refresh(true));
        }, this);
        this._watchSleep();

        this._locationSettings = new Gio.Settings({schema_id: 'org.gnome.system.location'});
        this._locationSettings.connectObject('changed::enabled', () => {
            memo.autoAt = 0;
            this._dropGeoclue();
            if (this._auto())
                this._later('loc', 1, () => this._refresh(true));
        }, this);

        if (memo.data)
            this._data = memo.data;
        this._render();
        this._refresh(false);
    }

    // ---- placement ----
    _place() {
        const panel = Main.panel;
        const c = this._button.container;
        c.get_parent()?.remove_child(c);
        const pos = this._settings.get_string('weather-position');
        const clock = panel.statusArea.dateMenu?.container;
        const clockBox = clock?.get_parent();
        if (pos === 'left') {
            panel._leftBox.add_child(c);
        } else if (pos === 'center') {
            const kids = panel._centerBox.get_children();
            const i = kids.indexOf(clock);
            panel._centerBox.insert_child_at_index(c, i >= 0 ? i + 1 : kids.length);
        } else if (pos === 'clock' && clockBox) {
            clockBox.insert_child_at_index(c, clockBox.get_children().indexOf(clock));
        } else {
            // right: just before the system menu (after a tray on the right)
            const box = panel._rightBox;
            const qs = panel.statusArea.quickSettings?.container;
            const i = box.get_children().indexOf(qs);
            box.insert_child_at_index(c, i >= 0 ? i : 0);
        }
    }

    _onSetting(key) {
        if (!key.startsWith('weather-'))
            return;
        if (key === 'weather-position')
            this._place();
        else if (key === 'weather-interval')
            this._schedule();
        else if (['weather-location-mode', 'weather-location-name', 'weather-latitude',
            'weather-longitude', 'weather-ip-fallback'].includes(key))
            this._later('loc', 1, () => this._refresh(true));
        else
            this._render();
    }

    // ---- timers ----
    _later(name, seconds, fn) {
        if (this._sources[name])
            GLib.source_remove(this._sources[name]);
        this._sources[name] = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            delete this._sources[name];
            fn();
            return GLib.SOURCE_REMOVE;
        });
    }

    _interval() {
        return Math.max(5, this._settings.get_int('weather-interval')) * 60;
    }

    _schedule() {
        let wait = this._interval();
        if (this._error) {
            wait = Math.min(wait, RETRY_MIN[Math.min(this._failures, RETRY_MIN.length) - 1] * 60);
        } else if (this._data) {
            const age = (Date.now() - this._data.fetched) / 1000;
            wait = Math.max(30, wait - age);
        }
        this._later('refresh', Math.round(wait), () => this._refresh(true));
    }

    _watchSleep() {
        try {
            const bus = Gio.DBus.system;
            this._sleepId = bus.signal_subscribe('org.freedesktop.login1',
                'org.freedesktop.login1.Manager', 'PrepareForSleep',
                '/org/freedesktop/login1', null, Gio.DBusSignalFlags.NONE,
                (_c, _s, _p, _i, _n, params) => {
                    const [suspending] = params.deepUnpack();
                    if (!suspending)
                        this._later('net', 8, () => this._refresh(true));
                });
        } catch (e) {
            logError(e, 'liquid-glass weather: sleep');
        }
    }

    // ---- location ----
    _auto() {
        const s = this._settings;
        return s.get_string('weather-location-mode') !== 'manual' || !s.get_string('weather-location-name');
    }

    async _location() {
        const s = this._settings;
        if (!this._auto()) {
            return {
                lat: s.get_double('weather-latitude'),
                lon: s.get_double('weather-longitude'),
                name: s.get_string('weather-location-name'),
                via: 'manual',
            };
        }
        if (memo.auto && Date.now() - memo.autoAt < AUTO_TTL &&
            (memo.auto.via !== 'geoclue' || this._gclue))
            return memo.auto;

        let loc = null;
        if (this._locationSettings.get_boolean('enabled')) {
            try {
                loc = await this._geoclue();
            } catch (e) {
                if (this._cancellable.is_cancelled())
                    throw e;
                log(`liquid-glass weather: GeoClue: ${e.message}`);
            }
        }
        if (!loc && s.get_boolean('weather-ip-fallback'))
            loc = await this._ipLocation();
        if (!loc) {
            if (memo.auto)
                return memo.auto;
            throw new Error(this._locationSettings.get_boolean('enabled')
                ? T.noLocation : T.locationOff);
        }
        memo.auto = loc;
        memo.autoAt = Date.now();
        return loc;
    }

    async _geoclue() {
        if (!this._gclue) {
            const {default: Geoclue} = await import('gi://Geoclue');
            const simple = await new Promise((resolve, reject) => {
                let timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 15, () => {
                    timer = 0;
                    reject(new Error('timeout'));
                    return GLib.SOURCE_REMOVE;
                });
                Geoclue.Simple.new('org.gnome.Shell', Geoclue.AccuracyLevel.CITY,
                    this._cancellable, (_o, res) => {
                        const late = !timer;
                        if (timer)
                            GLib.source_remove(timer);
                        timer = 0;
                        let got;
                        try {
                            got = Geoclue.Simple.new_finish(res);
                        } catch (e) {
                            if (!late)
                                reject(e);
                            return;
                        }
                        if (late)  // we went on without it
                            got.get_client?.()?.call_stop?.(null, null);
                        else
                            resolve(got);
                    });
            });
            if (this._destroyed) {
                simple.get_client?.()?.call_stop?.(null, null);
                throw new Error('destroyed');
            }
            this._gclue = simple;
            simple.connectObject('notify::location', () => {
                const old = memo.auto;
                const l = simple.get_location();
                if (!l || !old || old.via !== 'geoclue')
                    return;
                if (Math.abs(l.latitude - old.lat) + Math.abs(l.longitude - old.lon) > 0.05) {
                    memo.autoAt = 0;
                    this._later('loc', 2, () => this._refresh(true));
                }
            }, this);
        }
        const l = this._gclue.get_location();
        if (!l)
            return null;
        const lat = l.latitude, lon = l.longitude;
        return {lat, lon, name: await nearestCity(lat, lon), via: 'geoclue'};
    }

    _dropGeoclue() {
        if (!this._gclue)
            return;
        this._gclue.disconnectObject(this);
        try {
            this._gclue.get_client?.()?.call_stop?.(null, null);
        } catch (e) {
        }
        this._gclue = null;
    }

    async _ipLocation() {
        const j = await this._get(IP_GEO);
        const lat = parseFloat(j.latitude), lon = parseFloat(j.longitude);
        if (!isFinite(lat) || !isFinite(lon))
            return null;
        return {lat, lon, name: j.city || j.region || j.country || '', via: 'ip'};
    }

    // ---- fetching ----
    async _get(url) {
        const msg = Soup.Message.new('GET', url);
        const bytes = await new Promise((resolve, reject) => {
            this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, this._cancellable,
                (s, res) => {
                    try {
                        resolve(s.send_and_read_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
        });
        const status = msg.get_status();
        if (status !== Soup.Status.OK)
            throw new HttpError(status, url);
        return JSON.parse(new TextDecoder().decode(bytes.toArray()));
    }

    async _refresh(force) {
        if (this._destroyed)
            return;
        if (this._busy) {
            // e.g. a new place chosen while the old one loads: fetch again after
            this._again = true;
            return;
        }
        this._busy = true;
        this._again = false;
        this._updateFooter();
        try {
            const loc = await this._location();
            const key = locKey(loc);
            const fresh = memo.data && memo.key === key &&
                Date.now() - memo.at < this._interval() * 1000 - 30e3;
            if (!force && fresh) {
                this._data = memo.data;
            } else {
                let data;
                try {
                    data = await this._fetchDwd(loc);
                } catch (e) {
                    if (!(e instanceof HttpError) || e.status !== Soup.Status.NOT_FOUND)
                        throw e;
                    data = await this._fetchIcon(loc);
                }
                data.loc = loc;
                data.fetched = Date.now();
                Object.assign(memo, {data, key, at: data.fetched});
                this._data = data;
            }
            this._error = null;
            this._failures = 0;
        } catch (e) {
            if (this._destroyed || this._cancellable.is_cancelled())
                return;
            this._failures++;
            this._error = e instanceof HttpError ? T.serverError(e.status)
                : e instanceof GLib.Error ? T.noConnection : e.message;
            log(`liquid-glass weather: ${e.message}${e.url ? ` (${e.url})` : ''}`);
        } finally {
            this._busy = false;
        }
        if (this._destroyed)
            return;
        this._render();
        if (this._again)
            this._later('refresh', 1, () => this._refresh(true));
        else
            this._schedule();
    }

    async _fetchDwd(loc) {
        const ll = `lat=${loc.lat.toFixed(4)}&lon=${loc.lon.toFixed(4)}`;
        const now = GLib.DateTime.new_now_local();
        const start = GLib.DateTime.new_local(now.get_year(), now.get_month(),
            now.get_day_of_month(), 0, 0, 0);
        const end = start.add_days(DAYS);
        const iso = d => encodeURIComponent(d.format('%Y-%m-%dT%H:%M:%S%:z'));
        const [cur, hourly, warn] = await Promise.allSettled([
            this._get(`${BRIGHTSKY}/current_weather?${ll}`),
            this._get(`${BRIGHTSKY}/weather?${ll}&date=${iso(start)}&last_date=${iso(end)}`),
            this._get(`${BRIGHTSKY}/alerts?${ll}`),
        ]);
        if (hourly.status === 'rejected')
            throw hourly.reason;

        const sources = new Map((hourly.value.sources ?? []).map(s => [s.id, s]));
        const hours = (hourly.value.weather ?? []).filter(r => r.temperature != null).map(r => ({
            time: Date.parse(r.timestamp),
            temp: r.temperature,
            icon: normIcon(r.icon, r.condition, r.precipitation),
            pop: r.precipitation_probability,
            precip: r.precipitation,
            wind: r.wind_speed,
            rh: r.relative_humidity,
            forecast: sources.get(r.source_id)?.observation_type === 'forecast',
        }));
        if (!hours.length)
            throw new HttpError(Soup.Status.NOT_FOUND, 'weather');

        let current = null, station = null;
        const c = cur.status === 'fulfilled' ? cur.value.weather : null;
        if (c && c.temperature != null && Date.now() - Date.parse(c.timestamp) < 2 * 3600e3) {
            const src = cur.value.sources?.find(s => s.id === c.source_id);
            station = src ? {name: src.station_name, dist: src.distance} : null;
            current = {
                time: Date.parse(c.timestamp),
                temp: c.temperature,
                icon: normIcon(c.icon, c.condition, c.precipitation_60),
                humidity: c.relative_humidity,
                wind: c.wind_speed_10 ?? c.wind_speed_30 ?? c.wind_speed_60,
                windDir: c.wind_direction_10 ?? c.wind_direction_30 ?? c.wind_direction_60,
                gust: c.wind_gust_speed_10 ?? c.wind_gust_speed_30 ?? c.wind_gust_speed_60,
                pressure: c.pressure_msl,
                precip: c.precipitation_60,
                visibility: c.visibility,
                dew: c.dew_point,
            };
        } else {
            const now = Date.now();
            const r = (hourly.value.weather ?? []).filter(x => x.temperature != null &&
                Date.parse(x.timestamp) <= now).pop() ?? hourly.value.weather[0];
            const src = sources.get(r.source_id);
            station = src ? {name: src.station_name, dist: src.distance} : null;
            current = {
                time: Date.parse(r.timestamp),
                temp: r.temperature,
                icon: normIcon(r.icon, r.condition, r.precipitation),
                humidity: r.relative_humidity,
                wind: r.wind_speed,
                windDir: r.wind_direction,
                gust: r.wind_gust_speed,
                pressure: r.pressure_msl,
                precip: r.precipitation,
                visibility: r.visibility,
                dew: r.dew_point,
            };
        }
        current.feels = feelsLike(current.temp, current.humidity, current.wind);

        let alerts = [], place = null;
        if (warn.status === 'fulfilled') {
            place = warn.value.location?.name ?? null;
            alerts = (warn.value.alerts ?? [])
                .filter(a => (a.status ?? 'actual') === 'actual')
                .map(a => ({
                    severity: a.severity,
                    onset: a.onset ? Date.parse(a.onset) : null,
                    expires: a.expires ? Date.parse(a.expires) : null,
                    de: {headline: a.headline_de, description: a.description_de, instruction: a.instruction_de},
                    en: {headline: a.headline_en, description: a.description_en, instruction: a.instruction_en},
                }));
        }
        return {provider: 'dwd', current, hours, alerts, station, place};
    }

    async _fetchIcon(loc) {
        const cur = ['temperature_2m', 'apparent_temperature', 'relative_humidity_2m', 'is_day',
            'weather_code', 'wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m',
            'pressure_msl', 'precipitation', 'visibility', 'dew_point_2m'].join(',');
        const hr = ['temperature_2m', 'weather_code', 'precipitation_probability',
            'precipitation', 'is_day'].join(',');
        const j = await this._get(`${OPEN_METEO}?latitude=${loc.lat.toFixed(4)}` +
            `&longitude=${loc.lon.toFixed(4)}&models=icon_seamless&timezone=auto` +
            `&timeformat=unixtime&forecast_days=${DAYS + 1}&current=${cur}&hourly=${hr}`);
        const h = j.hourly, c = j.current;
        const hours = h.time.map((t, i) => ({
            time: t * 1000,
            temp: h.temperature_2m[i],
            icon: wmoIcon(h.weather_code[i], h.is_day[i]),
            pop: h.precipitation_probability?.[i] ?? null,
            precip: h.precipitation[i],
            forecast: true,
        })).filter(x => x.temp != null);
        const current = {
            time: c.time * 1000,
            temp: c.temperature_2m,
            feels: c.apparent_temperature,
            icon: wmoIcon(c.weather_code, c.is_day),
            humidity: c.relative_humidity_2m,
            wind: c.wind_speed_10m,
            windDir: c.wind_direction_10m,
            gust: c.wind_gusts_10m,
            pressure: c.pressure_msl,
            precip: c.precipitation,
            visibility: c.visibility,
            dew: c.dew_point_2m,
        };
        return {provider: 'icon', current, hours, alerts: [], station: null, place: null};
    }

    // ---- formatting ----
    _temp(c, deg = '°') {
        if (c == null || !isFinite(c))
            return '—';
        const v = Math.round(this._settings.get_string('weather-temp-unit') === 'f' ? c * 9 / 5 + 32 : c);
        return `${v < 0 ? '−' : ''}${Math.abs(v)}${deg}`;
    }

    _wind(kmh) {
        if (kmh == null)
            return '—';
        return this._settings.get_string('weather-wind-unit') === 'ms'
            ? `${Math.round(kmh / 3.6)} ${T.ms}` : `${Math.round(kmh)} ${T.kmh}`;
    }

    _pressure(hpa) {
        if (hpa == null)
            return '—';
        return this._settings.get_string('weather-pressure-unit') === 'mmhg'
            ? `${Math.round(hpa * 0.750062)} ${T.mmhg}` : `${Math.round(hpa)} ${T.hpa}`;
    }

    _placeName() {
        const d = this._data;
        if (!d)
            return '';
        return d.loc?.name || d.place || d.station?.name || '';
    }

    _activeAlerts(withinMs = 0) {
        const now = Date.now();
        return (this._data?.alerts ?? [])
            .filter(a => (!a.expires || a.expires > now) && (!a.onset || a.onset <= now + withinMs))
            .sort((a, b) => severity(b.severity).rank - severity(a.severity).rank ||
                (a.onset ?? 0) - (b.onset ?? 0));
    }

    // ---- panel ----
    _render() {
        if (this._destroyed)
            return;
        const b = this._button;
        const d = this._data;
        const disp = this._settings.get_string('weather-display');
        const stale = d && Date.now() - d.fetched > Math.max(3 * this._interval() * 1000, 3 * 3600e3);
        if (d) {
            const [icon, text] = look(d.current.icon);
            b.icon.icon_name = icon;
            b.label.text = this._temp(d.current.temp);
            b.text.text = text;
            b.accessible_name = T.weatherA11y(b.label.text, text);
        } else {
            b.icon.icon_name = this._error ? 'weather-severe-alert-symbolic' : 'weather-overcast-symbolic';
            b.label.text = this._error ? '—' : '…';
            b.accessible_name = T.weather;
        }
        b.icon.visible = disp !== 'temp';
        b.label.visible = disp !== 'icon';
        b.text.visible = !!d && this._settings.get_boolean('weather-show-condition');
        // old data that could not be updated is shown faded
        b.box.opacity = stale ? 128 : 255;

        const min = this._settings.get_string('weather-alert-badge');
        const top = this._activeAlerts()[0];
        if (top && min !== 'off' && severity(top.severity).rank >= severity(min).rank) {
            b.badge.style = `background-color: ${severity(top.severity).color};`;
            b.badge.show();
        } else {
            b.badge.hide();
        }
        this._renderMenu();
    }

    // ---- menu ----
    _renderMenu() {
        if (this._destroyed)
            return;
        const menu = this._button.menu;
        menu.removeAll();
        // a section, not a non-reactive menu item: those are styled insensitive
        const content = new PopupMenu.PopupMenuSection();
        const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'lg-weather-col'});
        content.actor.add_child(col);
        menu.addMenuItem(content);

        const d = this._data;
        if (!d) {
            col.add_child(this._statusBox());
        } else {
            col.add_child(this._headerBox(d));
            const alerts = this._activeAlerts(48 * 3600e3);
            if (alerts.length)
                col.add_child(this._alertsBox(alerts));
            col.add_child(this._hoursBox(d));
            col.add_child(this._daysBox(d));
            col.add_child(this._detailsBox(d));
        }
        col.add_child(this._footerBox(d));
    }

    _section(title) {
        return new St.Label({text: title, style_class: 'lg-weather-section'});
    }

    _statusBox() {
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'lg-weather-status', x_expand: true});
        box.add_child(new St.Icon({
            icon_name: this._error ? 'weather-severe-alert-symbolic' : 'weather-overcast-symbolic',
            style_class: 'lg-weather-status-icon',
            x_align: Clutter.ActorAlign.CENTER,
        }));
        const text = this._error ?? T.loading;
        const l = wrapLabel(text, 'lg-weather-status-text');
        l.clutter_text.line_alignment = Pango.Alignment.CENTER;
        box.add_child(l);
        return box;
    }

    _headerBox(d) {
        const c = d.current;
        const [icon, text] = look(c.icon);
        const box = new St.BoxLayout({style_class: 'lg-weather-header', x_expand: true});
        box.add_child(new St.Icon({icon_name: icon, style_class: 'lg-weather-big-icon',
            y_align: Clutter.ActorAlign.CENTER}));

        const left = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, y_align: Clutter.ActorAlign.CENTER});
        left.add_child(new St.Label({text: this._temp(c.temp), style_class: 'lg-weather-big-temp'}));
        left.add_child(new St.Label({text, style_class: 'lg-weather-condition'}));
        box.add_child(left);

        const right = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL, x_expand: true,
            x_align: Clutter.ActorAlign.END, y_align: Clutter.ActorAlign.CENTER,
        });
        const placeRow = new St.BoxLayout({x_align: Clutter.ActorAlign.END, style_class: 'lg-weather-place-row'});
        if (d.loc?.via !== 'manual') {
            placeRow.add_child(new St.Icon({icon_name: 'find-location-symbolic',
                style_class: 'lg-weather-place-icon', y_align: Clutter.ActorAlign.CENTER}));
        }
        const place = new St.Label({text: this._placeName() || T.here, style_class: 'lg-weather-place'});
        place.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        placeRow.add_child(place);
        right.add_child(placeRow);
        right.add_child(new St.Label({
            text: T.feelsLike(this._temp(c.feels)),
            style_class: 'lg-weather-dim', x_align: Clutter.ActorAlign.END,
        }));
        const today = this._days(d)[0];
        if (today) {
            right.add_child(new St.Label({
                text: T.maxMin(this._temp(today.max), this._temp(today.min)),
                style_class: 'lg-weather-dim', x_align: Clutter.ActorAlign.END,
            }));
        }
        box.add_child(right);
        return box;
    }

    _alertsBox(alerts) {
        const lang = this._settings.get_string('weather-alert-language') === 'en' ? 'en' : 'de';
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'lg-weather-alerts', x_expand: true});
        const now = Date.now();
        const when = ms => (dayKey(ms) === dayKey(now) ? fmtClock(ms)
            : `${weekday(ms)} ${fmtClock(ms)}`);
        for (const a of alerts.slice(0, 4)) {
            const sev = severity(a.severity);
            const btn = new St.Button({style_class: 'lg-weather-alert', x_expand: true, can_focus: true});
            const row = new St.BoxLayout({x_expand: true});
            row.add_child(new St.Widget({style_class: 'lg-weather-alert-stripe',
                style: `background-color: ${sev.color};`, y_expand: true}));
            const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
            const t = a[lang] ?? a.de;
            col.add_child(wrapLabel(t.headline || sev.label, 'lg-weather-alert-title'));
            let span = a.onset && a.onset > now ? T.since(when(a.onset)) : T.now;
            if (a.expires)
                span += ` ${T.until(when(a.expires))}`;
            col.add_child(new St.Label({text: `${sev.label} · ${span}`, style_class: 'lg-weather-dim lg-weather-small'}));
            if (t.description) {
                let desc = t.description.replace(/\s+/g, ' ').trim();
                if (desc.length > 220)
                    desc = `${desc.slice(0, 217).replace(/\s\S*$/, '')}…`;
                col.add_child(wrapLabel(desc, 'lg-weather-dim lg-weather-small'));
            }
            row.add_child(col);
            btn.set_child(row);
            btn.connect('clicked', () => {
                this._button.menu.close();
                this._openUri(DWD_WARNINGS);
            });
            box.add_child(btn);
        }
        if (alerts.length > 4) {
            box.add_child(new St.Label({text: T.andMore(alerts.length - 4),
                style_class: 'lg-weather-dim lg-weather-small'}));
        }
        return box;
    }

    _hoursBox(d) {
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        box.add_child(this._section(T.hourly));
        const strip = new St.BoxLayout({style_class: 'lg-weather-hours'});
        const now = Date.now();
        const sun = d.loc ? [0, 1].map(i => sunTimes(now + i * 864e5, d.loc.lat, d.loc.lon)) : [];
        const add = (label, icon, temp, pop, extra = '') => {
            const cell = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: `lg-weather-hour ${extra}`});
            cell.add_child(new St.Label({text: label, style_class: 'lg-weather-hour-time',
                x_align: Clutter.ActorAlign.CENTER}));
            cell.add_child(new St.Icon({icon_name: icon, style_class: 'lg-weather-hour-icon',
                x_align: Clutter.ActorAlign.CENTER}));
            cell.add_child(new St.Label({text: pop, style_class: 'lg-weather-pop',
                x_align: Clutter.ActorAlign.CENTER}));
            cell.add_child(new St.Label({text: temp, style_class: 'lg-weather-hour-temp',
                x_align: Clutter.ActorAlign.CENTER}));
            strip.add_child(cell);
        };
        const popText = p => (p != null && p >= 20 ? `${Math.round(p / 10) * 10}%` : '');
        add(T.nowCell, look(d.current.icon)[0], this._temp(d.current.temp), '', 'lg-weather-now');
        const next = d.hours.filter(h => h.time > now).slice(0, HOURS);
        let prev = now;
        for (const h of next) {
            // sunrise and sunset between two hours, like Apple's
            for (const s of sun) {
                for (const [t, icon, name] of [[s?.rise, 'daytime-sunrise-symbolic', T.sunriseShort],
                    [s?.set, 'daytime-sunset-symbolic', T.sunsetShort]]) {
                    if (t && t > prev && t <= h.time)
                        add(fmtClock(t), icon, name, '', 'lg-weather-sun');
                }
            }
            prev = h.time;
            add(GLib.DateTime.new_from_unix_local(Math.floor(h.time / 1000)).format('%H'),
                look(h.icon)[0], this._temp(h.temp), popText(h.pop));
        }

        const scroll = new St.ScrollView({
            style_class: 'lg-weather-hours-scroll',
            hscrollbar_policy: St.PolicyType.EXTERNAL,
            vscrollbar_policy: St.PolicyType.NEVER,
            x_expand: true,
        });
        scroll.set_child(strip);
        // the mouse wheel scrolls the strip sideways
        scroll.connect('scroll-event', (_a, event) => {
            const adj = scroll.hadjustment ?? scroll.hscroll?.adjustment;
            if (!adj)
                return Clutter.EVENT_PROPAGATE;
            const step = adj.page_size / 3;
            const dir = event.get_scroll_direction();
            let delta = 0;
            if (dir === Clutter.ScrollDirection.SMOOTH) {
                const [dx, dy] = event.get_scroll_delta();
                delta = (Math.abs(dx) > Math.abs(dy) ? dx : dy) * step / 2;
            } else if (dir === Clutter.ScrollDirection.DOWN || dir === Clutter.ScrollDirection.RIGHT) {
                delta = step;
            } else {
                delta = -step;
            }
            adj.value = Math.max(adj.lower, Math.min(adj.upper - adj.page_size, adj.value + delta));
            return Clutter.EVENT_STOP;
        });
        box.add_child(scroll);
        return box;
    }

    _days(d) {
        const groups = new Map();
        for (const h of d.hours) {
            const k = dayKey(h.time);
            if (!groups.has(k))
                groups.set(k, []);
            groups.get(k).push(h);
        }
        const today = dayKey(Date.now());
        const days = [];
        let started = false;
        for (const [k, hours] of groups) {
            started ||= k === today;
            if (!started || (hours.length < 12 && k !== today))
                continue;
            const temps = hours.map(h => h.temp);
            const pops = hours.filter(h => h.time >= Date.now() - 3600e3 && h.pop != null).map(h => h.pop);
            days.push({
                time: hours[0].time,
                today: k === today,
                min: Math.min(...temps),
                max: Math.max(...temps),
                icon: dayIcon(hours),
                pop: pops.length ? Math.max(...pops) : null,
            });
            if (days.length >= DAYS)
                break;
        }
        return days;
    }

    _daysBox(d) {
        const days = this._days(d);
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        box.add_child(this._section(T.forecastDays(days.length)));
        const lo = Math.min(...days.map(x => x.min), d.current.temp ?? Infinity);
        const hi = Math.max(...days.map(x => x.max), d.current.temp ?? -Infinity);
        const span = Math.max(1, hi - lo);
        const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const W = 96;
        for (const day of days) {
            const row = new St.BoxLayout({style_class: 'lg-weather-day', x_expand: true});
            row.add_child(new St.Label({text: day.today ? T.today : weekday(day.time),
                style_class: 'lg-weather-day-name', y_align: Clutter.ActorAlign.CENTER}));
            row.add_child(new St.Icon({icon_name: look(day.icon)[0], style_class: 'lg-weather-day-icon',
                y_align: Clutter.ActorAlign.CENTER}));
            row.add_child(new St.Label({
                text: day.pop != null && day.pop >= 20 ? `${Math.round(day.pop / 10) * 10}%` : '',
                style_class: 'lg-weather-pop lg-weather-day-pop', y_align: Clutter.ActorAlign.CENTER,
            }));
            row.add_child(new St.Label({text: this._temp(day.min), style_class: 'lg-weather-dim lg-weather-day-min',
                y_align: Clutter.ActorAlign.CENTER, x_expand: true, x_align: Clutter.ActorAlign.END}));

            const track = new St.Widget({
                style_class: 'lg-weather-track',
                layout_manager: new Clutter.FixedLayout(),
                y_align: Clutter.ActorAlign.CENTER,
            });
            const x0 = (day.min - lo) / span * W, x1 = (day.max - lo) / span * W;
            const fill = new St.Widget({
                style_class: 'lg-weather-range',
                style: `background-gradient-direction: horizontal; ` +
                    `background-gradient-start: ${tempColor(day.min)}; ` +
                    `background-gradient-end: ${tempColor(day.max)};`,
            });
            fill.set_position(Math.round(x0 * sf), 0);
            fill.set_size(Math.max(6, Math.round((x1 - x0) * sf)), 4 * sf);
            track.add_child(fill);
            if (day.today && d.current.temp != null) {
                const dot = new St.Widget({style_class: 'lg-weather-dot'});
                const x = (d.current.temp - lo) / span * W;
                dot.set_position(Math.round((x - 3) * sf), -1 * sf);
                dot.set_size(6 * sf, 6 * sf);
                track.add_child(dot);
            }
            row.add_child(track);
            row.add_child(new St.Label({text: this._temp(day.max), style_class: 'lg-weather-day-max',
                y_align: Clutter.ActorAlign.CENTER}));
            box.add_child(row);
        }
        return box;
    }

    _detailsBox(d) {
        const c = d.current;
        const grid = new Clutter.GridLayout({column_homogeneous: true});
        const box = new St.Widget({layout_manager: grid, style_class: 'lg-weather-details', x_expand: true});
        const items = [
            [T.humidity, c.humidity != null ? `${Math.round(c.humidity)}%` : '—'],
            [T.wind, c.wind != null
                ? `${this._wind(c.wind)}${c.windDir != null && c.wind >= 1 ? ` ${COMPASS[Math.round(c.windDir / 45) % 8]}` : ''}`
                : '—'],
            [T.gusts, this._wind(c.gust)],
            [T.pressure, this._pressure(c.pressure)],
            [T.precipHour, c.precip != null ? `${decimal(c.precip, 1)} ${T.mm}` : '—'],
            [T.visibility, c.visibility != null
                ? `${c.visibility >= 10000 ? Math.round(c.visibility / 1000) : decimal(c.visibility / 1000, 1)} ${T.km}`
                : '—'],
        ];
        const sun = d.loc ? sunTimes(Date.now(), d.loc.lat, d.loc.lon) : null;
        items.push([T.sunrise, sun ? fmtClock(sun.rise) : '—'], [T.sunset, sun ? fmtClock(sun.set) : '—']);
        items.forEach(([title, value], i) => {
            const cell = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'lg-weather-detail'});
            cell.add_child(new St.Label({text: title, style_class: 'lg-weather-dim lg-weather-small'}));
            cell.add_child(new St.Label({text: value, style_class: 'lg-weather-detail-value'}));
            grid.attach(cell, i % 4, Math.floor(i / 4), 1, 1);
        });
        return box;
    }

    _footerBox(d) {
        const box = new St.BoxLayout({style_class: 'lg-weather-footer', x_expand: true});
        const label = new St.Label({style_class: 'lg-weather-dim lg-weather-small',
            x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        box.add_child(label);
        this._footerLabel = label;

        const action = (icon, name, fn) => {
            const b = new St.Button({
                style_class: 'lg-weather-action',
                can_focus: true,
                accessible_name: name,
                child: new St.Icon({icon_name: icon, style_class: 'lg-weather-action-icon'}),
                y_align: Clutter.ActorAlign.CENTER,
            });
            b.connect('clicked', fn);
            box.add_child(b);
            return b;
        };
        this._refreshButton = action('view-refresh-symbolic', T.refresh, () => this._refresh(true));
        action('preferences-system-symbolic', T.weatherSettings, () => {
            this._button.menu.close();
            this._ext?.openPreferences();
        });
        this._updateFooter();
        return box;
    }

    // the parts of the menu that change without new data
    _updateFooter() {
        if (!this._footerLabel || this._destroyed)
            return;
        const d = this._data;
        let text = '';
        if (this._busy) {
            text = T.updating;
        } else if (d) {
            const src = d.provider === 'dwd'
                ? `DWD${d.station?.name ? ` · ${d.station.name}${d.station.dist != null ? `, ${Math.round(d.station.dist / 1000)} ${T.km}` : ''}` : ''}`
                : 'DWD ICON · Open-Meteo';
            const mins = Math.round((Date.now() - d.fetched) / 60e3);
            const ago = mins < 1 ? T.justNow : mins < 60 ? T.minsAgo(mins) : T.at(fmtClock(d.fetched));
            text = `${src}\n${T.updated(ago)}${this._error ? `\n${this._error}` : ''}`;
        }
        this._footerLabel.text = text;
        this._refreshButton.reactive = !this._busy;
        this._refreshButton.opacity = this._busy ? 100 : 255;
    }

    _openUri(uri) {
        try {
            Gio.AppInfo.launch_default_for_uri(uri, global.create_app_launch_context(0, -1));
        } catch (e) {
            logError(e, 'liquid-glass weather: open');
        }
    }

    destroy() {
        this._destroyed = true;
        this._cancellable.cancel();
        this._session.abort();
        for (const id of Object.values(this._sources))
            GLib.source_remove(id);
        this._sources = {};
        if (this._sleepId) {
            Gio.DBus.system.signal_unsubscribe(this._sleepId);
            this._sleepId = 0;
        }
        this._monitor.disconnectObject(this);
        this._locationSettings.disconnectObject(this);
        this._settings.disconnectObject(this);
        this._dropGeoclue();
        this._button.menu.disconnectObject(this);
        this._button.destroy();
        this._button = null;
    }
}

async function nearestCity(lat, lon) {
    try {
        const {default: GWeather} = await import('gi://GWeather?version=4.0');
        const city = GWeather.Location.get_world()?.find_nearest_city(lat, lon);
        return city?.get_city_name() || city?.get_name() || '';
    } catch (e) {
        return '';
    }
}
