# Updater: führt Updates aus dem Dashboard aus. Hat als einziger Dienst Zugriff auf Docker (Socket) und den Installations-
# Ordner und nimmt nur zwei Anfragen entgegen: Status abfragen und „auf die neueste Version aktualisieren“ (kein freier Befehl).
# Das Update selbst läuft als eigener Hilfs-Container und führt die setup.sh der Installation aus.
FROM node:26-alpine
# bash/coreutils/curl: setup.sh; docker-cli + Compose-Plugin: Zugriff auf den Docker-Dienst des Hosts
# apk upgrade: Sicherheitsupdates für das Basis-Image; npm wird zur Laufzeit nicht gebraucht und bringt eigene Schwachstellen mit
RUN apk upgrade --no-cache \
 && apk add --no-cache bash coreutils curl docker-cli docker-cli-compose \
 && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx
WORKDIR /app
COPY src ./src
ENV NODE_ENV=production
EXPOSE 8090
ENTRYPOINT ["node"]
CMD ["src/main.ts"]
