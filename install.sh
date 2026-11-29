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

echo
echo "Готово. Выйдите из сеанса и войдите обратно — после этого расширения заработают."
echo "Стекло в «Файлах» появится после перезапуска Nautilus:  nautilus -q"
echo "Настройки:  gnome-extensions prefs liquid-glass@local"
echo "            gnome-extensions prefs app-placement@local"
echo "Откат:      ./uninstall.sh"
