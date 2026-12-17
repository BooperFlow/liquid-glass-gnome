import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {T, systemLanguage} from './lib/l10n.js';

const SURFACES = [
    ['panel-transparent', 'Прозрачная строка меню', 'Как в macOS Tahoe'],
    ['panel-pills', 'Стеклянные капсулы в строке меню', 'При наведении и для открытых меню'],
    ['panel-status-pill', 'Системные значки всегда на капсуле',
        'Сеть, звук и батарея выделены стеклом и без наведения'],
    ['panel-clock-right', 'Часы справа', ''],
    ['panel-app-name', 'Имя активного приложения слева', 'С меню приложения'],
    ['glass-menus', 'Меню и Центр управления', ''],
    ['glass-notifications', 'Уведомления', ''],
    ['notification-groups', 'Понятные группы уведомлений',
        'Значок и имя приложения, счётчик, заметные кнопки «Свернуть», «Очистить», ×'],
    ['glass-osd', 'Громкость / яркость (OSD)', ''],
    ['glass-switcher', 'Переключатели Alt+Tab и рабочих столов', ''],
    ['glass-dialogs', 'Диалоги и папки приложений', ''],
    ['glass-overview', 'Панель и поиск в обзоре', ''],
    ['overview-wallpaper', 'Обои за обзором', 'Размытые и притемнённые, как в Mission Control'],
];

const MATERIAL = [
    ['blur-strength', 'Матовость (размытие)', 3],
    ['refraction-strength', 'Преломление по краю', 3],
    ['dispersion-strength', 'Хроматическая дисперсия', 4],
    ['tint-strength', 'Тонировка (читаемость)', 2],
    ['highlight-strength', 'Блики', 3],
    ['shadow-strength', 'Тень', 3],
    ['vibrancy-strength', 'Насыщенность фона', 3],
];

// A combo row bound to a string key with fixed choices: [[value, title, subtitle]].
function choiceRow(settings, key, title, choices) {
    const row = new Adw.ComboRow({title, model: Gtk.StringList.new(choices.map(c => c[1]))});
    const sync = () => {
        const i = Math.max(0, choices.findIndex(c => c[0] === settings.get_string(key)));
        if (row.selected !== i)
            row.selected = i;
        row.subtitle = choices[i][2] ?? '';
    };
    sync();
    row.connect('notify::selected', () => {
        const v = choices[row.selected][0];
        if (settings.get_string(key) !== v)
            settings.set_string(key, v);
    });
    settings.connect(`changed::${key}`, sync);
    return row;
}

function switchRow(settings, key, title, subtitle = '') {
    const row = new Adw.SwitchRow({title, subtitle});
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

export default class LiquidGlassPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(640, 780);
        window.search_enabled = true;

        window.add(this._lookPage(settings));
        window.add(this._dockPage(settings));
        window.add(this._filesPage(settings));
        window.add(this._trayPage(settings));
        window.add(this._weatherPage(settings));
        window.add(this._notifIconsPage(settings));
        window.add(this._clipboardPage(settings));
        window.add(this._workspacesPage(settings));
    }

    _lookPage(settings) {
        const page = new Adw.PreferencesPage({title: 'Вид', icon_name: 'applications-graphics-symbolic'});

        const surf = new Adw.PreferencesGroup({title: 'Поверхности'});
        page.add(surf);
        for (const [key, title, subtitle] of SURFACES)
            surf.add(switchRow(settings, key, title, subtitle));

        const motion = new Adw.PreferencesGroup({title: 'Анимации'});
        page.add(motion);
        motion.add(switchRow(settings, 'liquid-motion', 'Жидкие анимации',
            'Меню «вытекают» из своей кнопки и втягиваются обратно, всплывающие окна ' +
            'появляются с пружинкой. Следует общему переключателю анимаций GNOME'));

        const mat = new Adw.PreferencesGroup({
            title: 'Материал',
            description: '1.0 — значения, подобранные под Apple',
        });
        page.add(mat);
        for (const [key, title, max] of MATERIAL) {
            const row = new Adw.SpinRow({
                title,
                digits: 2,
                adjustment: new Gtk.Adjustment({lower: 0, upper: max, step_increment: 0.05, page_increment: 0.25}),
            });
            settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
            mat.add(row);
        }

        const resetGroup = new Adw.PreferencesGroup();
        page.add(resetGroup);
        const reset = new Gtk.Button({label: 'Сбросить всё по умолчанию', halign: Gtk.Align.CENTER, css_classes: ['pill']});
        reset.connect('clicked', () => {
            for (const key of settings.settings_schema.list_keys()) {
                // remembered tray icons are data, not preferences
                if (key !== 'tray-known')
                    settings.reset(key);
            }
        });
        resetGroup.add(reset);
        return page;
    }

    _dockPage(settings) {
        const page = new Adw.PreferencesPage({title: 'Dock', icon_name: 'user-desktop-symbolic'});
        const dock = new Adw.PreferencesGroup({title: 'Dock'});
        page.add(dock);
        dock.add(switchRow(settings, 'dock-enabled', 'Плавающий стеклянный Dock'));

        const autohide = switchRow(settings, 'dock-autohide', 'Автоматически скрывать',
            'Как в macOS: Dock уезжает вниз и выезжает, когда указатель подходит к нижнему краю');
        dock.add(autohide);

        const modes = ['edge', 'pressure'];
        const revealRow = new Adw.ComboRow({
            title: 'Показывать Dock',
            subtitle: '«Продавить за край» — нужно упереться указателем в нижний край и вести дальше вниз',
            model: Gtk.StringList.new(['Подвести к нижнему краю', 'Продавить за нижний край']),
        });
        const pressureRow = new Adw.SpinRow({
            title: 'Сила нажима',
            subtitle: 'Насколько «продавить» за край, в пикселях движения мыши',
            adjustment: new Gtk.Adjustment({lower: 30, upper: 400, step_increment: 10, page_increment: 50}),
        });
        settings.bind('dock-pressure-threshold', pressureRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        const syncReveal = () => {
            const i = Math.max(0, modes.indexOf(settings.get_string('dock-reveal-mode')));
            if (revealRow.selected !== i)
                revealRow.selected = i;
            const auto = settings.get_boolean('dock-autohide');
            revealRow.sensitive = auto;
            pressureRow.sensitive = auto && i === 1;
        };
        syncReveal();
        revealRow.connect('notify::selected', () => {
            if (settings.get_string('dock-reveal-mode') !== modes[revealRow.selected])
                settings.set_string('dock-reveal-mode', modes[revealRow.selected]);
        });
        settings.connect('changed::dock-reveal-mode', syncReveal);
        settings.connect('changed::dock-autohide', syncReveal);
        dock.add(revealRow);
        dock.add(pressureRow);

        const reserve = switchRow(settings, 'dock-reserve-space', 'Резервировать место',
            'Развёрнутые окна заканчиваются над Dock');
        settings.bind('dock-autohide', reserve, 'sensitive', Gio.SettingsBindFlags.GET | Gio.SettingsBindFlags.INVERT_BOOLEAN);
        dock.add(reserve);

        const sizes = [32, 48, 64];
        const sizeRow = new Adw.ComboRow({
            title: 'Размер значков',
            model: Gtk.StringList.new(sizes.map(s => `${s} px`)),
        });
        const syncSize = () => {
            sizeRow.selected = Math.max(0, sizes.indexOf(settings.get_int('dock-icon-size')));
        };
        syncSize();
        sizeRow.connect('notify::selected', () => {
            if (settings.get_int('dock-icon-size') !== sizes[sizeRow.selected])
                settings.set_int('dock-icon-size', sizes[sizeRow.selected]);
        });
        settings.connect('changed::dock-icon-size', syncSize);
        dock.add(sizeRow);
        return page;
    }

    _filesPage(settings) {
        const page = new Adw.PreferencesPage({title: 'Приложения', icon_name: 'system-file-manager-symbolic'});

        const main = new Adw.PreferencesGroup({
            title: 'Файлы',
            description: 'Окна файлового менеджера из жидкого стекла: сквозь фон окна видны ' +
                'размытые обои и окна под ним, по краю — преломление и блики',
        });
        page.add(main);
        const enabled = switchRow(settings, 'files-glass', 'Стеклянные окна «Файлов»');
        main.add(enabled);

        const look = new Adw.PreferencesGroup({title: 'Вид'});
        page.add(look);
        const opacity = new Adw.SpinRow({
            title: 'Плотность фона',
            subtitle: 'Плотность области с файлами: больше — лучше читается текст. ' +
                'Даже на максимуме окно остаётся стеклом. Меняется после перезапуска «Файлов» (кнопка ниже)',
            digits: 2,
            adjustment: new Gtk.Adjustment({lower: 0.15, upper: 0.95, step_increment: 0.05, page_increment: 0.1}),
        });
        settings.bind('files-opacity', opacity, 'value', Gio.SettingsBindFlags.DEFAULT);
        look.add(opacity);
        const blur = new Adw.SpinRow({
            title: 'Матовость',
            subtitle: 'Насколько размыто то, что за окном. Меняется сразу',
            digits: 2,
            adjustment: new Gtk.Adjustment({lower: 0, upper: 2, step_increment: 0.05, page_increment: 0.25}),
        });
        settings.bind('files-blur', blur, 'value', Gio.SettingsBindFlags.DEFAULT);
        look.add(blur);
        look.add(switchRow(settings, 'files-floating-sidebar', 'Плавающая боковая панель',
            'Боковая панель — отдельная стеклянная плашка внутри окна, как в Finder'));
        settings.bind('files-glass', look, 'sensitive', Gio.SettingsBindFlags.GET);

        const apply = new Adw.PreferencesGroup({
            title: 'Применение',
            description: '«Файлы» читают свой стиль только при запуске. После включения, выключения ' +
                'или смены плотности и боковой панели перезапустите их. Матовость и материал ' +
                'со страницы «Вид» применяются сразу.',
        });
        page.add(apply);
        const restart = new Adw.ActionRow({
            title: 'Перезапустить «Файлы»',
            subtitle: 'Закроет все окна «Файлов» и откроет новое. Не нажимайте, пока идёт копирование',
            activatable: true,
        });
        restart.add_suffix(new Gtk.Image({icon_name: 'view-refresh-symbolic'}));
        restart.connect('activated', () => {
            try {
                GLib.spawn_command_line_async("sh -c 'nautilus -q; sleep 1; nautilus --new-window'");
            } catch (e) {
                logError(e, 'liquid-glass: restart files');
            }
        });
        apply.add(restart);

        const apps = new Adw.PreferencesGroup({
            title: 'Другие приложения',
            description: 'Приложения на libadwaita (стандартные приложения GNOME и всё, что ' +
                'сделано по их образцу) и на GTK 3 (Терминал и подобные) — у этих стеклянный ' +
                'только заголовок. Приложения читают стиль только при запуске — ' +
                'перезапустите их после изменения',
        });
        page.add(apps);
        apps.add(choiceRow(settings, 'apps-glass', 'Жидкое стекло', [
            ['window', 'Всё окно', 'Как в «Файлах»: сквозь окно видно размытое то, что под ним'],
            ['header', 'Только заголовок', 'Стеклянная только верхняя панель окна'],
            ['off', 'Выключено', 'Приложения выглядят как обычно'],
        ]));
        const appsOpacity = new Adw.SpinRow({
            title: 'Плотность фона',
            subtitle: 'Меньше — прозрачнее, больше — лучше читается текст',
            digits: 2,
            adjustment: new Gtk.Adjustment({lower: 0.15, upper: 0.95, step_increment: 0.05, page_increment: 0.1}),
        });
        settings.bind('apps-opacity', appsOpacity, 'value', Gio.SettingsBindFlags.DEFAULT);
        const syncApps = () => (appsOpacity.sensitive = settings.get_string('apps-glass') !== 'off');
        syncApps();
        settings.connect('changed::apps-glass', syncApps);
        apps.add(appsOpacity);

        const kitty = new Adw.PreferencesGroup({
            title: 'Терминал kitty',
            description: 'Изменения видны сразу, перезапускать kitty не нужно. Матовость — общая с «Файлами»',
        });
        page.add(kitty);
        kitty.add(switchRow(settings, 'kitty-terminal', 'Открывать kitty вместо Терминала GNOME',
            'В том числе «Открыть в терминале» в «Файлах». Пока открыты окна Терминала GNOME, ' +
            'новые тоже открываются в нём'));
        kitty.add(switchRow(settings, 'kitty-glass', 'Жидкое стекло в kitty',
            'Всё окно стеклянное, с заголовком и скруглёнными углами'));
        const kittyOpacity = new Adw.SpinRow({
            title: 'Плотность фона',
            subtitle: 'Меньше — прозрачнее, больше — лучше читается текст',
            digits: 2,
            adjustment: new Gtk.Adjustment({lower: 0.15, upper: 0.95, step_increment: 0.05, page_increment: 0.1}),
        });
        settings.bind('kitty-opacity', kittyOpacity, 'value', Gio.SettingsBindFlags.DEFAULT);
        settings.bind('kitty-glass', kittyOpacity, 'sensitive', Gio.SettingsBindFlags.GET);
        kitty.add(kittyOpacity);
        return page;
    }

    _trayPage(settings) {
        const page = new Adw.PreferencesPage({title: 'Трей', icon_name: 'view-grid-symbolic'});

        const main = new Adw.PreferencesGroup({
            title: 'Трей',
            description: 'Значки приложений, которые умеют сидеть в трее (Telegram, Discord, Steam, Nextcloud, KeePassXC…)',
        });
        page.add(main);
        main.add(switchRow(settings, 'tray-enabled', 'Показывать трей'));

        const positions = [['left', 'Слева'], ['center', 'По центру'], ['right', 'Справа']];
        const posRow = new Adw.ComboRow({
            title: 'Расположение',
            subtitle: 'Где в верхней панели находится трей',
            model: Gtk.StringList.new(positions.map(p => p[1])),
        });
        const syncPos = () => {
            posRow.selected = Math.max(0, positions.findIndex(p => p[0] === settings.get_string('tray-position')));
        };
        syncPos();
        posRow.connect('notify::selected', () => {
            const v = positions[posRow.selected][0];
            if (settings.get_string('tray-position') !== v)
                settings.set_string('tray-position', v);
        });
        settings.connect('changed::tray-position', syncPos);
        main.add(posRow);

        const win = new Adw.PreferencesGroup({
            title: 'Как в Windows',
            description: 'Значки, скрытые с панели, живут в меню переполнения за кнопкой со стрелкой. ' +
                'ЛКМ — открыть приложение, ПКМ — его меню, СКМ — дополнительное действие, колесо — прокрутка. ' +
                'Скрыть или закрепить значок можно прямо из его меню.',
        });
        page.add(win);
        win.add(switchRow(settings, 'tray-show-all', 'Всегда показывать все значки',
            'Без меню переполнения'));
        win.add(switchRow(settings, 'tray-new-visible', 'Новые значки сразу на панели',
            'Иначе новые значки попадают в меню переполнения'));

        const icons = new Adw.PreferencesGroup({
            title: 'Значки',
            description: 'Включено — на панели, выключено — в меню переполнения',
        });
        page.add(icons);
        const rows = [];
        const empty = new Adw.ActionRow({
            title: 'Пока ни одно приложение не показало значок',
            subtitle: 'Запустите приложение с значком в трее — оно появится здесь',
        });
        const fill = () => {
            rows.forEach(r => icons.remove(r));
            rows.length = 0;
            const known = settings.get_strv('tray-known');
            if (!known.length) {
                icons.add(empty);
                rows.push(empty);
                return;
            }
            const showAll = settings.get_boolean('tray-show-all');
            const pinned = settings.get_strv('tray-pinned');
            const hidden = settings.get_strv('tray-hidden');
            const def = settings.get_boolean('tray-new-visible');
            for (const entry of known) {
                const [id, title] = entry.split('\t');
                const row = new Adw.SwitchRow({
                    title: title || id,
                    subtitle: title && title !== id ? id : '',
                    sensitive: !showAll,
                });
                row.active = showAll || pinned.includes(id) || (!hidden.includes(id) && def);
                row.connect('notify::active', () => {
                    const p = settings.get_strv('tray-pinned').filter(x => x !== id);
                    const h = settings.get_strv('tray-hidden').filter(x => x !== id);
                    (row.active ? p : h).push(id);
                    settings.set_strv('tray-pinned', p);
                    settings.set_strv('tray-hidden', h);
                });
                icons.add(row);
                rows.push(row);
            }
            const forget = new Adw.ActionRow({title: 'Забыть все значки', activatable: true});
            forget.add_suffix(new Gtk.Image({icon_name: 'user-trash-symbolic'}));
            forget.connect('activated', () => {
                settings.reset('tray-known');
                settings.reset('tray-pinned');
                settings.reset('tray-hidden');
            });
            icons.add(forget);
            rows.push(forget);
        };
        fill();
        // rebuild only when the list of icons or the defaults change, not on
        // every toggle (that would rebuild the row being clicked)
        for (const k of ['tray-known', 'tray-show-all', 'tray-new-visible'])
            settings.connect(`changed::${k}`, fill);
        return page;
    }

    _weatherPage(settings) {
        // the weather follows the system language, whatever the rest is in
        const page = new Adw.PreferencesPage({title: T.weather, icon_name: 'weather-few-clouds-symbolic'});

        const main = new Adw.PreferencesGroup({title: T.weather, description: T.pDesc});
        page.add(main);
        main.add(switchRow(settings, 'weather-enabled', T.pEnabled));
        main.add(choiceRow(settings, 'weather-position', T.pPosition, [
            ['clock', ...T.pPosClock],
            ['right', ...T.pPosRight],
            ['center', ...T.pPosCenter],
            ['left', ...T.pPosLeft],
        ]));
        main.add(choiceRow(settings, 'weather-display', T.pDisplay, [
            ['icon-temp', T.pIconTemp, ''],
            ['icon', T.pIcon, ''],
            ['temp', T.pTemp, ''],
        ]));
        main.add(switchRow(settings, 'weather-show-condition', T.pCondition, T.pConditionSub));

        // ---- location ----
        const where = new Adw.PreferencesGroup({title: T.pLocation});
        page.add(where);
        const modeRow = choiceRow(settings, 'weather-location-mode', T.pPlace, [
            ['auto', ...T.pAuto],
            ['manual', ...T.pManual],
        ]);
        where.add(modeRow);

        const locSettings = new Gio.Settings({schema_id: 'org.gnome.system.location'});
        const geoRow = new Adw.ActionRow({
            title: T.pGeoOff,
            subtitle: T.pGeoOffSub,
            activatable: true,
        });
        geoRow.add_prefix(new Gtk.Image({icon_name: 'dialog-information-symbolic'}));
        geoRow.add_suffix(new Gtk.Image({icon_name: 'go-next-symbolic'}));
        geoRow.connect('activated', () => {
            try {
                GLib.spawn_command_line_async('gnome-control-center location');
            } catch (e) {
                logError(e, 'liquid-glass: location settings');
            }
        });
        where.add(geoRow);
        const ipRow = switchRow(settings, 'weather-ip-fallback', T.pIp, T.pIpSub);
        where.add(ipRow);

        const chosen = new Adw.ActionRow({title: '', subtitle: ''});
        chosen.add_prefix(new Gtk.Image({icon_name: 'mark-location-symbolic'}));
        where.add(chosen);

        const search = new Adw.EntryRow({title: T.pFindCity, show_apply_button: true});
        where.add(search);

        const results = new Adw.PreferencesGroup({title: T.pResults});
        results.visible = false;
        page.add(results);
        let resultRows = [];
        const clearResults = () => {
            resultRows.forEach(r => results.remove(r));
            resultRows = [];
        };

        const syncWhere = () => {
            const auto = settings.get_string('weather-location-mode') !== 'manual';
            const geo = locSettings.get_boolean('enabled');
            geoRow.visible = auto && !geo;
            ipRow.visible = auto;
            const name = settings.get_string('weather-location-name');
            chosen.visible = !auto;
            if (name) {
                chosen.title = name;
                chosen.subtitle = `${settings.get_double('weather-latitude').toFixed(3)}, ` +
                    `${settings.get_double('weather-longitude').toFixed(3)}`;
            } else {
                chosen.title = T.pNoCity;
                chosen.subtitle = T.pNoCitySub;
            }
        };
        syncWhere();
        for (const k of ['weather-location-mode', 'weather-location-name', 'weather-latitude', 'weather-longitude'])
            settings.connect(`changed::${k}`, syncWhere);
        locSettings.connect('changed::enabled', syncWhere);

        const session = new Soup.Session({user_agent: 'liquid-glass-gnome-weather', timeout: 15});
        // place names in the system language
        const lang = systemLanguage;
        const message = (title, subtitle = '') => {
            const row = new Adw.ActionRow({title, subtitle});
            results.add(row);
            resultRows.push(row);
        };
        let cancellable = null;
        const doSearch = () => {
            const text = search.text.trim();
            clearResults();
            results.visible = true;
            if (text.length < 2) {
                message(T.pTwoLetters);
                return;
            }
            cancellable?.cancel();
            cancellable = new Gio.Cancellable();
            const mine = cancellable;
            message(T.pSearching);
            const url = 'https://geocoding-api.open-meteo.com/v1/search?count=8&format=json' +
                `&language=${encodeURIComponent(lang)}&name=${encodeURIComponent(text)}`;
            const msg = Soup.Message.new('GET', url);
            session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, mine, (_s, res) => {
                if (mine.is_cancelled())
                    return;
                clearResults();
                let found;
                try {
                    const bytes = session.send_and_read_finish(res);
                    if (msg.get_status() !== Soup.Status.OK)
                        throw new Error(`HTTP ${msg.get_status()}`);
                    found = JSON.parse(new TextDecoder().decode(bytes.toArray())).results ?? [];
                } catch (e) {
                    message(T.pSearchFailed, e.message);
                    return;
                }
                if (!found.length) {
                    message(T.pNothing, T.pNothingSub);
                    return;
                }
                for (const r of found) {
                    const where2 = [r.admin1, r.country].filter(Boolean).join(', ');
                    const row = new Adw.ActionRow({
                        title: r.name,
                        subtitle: `${where2}${r.postcodes?.length ? ` · ${r.postcodes[0]}` : ''}`,
                        activatable: true,
                    });
                    row.connect('activated', () => {
                        settings.set_double('weather-latitude', r.latitude);
                        settings.set_double('weather-longitude', r.longitude);
                        settings.set_string('weather-location-name', r.name);
                        settings.set_string('weather-location-mode', 'manual');
                        clearResults();
                        results.visible = false;
                        search.text = '';
                    });
                    results.add(row);
                    resultRows.push(row);
                }
            });
        };
        search.connect('apply', doSearch);
        search.connect('entry-activated', doSearch);

        // ---- updates and units ----
        const upd = new Adw.PreferencesGroup({
            title: T.pUpdates,
            description: T.pUpdatesDesc,
        });
        page.add(upd);
        const intervals = [10, 15, 30, 60, 120, 180];
        const intervalName = T.pEvery;
        const intervalRow = new Adw.ComboRow({
            title: T.pInterval,
            model: Gtk.StringList.new(intervals.map(intervalName)),
        });
        const syncInterval = () => {
            const v = settings.get_int('weather-interval');
            let i = intervals.indexOf(v);
            if (i < 0)
                i = intervals.findIndex(x => x >= v) >= 0 ? intervals.findIndex(x => x >= v) : intervals.length - 1;
            if (intervalRow.selected !== i)
                intervalRow.selected = i;
        };
        syncInterval();
        intervalRow.connect('notify::selected', () => {
            const v = intervals[intervalRow.selected];
            if (settings.get_int('weather-interval') !== v)
                settings.set_int('weather-interval', v);
        });
        settings.connect('changed::weather-interval', syncInterval);
        upd.add(intervalRow);
        upd.add(choiceRow(settings, 'weather-temp-unit', T.pTempUnit, [
            ['c', '°C'], ['f', '°F'],
        ]));
        upd.add(choiceRow(settings, 'weather-wind-unit', T.pWindUnit, [
            ['kmh', T.kmh], ['ms', T.ms],
        ]));
        upd.add(choiceRow(settings, 'weather-pressure-unit', T.pPressureUnit, [
            ['hpa', T.hpa], ['mmhg', T.mmhgLong],
        ]));

        // ---- warnings ----
        const warn = new Adw.PreferencesGroup({
            title: T.pWarnings,
            description: T.pWarningsDesc,
        });
        page.add(warn);
        warn.add(choiceRow(settings, 'weather-alert-badge', T.pBadge, [
            ['minor', ...T.pBadgeMinor],
            ['moderate', ...T.pBadgeModerate],
            ['severe', ...T.pBadgeSevere],
            ['off', ...T.pBadgeOff],
        ]));
        warn.add(choiceRow(settings, 'weather-alert-language', T.pAlertLang, [
            ['de', ...T.pGerman],
            ['en', ...T.pEnglish],
        ]));

        for (const g of [where, upd, warn])
            settings.bind('weather-enabled', g, 'sensitive', Gio.SettingsBindFlags.GET);
        return page;
    }

    _notifIconsPage(settings) {
        const page = new Adw.PreferencesPage({title: T.nNotifications, icon_name: 'preferences-system-notifications-symbolic'});

        const main = new Adw.PreferencesGroup({title: T.pnTitle, description: T.pnDesc});
        page.add(main);
        main.add(switchRow(settings, 'notif-icons-enabled', T.pnEnabled));

        const look = new Adw.PreferencesGroup();
        page.add(look);
        look.add(choiceRow(settings, 'notif-icons-position', T.pPosition, [
            ['clock', ...T.pPosClock],
            ['right', ...T.pPosRight],
            ['center', ...T.pPosCenter],
            ['left', ...T.pPosLeft],
        ]));
        look.add(choiceRow(settings, 'notif-icons-which', T.pnWhich, [
            ['all', ...T.pnAll],
            ['unseen', ...T.pnUnseen],
        ]));
        const spin = (key, title, subtitle, lower, upper) => {
            const row = new Adw.SpinRow({
                title, subtitle,
                adjustment: new Gtk.Adjustment({lower, upper, step_increment: 1, page_increment: 2}),
            });
            settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
            return row;
        };
        look.add(spin('notif-icons-max', T.pnMax, T.pnMaxSub, 1, 12));
        look.add(spin('notif-icons-size', T.pnSize, '', 12, 24));
        look.add(choiceRow(settings, 'notif-icons-style', T.pnStyle, [
            ['color', ...T.pnColor],
            ['mono', ...T.pnMono],
        ]));
        look.add(switchRow(settings, 'notif-icons-count', T.pnCount));
        look.add(choiceRow(settings, 'notif-icons-click', T.pnClick, [
            ['list', ...T.pnClickList],
            ['app', ...T.pnClickApp],
        ]));
        look.add(switchRow(settings, 'notif-icons-hide-dnd', T.pnHideDnd));
        look.add(switchRow(settings, 'notif-icons-hide-dot', T.pnHideDot, T.pnHideDotSub));

        // apps that have sent notifications, as GNOME's own settings list them
        const apps = new Adw.PreferencesGroup({title: T.pnApps, description: T.pnAppsDesc});
        page.add(apps);
        const found = [];
        try {
            const master = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
            for (const child of master.get_strv('application-children')) {
                const app = new Gio.Settings({
                    schema_id: 'org.gnome.desktop.notifications.application',
                    path: `/org/gnome/desktop/notifications/application/${child}/`,
                });
                const desktop = app.get_string('application-id');
                const info = desktop ? Gio.DesktopAppInfo.new(desktop) : null;
                if (info)
                    found.push({id: desktop.replace(/\.desktop$/, ''), name: info.get_name(), icon: info.get_icon()});
            }
        } catch (e) {
            logError(e, 'liquid-glass: notification apps');
        }
        found.sort((a, b) => a.name.localeCompare(b.name));
        if (!found.length)
            apps.add(new Adw.ActionRow({title: T.pnNoApps}));
        for (const app of found) {
            const row = new Adw.SwitchRow({title: app.name, subtitle: app.id});
            if (app.icon)
                row.add_prefix(new Gtk.Image({gicon: app.icon, pixel_size: 32}));
            const sync = () => {
                const on = !settings.get_strv('notif-icons-hidden').includes(app.id);
                if (row.active !== on)
                    row.active = on;
            };
            sync();
            row.connect('notify::active', () => {
                const hidden = settings.get_strv('notif-icons-hidden').filter(x => x !== app.id);
                if (!row.active)
                    hidden.push(app.id);
                settings.set_strv('notif-icons-hidden', hidden);
            });
            settings.connect('changed::notif-icons-hidden', sync);
            apps.add(row);
        }

        for (const g of [look, apps])
            settings.bind('notif-icons-enabled', g, 'sensitive', Gio.SettingsBindFlags.GET);
        return page;
    }

    _clipboardPage(settings) {
        const page = new Adw.PreferencesPage({title: T.clipboard, icon_name: 'edit-paste-symbolic'});

        const main = new Adw.PreferencesGroup({title: T.clipboard, description: T.pcDesc});
        page.add(main);
        main.add(switchRow(settings, 'clipboard-enabled', T.pcEnabled));

        const opts = new Adw.PreferencesGroup();
        page.add(opts);
        const size = new Adw.SpinRow({
            title: T.pcSize, subtitle: T.pcSizeSub,
            adjustment: new Gtk.Adjustment({lower: 5, upper: 500, step_increment: 5, page_increment: 25}),
        });
        settings.bind('clipboard-history-size', size, 'value', Gio.SettingsBindFlags.DEFAULT);
        opts.add(size);
        opts.add(switchRow(settings, 'clipboard-keep', T.pcKeep, T.pcKeepSub));
        opts.add(switchRow(settings, 'clipboard-images', T.pcImages));
        opts.add(switchRow(settings, 'clipboard-paste-on-select', T.pcPaste, T.pcPasteSub));
        opts.add(switchRow(settings, 'clipboard-private', T.pcPrivate, T.pcPrivateSub));

        const shortcut = new Adw.EntryRow({title: T.pcShortcut, show_apply_button: true});
        const keys = new Adw.PreferencesGroup({description: GLib.markup_escape_text(T.pcShortcutSub, -1)});
        page.add(keys);
        const syncShortcut = () => {
            shortcut.text = settings.get_strv('clipboard-shortcut')[0] ?? '';
        };
        syncShortcut();
        shortcut.connect('apply', () => {
            const text = shortcut.text.trim();
            if (!text) {
                settings.set_strv('clipboard-shortcut', []);
                keys.description = GLib.markup_escape_text(T.pcShortcutSub, -1);
                return;
            }
            const [ok, key] = Gtk.accelerator_parse(text);
            if (!ok || !key) {
                keys.description = T.pcShortcutBad;
                return;
            }
            keys.description = GLib.markup_escape_text(T.pcShortcutSub, -1);
            settings.set_strv('clipboard-shortcut', [text]);
        });
        settings.connect('changed::clipboard-shortcut', syncShortcut);
        keys.add(shortcut);

        for (const g of [opts, keys])
            settings.bind('clipboard-enabled', g, 'sensitive', Gio.SettingsBindFlags.GET);
        return page;
    }

    _workspacesPage(settings) {
        const page = new Adw.PreferencesPage({title: 'Столы', icon_name: 'view-dual-symbolic'});
        const group = new Adw.PreferencesGroup({
            title: 'Переключение рабочих столов',
            description: 'Работает для клавиш, жестов тачпада и перетаскивания мышью',
        });
        page.add(group);

        const styles = [
            ['cube', 'Куб', 'Рабочие столы — грани вращающегося куба'],
            ['macos', 'Как в macOS', 'Пространства скользят вбок, как Spaces: край к краю, с плавным замедлением'],
            ['gnome', 'Стандартная GNOME', 'Без изменений'],
        ];
        const styleRow = new Adw.ComboRow({
            title: 'Анимация',
            model: Gtk.StringList.new(styles.map(x => x[1])),
        });
        const rows = [
            switchRow(settings, 'cube-limit-swipe', 'Не дальше соседнего рабочего стола',
                'Один свайп или перетаскивание переключает максимум на один рабочий стол'),
            switchRow(settings, 'cube-desktop-drag', 'Переключать перетаскиванием рабочего стола',
                'Зажмите левую кнопку на пустом рабочем столе и тяните влево/вправо'),
            switchRow(settings, 'cube-panel-drag', 'Переключать перетаскиванием верхней панели',
                'По пустому месту панели. Вертикальное перетаскивание по-прежнему двигает развёрнутое окно'),
        ];
        const syncStyle = () => {
            const v = settings.get_string('workspace-animation');
            const i = Math.max(0, styles.findIndex(x => x[0] === v));
            if (styleRow.selected !== i)
                styleRow.selected = i;
            styleRow.subtitle = styles[i][2];
            rows.forEach(r => (r.sensitive = v !== 'gnome'));
        };
        syncStyle();
        styleRow.connect('notify::selected', () => {
            const v = styles[styleRow.selected][0];
            if (settings.get_string('workspace-animation') !== v)
                settings.set_string('workspace-animation', v);
            syncStyle();
        });
        settings.connect('changed::workspace-animation', syncStyle);
        group.add(styleRow);
        rows.forEach(r => group.add(r));

        const keys = new Adw.PreferencesGroup({
            title: 'Клавиши',
            description: 'С Shift — в обратную сторону. Сочетания клавиш в настройках GNOME не меняются',
        });
        page.add(keys);
        keys.add(switchRow(settings, 'super-tab-workspaces', 'Super+Tab — рабочие столы',
            'Переход на следующий рабочий стол, по кругу'));
        keys.add(switchRow(settings, 'alt-tab-windows', 'Alt+Tab — окна, как в Windows',
            'Каждое окно отдельно, с миниатюрой. Выключено — приложения, как в GNOME'));
        keys.add(switchRow(settings, 'window-menu-halves', 'Верхняя и нижняя половина в меню окна',
            'Правый клик по заголовку окна или Alt+Пробел: окно занимает половину экрана'));
        return page;
    }
}
