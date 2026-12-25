# Manager der Computer (Computer-Use, docs/computer-use.md §5): erstellt, startet, stoppt und entfernt die Desktop-Container
# der Agenten. Hat dafür Zugriff auf den Docker-Socket, spricht die Engine API aber direkt per HTTP an (kein Docker-CLI) und
# nimmt nur wenige, eng geprüfte Anfragen an: festes Image aus ZORMA_COMPUTER_IMAGE, IDs nur als UUID, Obergrenzen.
FROM node:26-alpine
# Sicherheitsupdates für die Alpine-Pakete des Basis-Images. npm wird zur Laufzeit nicht gebraucht und bringt eigene
# Schwachstellen mit (tar).
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx
WORKDIR /app
COPY src ./src
ENV NODE_ENV=production
EXPOSE 8091
ENTRYPOINT ["node"]
CMD ["src/main.ts"]
