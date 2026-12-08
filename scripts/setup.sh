#!/usr/bin/env bash
# =============================================================================
#  Zorma – Installation, Update und Backup einer Kundeninstanz
#
#  Diese eine Datei genügt. Sie in einen leeren Ordner legen (z. B. /opt/zorma) und ausführen:
#
#    ./setup.sh                 Erstinstallation – oder bestehende Installation neu starten/reparieren
#    ./setup.sh update          Neueste Version herunterladen und installieren (vorher automatisches Backup)
#    ./setup.sh backup          Datenbank, Uploads und Schlüssel sichern (nach ./backups)
#    ./setup.sh restore <dir>   Ein Backup zurückspielen
#    ./setup.sh status          Zustand der Dienste
#    ./setup.sh logs [dienst]   Logs ansehen
#
#  Docker wird bei Bedarf automatisch installiert (get.docker.com).
#
#  Optionen:
#    --port <port|ip:port>      Port des Dashboards bei der Erstinstallation (Standard 8080)
#    --images <datei.tar.gz>    Images aus einer Datei laden statt aus der Registry (ohne Internet)
#    --image <name:tag>         Anderes Image verwenden, z. B. aus einer eigenen Registry
#
#  setup.sh erzeugt docker-compose.yml und .env selbst. Beide muss niemand bearbeiten – alles
#  Weitere (KI-Endpunkt, Kanäle, Agenten, Wissen, Nutzer) wird im Dashboard eingerichtet.
#  Eigene Compose-Anpassungen gehören in docker-compose.override.yml (bleibt bei Updates erhalten).
# =============================================================================
set -euo pipefail

ZORMA_VERSION="@@VERSION@@"
ZORMA_IMAGE_DEFAULT="@@IMAGE@@"
ZORMA_RELEASE_URL="@@RELEASE_URL@@"
[[ $ZORMA_VERSION == @@* ]] && ZORMA_VERSION=dev
# 1 = Release-Installer mit eingebetteter docker-compose.yml (scripts/build-installer.sh),
# 0 = direkt aus dem Quellcode-Repository: Image wird lokal gebaut
EMBEDDED=0

say() { printf '• %s\n' "$*"; }
die() { printf '\n✗ %s\n' "$*" >&2; exit 1; }

# --- Argumente ----------------------------------------------------------------
cmd=install; port=""; images_archive=""; image_override=""; restore_from=""; logs_service=""
while [[ $# -gt 0 ]]; do
  case $1 in
    install) cmd=install ;;
    update) cmd=update ;;
    backup | status) cmd=$1 ;;
    restore) cmd=restore; restore_from=${2:-}; shift || true ;;
    logs) cmd=logs; [[ ${2:-} && ${2:0:1} != - ]] && { logs_service=$2; shift; } ;;
    --port) port=${2:?--port braucht einen Wert}; shift ;;
    --images) images_archive=${2:?--images braucht eine Datei}; shift ;;
    --image) image_override=${2:?--image braucht einen Wert}; shift ;;
    -h | --help) sed -n '2,/^set -euo/p' "$0" | grep '^#' | grep -v '^# ===' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "Unbekannte Option: $1 (Hilfe: ./setup.sh --help)" ;;
  esac
  shift
done
[[ -n $images_archive ]] && images_archive=$(realpath "$images_archive")
[[ -n $restore_from ]] && restore_from=$(realpath "$restore_from")

script_dir=$(cd "$(dirname "$0")" && pwd)
if [[ $EMBEDDED == 1 ]]; then
  cd "$script_dir"
else
  cd "$script_dir/.."
  [[ -f Dockerfile && -f docker-compose.yml ]] || die "Kein Zorma-Quellcode gefunden. Für Kunden-Installationen den Release-Installer verwenden."
fi
dir=$(pwd)

# --- Hilfsfunktionen -------------------------------------------------------------
random_hex() { od -An -N32 -tx1 /dev/urandom | tr -d ' \n'; }
env_get() { [[ -f .env ]] && grep -E "^$1=" .env | tail -1 | cut -d= -f2- || true; }
env_set() {
  if grep -qE "^$1=" .env; then sed -i "s|^$1=.*|$1=$2|" .env; else printf '%s=%s\n' "$1" "$2" >> .env; fi
}
# Ist der Benutzer (noch) nicht in der Gruppe docker, läuft Docker über sudo
DOCKER_SUDO=0
docker() { if [[ $DOCKER_SUDO == 1 ]]; then sudo docker "$@"; else command docker "$@"; fi; }
compose() { docker compose "$@"; }
service_running() { [[ -n $(compose ps -q --status running "$1" 2>/dev/null) ]]; }
is_root() { [[ $(id -u) == 0 ]]; }
as_root() {
  if is_root; then "$@"; else
    command -v sudo > /dev/null || die "Dafür werden Root-Rechte gebraucht: setup.sh als root ausführen."
    sudo "$@"
  fi
}

# Installiert Docker Engine und Compose-Plugin mit dem offiziellen Skript von get.docker.com
install_docker() {
  say "Docker ist nicht (vollständig) installiert – wird jetzt über https://get.docker.com installiert …"
  [[ -n $images_archive ]] && say "Hinweis: Dafür braucht der Server Internet. Ohne Internet Docker vorher manuell installieren."
  command -v curl > /dev/null || die "curl fehlt – bitte installieren (z. B. apt install curl) und setup.sh erneut ausführen."
  local tmp
  tmp=$(mktemp)
  curl -fsSL https://get.docker.com -o "$tmp" || { rm -f "$tmp"; die "Docker-Installationsskript konnte nicht geladen werden."; }
  as_root sh "$tmp" || { rm -f "$tmp"; die "Docker-Installation fehlgeschlagen. Anleitung: https://docs.docker.com/engine/install/"; }
  rm -f "$tmp"
  as_root systemctl enable --now docker > /dev/null 2>&1 || as_root service docker start > /dev/null 2>&1 || true
  if ! is_root; then
    as_root usermod -aG docker "$(id -un)" && say "Benutzer $(id -un) zur Gruppe docker hinzugefügt (wirkt ab der nächsten Anmeldung)."
  fi
  say "Docker ist installiert."
}

docker_ok() { command docker info > /dev/null 2>&1; }
sudo_docker_ok() { ! is_root && command -v sudo > /dev/null && sudo docker info > /dev/null 2>&1; }

check_docker() {
  if ! command -v docker > /dev/null || ! command docker compose version > /dev/null 2>&1; then
    install_docker
  fi
  if ! docker_ok && ! sudo_docker_ok; then
    say "Docker-Dienst wird gestartet …"
    as_root systemctl start docker > /dev/null 2>&1 || as_root service docker start > /dev/null 2>&1 || true
    for _ in $(seq 1 15); do { docker_ok || sudo_docker_ok; } && break; sleep 1; done
  fi
  docker_ok && return 0
  if sudo_docker_ok; then
    DOCKER_SUDO=1
    say "Docker wird über sudo verwendet."
    return 0
  fi
  die "Kein Zugriff auf Docker. setup.sh als root ausführen oder den Benutzer zur Gruppe 'docker' hinzufügen."
}

# --- docker-compose.yml ---------------------------------------------------------
write_compose() {
  [[ $EMBEDDED == 1 ]] || return 0 # im Repository liegt sie schon
  cat > docker-compose.yml << 'ZORMA_COMPOSE_EOF'
#@@COMPOSE@@
ZORMA_COMPOSE_EOF
}

# --- .env -------------------------------------------------------------------------
write_env() {
  local uid gid
  uid=$(id -u); gid=$(id -g)
  # Als root installiert: App-Container trotzdem nicht als root laufen lassen
  [[ $uid == 0 ]] && { uid=1000; gid=1000; }
  umask 077
  cat > .env << EOF
# =====================================================================
# Zorma – Startwerte dieser Instanz. Von setup.sh erzeugt, NICHT bearbeiten.
# KI-Endpunkt, Kanäle und alle Einstellungen werden im Dashboard gepflegt.
# Diese Datei gehört ins Backup: ohne SECRET_KEY sind gespeicherte
# API-Keys und Bot-Tokens nicht mehr lesbar.
# =====================================================================
ZORMA_IMAGE=${image}
POSTGRES_PASSWORD=$(random_hex)
SECRET_KEY=$(random_hex)
INTERNAL_API_TOKEN=$(random_hex)
# Optional: Bearer-Token für Skripte/Automatisierung (zusätzlich zur Dashboard-Anmeldung)
ADMIN_API_TOKEN=

# Dashboard: "8080" = alle Schnittstellen, "127.0.0.1:8080" = nur hinter einem Reverse Proxy
ZORMA_HTTP_BIND=${port:-8080}
# Teams-Endpunkt (nur wenn Teams genutzt wird; per Reverse Proxy mit HTTPS freigeben)
TEAMS_BIND=127.0.0.1:3978

# Benutzer, unter dem die App-Container laufen (Besitzer von ./data/uploads)
ZORMA_UID=${uid}
ZORMA_GID=${gid}
EOF
  umask 022
}

# Fehlende Werte älterer Installationen ergänzen, Image-Version setzen
upgrade_env() {
  [[ -n $(env_get SECRET_KEY) ]] || { env_set SECRET_KEY "$(random_hex)"; say "SECRET_KEY ergänzt."; }
  [[ -n $(env_get INTERNAL_API_TOKEN) ]] || env_set INTERNAL_API_TOKEN "$(random_hex)"
  [[ -n $(env_get ZORMA_HTTP_BIND) ]] || env_set ZORMA_HTTP_BIND "${port:-8080}"
  [[ -n $(env_get TEAMS_BIND) ]] || env_set TEAMS_BIND 127.0.0.1:3978
  [[ -n $(env_get ZORMA_UID) ]] || { env_set ZORMA_UID 1000; env_set ZORMA_GID 1000; }
  [[ -n $port ]] && env_set ZORMA_HTTP_BIND "$port"
  env_set ZORMA_IMAGE "$image"
}

prepare_dirs() {
  local uid gid
  uid=$(env_get ZORMA_UID); gid=$(env_get ZORMA_GID)
  mkdir -p data/postgres data/uploads
  if [[ $(stat -c %u data/uploads) != "$uid" ]]; then
    chown "$uid:$gid" data/uploads 2> /dev/null || sudo chown "$uid:$gid" data/uploads
  fi
}

all_images_present() {
  local img
  for img in $(compose config --images); do docker image inspect "$img" > /dev/null 2>&1 || return 1; done
}

# --- Images -------------------------------------------------------------------------
provide_images() {
  if [[ -n $images_archive ]]; then
    say "Images werden aus $(basename "$images_archive") geladen …"
    docker load -i "$images_archive" > /dev/null
  elif [[ $EMBEDDED == 0 ]]; then
    say "Image wird aus dem Quellcode gebaut (beim ersten Mal dauert das einige Minuten) …"
    docker build -q -t "$image" . > /dev/null
    compose pull -q postgres
  elif docker image inspect "$image" > /dev/null 2>&1 && all_images_present; then
    say "Images sind bereits vorhanden ($image)."
  else
    say "Images werden geladen ($image) …"
    compose pull -q || die "Images konnten nicht geladen werden. Bei einer privaten Registry vorher 'docker login' ausführen, ohne Internet die Option --images verwenden."
  fi
}

wait_healthy() {
  say "Warte auf den Server …"
  local status=""
  for _ in $(seq 1 90); do
    status=$(docker inspect -f '{{.State.Health.Status}}' "$(compose ps -q server)" 2> /dev/null || true)
    [[ $status == healthy ]] && return 0
    sleep 2
  done
  compose logs --tail 40 server >&2 || true
  die "Der Server ist nicht gestartet (Status: ${status:-unbekannt}). Logs: ./setup.sh logs server"
}

dashboard_url() {
  local bind host
  bind=$(env_get ZORMA_HTTP_BIND); bind=${bind:-8080}
  host=$(hostname -I 2> /dev/null | awk '{print $1}'); host=${host:-localhost}
  [[ $bind == *:* ]] && host=${bind%:*}
  [[ $host == 0.0.0.0 ]] && host=$(hostname -I 2> /dev/null | awk '{print $1}')
  echo "http://${host}:${bind##*:}"
}

# --- Backup / Restore ------------------------------------------------------------------
backup() {
  local mode=${1:-full} target
  target="backups/$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$target"
  chmod 700 backups "$target"
  compose exec -T postgres pg_dump -U zorma -d zorma -Fc > "$target/zorma.dump"
  [[ $mode == full ]] && tar -czf "$target/uploads.tar.gz" -C data uploads
  cp .env "$target/env.backup" # enthält SECRET_KEY – ohne ihn sind gespeicherte Tokens nicht lesbar
  say "Backup unter $dir/$target"
}

restore() {
  [[ -n $restore_from && -f $restore_from/zorma.dump ]] || die "Backup-Ordner mit zorma.dump angeben: ./setup.sh restore backups/<zeitstempel>"
  service_running postgres || die "Zorma läuft nicht. Erst ./setup.sh ausführen, dann das Backup zurückspielen."
  read -r -p "Aktuelle Daten werden durch das Backup ersetzt. Fortfahren? [j/N] " answer
  [[ $answer == [jJyY]* ]] || die "Abgebrochen."
  say "Sicherung des aktuellen Stands …"
  backup
  compose stop server worker gateway > /dev/null
  say "Datenbank wird zurückgespielt …"
  compose exec -T postgres psql -q -U zorma -d postgres -c "drop database zorma with (force)" -c "create database zorma owner zorma" > /dev/null
  compose exec -T postgres pg_restore -U zorma -d zorma --no-owner < "$restore_from/zorma.dump"
  if [[ -f $restore_from/uploads.tar.gz ]]; then
    say "Uploads werden zurückgespielt …"
    find data/uploads -mindepth 1 -delete 2> /dev/null || sudo find data/uploads -mindepth 1 -delete
    tar -xzf "$restore_from/uploads.tar.gz" -C data 2> /dev/null || sudo tar -xzf "$restore_from/uploads.tar.gz" -C data
  fi
  if [[ -f $restore_from/env.backup ]]; then
    local key
    key=$(grep -E '^SECRET_KEY=' "$restore_from/env.backup" | cut -d= -f2-)
    [[ -n $key && $key != "$(env_get SECRET_KEY)" ]] && { env_set SECRET_KEY "$key"; say "SECRET_KEY aus dem Backup übernommen."; }
  fi
  compose up -d > /dev/null
  wait_healthy
  say "Backup zurückgespielt: $(dashboard_url)"
}

# --- Installation / Update -----------------------------------------------------------------
install() {
  check_docker
  local first=0 previous=""
  [[ -f .env ]] || first=1
  previous=$(env_get ZORMA_IMAGE)

  if [[ -n $image_override ]]; then
    image=$image_override
  elif [[ $EMBEDDED == 1 ]]; then
    image=$ZORMA_IMAGE_DEFAULT
    # Wurde früher mit --image eine eigene Registry gewählt, bleibt sie – nur die Version wechselt
    [[ -n $previous && ${previous%:*} != "${ZORMA_IMAGE_DEFAULT%:*}" ]] && image="${previous%:*}:${ZORMA_IMAGE_DEFAULT##*:}"
  else
    image="zorma-agents:dev"
  fi

  if [[ $first == 1 ]]; then
    say "Neue Installation in $dir"
    write_env
  elif [[ $previous == "$image" ]]; then
    say "Bestehende Installation in $dir gefunden (${image##*:}) – wird geprüft und neu gestartet."
  else
    say "Bestehende Installation in $dir gefunden – Update${previous:+ von ${previous##*:}} auf ${image##*:}."
  fi

  # Vor einem Update die Datenbank sichern – Migrationen laufen beim Start automatisch
  if [[ $first == 0 ]] && service_running postgres; then
    say "Datenbank wird vor dem Update gesichert …"
    backup db
  fi

  write_compose
  upgrade_env
  prepare_dirs
  provide_images
  say "Dienste werden gestartet …"
  # --remove-orphans entfernt Dienste älterer Versionen (z. B. telegram/discord/teams → gateway)
  compose up -d --remove-orphans --quiet-pull
  wait_healthy

  local url code
  url=$(dashboard_url)
  code=$(compose logs server 2> /dev/null | grep -oE 'Einrichtungs-Code: [A-Z0-9]+' | tail -1 | awk '{print $2}' || true)
  echo
  if [[ $first == 1 ]]; then echo "  Zorma ${ZORMA_VERSION} ist installiert."; else echo "  Zorma ${ZORMA_VERSION} läuft."; fi
  if [[ -n $code ]]; then
    echo "  Ersteinrichtung im Browser öffnen:"
    echo
    echo "    ${url}/?code=${code}"
    echo
    echo "  (Einrichtungs-Code: ${code})"
  else
    echo "  Dashboard: ${url}"
  fi
  echo
  [[ $EMBEDDED == 1 ]] && echo "  Update:  ./setup.sh update"
  echo "  Backup:  ./setup.sh backup"
  echo
}

# Lädt den Installer der neuesten Version, ersetzt diese Datei und führt ihn aus
self_update() {
  [[ $EMBEDDED == 1 && $ZORMA_RELEASE_URL != @@* ]] || die "Für diese Installation ist keine Update-Adresse hinterlegt. Neue setup.sh besorgen und ausführen."
  command -v curl > /dev/null || die "curl fehlt."
  local tmp latest
  tmp=$(mktemp)
  trap 'rm -f "$tmp"' EXIT
  say "Suche nach einer neuen Version …"
  curl -fsSL "$ZORMA_RELEASE_URL/setup.sh" -o "$tmp" || die "Download fehlgeschlagen: $ZORMA_RELEASE_URL/setup.sh"
  bash -n "$tmp" && grep -q '^EMBEDDED=1' "$tmp" || die "Die heruntergeladene Datei ist kein gültiger Zorma-Installer."
  latest=$(grep -m1 -E '^ZORMA_VERSION=' "$tmp" | cut -d'"' -f2)
  if [[ $latest == "$ZORMA_VERSION" ]]; then
    say "Zorma $ZORMA_VERSION ist bereits die neueste Version."
    install
    return
  fi
  say "Update von $ZORMA_VERSION auf $latest."
  cp "$tmp" "$script_dir/setup.sh"
  chmod +x "$script_dir/setup.sh"
  exec "$script_dir/setup.sh" install ${port:+--port "$port"}
}

case $cmd in
  install) install ;;
  update) check_docker; self_update ;;
  backup) check_docker; service_running postgres || die "Zorma läuft nicht."; backup ;;
  restore) check_docker; restore ;;
  status) check_docker; compose ps; echo; echo "Dashboard: $(dashboard_url)" ;;
  logs) check_docker; compose logs -f --tail 100 ${logs_service:+"$logs_service"} ;;
esac
