# Computer: grafischer Linux-Desktop (Xvfb, Openbox, Firefox ESR), den ein Agent per Computer-Use bedient
# (docs/computer-use.md §6). Der Manager (deploy/computers) erstellt die Container: Wurzeldateisystem nur lesbar, UID 1000,
# ohne Capabilities. Beschreibbar sind nur /home/computer (Volume) und /tmp (tmpfs).
FROM node:26-bookworm-slim

# npm wird zur Laufzeit nicht gebraucht und bringt eigene Schwachstellen mit (tar)
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx

ENV DEBIAN_FRONTEND=noninteractive
# xdotool: Maus und Tastatur; imagemagick: Screenshots (import); x11-utils: xdpyinfo für die Startprüfung;
# x11-xserver-utils: xmodmap belegt Umlaute und Sonderzeichen fest (siehe entrypoint.sh).
# Bewusst kein Terminal-Programm und kein sudo.
RUN apt-get update \
 && apt-get upgrade -y \
 && apt-get install -y --no-install-recommends \
      xvfb openbox firefox-esr firefox-esr-l10n-de xdotool x11vnc websockify imagemagick x11-utils x11-xserver-utils \
      fonts-dejavu-core fonts-liberation fonts-noto-color-emoji locales ca-certificates tzdata \
 && sed -i 's/^# *\(de_DE\.UTF-8 UTF-8\)/\1/' /etc/locale.gen \
 && locale-gen \
 && fc-cache -f \
 && rm -rf /var/lib/apt/lists/*

# Das Basis-Image bringt `node` mit UID/GID 1000 mit: umbenennen statt neu anlegen.
RUN usermod --login computer --home /home/computer --move-home node \
 && groupmod --new-name computer node \
 && chmod 700 /home/computer

# Openbox: leeres Rechtsklick-Menü (kein Weg zu Programmen), Firefox maximiert und ohne Rahmen.
RUN printf '%s\n' '<?xml version="1.0" encoding="UTF-8"?>' \
      '<openbox_menu xmlns="http://openbox.org/3.4/menu"><menu id="root-menu" label="Menü"></menu></openbox_menu>' \
      > /etc/xdg/openbox/menu.xml \
 && sed -i 's|</applications>|<application class="*irefox*"><maximized>yes</maximized><decor>no</decor></application></applications>|' \
      /etc/xdg/openbox/rc.xml \
 && sed -i '/debian-menu\.xml/d' /etc/xdg/openbox/rc.xml \
 && grep -q 'class="\*irefox\*"' /etc/xdg/openbox/rc.xml

# Firefox liest Richtlinien aus /etc/firefox/policies, ältere Pakete aus distribution im Installations-Ordner.
COPY policies.json /etc/firefox/policies/policies.json
COPY policies.json /usr/lib/firefox-esr/distribution/policies.json
COPY --chmod=755 entrypoint.sh /usr/local/bin/computer-entrypoint
COPY src /opt/control/src

ENV LANG=de_DE.UTF-8 \
    DISPLAY=:1 \
    HOME=/home/computer \
    XDG_RUNTIME_DIR=/tmp/runtime-computer \
    MOZ_CRASHREPORTER_DISABLE=1 \
    NODE_ENV=production
USER 1000:1000
WORKDIR /home/computer
EXPOSE 8700
ENTRYPOINT ["/usr/local/bin/computer-entrypoint"]
