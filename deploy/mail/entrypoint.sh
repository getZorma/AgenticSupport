#!/bin/sh
# Erzeugt die komplette Postfix-Konfiguration aus Umgebungsvariablen und startet Postfix im Vordergrund.
#   MAIL_HOSTNAME            FQDN des Servers (HELO, sollte zum PTR-Eintrag der öffentlichen IP passen)
#   MAIL_RELAYHOST           optional, z. B. [smtp.firma.de]:587 – sonst Zustellung direkt an die MX der Empfänger
#   MAIL_RELAY_USER          optional, Benutzername für den Relayhost
#   MAIL_RELAY_PASSWORD_B64  optional, Passwort für den Relayhost, Base64-kodiert
#   MAIL_MYNETWORKS          optional, überschreibt die automatisch berechneten mynetworks
#   MAIL_INET_PROTOCOLS      optional, Standard ipv4
#   MAIL_API_TOKEN           optional, Passwort der Log-Schnittstelle (Benutzer zorma, Port 8026). Ohne Wert ist sie aus,
#                            dann zeigt das Dashboard keinen Zustellstatus (zugestellt, abgewiesen, verzögert).
set -eu

# Das Postfix-Log liegt in einer Datei (für die Log-Schnittstelle unten) und wird zusätzlich nach stdout gespiegelt (docker logs)
MAILLOG=/var/log/postfix/mail.log
WWW=/srv/www

log() { echo "[mail] $*"; }

# --- Hostname -------------------------------------------------------------------
hostname_fqdn=${MAIL_HOSTNAME:-}
if [ -z "$hostname_fqdn" ]; then
  hostname_fqdn=$(hostname -f 2> /dev/null || hostname)
  log "WARNUNG: MAIL_HOSTNAME ist nicht gesetzt, verwende $hostname_fqdn. Für die Zustellbarkeit sollte er zum PTR-Eintrag der öffentlichen IP passen."
fi
case $hostname_fqdn in
  *.*) ;;
  *) hostname_fqdn="$hostname_fqdn.localdomain" ;;
esac

# --- mynetworks: nur das eigene Docker-Netz darf einliefern, ohne die Gateway-IP --------
# Wird der Port per docker-compose.override.yml doch veröffentlicht, kommen fremde Verbindungen über den
# Docker-Proxy mit der Gateway-IP an. Sie dürfen deshalb nicht relayen (Eintrag mit !, steht vor dem Netz).
if [ -n "${MAIL_MYNETWORKS:-}" ]; then
  mynetworks=$MAIL_MYNETWORKS
else
  gateway=$(ip -4 route show default | awk '/^default/ { print $3; exit }')
  mynetworks="127.0.0.0/8"
  [ -n "$gateway" ] && mynetworks="$mynetworks !$gateway"
  found=0
  for cidr in $(ip -o -f inet addr show scope global | awk '{ print $4 }'); do
    net=$(ipcalc -n "$cidr" | cut -d= -f2)
    mynetworks="$mynetworks $net/${cidr#*/}"
    found=1
  done
  [ "$found" = 1 ] || log "WARNUNG: Kein Netzwerk-Interface gefunden – nur lokale Verbindungen werden angenommen."
fi

# --- Grundkonfiguration ---------------------------------------------------------------
postconf -e \
  "myhostname = $hostname_fqdn" \
  'myorigin = $myhostname' \
  'smtpd_banner = $myhostname ESMTP' \
  "mynetworks = $mynetworks" \
  'smtpd_client_restrictions = permit_mynetworks, reject' \
  'smtpd_relay_restrictions = permit_mynetworks, reject' \
  'smtpd_recipient_restrictions = permit_mynetworks, reject' \
  'mydestination =' \
  'relay_domains =' \
  'local_recipient_maps =' \
  'local_transport = error:5.1.1 Lokale Zustellung ist deaktiviert' \
  'alias_maps =' \
  'alias_database =' \
  'notify_classes =' \
  'smtp_tls_security_level = may' \
  'smtp_tls_CAfile = /etc/ssl/certs/ca-certificates.crt' \
  'smtp_tls_loglevel = 1' \
  'smtp_tls_session_cache_database = lmdb:${data_directory}/smtp_scache' \
  "inet_protocols = ${MAIL_INET_PROTOCOLS:-ipv4}" \
  'message_size_limit = 10485760' \
  'maximal_queue_lifetime = 2d' \
  'bounce_queue_lifetime = 1d' \
  'disable_vrfy_command = yes' \
  'compatibility_level = 3.6' \
  'biff = no' \
  'readme_directory = no' \
  'append_dot_mydomain = no' \
  "maillog_file = $MAILLOG" \
  'maillog_file_permissions = 0644'
# Logging nach stdout braucht den postlog-Dienst; Chroot aus (Container ist selbst die Isolation)
postconf -M 'postlog/unix-dgram=postlog unix-dgram n - n - 1 postlogd'
postconf -F '*/*/chroot = n'

# --- Relayhost (optional) ---------------------------------------------------------------
# Bei jedem Start vollständig neu gesetzt, damit eine alte Konfiguration nicht hängen bleibt.
rm -f /etc/postfix/sasl_passwd /etc/postfix/sasl_passwd.lmdb
relay=nein
if [ -n "${MAIL_RELAYHOST:-}" ]; then
  relay="ja ($MAIL_RELAYHOST)"
  postconf -e "relayhost = $MAIL_RELAYHOST"
  if [ -n "${MAIL_RELAY_USER:-}" ]; then
    printf '%s %s:%s\n' "$MAIL_RELAYHOST" "$MAIL_RELAY_USER" "$(printf '%s' "${MAIL_RELAY_PASSWORD_B64:-}" | base64 -d)" > /etc/postfix/sasl_passwd
    chmod 600 /etc/postfix/sasl_passwd
    postmap lmdb:/etc/postfix/sasl_passwd
    chmod 600 /etc/postfix/sasl_passwd.lmdb
    postconf -e \
      'smtp_sasl_auth_enable = yes' \
      'smtp_sasl_password_maps = lmdb:/etc/postfix/sasl_passwd' \
      'smtp_sasl_security_options = noanonymous' \
      'smtp_sasl_tls_security_options = noanonymous' \
      'smtp_tls_security_level = encrypt'
    relay="$relay, Anmeldung als $MAIL_RELAY_USER"
  else
    postconf -e 'smtp_sasl_auth_enable = no'
  fi
  # Port 465 = implizites TLS (SMTPS)
  case $MAIL_RELAYHOST in
    *:465) postconf -e 'smtp_tls_wrappermode = yes' 'smtp_tls_security_level = encrypt' ;;
    *) postconf -e 'smtp_tls_wrappermode = no' ;;
  esac
else
  postconf -e 'relayhost =' 'smtp_sasl_auth_enable = no' 'smtp_tls_wrappermode = no'
fi

# Eingehende Mails: später – hier würden bedingt virtual_mailbox_domains und ein smtpd-Dienst für Port 25 ergänzt
# (z. B. über MAIL_INBOUND_DOMAINS), der die Mails an das Gateway weiterreicht.

# --- Log: Datei + Spiegelung nach stdout, Schnittstelle für das Dashboard ----------------------
# Das Dashboard liest das Log über HTTP (nur im Docker-Netz, Port 8026, Anmeldung mit MAIL_API_TOKEN) und erkennt
# daran Zustellprobleme: abgewiesen (z. B. Blocklist), verzögert (Server des Empfängers nicht erreichbar), zugestellt.
mkdir -p "$(dirname "$MAILLOG")" "$WWW/cgi-bin"
: > "$MAILLOG" && chmod 644 "$MAILLOG"
tail -n 0 -F "$MAILLOG" 2> /dev/null &
api=aus
if [ -n "${MAIL_API_TOKEN:-}" ]; then
  cat > "$WWW/cgi-bin/maillog" << EOF
#!/bin/sh
# Die letzten 2 MB des Postfix-Logs (neueste rotierte Datei + aktuelle Datei)
printf 'Content-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\n\r\n'
prev=\$(ls -t "$MAILLOG".* 2> /dev/null | head -n 1)
{
  if [ -n "\$prev" ]; then case \$prev in *.gz) gzip -dc "\$prev" ;; *) cat "\$prev" ;; esac; fi
  cat "$MAILLOG" 2> /dev/null
} | tail -c 2097152
EOF
  chmod 755 "$WWW/cgi-bin/maillog"
  # Dashboard-Knopf „Jetzt erneut zustellen“: POST /cgi-bin/flush?id=<Queue-ID> stellt eine verzögerte Mail sofort erneut zu
  cat > "$WWW/cgi-bin/flush" << 'EOF'
#!/bin/sh
reply() { printf 'Status: %s\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\n\r\n%s\n' "$1" "$2"; }
[ "${REQUEST_METHOD:-}" = POST ] || { reply "405 Method Not Allowed" "Nur POST"; exit 0; }
id=${QUERY_STRING#id=}
case $id in "" | *[!0-9A-Za-z]*) reply "400 Bad Request" "Ungültige Queue-ID"; exit 0 ;; esac
[ ${#id} -ge 6 ] && [ ${#id} -le 20 ] || { reply "400 Bad Request" "Ungültige Queue-ID"; exit 0; }
if out=$(postqueue -i "$id" 2>&1); then reply "200 OK" "ok"; else reply "500 Internal Server Error" "$out"; fi
EOF
  chmod 755 "$WWW/cgi-bin/flush"
  printf '/cgi-bin:zorma:%s\n' "$MAIL_API_TOKEN" > /etc/httpd.conf
  chmod 644 /etc/httpd.conf
  busybox-extras httpd -p 8026 -h "$WWW" -c /etc/httpd.conf -u nobody &
  api="an (Port 8026)"
fi
# Log klein halten: ab 5 MB rotieren, von den rotierten Dateien nur die neueste behalten
(
  while sleep 300; do
    size=$(wc -c < "$MAILLOG" 2> /dev/null || echo 0)
    if [ "$size" -gt 5242880 ]; then
      postfix logrotate > /dev/null 2>&1 || true
      ls -t "$MAILLOG".* 2> /dev/null | tail -n +2 | xargs -r rm -f
    fi
  done
) &

# --- Start ----------------------------------------------------------------------------------
rm -f /var/spool/postfix/pid/*.pid
# Der Bind Mount gehört auf dem Host dem Installations-Benutzer; Postfix verlangt root und kein Schreibrecht für andere
chown root:root /var/spool/postfix && chmod 755 /var/spool/postfix
# Erst die Rechte setzen, dann prüfen: Hat sich die UID von postfix zwischen zwei Image-Versionen geändert, gehört die
# vorhandene Queue im Bind Mount noch der alten UID, und schon "postfix check" scheitert mit "Permission denied".
postfix set-permissions > /dev/null 2>&1 || true # ohne vollständige Queue-Verzeichnisse darf das noch scheitern
postfix check # legt fehlende Queue-Verzeichnisse an (Bind Mount ist beim ersten Start leer)
postfix set-permissions > /dev/null
log "Start: Hostname $hostname_fqdn, mynetworks $mynetworks, Relay $relay, Log-Schnittstelle $api"
exec postfix start-fg
