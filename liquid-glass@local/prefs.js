import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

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
