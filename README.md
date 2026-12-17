# Liquid Glass для GNOME

Два расширения для GNOME Shell 48, 49, 50 и 51:

- **Liquid Glass** (`liquid-glass@local`) — материал «жидкого стекла» в духе Apple: преломление, блики и размытие для верхней панели, Dock, меню, Центра управления, уведомлений, OSD громкости и яркости, переключателей, диалогов, «Файлов» и других приложений на libadwaita. Добавляет «жидкие» анимации (меню вытекают из своей кнопки), трей для значков приложений (Telegram, Discord, Steam…), анимацию «куб» при смене рабочих столов, переключение столов по Super+Tab и окон по Alt+Tab.
- **App Placement** (`app-placement@local`) — выбранные приложения открываются с запомненным размером и положением окна.

Оба расширения полностью обратимы: если их выключить, GNOME вернётся к обычному виду.

---

## Требования

| | |
|---|---|
| **GNOME Shell** | **версии 48, 49, 50 и 51** (см. [ниже](#версии-gnome)) |
| Сеанс | Wayland; на GNOME 48 также X11 (в GNOME 49 и новее сеанса X11 больше нет) |
| Дистрибутивы | любые с GNOME 48–51: Debian 13, Fedora 42–45, Ubuntu 25.04–26.10, Arch, openSUSE Tumbleweed и т. д. |

Узнать свою версию GNOME:

```bash
gnome-shell --version
```

Если вывод — `GNOME Shell 48.x`, `49.x`, `50.x` или `51.x`, всё подходит.

---

## Установка с нуля

### 1. Подготовка системы

Нужны `git`, `python3`, `dconf` и утилиты GLib. В системе с GNOME они обычно уже есть, но на всякий случай:

**Debian / Ubuntu**
```bash
sudo apt update
sudo apt install git python3 libglib2.0-bin dconf-cli
```

**Fedora**
```bash
sudo dnf install git python3 glib2 dconf
```

**Bazzite / Bluefin / Silverblue**

Ничего ставить не нужно, всё уже есть в образе.

**Arch / Manjaro**
```bash
sudo pacman -S --needed git python glib2 dconf
```

**openSUSE**
```bash
sudo zypper install git python3 glib2-tools dconf
```

### 2. Скачать

```bash
cd ~
git clone https://github.com/BooperFlow/liquid-glass-gnome.git
cd liquid-glass-gnome
```

### 3. Установить

```bash
./install.sh
```

Скрипт:
- проверит версию GNOME и наличие нужных программ;
- скопирует расширения в `~/.local/share/gnome-shell/extensions/` (ничего системного не трогает, `sudo` не нужен);
- скомпилирует их настройки;
- добавит их в список включённых расширений, не трогая остальные;
- выключит расширения, которые рисуют то же самое и мешают (AppIndicator, Blur my Shell, Hot Edge, Ubuntu Dock, Dash to Dock/Panel, Desktop Cube), если они включены; `./uninstall.sh` включит их обратно. Они выключаются сразу, а замена появляется после перезахода, поэтому до него, например, нет значков в трее. Если трей, Dock или куб выключены в настройках Liquid Glass, соответствующие расширения не трогаются. Чтобы оставить их: `KEEP_CONFLICTS=1 ./install.sh`;
- один раз сохранит ваш прежний список расширений в `~/.local/share/liquid-glass-backup/`.

Поставить только одно из расширений:
```bash
./install.sh --only liquid-glass@local
./install.sh --only app-placement@local
```

### 4. Перезайти в систему

**Выйдите из сеанса и войдите обратно.** На Wayland GNOME подхватывает новые расширения только так.

> На X11 можно обойтись без выхода: `Alt+F2`, ввести `r`, нажать Enter.

### 5. Проверить

```bash
gnome-extensions info liquid-glass@local
gnome-extensions info app-placement@local
```

В строке `State` должно быть `ACTIVE`. Если там `ERROR` или `OUT OF DATE`, см. раздел [«Если что-то не так»](#если-что-то-не-так).

### 6. Стекло в «Файлах» и других приложениях

Приложения, которые уже были открыты, получат стекло только после перезапуска. Для «Файлов»:

```bash
nautilus -q
```

Остальные приложения просто закройте и откройте снова.

---

## Настройка

```bash
gnome-extensions prefs liquid-glass@local
gnome-extensions prefs app-placement@local
```

Или откройте приложение **«Расширения»** (если оно установлено) и нажмите на шестерёнку рядом с расширением.

**Liquid Glass** — вкладки:
- **Вид** — сила размытия, преломления, дисперсии, бликов, тени и насыщенности; что делать стеклянным (меню, уведомления, OSD, диалоги, обзор).
- **Dock** — плавающий Dock, размер значков, автоскрытие.
- **Приложения** — стекло в «Файлах» и других libadwaita-приложениях, прозрачность, плавающая боковая панель.
- **Трей** — значки приложений в панели: где их показывать, какие закрепить, какие спрятать в меню.
- **Столы** — анимация смены столов (куб, слайд как в macOS или обычная GNOME), Super+Tab и Alt+Tab.

**App Placement**:
1. Нажмите **«+»** и выберите приложение.
2. Откройте это приложение, поставьте окно куда нужно и нажмите **«Взять положение из открытого окна»**.
3. Теперь оно будет открываться на этом месте. Положение запоминается относительно монитора: если нужного монитора нет, окно откроется на основном и всегда целиком поместится на экран.

---

## Обновление

```bash
cd ~/liquid-glass-gnome
git pull
./install.sh
```

Потом выйдите из сеанса и войдите обратно. Настройки при обновлении сохраняются.

---

## Удаление

```bash
cd ~/liquid-glass-gnome
./uninstall.sh
```

Удаляет оба расширения, их настройки и стили, которые они добавили в `~/.config/gtk-4.0/` и `gtk-3.0/`. Перезаходить не нужно: GNOME сразу вернётся к прежнему виду.

Только выключить, оставив файлы и настройки:
```bash
./uninstall.sh --keep
```

---

## Установка без git (из zip)

1. Узнайте версию GNOME (`gnome-shell --version`) и откройте релиз для неё:

   | GNOME | Релиз |
   |---|---|
   | 48 | [v2-gnome48](https://github.com/BooperFlow/liquid-glass-gnome/releases/tag/v2-gnome48) |
   | 49 | [v2-gnome49](https://github.com/BooperFlow/liquid-glass-gnome/releases/tag/v2-gnome49) |
   | 50 | [v2-gnome50](https://github.com/BooperFlow/liquid-glass-gnome/releases/tag/v2-gnome50) |
   | 51 | [v2-gnome51](https://github.com/BooperFlow/liquid-glass-gnome/releases/tag/v2-gnome51) |

   Скачайте оттуда `liquid-glass@local.shell-extension.zip` и/или `app-placement@local.shell-extension.zip`.
2. Установите:
   ```bash
   gnome-extensions install --force ~/Downloads/liquid-glass@local.shell-extension.zip
   gnome-extensions install --force ~/Downloads/app-placement@local.shell-extension.zip
   ```
   (если у вас папка называется `~/Загрузки`, подставьте её)
3. Выйдите из сеанса и войдите обратно.
4. Включите:
   ```bash
   gnome-extensions enable liquid-glass@local
   gnome-extensions enable app-placement@local
   ```

Удаление в этом случае: `gnome-extensions uninstall liquid-glass@local` (стили GTK из `~/.config/gtk-4.0/` расширение убирает само, когда его выключают).

Собрать zip самому: `./pack.sh`, архивы появятся в `dist/`.

---

## Если что-то не так

**Расширение не появилось или `State: INITIALIZED`.** Вы ещё не перезашли в систему после установки.

**`State: OUT OF DATE`.** Версия GNOME не из списка 48–51, см. [ниже](#версии-gnome).

**Расширения вообще не включаются.** Возможно, отключены все пользовательские расширения:
```bash
gsettings set org.gnome.shell disable-user-extensions false
```

**Два Dock'а, два трея, двойной куб.** Liquid Glass уже содержит Dock, трей и анимацию куба. Выключите расширения, которые делают то же самое:
- Ubuntu Dock / Dash to Dock / Dash to Panel — или отключите Dock в настройках Liquid Glass;
- Ubuntu AppIndicators / AppIndicator and KStatusNotifierItem Support — или отключите трей в Liquid Glass;
- Desktop Cube — или выберите в Liquid Glass анимацию «GNOME»;
- Transparent Top Bar и другие темы панели.

```bash
gnome-extensions list --enabled            # что сейчас включено
gnome-extensions disable ubuntu-dock@ubuntu.com
gnome-extensions disable ubuntu-appindicators@ubuntu.com
```

**Нет стекла в «Файлах».** Выполните `nautilus -q` и откройте «Файлы» снова. Проверьте, что во вкладке «Приложения» в настройках оно включено.

**Ошибки.** Посмотрите журнал GNOME Shell:
```bash
journalctl --user -b -o cat /usr/bin/gnome-shell | grep -iE 'liquid-glass|app-placement'
```
Для окна настроек:
```bash
journalctl --user -b -o cat | grep -i 'prefs'
```

**Всё сломалось, хочу как было.**
```bash
./uninstall.sh
```
Если не работает даже это (например, после входа чёрный экран), зайдите в текстовую консоль (`Ctrl+Alt+F3`) и выполните:
```bash
rm -rf ~/.local/share/gnome-shell/extensions/liquid-glass@local ~/.local/share/gnome-shell/extensions/app-placement@local
sudo reboot
```
После перезагрузки войдите и запустите `./uninstall.sh`, чтобы убрать остатки настроек и стилей. Список расширений, включённых до первой установки, лежит в `~/.local/share/liquid-glass-backup/enabled-extensions.orig`.

---

## Версии GNOME

Поддерживаются GNOME Shell **48, 49, 50 и 51** — одним и тем же кодом.

| Ветка | Для чего |
|---|---|
| `main` | общий код, `metadata.json` разрешает GNOME 48–51 |
| `gnome-48`, `gnome-49`, `gnome-50`, `gnome-51` | тот же код, но `metadata.json` и `install.sh` рассчитаны только на одну версию; из них собраны релизы `v2-gnome48` … `v2-gnome51` |

Через git можно установить из любой из них: `git clone -b gnome-50 https://github.com/BooperFlow/liquid-glass-gnome.git` (или просто `main`).
 Различия между версиями собраны в `liquid-glass@local/lib/compat.js`; нужный вариант выбирается по наличию API, а не по номеру версии:

| Что изменилось | Где | Как учтено |
|---|---|---|
| `get_maximized()` → `get_maximize_flags()`, `maximize()`/`unmaximize()` без флагов | Mutter 49 | развёртывание окон в App Placement, «Верхняя/нижняя половина», стекло окон |
| `begin_grab_op()` принимает sprite вместо устройства | Mutter 49 | перетаскивание окна с панели при включённом кубе |
| Новая система жестов в `SwipeTracker` | GNOME 49 | перетаскивание рабочих столов мышью (куб, Spaces) |
| Счётчик блокировок обновления рабочих столов | GNOME 50 | индикатор Super+Tab |
| Кнопки панели открывают меню через `Clutter.ClickGesture` | GNOME 50 | значки трея: левый клик активирует приложение, а не открывает меню |
| `Shell.GLSLEffect` удалён | GNOME 51 | шейдер стекла работает через `Clutter.ShaderEffect` |
| Блокировка ввода у меню стала действиями Clutter | GNOME 51 | «жидкие» анимации меню |
| Настройка «Уменьшить движение» | GNOME 51 | при ней «жидкие» анимации выключаются, как и при выключенных анимациях |

Вживую на реальной системе проверена GNOME 48; для 49–51 код сверен с исходниками GNOME Shell 49.10, 50.6, 51.1 и Mutter 49.8, 50.6, 51.1. Если на вашей версии что-то работает не так, приложите вывод из раздела «Ошибки» выше.

На GNOME 47 и старше расширения не включатся. Откатиться всегда можно через `./uninstall.sh`.

---

## Что в репозитории

```
liquid-glass@local/     расширение Liquid Glass
  extension.js          точка входа
  prefs.js              окно настроек
  stylesheet.css        стили GNOME Shell
  lib/                  модули: glass (шейдер стекла), panel, dock, tray,
                        cube, motion, notifications, overlays, switching, files,
                        compat (различия GNOME 48–51)
  schemas/              настройки (GSettings)
app-placement@local/    расширение App Placement
install.sh              установка для текущего пользователя
uninstall.sh            полный откат
pack.sh                 сборка zip для Releases
```
