#!/bin/bash
# Startet den Desktop als UID 1000: Xvfb, Openbox, x11vnc, websockify, Firefox (in einer Schleife) und die Steuer-API.
# Endet einer der Kernprozesse, endet der Container. Firefox zählt nicht dazu: Schließt ihn der Agent, startet er neu.
set -uo pipefail

token="${COMPUTER_TOKEN:-}"
if [ "${#token}" -lt 32 ]; then
  echo "COMPUTER_TOKEN fehlt oder ist kürzer als 32 Zeichen." >&2
  exit 1
fi
resolution="${COMPUTER_RESOLUTION:-1280x800}"
if ! [[ "$resolution" =~ ^[0-9]{3,4}x[0-9]{3,4}$ ]]; then
  echo "COMPUTER_RESOLUTION ungültig: $resolution (erwartet z. B. 1280x800)." >&2
  exit 1
fi

# Nur die Steuer-API bekommt das Token, die übrigen Prozesse (Firefox, Shell-Befehle) nicht.
unset COMPUTER_TOKEN
export COMPUTER_RESOLUTION="$resolution"

mkdir -p -m 700 "$XDG_RUNTIME_DIR"
# Ohne Root legt Xvfb das Socket-Verzeichnis nicht selbst an.
mkdir -p -m 1777 /tmp/.X11-unix

core=()
others=()
stop_all() {
  # Erst die Neustart-Schleife, dann Firefox (braucht X zum sauberen Beenden), dann den Rest.
  kill "${others[@]}" 2>/dev/null
  if pkill -x firefox-esr; then
    for _ in $(seq 30); do
      pgrep -x firefox-esr >/dev/null || break
      sleep 0.1
    done
  fi
  kill "${core[@]}" 2>/dev/null
  wait 2>/dev/null
}
# docker stop: geordnet beenden, Code 0 (der Manager meldet sonst „Beendet mit Code 143“).
trap 'stop_all; exit 0' TERM INT

Xvfb :1 -screen 0 "${resolution}x24" -nolisten tcp &
core+=($!)
for _ in $(seq 100); do
  xdpyinfo >/dev/null 2>&1 && break
  sleep 0.1
done
if ! xdpyinfo >/dev/null 2>&1; then
  echo "Das X-Display :1 startet nicht." >&2
  stop_all
  exit 1
fi

openbox --sm-disable &
core+=($!)
x11vnc -display :1 -localhost -rfbport 5900 -nopw -forever -shared -quiet &
core+=($!)
websockify 127.0.0.1:6080 127.0.0.1:5900 &
core+=($!)

(
  while true; do
    # Verwaiste Sperren eines abgebrochenen Laufs würden den Start verhindern („Firefox läuft bereits“).
    for profiles in "$HOME/.config/mozilla/firefox" "$HOME/.mozilla/firefox"; do
      rm -f "$profiles"/*/lock "$profiles"/*/.parentlock
    done
    firefox-esr >/dev/null 2>&1
    echo "Firefox wurde beendet, Neustart." >&2
    sleep 1
  done
) &
others+=($!)

COMPUTER_TOKEN="$token" node /opt/control/src/main.ts &
core+=($!)

code=0
wait -n "${core[@]}" || code=$?
echo "Ein Kernprozess des Desktops ist beendet (Code $code), der Container endet." >&2
stop_all
exit $(( code == 0 ? 1 : code ))
