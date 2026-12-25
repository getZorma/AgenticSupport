# Postausgang für E-Mails der Agenten: Postfix, stellt direkt an die MX der Empfänger zu (optional über Relay).
# Konfiguration ausschließlich über Umgebungsvariablen (siehe entrypoint.sh) – der Installer liefert keine Dateien mit.
FROM alpine:3.23
# cyrus-sasl-login: LOGIN-Mechanismus für die Anmeldung am Relayhost (PLAIN ist in cyrus-sasl enthalten)
# busybox-extras: httpd für die Log-Schnittstelle (Zustellstatus im Dashboard)
# apk upgrade: Sicherheitsupdates für die Pakete des Basis-Images (z. B. OpenSSL)
RUN apk upgrade --no-cache \
 && apk add --no-cache postfix ca-certificates cyrus-sasl cyrus-sasl-login tzdata busybox-extras
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
EXPOSE 25 8026
ENTRYPOINT ["/entrypoint.sh"]
