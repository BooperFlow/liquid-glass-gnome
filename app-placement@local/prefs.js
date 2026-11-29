import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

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

function presetIndex(rule) {
    if (rule.maximize)
        return PRESETS.findIndex(p => p[1] === 'maximize');
    const eq = (a, b) => Math.abs(a - b) < 0.002;
    const i = PRESETS.findIndex(([, p]) => p && p !== 'maximize' &&
        eq(p.x, rule.x) && eq(p.y, rule.y) && eq(p.w, rule.w) && eq(p.h, rule.h));
    return i >= 0 ? i : 0;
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
        addBtn.connect('clicked', () => this._chooseApp());
        this._group.set_header_suffix(addBtn);
        page.add(this._group);
        this._rows = [];

        this._lastWritten = null;
        this._settings.connect('changed::rules', () => {
            if (this._settings.get_string('rules') !== this._lastWritten)
                this._rebuild();
        });
        this._settings.connect('changed::capture-status', () => {
            const st = this._settings.get_string('capture-status');
            if (!st)
                return;
            const [kind] = st.split(':');
            const msg = kind === 'ok' ? 'Положение окна сохранено'
                : kind === 'none' ? 'Нет открытого окна этого приложения'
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
        const info = Gio.DesktopAppInfo.new(rule.app);
        const row = new Adw.ExpanderRow({
            title: GLib.markup_escape_text(info?.get_display_name() ?? rule.app, -1),
            subtitle: GLib.markup_escape_text(rule.app, -1),
        });
        const icon = new Gtk.Image({gicon: info?.get_icon() ?? Gio.ThemedIcon.new('application-x-executable'), pixel_size: 32});
        row.add_prefix(icon);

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

        // --- mode ---
        const modeRow = new Adw.ComboRow({
            title: 'Когда применять',
            model: Gtk.StringList.new(MODES.map(m => m[1])),
        });
        modeRow.selected = Math.max(0, MODES.findIndex(m => m[0] === (rule.mode ?? 'launch')));
        modeRow.connect('notify::selected', () =>
            this._update(rule.app, {mode: MODES[modeRow.selected][0]}));
        row.add_row(modeRow);

        // --- preset + exact numbers ---
        const presetRow = new Adw.ComboRow({
            title: 'Расположение',
            model: Gtk.StringList.new(PRESETS.map(p => p[0])),
        });
        presetRow.selected = presetIndex(rule);
        row.add_row(presetRow);

        const spins = {};
        let syncing = false;
        const fields = [['x', 'Отступ слева, %'], ['y', 'Отступ сверху, %'], ['w', 'Ширина, %'], ['h', 'Высота, %']];
        for (const [key, title] of fields) {
            const spin = new Adw.SpinRow({
                title,
                digits: 1,
                adjustment: new Gtk.Adjustment({
                    lower: key === 'w' || key === 'h' ? 5 : 0, upper: 100,
                    step_increment: 1, page_increment: 10,
                }),
                value: Math.round((rule[key] ?? 0.5) * 1000) / 10,
                sensitive: !rule.maximize,
            });
            spin.connect('notify::value', () => {
                if (syncing)
                    return;
                this._update(rule.app, {[key]: spin.value / 100, maximize: false});
                syncing = true;
                presetRow.selected = presetIndex({...this._rules().find(r => r.app === rule.app)});
                syncing = false;
            });
            spins[key] = spin;
            row.add_row(spin);
        }
        presetRow.connect('notify::selected', () => {
            if (syncing)
                return;
            const p = PRESETS[presetRow.selected][1];
            if (!p)
                return;
            syncing = true;
            if (p === 'maximize') {
                this._update(rule.app, {maximize: true});
                Object.values(spins).forEach(s => (s.sensitive = false));
            } else {
                this._update(rule.app, {...p, maximize: false});
                for (const k of Object.keys(spins)) {
                    spins[k].sensitive = true;
                    spins[k].value = Math.round(p[k] * 1000) / 10;
                }
            }
            syncing = false;
        });

        // --- actions ---
        const actions = new Adw.ActionRow({title: 'Взять положение из открытого окна',
            subtitle: 'Откройте приложение, расположите окно как нужно и нажмите'});
        const capture = new Gtk.Button({label: 'Взять', valign: Gtk.Align.CENTER});
        capture.connect('clicked', () => this._settings.set_string('capture-request', rule.app));
        actions.add_suffix(capture);
        row.add_row(actions);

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

    _chooseApp() {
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

        const existing = new Set(this._rules().map(r => r.app));
        const apps = Gio.AppInfo.get_all()
            .filter(a => a.should_show() && a.get_id() && !existing.has(a.get_id()))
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
                const rules = this._rules();
                rules.push({app: a.get_id(), monitor: 'primary', mode: 'launch',
                    x: 0.15, y: 0.1, w: 0.7, h: 0.8, maximize: false});
                this._save(rules);
                this._rebuild();
                dialog.close();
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
}
