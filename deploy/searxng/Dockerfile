# Inkludierte Suchmaschine für die Websuche der Agenten (./setup.sh --searxng, docs/internet-zugriff.md).
# Offizielles SearXNG-Image mit fester Version und eigener Konfiguration: JSON-API an, Bot-Schutz und Bild-Proxy aus,
# keine Statistiken. Nur im Docker-Netz erreichbar (kein veröffentlichter Port). Den geheimen Schlüssel setzt setup.sh
# über SEARXNG_SECRET.
FROM searxng/searxng:2026.12.16-8394d4f5b
COPY --chown=searxng:searxng settings.yml /usr/local/searxng/zorma/settings.yml
ENV SEARXNG_SETTINGS_PATH=/usr/local/searxng/zorma/settings.yml
USER searxng
