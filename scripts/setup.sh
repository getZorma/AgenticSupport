#!/usr/bin/env bash
# =============================================================================
#  AgentHelper by Zorma – Installation, Update und Backup einer Kundeninstanz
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
#    --mail-hostname <fqdn>     Hostname des Mail-Dienstes für den E-Mail-Versand der Agenten (Standard: hostname -f);
#                               sollte zum PTR-Eintrag der öffentlichen IP passen
#    --mail-relay <host:port|none>  E-Mails über einen Relayhost versenden (z. B. smtp.firma.de:587, 465 = SMTPS)
#                               statt direkt an die Empfänger; none = wieder direkt zustellen
#    --mail-relay-user <name>   Benutzer für den Relayhost (das Passwort wird abgefragt)
#    --no-updater               Dienst "updater" abschalten (Updates dann nur per ./setup.sh update, nicht im Dashboard);
#                               --updater schaltet ihn wieder ein. Er hat Zugriff auf Docker, siehe docs/betrieb.md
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
mail_hostname=""; mail_relay=""; mail_relay_user=""; updater_mode=""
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
    --mail-hostname) mail_hostname=${2:?--mail-hostname braucht einen Wert}; shift ;;
    --mail-relay) mail_relay=${2:?--mail-relay braucht einen Wert (host:port oder none)}; shift ;;
    --mail-relay-user) mail_relay_user=${2:?--mail-relay-user braucht einen Wert}; shift ;;
    --updater) updater_mode=on ;;
    --no-updater) updater_mode=off ;;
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
  [[ -f Dockerfile && -f docker-compose.yml ]] || die "Kein AgentHelper-Quellcode gefunden. Für Kunden-Installationen den Release-Installer verwenden."
fi
dir=$(pwd)

# --- Hilfsfunktionen -------------------------------------------------------------
random_hex() { od -An -N32 -tx1 /dev/urandom | tr -d ' \n'; }
env_get() { [[ -f .env ]] && grep -E "^$1=" .env | tail -1 | cut -d= -f2- || true; }
# Setzt oder ergänzt KEY=WERT. Der Wert geht per Umgebung an awk (keine Sonderzeichen-Probleme wie bei sed);
# geschrieben wird mit cat in die bestehende Datei, damit die Dateirechte erhalten bleiben.
env_set() {
  local tmp
  tmp=$(mktemp)
  ENV_KEY=$1 ENV_VAL=$2 awk '
    BEGIN { k = ENVIRON["ENV_KEY"]; v = ENVIRON["ENV_VAL"]; done = 0 }
    index($0, k "=") == 1 { print k "=" v; done = 1; next }
    { print }
    END { if (!done) print k "=" v }
  ' .env > "$tmp"
  cat "$tmp" > .env
  rm -f "$tmp"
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
# AgentHelper by Zorma – Startwerte dieser Instanz. Von setup.sh erzeugt, NICHT bearbeiten.
# KI-Endpunkt, Kanäle und alle Einstellungen werden im Dashboard gepflegt.
# Diese Datei gehört ins Backup: ohne SECRET_KEY sind gespeicherte
# API-Keys und Bot-Tokens nicht mehr lesbar.
# =====================================================================
ZORMA_IMAGE=${image}
# Postfix-Image für den E-Mail-Versand (immer <ZORMA_IMAGE>-mail, wird von setup.sh abgeleitet)
ZORMA_MAIL_IMAGE=${mail_image}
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
  mail_env_block >> .env
  umask 022
}

# Abschnitt der .env für den E-Mail-Versand der Agenten (Werte setzt configure_mail)
mail_env_block() {
  cat << 'EOF'

# E-Mail-Versand der Agenten (Postfix-Dienst "mail"). Zustellbarkeit: SPF-Eintrag der Absender-Domain und
# PTR-Eintrag der öffentlichen IP auf MAIL_HOSTNAME. Änderungen: ./setup.sh --mail-hostname / --mail-relay
MAIL_HOSTNAME=
# Optional: Relayhost statt Direktzustellung, z. B. [smtp.firma.de]:587 (Anmeldedaten: Benutzer und Passwort Base64-kodiert)
MAIL_RELAYHOST=
MAIL_RELAY_USER=
MAIL_RELAY_PASSWORD_B64=
EOF
}

# Abschnitt der .env für Updates aus dem Dashboard (Dienst "updater", siehe deploy/updater)
updater_env_block() {
  cat << 'EOF'

# Updates aus dem Dashboard (Dienst "updater" mit Zugriff auf Docker). Ein-/Ausschalten: ./setup.sh --updater / --no-updater
# ZORMA_DIR ist der Installations-Ordner (der Updater führt dort setup.sh update aus), ZORMA_RELEASE_URL die Quelle neuer Versionen.
ZORMA_DIR=
ZORMA_UPDATER_IMAGE=
ZORMA_RELEASE_URL=
COMPOSE_PROFILES=
EOF
}

# Updater für Updates aus dem Dashboard: bei Release-Installationen standardmäßig an, danach gilt die Wahl des Admins.
# Aus dem Quellcode gebaute Instanzen haben keine Update-Quelle, dort bleibt er aus.
configure_updater() {
  local fresh=0
  if ! grep -q '^ZORMA_DIR=' .env; then fresh=1; updater_env_block >> .env; fi
  env_set ZORMA_DIR "$dir"
  env_set ZORMA_UPDATER_IMAGE "$updater_image"
  if [[ $EMBEDDED == 1 && $ZORMA_RELEASE_URL != @@* ]]; then env_set ZORMA_RELEASE_URL "$ZORMA_RELEASE_URL"; fi
  if [[ $updater_mode == on ]]; then
    env_set COMPOSE_PROFILES updater
  elif [[ $updater_mode == off ]]; then
    env_set COMPOSE_PROFILES ""
  elif [[ $fresh == 1 && $EMBEDDED == 1 ]]; then
    env_set COMPOSE_PROFILES updater
  fi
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
  env_set ZORMA_MAIL_IMAGE "$mail_image"
  grep -q '^MAIL_HOSTNAME=' .env || mail_env_block >> .env
  configure_updater
}

# Mail-Hostname und Relayhost aus den Optionen bzw. mit Standardwerten in die .env übernehmen
configure_mail() {
  local first=$1 host answer relay current_relay user pw
  host=$mail_hostname
  if [[ -z $host && -z $(env_get MAIL_HOSTNAME) ]]; then
    host=$(hostname -f 2> /dev/null || hostname 2> /dev/null || true)
    if [[ $first == 1 && -t 0 && -t 1 ]]; then
      read -r -p "Hostname für den E-Mail-Versand (sollte zum PTR-Eintrag der öffentlichen IP passen)${host:+ [$host]}: " answer
      host=${answer:-$host}
    fi
  fi
  if [[ -n $host ]]; then
    [[ $host =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]] || die "Ungültiger Mail-Hostname: $host"
    env_set MAIL_HOSTNAME "$host"
  fi

  if [[ -n $mail_relay ]]; then
    if [[ $mail_relay == none ]]; then
      env_set MAIL_RELAYHOST ""; env_set MAIL_RELAY_USER ""; env_set MAIL_RELAY_PASSWORD_B64 ""
      say "E-Mails werden direkt an die Empfänger zugestellt (kein Relayhost)."
    else
      # host:port → [host]:port (Postfix schlägt dann keine MX-Einträge nach); eckige Klammern sind schon erlaubt
      relay=$mail_relay
      if [[ $relay != \[* ]]; then
        [[ $relay == *:* ]] || die "--mail-relay erwartet host:port (z. B. smtp.firma.de:587) oder none"
        relay="[${relay%:*}]:${relay##*:}"
      fi
      [[ $relay =~ ^\[[A-Za-z0-9.-]+\](:[0-9]+)?$ ]] || die "Ungültiger Relayhost: $mail_relay"
      current_relay=$(env_get MAIL_RELAYHOST)
      # Anderer Relayhost: alte Zugangsdaten nicht mitnehmen
      if [[ $relay != "$current_relay" ]]; then env_set MAIL_RELAY_USER ""; env_set MAIL_RELAY_PASSWORD_B64 ""; fi
      env_set MAIL_RELAYHOST "$relay"
    fi
  fi

  if [[ -n $mail_relay_user ]]; then
    [[ -n $(env_get MAIL_RELAYHOST) ]] || die "--mail-relay-user braucht einen Relayhost (--mail-relay host:port)."
    user=$mail_relay_user
    [[ $user =~ ^[^[:space:]:\$\'\"#]+$ ]] || die "Ungültiger Relay-Benutzer (keine Leerzeichen, Doppelpunkte, \$, Anführungszeichen oder #): $user"
    read -r -s -p "Passwort für den Relay-Benutzer $user: " pw
    echo
    [[ -n $pw ]] || die "Kein Passwort eingegeben."
    env_set MAIL_RELAY_USER "$user"
    env_set MAIL_RELAY_PASSWORD_B64 "$(printf '%s' "$pw" | base64 | tr -d '\n')"
  fi
}

prepare_dirs() {
  local uid gid
  uid=$(env_get ZORMA_UID); gid=$(env_get ZORMA_GID)
  mkdir -p data/postgres data/uploads data/mail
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
    docker build -q -t "$mail_image" deploy/mail > /dev/null
    docker build -q -t "$updater_image" deploy/updater > /dev/null
    compose pull -q postgres
  elif docker image inspect "$image" > /dev/null 2>&1 && all_images_present; then
    say "Images sind bereits vorhanden ($image)."
  else
    say "Images werden geladen ($image) …"
    compose pull -q || die "Images konnten nicht geladen werden. Bei einer privaten Registry vorher 'docker login' ausführen und neben dem App- und dem -mail-Image auch das -updater-Image bereitstellen (oder --no-updater verwenden), ohne Internet die Option --images verwenden."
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
  host=$(hostname -I 2> /dev/null | awk '{print $1}' || true); host=${host:-localhost}
  [[ $bind == *:* ]] && host=${bind%:*}
  [[ $host == 0.0.0.0 ]] && host=$(hostname -I 2> /dev/null | awk '{print $1}' || true)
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
  service_running postgres || die "AgentHelper läuft nicht. Erst ./setup.sh ausführen, dann das Backup zurückspielen."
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
  # Postfix-Image für den E-Mail-Versand: gleiche Registry und Version, Tag mit Suffix -mail
  mail_image="${image}-mail"
  # Updater für Updates aus dem Dashboard: ebenfalls gleiche Registry und Version, Tag mit Suffix -updater
  updater_image="${image}-updater"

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
  configure_mail "$first"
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
  if [[ $first == 1 ]]; then echo "  AgentHelper ${ZORMA_VERSION} ist installiert."; else echo "  AgentHelper ${ZORMA_VERSION} läuft."; fi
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
  print_mail_hints
}

# Hinweise zu den DNS-Einträgen, die der E-Mail-Versand der Agenten für die Zustellbarkeit braucht
print_mail_hints() {
  local host relay
  host=$(env_get MAIL_HOSTNAME); relay=$(env_get MAIL_RELAYHOST)
  echo "  E-Mail-Versand der Agenten (nur nötig, wenn ein Agent eine E-Mail-Adresse bekommt):"
  if [[ -n $relay ]]; then
    relay=${relay#\[}; relay=${relay/\]/}
    echo "    Versand über Relay ${relay} – es gilt der SPF-Eintrag des Relay-Anbieters (siehe dessen Anleitung)."
  else
    echo "    Die Mails gehen direkt an die Empfänger. Folgende DNS-Einträge sorgen dafür, dass sie ankommen:"
    echo "    1. SPF der Absender-Domain um ip4:<öffentliche IP des Servers> ergänzen"
    echo "       (die öffentliche IP zeigt z. B. curl -4 ifconfig.me)"
    echo "    2. PTR/rDNS dieser IP (beim Hoster einstellen) auf ${host:-<Mail-Hostname>}"
    echo "    3. A-Record ${host:-<Mail-Hostname>} auf dieselbe IP"
    echo "    Sperrt der Hoster ausgehenden Port 25, hilft ein Relayhost: ./setup.sh --mail-relay host:587 --mail-relay-user <name>"
  fi
  echo
}

# Lädt den Installer der neuesten Version, ersetzt diese Datei und führt ihn aus
self_update() {
  [[ $EMBEDDED == 1 && $ZORMA_RELEASE_URL != @@* ]] || die "Für diese Installation ist keine Update-Adresse hinterlegt. Neue setup.sh besorgen und ausführen."
  command -v curl > /dev/null || die "curl fehlt."
  local tmp latest
  tmp=$(mktemp)
  trap "rm -f '$tmp'" EXIT  # $tmp jetzt auflösen: beim Beenden ist die lokale Variable weg (set -u)
  say "Suche nach einer neuen Version …"
  curl -fsSL "$ZORMA_RELEASE_URL/setup.sh" -o "$tmp" || die "Download fehlgeschlagen: $ZORMA_RELEASE_URL/setup.sh"
  bash -n "$tmp" && grep -q '^EMBEDDED=1' "$tmp" || die "Die heruntergeladene Datei ist kein gültiger AgentHelper-Installer."
  latest=$(grep -m1 -E '^ZORMA_VERSION=' "$tmp" | cut -d'"' -f2)
  if [[ $latest == "$ZORMA_VERSION" ]]; then
    say "AgentHelper $ZORMA_VERSION ist bereits die neueste Version."
    install
    return
  fi
  say "Update von $ZORMA_VERSION auf $latest."
  cp "$tmp" "$script_dir/setup.sh"
  chmod +x "$script_dir/setup.sh"
  rm -f "$tmp"  # exec führt den EXIT-Trap nicht aus
  exec "$script_dir/setup.sh" install ${port:+--port "$port"} ${mail_hostname:+--mail-hostname "$mail_hostname"} ${mail_relay:+--mail-relay "$mail_relay"} ${mail_relay_user:+--mail-relay-user "$mail_relay_user"} ${updater_mode:+--$([[ $updater_mode == on ]] || echo no-)updater}
}

case $cmd in
  install) install ;;
  update) check_docker; self_update ;;
  backup) check_docker; service_running postgres || die "AgentHelper läuft nicht."; backup ;;
  restore) check_docker; restore ;;
  status) check_docker; compose ps; echo; echo "Dashboard: $(dashboard_url)" ;;
  logs) check_docker; compose logs -f --tail 100 ${logs_service:+"$logs_service"} ;;
esac
