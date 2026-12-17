#!/bin/bash
# Installs Liquid Glass + App Placement for the current user.
# Nothing system-wide is touched; undo everything with ./uninstall.sh
#   ./install.sh                         — install both
#   ./install.sh --only liquid-glass@local
set -euo pipefail
cd "$(dirname "$0")"
DEST="$HOME/.local/share/gnome-shell/extensions"
BACKUP="$HOME/.local/share/liquid-glass-backup"
SUPPORTED="48 49 50 51"

# --- prerequisites ---------------------------------------------------------
missing=()
for c in gnome-shell gsettings glib-compile-schemas python3 dconf; do
  command -v "$c" >/dev/null 2>&1 || missing+=("$c")
done
if [ ${#missing[@]} -gt 0 ]; then
  echo "Не найдено: ${missing[*]}"
  echo "Установите их (см. README, раздел «Подготовка системы») и запустите скрипт снова."
  exit 1
fi

ver="$(gnome-shell --version | grep -oE '[0-9]+' | head -1)"
if [[ " $SUPPORTED " != *" $ver "* ]]; then
  echo "Внимание: у вас GNOME Shell $ver, а расширение поддерживает GNOME ${SUPPORTED// /, }."
  echo "GNOME не включит его на другой версии. Подробности — в README."
  read -r -p "Всё равно установить файлы? [y/N] " ans
  [[ "$ans" =~ ^[YyДд] ]] || exit 1
fi

UUIDS=()
for d in liquid-glass@local app-placement@local; do
  [ "${1:-}" = "--only" ] && [ "${2:-}" != "$d" ] && continue
  UUIDS+=("$d")
done

mkdir -p "$DEST" "$BACKUP"
# remember the enabled-extensions list once, before our first install
[ -f "$BACKUP/enabled-extensions.orig" ] || \
  gsettings get org.gnome.shell enabled-extensions > "$BACKUP/enabled-extensions.orig"

for u in "${UUIDS[@]}"; do
  rm -rf "${DEST:?}/$u"
  cp -r "$u" "$DEST/$u"
  glib-compile-schemas "$DEST/$u/schemas"
  echo "installed $u"
done

# enable (merge into the list without touching other entries)
python3 - "${UUIDS[@]}" <<'PY'
import ast, subprocess, sys
cur = subprocess.check_output(['gsettings', 'get', 'org.gnome.shell', 'enabled-extensions'], text=True).strip()
lst = ast.literal_eval(cur.replace('@as ', '')) if cur not in ('@as []', '[]') else []
for u in sys.argv[1:]:
    if u not in lst:
        lst.append(u)
subprocess.check_call(['gsettings', 'set', 'org.gnome.shell', 'enabled-extensions', str(lst)])
PY
gsettings set org.gnome.shell disable-user-extensions false

# Extensions that draw the same things (Bazzite and Ubuntu enable some of them
# by default).  They are only switched off, and ./uninstall.sh switches exactly
# these back on.  Skip this step with KEEP_CONFLICTS=1.
if [[ " ${UUIDS[*]} " == *" liquid-glass@local "* ]] && [ "${KEEP_CONFLICTS:-0}" != 1 ]; then
  python3 - "$BACKUP/disabled-conflicts" <<'PY'
import ast, pathlib, subprocess, sys
CONFLICTS = {
    'appindicatorsupport@rgcjonas.gmail.com': 'второй трей',
    'ubuntu-appindicators@ubuntu.com': 'второй трей',
    'blur-my-shell@aunetx': 'закрашивает прозрачную панель и обзор',
    'hotedge@jonathan.jdoda.ca': 'открывает обзор у нижнего края, где Dock',
    'ubuntu-dock@ubuntu.com': 'второй Dock',
    'dash-to-dock@micxgx.gmail.com': 'второй Dock',
    'dash-to-panel@jderose9.github.com': 'вторая панель',
    'desktop-cube@schneegans.github.com': 'второй куб',
}
def get(key):
    v = subprocess.check_output(['gsettings', 'get', 'org.gnome.shell', key], text=True).strip()
    return ast.literal_eval(v.replace('@as ', ''))
enabled, disabled = get('enabled-extensions'), get('disabled-extensions')
off = [u for u in CONFLICTS if u in enabled and u not in disabled]
if off:
    f = pathlib.Path(sys.argv[1])
    known = f.read_text().split() if f.exists() else []
    f.write_text('\n'.join(known + [u for u in off if u not in known]) + '\n')
    subprocess.check_call(['gsettings', 'set', 'org.gnome.shell', 'disabled-extensions', str(disabled + off)])
    for u in off:
        print(f'switched off {u} ({CONFLICTS[u]})')
PY
fi

echo
echo "Готово. Выйдите из сеанса и войдите обратно — после этого расширения заработают."
echo "Стекло в «Файлах» появится после перезапуска Nautilus:  nautilus -q"
echo "Настройки:  gnome-extensions prefs liquid-glass@local"
echo "            gnome-extensions prefs app-placement@local"
echo "Откат:      ./uninstall.sh"
