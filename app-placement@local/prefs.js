import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {describe, getMonitors, hasSerial, matches} from './lib/displayConfig.js';

const PRESETS = [
    ['Своё', null],
    ['По центру', {x: 0.15, y: 0.1, w: 0.7, h: 0.8}],
    ['По центру, маленькое', {x: 0.3, y: 0.2, w: 0.4, h: 0.6}],
    ['Левая половина', {x: 0, y: 0, w: 0.5, h: 1}],
    ['Правая половина', {x: 0.5, y: 0, w: 0.5, h: 1}],
    ['Левая треть', {x: 0, y: 0, w: 1 / 3, h: 1}],
    ['Правые две трети', {x: 1 / 3, y: 0, w: 2 / 3, h: 1}],
    ['Верхний левый угол', {x: 0, y: 0, w: 0.5, h: 0.5}],
    ['Верхний правый угол', {x: 0.5, y: 0, w: 0.5, h: 0.5}],
    ['Нижний левый угол', {x: 0, y: 0.5, w: 0.5, h: 0.5}],
    ['Нижний правый угол', {x: 0.5, y: 0.5, w: 0.5, h: 0.5}],
    ['Развернуть', 'maximize'],
];
// only for monitor profiles: move the window, keep its size and place
const KEEP_PRESET = ['Как было — только перенести', 'keep'];

const NEW_WINDOWS = [
    ['off', 'Не трогать'],
    ['launch', 'Первое окно'],
    ['every', 'Каждое окно'],
];

const ON_DISCONNECT = [
    ['restore', 'Вернуть'],
    ['rule', 'По правилу'],
    ['none', 'Не трогать'],
];

const FULLSCREEN_ACTIONS = [
    ['none', 'Ничего'],
    ['ask', 'Предлагать'],
    ['move', 'Переносить сразу'],
];

const CLEAR_DIRECTIONS = [
    ['right', 'На стол справа'],
    ['left', 'На стол слева'],
];

function ruleSummary(rule) {
    const parts = [];
    if (rule.place !== false)
        parts.push('размещение');
    if (rule.shift)
        parts.push('перенос');
    if (rule.focus)
        parts.push('освобождает стол');
    if (!parts.length)
        return 'Ничего не включено';
    const text = parts.join(' · ');
    return text[0].toUpperCase() + text.slice(1);
}

const MODES = [
    ['launch', 'При запуске (первое окно)'],
    ['every', 'Каждое новое окно'],
];

function monitorsNow() {
    const list = [];
    const mons = Gdk.Display.get_default()?.get_monitors();
    if (!mons)
        return list;
    for (let i = 0; i < mons.get_n_items(); i++) {
        const m = mons.get_item(i);
        const connector = m.get_connector?.();
        if (!connector)
            continue;
        const desc = m.get_description?.() || [m.get_manufacturer?.(), m.get_model?.()].filter(Boolean).join(' ');
        const g = m.get_geometry();
        list.push({connector, label: `${connector} · ${g.width}×${g.height}${desc ? ` · ${desc}` : ''}`});
    }
    return list;
}

function presetIndex(rule, presets = PRESETS) {
    if (rule.keep && presets.includes(KEEP_PRESET))
        return presets.indexOf(KEEP_PRESET);
    if (rule.maximize)
        return presets.findIndex(p => p[1] === 'maximize');
    // "Своё" chosen explicitly: keep showing it even if the numbers
    // happen to equal a preset (e.g. the default centred geometry)
    if (rule.custom)
        return 0;
    const eq = (a, b) => Math.abs(a - b) < 0.002;
    const i = presets.findIndex(([, p]) => p && typeof p === 'object' &&
        eq(p.x, rule.x) && eq(p.y, rule.y) && eq(p.w, rule.w) && eq(p.h, rule.h));
    return i >= 0 ? i : 0;
}

function placementSummary(entry, presets) {
    const i = presetIndex(entry, presets);
    if (i > 0)
        return presets[i][0];
    const pc = v => Math.round((v ?? 0) * 100);
    return `${pc(entry.w)}×${pc(entry.h)}% · отступ ${pc(entry.x)}%, ${pc(entry.y)}%`;
}

function appInfo(id) {
    try {
        return Gio.DesktopAppInfo.new(id);
    } catch {
        return null;
    }
}

function appIcon(info, id) {
    return new Gtk.Image({gicon: info?.get_icon() ?? Gio.ThemedIcon.new('application-x-executable'),
        pixel_size: 32, tooltip_text: id});
}

export default class AppPlacementPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        this._settings = this.getSettings();
        this._window = window;
        window.set_default_size(640, 760);

        const page = new Adw.PreferencesPage({title: 'Размещение', icon_name: 'view-grid-symbolic'});
        window.add(page);

        const info = new Adw.PreferencesGroup({
            title: 'Размещение приложений',
            description: 'Выбранные приложения при запуске открываются на заданном месте и в заданном размере. ' +
                'Положение хранится в процентах от рабочей области монитора. ' +
                'Если выбранный монитор не подключён — используется основной, окно всегда остаётся целиком на экране.',
        });
        page.add(info);

        this._group = new Adw.PreferencesGroup({title: 'Приложения'});
        const addBtn = new Gtk.Button({
            icon_name: 'list-add-symbolic',
            tooltip_text: 'Добавить приложение',
            css_classes: ['flat'],
            valign: Gtk.Align.CENTER,
        });
        addBtn.connect('clicked', () => this._chooseApp(new Set(this._rules().map(r => r.app)), id => {
            const rules = this._rules();
            rules.push({app: id, monitor: 'primary', mode: 'launch',
                x: 0.15, y: 0.1, w: 0.7, h: 0.8, maximize: false,
                place: true, shift: false, focus: false});
            this._save(rules);
            this._rebuild();
        }));
        this._group.set_header_suffix(addBtn);
        page.add(this._group);
        this._rows = [];

        page.add(this._shiftGroup());

        window.add(this._monitorsPage());

        this._lastWritten = null;
        this._settings.connect('changed::rules', () => {
            if (this._settings.get_string('rules') !== this._lastWritten)
                this._rebuild();
        });
        this._settings.connect('changed::capture-status', () => {
            const st = this._settings.get_string('capture-status');
            if (!st)
                return;
            const [kind, arg] = st.split(':');
            const msg = kind === 'ok' ? 'Положение окна сохранено'
                : kind === 'none' ? 'Нет открытого окна этого приложения'
                    : kind === 'nomonitor' ? 'Этот монитор сейчас не подключён'
                        : kind === 'applied' ? (Number(arg) ? `Перенесено окон: ${arg}` : 'Нет открытых окон приложений из списка')
                            : 'Не удалось получить положение окна';
            window.add_toast(new Adw.Toast({title: msg, timeout: 3}));
            this._settings.set_string('capture-status', '');
        });
        this._rebuild();
    }

    _rules() {
        try {
            const r = JSON.parse(this._settings.get_string('rules'));
            return Array.isArray(r) ? r : [];
        } catch {
            return [];
        }
    }

    _save(rules) {
        const s = JSON.stringify(rules);
        this._lastWritten = s;
        this._settings.set_string('rules', s);
    }

    _update(appId, patch) {
        const rules = this._rules();
        const i = rules.findIndex(r => r.app === appId);
        if (i < 0)
            return;
        rules[i] = {...rules[i], ...patch};
        this._save(rules);
    }

    _rebuild() {
        for (const r of this._rows)
            this._group.remove(r);
        this._rows = [];
        const rules = this._rules();
        if (!rules.length) {
            const empty = new Adw.ActionRow({
                title: 'Пока ничего не добавлено',
                subtitle: 'Нажмите «+», чтобы выбрать приложение',
            });
            this._group.add(empty);
            this._rows.push(empty);
            return;
        }
        for (const rule of rules) {
            const row = this._ruleRow(rule);
            this._group.add(row);
            this._rows.push(row);
        }
    }

    _ruleRow(rule) {
        const info = appInfo(rule.app);
        const row = new Adw.ExpanderRow({
            title: GLib.markup_escape_text(info?.get_display_name() ?? rule.app, -1),
            subtitle: ruleSummary(rule),
        });
        row.add_prefix(appIcon(info, rule.app));
        const current = () => this._rules().find(r => r.app === rule.app) ?? rule;
        const setFlag = (key, value) => {
            this._update(rule.app, {[key]: value});
            row.subtitle = ruleSummary(current());
        };

        // --- workspace features ---
        const shiftRow = new Adw.SwitchRow({
            title: 'Переносить на соседний стол',
            subtitle: 'Кнопкой в обзоре и сочетанием клавиш',
            active: !!rule.shift,
        });
        shiftRow.connect('notify::active', () => setFlag('shift', shiftRow.active));
        row.add_row(shiftRow);

        const focusRow = new Adw.SwitchRow({
            title: 'Освобождать стол при запуске',
            subtitle: 'Остальные окна этого стола уходят на соседний',
            active: !!rule.focus,
        });
        focusRow.connect('notify::active', () => setFlag('focus', focusRow.active));
        row.add_row(focusRow);

        // --- placement ---
        const placeRow = new Adw.SwitchRow({
            title: 'Размещать окно',
            subtitle: 'Открывать на заданном месте и в заданном размере',
            active: rule.place !== false,
        });
        row.add_row(placeRow);
        const placeRows = [];

        // --- monitor ---
        const mons = monitorsNow();
        const options = [{connector: 'primary', label: 'Основной монитор'}, ...mons];
        if (rule.monitor && rule.monitor !== 'primary' && !mons.some(m => m.connector === rule.monitor))
            options.push({connector: rule.monitor, label: `${rule.monitor} (не подключён — будет основной)`});
        const monRow = new Adw.ComboRow({
            title: 'Монитор',
            model: Gtk.StringList.new(options.map(o => o.label)),
        });
        monRow.selected = Math.max(0, options.findIndex(o => o.connector === (rule.monitor ?? 'primary')));
        monRow.connect('notify::selected', () =>
            this._update(rule.app, {monitor: options[monRow.selected].connector}));
        row.add_row(monRow);
        placeRows.push(monRow);

        // --- mode ---
        const modeRow = new Adw.ComboRow({
            title: 'Когда применять',
            model: Gtk.StringList.new(MODES.map(m => m[1])),
        });
        modeRow.selected = Math.max(0, MODES.findIndex(m => m[0] === (rule.mode ?? 'launch')));
        modeRow.connect('notify::selected', () =>
            this._update(rule.app, {mode: MODES[modeRow.selected][0]}));
        row.add_row(modeRow);
        placeRows.push(modeRow);

        // --- preset + exact numbers ---
        const geo = this._geometryRows(row, rule, PRESETS,
            patch => this._update(rule.app, patch), current);
        placeRows.push(...geo.rows);

        // --- actions ---
        const actions = new Adw.ActionRow({title: 'Взять положение из открытого окна',
            subtitle: 'Откройте приложение, расположите окно как нужно и нажмите'});
        const capture = new Gtk.Button({label: 'Взять', valign: Gtk.Align.CENTER});
        capture.connect('clicked', () => this._settings.set_string('capture-request', rule.app));
        actions.add_suffix(capture);
        row.add_row(actions);
        placeRows.push(actions);

        const syncPlace = () => {
            const on = placeRow.active;
            for (const r of placeRows) {
                if (!geo.rows.includes(r))
                    r.sensitive = on;
            }
            geo.setEnabled(on);
        };
        placeRow.connect('notify::active', () => {
            setFlag('place', placeRow.active);
            syncPlace();
        });
        syncPlace();

        const delRow = new Adw.ActionRow({title: 'Удалить правило'});
        const del = new Gtk.Button({icon_name: 'user-trash-symbolic', valign: Gtk.Align.CENTER,
            css_classes: ['destructive-action']});
        del.connect('clicked', () => {
            this._save(this._rules().filter(r => r.app !== rule.app));
            this._rebuild();
        });
        delRow.add_suffix(del);
        row.add_row(delRow);
        return row;
    }

    _shiftGroup() {
        const group = new Adw.PreferencesGroup({
            title: 'Перенос окон на соседний стол',
            description: 'Окна приложений, у которых включено «Переносить на соседний стол», ' +
                'переносятся с текущего рабочего стола на соседний. ' +
                'Окна, закреплённые на всех столах, не переносятся.',
        });

        group.add(this._shortcutRow('shift-left', 'Перенести на стол слева'));
        group.add(this._shortcutRow('shift-right', 'Перенести на стол справа'));

        const button = new Adw.SwitchRow({
            title: 'Кнопка в обзоре',
            subtitle: 'Видна после нажатия Super, справа от строки поиска',
        });
        this._settings.bind('overview-button', button, 'active', Gio.SettingsBindFlags.DEFAULT);
        group.add(button);

        const follow = new Adw.SwitchRow({
            title: 'Переходить вслед за окнами',
            subtitle: 'После переноса переключиться на тот стол, куда ушли окна',
        });
        this._settings.bind('shift-follow', follow, 'active', Gio.SettingsBindFlags.DEFAULT);
        group.add(follow);

        group.add(this._choiceRow('fullscreen-action', FULLSCREEN_ACTIONS, {
            title: 'Когда приложение открывается на весь экран',
            subtitle: 'Или переходит в полноэкранный режим (F11): ' +
                'перенос остальных окон этого монитора на соседний стол',
        }));

        const maximized = new Adw.SwitchRow({
            title: 'И при разворачивании окна',
            subtitle: 'То же, когда окно разворачивается на всю рабочую область',
        });
        this._settings.bind('fullscreen-maximized', maximized, 'active', Gio.SettingsBindFlags.DEFAULT);
        const syncMaximized = () => {
            maximized.sensitive = this._settings.get_string('fullscreen-action') !== 'none';
        };
        this._settings.connect('changed::fullscreen-action', syncMaximized);
        syncMaximized();
        group.add(maximized);

        group.add(this._choiceRow('clear-direction', CLEAR_DIRECTIONS, {
            title: 'Куда переносить окна при освобождении стола',
            subtitle: 'Если с этой стороны стола нет — на противоположный',
        }));
        return group;
    }

    // ComboRow bound to a string key with fixed choices: [[value, label]…]
    _choiceRow(key, choices, props) {
        const row = new Adw.ComboRow({
            ...props,
            model: Gtk.StringList.new(choices.map(c => c[1])),
        });
        const sync = () => {
            const i = Math.max(0, choices.findIndex(c => c[0] === this._settings.get_string(key)));
            if (row.selected !== i)
                row.selected = i;
        };
        sync();
        row.connect('notify::selected', () =>
            this._settings.set_string(key, choices[row.selected][0]));
        this._settings.connect(`changed::${key}`, sync);
        return row;
    }

    _shortcutRow(key, title) {
        const row = new Adw.ActionRow({title, activatable: true});
        const label = new Gtk.ShortcutLabel({
            disabled_text: 'Не задано',
            valign: Gtk.Align.CENTER,
        });
        const sync = () => (label.accelerator = this._settings.get_strv(key)[0] ?? '');
        sync();
        this._settings.connect(`changed::${key}`, sync);
        row.add_suffix(label);
        row.connect('activated', () => this._editShortcut(key, title));
        return row;
    }

    _editShortcut(key, title) {
        const dialog = new Adw.Dialog({title, content_width: 400});
        const tv = new Adw.ToolbarView();
        tv.add_top_bar(new Adw.HeaderBar());
        const status = new Adw.StatusPage({
            icon_name: 'preferences-desktop-keyboard-shortcuts-symbolic',
            title: 'Нажмите сочетание клавиш',
            description: 'Esc — отмена, Backspace — убрать сочетание',
        });
        tv.set_content(status);
        dialog.set_child(tv);

        const ctl = new Gtk.EventControllerKey();
        ctl.connect('key-pressed', (_c, keyval, keycode, state) => {
            const mask = state & Gtk.accelerator_get_default_mod_mask();
            const lower = Gdk.keyval_to_lower(keyval);
            if (!mask && lower === Gdk.KEY_Escape) {
                dialog.close();
                return Gdk.EVENT_STOP;
            }
            if (!mask && lower === Gdk.KEY_BackSpace) {
                this._settings.set_strv(key, []);
                dialog.close();
                return Gdk.EVENT_STOP;
            }
            // a lone modifier press, or a plain key without modifiers
            if (!mask || !Gtk.accelerator_valid(lower, mask))
                return Gdk.EVENT_STOP;
            this._settings.set_strv(key, [Gtk.accelerator_name_with_keycode(null, lower, keycode, mask)]);
            dialog.close();
            return Gdk.EVENT_STOP;
        });
        dialog.add_controller(ctl);
        dialog.present(this._window);
    }

    // exclude: Set of app ids not to offer; onPick(appId)
    _chooseApp(exclude, onPick) {
        const dialog = new Adw.Dialog({title: 'Выберите приложение', content_width: 460, content_height: 560});
        const tv = new Adw.ToolbarView();
        tv.add_top_bar(new Adw.HeaderBar());
        const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 8,
            margin_start: 12, margin_end: 12, margin_bottom: 12});
        const search = new Gtk.SearchEntry({placeholder_text: 'Поиск'});
        box.append(search);
        const list = new Gtk.ListBox({css_classes: ['boxed-list'], selection_mode: Gtk.SelectionMode.NONE});
        const scroll = new Gtk.ScrolledWindow({vexpand: true, child: list});
        box.append(scroll);
        tv.set_content(box);
        dialog.set_child(tv);

        const apps = Gio.AppInfo.get_all()
            .filter(a => a.should_show() && a.get_id() && !exclude.has(a.get_id()))
            .sort((a, b) => a.get_display_name().localeCompare(b.get_display_name()));
        for (const a of apps) {
            const r = new Adw.ActionRow({
                title: GLib.markup_escape_text(a.get_display_name(), -1),
                subtitle: GLib.markup_escape_text(a.get_id(), -1),
                activatable: true,
            });
            r.add_prefix(new Gtk.Image({gicon: a.get_icon() ?? Gio.ThemedIcon.new('application-x-executable'), pixel_size: 32}));
            r._name = `${a.get_display_name()} ${a.get_id()}`.toLowerCase();
            r.connect('activated', () => {
                dialog.close();
                onPick(a.get_id());
            });
            list.append(r);
        }
        list.set_filter_func(row => {
            const q = search.text.trim().toLowerCase();
            return !q || !!row._name?.includes(q);
        });
        search.connect('search-changed', () => list.invalidate_filter());
        dialog.present(this._window);
    }

    // Preset combo + x/y/w/h spins for a placement `entry`, added to the
    // expander `parent`.  update(patch) stores a change, current() returns
    // the stored entry.  Returns {rows, presetRow, setEnabled(on)}.
    _geometryRows(parent, entry, presets, update, current, onChange = () => {}) {
        const presetRow = new Adw.ComboRow({
            title: 'Расположение',
            model: Gtk.StringList.new(presets.map(p => p[0])),
        });
        presetRow.selected = presetIndex(entry, presets);
        parent.add_row(presetRow);

        let enabled = true;
        let syncing = false;
        const spins = {};
        const syncSpins = () => {
            const e = current();
            const free = enabled && !e.maximize && !e.keep;
            presetRow.sensitive = enabled;
            for (const sp of Object.values(spins))
                sp.sensitive = free;
        };
        const fields = [['x', 'Отступ слева, %'], ['y', 'Отступ сверху, %'], ['w', 'Ширина, %'], ['h', 'Высота, %']];
        for (const [key, title] of fields) {
            const spin = new Adw.SpinRow({
                title,
                digits: 1,
                adjustment: new Gtk.Adjustment({
                    lower: key === 'w' || key === 'h' ? 5 : 0, upper: 100,
                    step_increment: 1, page_increment: 10,
                }),
                value: Math.round((entry[key] ?? 0.5) * 1000) / 10,
            });
            spin.connect('notify::value', () => {
                if (syncing)
                    return;
                update({[key]: spin.value / 100, maximize: false, keep: false, custom: true});
                syncing = true;
                presetRow.selected = presetIndex(current(), presets);
                syncing = false;
                onChange();
            });
            spins[key] = spin;
            parent.add_row(spin);
        }
        presetRow.connect('notify::selected', () => {
            if (syncing)
                return;
            const p = presets[presetRow.selected][1];
            syncing = true;
            if (!p) {
                // "Своё": remember the choice and free the numbers, which
                // keep their current values (shown in the spins)
                const patch = {custom: true, maximize: false, keep: false};
                for (const k of Object.keys(spins))
                    patch[k] = spins[k].value / 100;
                update(patch);
            } else if (p === 'maximize') {
                update({maximize: true, keep: false, custom: false});
            } else if (p === 'keep') {
                update({keep: true, maximize: false, custom: false});
            } else {
                update({...p, maximize: false, keep: false, custom: false});
                for (const k of Object.keys(spins))
                    spins[k].value = Math.round(p[k] * 1000) / 10;
            }
            syncing = false;
            syncSpins();
            onChange();
        });
        syncSpins();
        return {
            rows: [presetRow, ...Object.values(spins)],
            presetRow,
            setEnabled: on => {
                enabled = on;
                syncSpins();
            },
        };
    }

    // ---- monitor profiles ----

    _profiles() {
        try {
            const p = JSON.parse(this._settings.get_string('monitor-profiles'));
            return Array.isArray(p) ? p : [];
        } catch {
            return [];
        }
    }

    _saveProfiles(list) {
        const s = JSON.stringify(list);
        this._lastProfiles = s;
        this._settings.set_string('monitor-profiles', s);
    }

    _updateProfile(id, fn) {
        const list = this._profiles();
        const p = list.find(x => x.id === id);
        if (!p)
            return;
        fn(p);
        this._saveProfiles(list);
    }

    _monitorsPage() {
        const page = new Adw.PreferencesPage({title: 'Мониторы', icon_name: 'video-display-symbolic'});
        this._monPage = page;
        this._monGroups = [];
        this._connected = [];

        const head = new Adw.PreferencesGroup({
            title: 'Профили мониторов',
            description: 'Когда подключается запомненный монитор, окна выбранных приложений переезжают на него ' +
                'и встают на заданные места. Пока он подключён, новые окна этих приложений открываются на нём, ' +
                'а при отключении окна возвращаются туда, где были. ' +
                'Монитор узнаётся по модели из EDID — неважно, в какой разъём он подключён; ' +
                '«только этот» — ещё и по серийному номеру.\n\n' +
                'Новые окна: «первое окно» — только при запуске приложения, «каждое окно» — все его окна. ' +
                'При отключении: «вернуть» — туда, где окно было до переноса; «по правилу» — как на странице ' +
                '«Размещение», а если правила нет — тоже вернуть.',
        });
        const add = new Gtk.Button({
            icon_name: 'list-add-symbolic',
            tooltip_text: 'Запомнить подключённый монитор',
            css_classes: ['flat'],
            valign: Gtk.Align.CENTER,
        });
        add.connect('clicked', () => this._chooseMonitor());
        head.set_header_suffix(add);
        page.add(head);
        this._monHead = head;

        this._lastProfiles = null;
        this._settings.connect('changed::monitor-profiles', () => {
            if (this._settings.get_string('monitor-profiles') !== this._lastProfiles)
                this._rebuildProfiles();
        });
        // plugging a monitor in or out updates the "connected" status
        Gdk.Display.get_default()?.get_monitors()?.connect('items-changed', () =>
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 800, () => {
                this._refreshConnected();
                return GLib.SOURCE_REMOVE;
            }));
        this._rebuildProfiles();
        this._refreshConnected();
        return page;
    }

    async _refreshConnected() {
        try {
            this._connected = await getMonitors();
        } catch (e) {
            logError(e, 'app-placement prefs: DisplayConfig');
            this._connected = [];
        }
        for (const g of this._monGroups)
            g._sync?.();
    }

    _rebuildProfiles() {
        for (const g of this._monGroups)
            this._monPage.remove(g);
        this._monGroups = [];
        const profiles = this._profiles();
        if (!profiles.length) {
            const g = new Adw.PreferencesGroup();
            g.add(new Adw.ActionRow({
                title: 'Пока нет запомненных мониторов',
                subtitle: 'Подключите монитор и нажмите «+» выше',
            }));
            this._monPage.add(g);
            this._monGroups.push(g);
            return;
        }
        for (const p of profiles) {
            const g = this._profileGroup(p);
            this._monPage.add(g);
            this._monGroups.push(g);
        }
    }

    _chooseMonitor() {
        const dialog = new Adw.Dialog({title: 'Запомнить монитор', content_width: 460});
        const tv = new Adw.ToolbarView();
        tv.add_top_bar(new Adw.HeaderBar());
        const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 12,
            margin_start: 12, margin_end: 12, margin_bottom: 12});
        box.append(new Gtk.Label({
            label: 'Подключённые сейчас мониторы',
            xalign: 0, css_classes: ['dim-label'],
        }));
        const list = new Gtk.ListBox({css_classes: ['boxed-list'], selection_mode: Gtk.SelectionMode.NONE});
        box.append(list);
        tv.set_content(box);
        dialog.set_child(tv);

        getMonitors().then(mons => {
            const profiles = this._profiles();
            if (!mons.length)
                list.append(new Adw.ActionRow({title: 'Не удалось получить список мониторов'}));
            for (const m of mons) {
                const known = profiles.some(p => matches(p, m));
                const r = new Adw.ActionRow({
                    title: GLib.markup_escape_text(describe(m), -1),
                    subtitle: GLib.markup_escape_text([
                        m.connector,
                        m.builtin ? 'встроенный' : null,
                        hasSerial(m) ? `№ ${m.serial}` : null,
                        known ? 'уже запомнен' : null,
                    ].filter(Boolean).join(' · '), -1),
                    activatable: !known,
                    sensitive: !known,
                });
                r.add_prefix(new Gtk.Image({
                    icon_name: m.builtin ? 'computer-symbolic' : 'video-display-symbolic',
                    pixel_size: 24,
                }));
                r.connect('activated', () => {
                    const list2 = this._profiles();
                    list2.push({
                        id: GLib.uuid_string_random(),
                        name: m.name || describe(m),
                        vendor: m.vendor, product: m.product, serial: m.serial,
                        match: 'model',
                        onConnect: true,
                        newWindows: 'launch',
                        onDisconnect: 'restore',
                        apps: [],
                    });
                    this._saveProfiles(list2);
                    this._rebuildProfiles();
                    dialog.close();
                });
                list.append(r);
            }
        }).catch(e => logError(e, 'app-placement prefs: DisplayConfig'));
        dialog.present(this._window);
    }

    _profileGroup(profile) {
        const id = profile.id;
        const current = () => this._profiles().find(p => p.id === id) ?? profile;
        const group = new Adw.PreferencesGroup({
            title: GLib.markup_escape_text(profile.name || describe(profile), -1),
        });

        // header: apply now · delete
        const hbox = new Gtk.Box({spacing: 6, valign: Gtk.Align.CENTER});
        const apply = new Gtk.Button({
            label: 'Применить',
            tooltip_text: 'Перенести окна на этот монитор сейчас',
            css_classes: ['flat'],
        });
        apply.connect('clicked', () => this._settings.set_string('profile-request', id));
        const del = new Gtk.Button({
            icon_name: 'user-trash-symbolic',
            tooltip_text: 'Забыть монитор',
            css_classes: ['flat'],
        });
        del.connect('clicked', () => {
            const ask = new Adw.AlertDialog({
                heading: 'Забыть монитор?',
                body: `Профиль «${current().name || describe(current())}» и его список приложений будут удалены.`,
            });
            ask.add_response('cancel', 'Отмена');
            ask.add_response('delete', 'Забыть');
            ask.set_response_appearance('delete', Adw.ResponseAppearance.DESTRUCTIVE);
            ask.connect('response', (_d, resp) => {
                if (resp !== 'delete')
                    return;
                this._saveProfiles(this._profiles().filter(p => p.id !== id));
                this._rebuildProfiles();
            });
            ask.present(this._window);
        });
        hbox.append(apply);
        hbox.append(del);
        group.set_header_suffix(hbox);

        group._sync = () => {
            const p = current();
            const mon = this._connected.find(m => matches(p, m));
            const model = [p.vendor, p.product].filter(Boolean).join(' ');
            group.description = GLib.markup_escape_text(mon
                ? `Подключён · ${mon.connector} · ${model}`
                : `Сейчас не подключён · ${model}`, -1);
            apply.sensitive = !!mon;
        };
        group._sync();

        // --- how it is recognised ---
        const serialOk = hasSerial(profile);
        const matchChoices = [['model', 'По модели'], ['serial', 'Только этот']];
        if (!serialOk)
            matchChoices.pop();
        const matchRow = new Adw.ComboRow({
            title: 'Узнавать монитор',
            subtitle: serialOk ? '' : 'Нет серийного номера',
            model: Gtk.StringList.new(matchChoices.map(c => c[1])),
        });
        matchRow.selected = Math.max(0, matchChoices.findIndex(c => c[0] === (profile.match ?? 'model')));
        matchRow.connect('notify::selected', () => {
            this._updateProfile(id, p => (p.match = matchChoices[matchRow.selected][0]));
            group._sync();
        });
        group.add(matchRow);

        const onConnect = new Adw.SwitchRow({
            title: 'Переносить окна при подключении',
            subtitle: 'Уже открытые окна приложений из списка переезжают на этот монитор',
            active: profile.onConnect !== false,
        });
        onConnect.connect('notify::active', () =>
            this._updateProfile(id, p => (p.onConnect = onConnect.active)));
        group.add(onConnect);

        group.add(this._profileChoice(id, 'newWindows', NEW_WINDOWS, profile.newWindows ?? 'launch', {
            title: 'Новые окна, пока он подключён',
        }));
        group.add(this._profileChoice(id, 'onDisconnect', ON_DISCONNECT, profile.onDisconnect ?? 'restore', {
            title: 'При отключении',
        }));

        // --- apps ---
        for (const entry of profile.apps)
            group.add(this._profileAppRow(id, entry));

        const addApp = new Adw.ActionRow({title: 'Добавить приложение', activatable: true});
        addApp.add_prefix(new Gtk.Image({icon_name: 'list-add-symbolic'}));
        addApp.connect('activated', () =>
            this._chooseApp(new Set(current().apps.map(a => a.app)), appId => {
                this._updateProfile(id, p => p.apps.push({
                    app: appId, x: 0, y: 0, w: 1, h: 1, maximize: true, keep: false,
                }));
                this._rebuildProfiles();
            }));
        group.add(addApp);
        return group;
    }

    _profileChoice(id, key, choices, value, props) {
        const row = new Adw.ComboRow({
            ...props,
            model: Gtk.StringList.new(choices.map(c => c[1])),
        });
        row.selected = Math.max(0, choices.findIndex(c => c[0] === value));
        row.connect('notify::selected', () =>
            this._updateProfile(id, p => (p[key] = choices[row.selected][0])));
        return row;
    }

    _profileAppRow(id, entry) {
        const presets = [...PRESETS, KEEP_PRESET];
        const info = appInfo(entry.app);
        const row = new Adw.ExpanderRow({
            title: GLib.markup_escape_text(info?.get_display_name() ?? entry.app, -1),
            subtitle: GLib.markup_escape_text(placementSummary(entry, presets), -1),
        });
        row.add_prefix(appIcon(info, entry.app));
        const current = () => this._profiles().find(p => p.id === id)?.apps.find(a => a.app === entry.app) ?? entry;
        const update = patch => this._updateProfile(id, p => {
            const e = p.apps.find(a => a.app === entry.app);
            if (e)
                Object.assign(e, patch);
        });
        this._geometryRows(row, entry, presets, update, current, () =>
            (row.subtitle = GLib.markup_escape_text(placementSummary(current(), presets), -1)));

        const take = new Adw.ActionRow({
            title: 'Взять положение из открытого окна',
            subtitle: 'Расположите окно на этом мониторе как нужно и нажмите',
        });
        const takeBtn = new Gtk.Button({label: 'Взять', valign: Gtk.Align.CENTER});
        takeBtn.connect('clicked', () =>
            this._settings.set_string('capture-request', `profile:${id}:${entry.app}`));
        take.add_suffix(takeBtn);
        row.add_row(take);

        const delRow = new Adw.ActionRow({title: 'Убрать из профиля'});
        const del = new Gtk.Button({icon_name: 'user-trash-symbolic', valign: Gtk.Align.CENTER,
            css_classes: ['destructive-action']});
        del.connect('clicked', () => {
            this._updateProfile(id, p => (p.apps = p.apps.filter(a => a.app !== entry.app)));
            this._rebuildProfiles();
        });
        delRow.add_suffix(del);
        row.add_row(delRow);
        return row;
    }
}
