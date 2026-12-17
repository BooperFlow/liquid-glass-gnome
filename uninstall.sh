#!/bin/bash
# Fully reverts install.sh: disables the extensions (takes effect instantly,
# no re-login needed), removes their files and their settings.
#   ./uninstall.sh            — remove both
#   ./uninstall.sh --keep     — only disable, keep files and settings
set -euo pipefail
DEST="$HOME/.local/share/gnome-shell/extensions"
UUIDS=(liquid-glass@local app-placement@local)

python3 - "${UUIDS[@]}" <<'PY'
import ast, subprocess, sys
cur = subprocess.check_output(['gsettings', 'get', 'org.gnome.shell', 'enabled-extensions'], text=True).strip()
lst = ast.literal_eval(cur.replace('@as ', '')) if cur not in ('@as []', '[]') else []
lst = [u for u in lst if u not in sys.argv[1:]]
subprocess.check_call(['gsettings', 'set', 'org.gnome.shell', 'enabled-extensions', str(lst)])
PY
echo "disabled: ${UUIDS[*]}"

# switch the extensions install.sh had switched off back on
CONFLICTS="$HOME/.local/share/liquid-glass-backup/disabled-conflicts"
if [ -f "$CONFLICTS" ]; then
  python3 - "$CONFLICTS" <<'PY'
import ast, subprocess, sys
ours = open(sys.argv[1]).read().split()
cur = subprocess.check_output(['gsettings', 'get', 'org.gnome.shell', 'disabled-extensions'], text=True).strip()
lst = [u for u in ast.literal_eval(cur.replace('@as ', '')) if u not in ours]
subprocess.check_call(['gsettings', 'set', 'org.gnome.shell', 'disabled-extensions', str(lst)])
print('switched back on:', ' '.join(ours))
PY
  rm -f "$CONFLICTS"
fi

if [ "${1:-}" != "--keep" ]; then
  sleep 1   # let the shell run disable() before the files go away
  for u in "${UUIDS[@]}"; do rm -rf "$DEST/$u"; done
  # the extension removes its Files stylesheet on disable; this covers the
  # case where it was not running
  for v in 4.0 3.0; do
    G="${XDG_CONFIG_HOME:-$HOME/.config}/gtk-$v"
    rm -f "$G/liquid-glass-files.css" "$G/liquid-glass.css"
    if [ -f "$G/gtk.css" ] && grep -q 'liquid-glass:begin' "$G/gtk.css"; then
      sed -i '/liquid-glass:begin/,/liquid-glass:end/d' "$G/gtk.css"
      [ -s "$G/gtk.css" ] || rm -f "$G/gtk.css"
    fi
  done
  K="${XDG_CONFIG_HOME:-$HOME/.config}/kitty"
  rm -f "$K/liquid-glass.conf"
  if [ -f "$K/kitty.conf" ] && grep -q 'liquid-glass:begin' "$K/kitty.conf"; then
    sed -i --follow-symlinks '/liquid-glass:begin/,/liquid-glass:end/d' "$K/kitty.conf"
  fi
  dconf reset -f /org/gnome/shell/extensions/liquid-glass/
  dconf reset -f /org/gnome/shell/extensions/app-placement/
  echo "removed files and settings"
fi
echo "GNOME вернулся к прежнему виду."
