# Betriebshandbuch: Installation einer Kundeninstanz

## 1. Voraussetzungen

- Linux-Server (amd64), z. B. Ubuntu, Debian, RHEL/Rocky/Alma oder Fedora. Empfohlen: 2 vCPU, 4 GB RAM plus Speicher für Dokumente.
- `curl` und Root-Rechte (als root oder per sudo).
- **Docker muss nicht vorinstalliert sein.** Fehlt Docker oder das Compose-Plugin, installiert `setup.sh` beides über das offizielle Skript von get.docker.com und startet den Dienst. Ohne Internet muss Docker vorher manuell installiert werden.
- Ein OpenAI-kompatibler KI-Endpunkt des Kunden mit einem **Chat-Modell** und einem **Embedding-Modell** (z. B. vLLM, Ollama, LiteLLM, Azure OpenAI).
- Für Teams zusätzlich: ein öffentlich erreichbarer HTTPS-Endpunkt (Reverse Proxy).

## 2. Installation

Beim Kunden wird **nur eine Datei** gebraucht: `setup.sh` aus dem aktuellen Release. Sie enthält die `docker-compose.yml`, erzeugt die `.env` mit zufälligen Schlüsseln, legt `./data` an, lädt die Images und startet den Stack.

```bash
mkdir -p /opt/zorma && cd /opt/zorma
curl -fsSLO https://github.com/getZorma/AgenticSupport/releases/latest/download/setup.sh
bash setup.sh                     # optional: --port 127.0.0.1:8080 (hinter Reverse Proxy)
```

Am Ende steht ein Link:

```
  Ersteinrichtung im Browser öffnen:
    http://10.0.0.5:8080/?code=XWEGFUGR
```

Dort legt man das erste Admin-Konto an. Der **Einrichtungs-Code** verhindert, dass sich jemand anderes, der den Server erreicht, zuerst zum Admin macht. Er steht auch im Server-Log (`./setup.sh logs server`) und ändert sich bei jedem Neustart, bis die Einrichtung abgeschlossen ist.

Danach sieht der Ordner so aus – angefasst werden muss davon nichts:

| Datei/Ordner | Inhalt |
|---|---|
| `setup.sh` | Installer, Update, Backup |
| `docker-compose.yml` | von `setup.sh` geschrieben, wird bei Updates ersetzt |
| `.env` | Startwerte: Image-Version, DB-Passwort, `SECRET_KEY`, Ports |
| `data/` | Datenbank und Uploads (Bind Mounts) |
| `backups/` | Backups |

**Server ohne Internet:** Zum Release gehört `zorma-images-<version>.tar.gz`. Beide Dateien auf den Server kopieren und `bash setup.sh --images zorma-images-<version>.tar.gz` ausführen. Für ein Update genauso mit den Dateien der neuen Version.

**Eigene Registry:** `bash setup.sh --image registry.firma.de/zorma:<version>` – die Registry bleibt bei späteren Updates erhalten.

**Eigene Anpassungen** an Compose (z. B. Reverse Proxy, Ressourcenlimits) gehören in `docker-compose.override.yml` im selben Ordner. Docker Compose liest sie automatisch, und `setup.sh` fasst sie nicht an.

**Die `.env` muss nicht bearbeitet werden.** Sie enthält nur Startwerte: Datenbank-Passwort, `SECRET_KEY` (verschlüsselt Tokens und API-Keys in der Datenbank), interne Tokens sowie Ports. Alles andere wird im Dashboard eingerichtet.

**Netzwerk:** Das Dashboard lauscht standardmäßig auf Port 8080 aller Schnittstellen. Für Zugriff über das Internet oder aus unsicheren Netzen sollte ein Reverse Proxy mit HTTPS davor stehen (dann `ZORMA_HTTP_BIND=127.0.0.1:8080`).

**Daten (Bind Mounts):**

| Pfad | Inhalt |
|---|---|
| `./data/postgres` | Datenbank inkl. Vektoren und Einstellungen |
| `./data/uploads` | hochgeladene Originaldateien |

**Backup:** `./setup.sh backup` erstellt unter `./backups/<zeitstempel>/` einen Datenbank-Dump, ein Archiv der Uploads und eine Kopie der `.env`. Ohne den `SECRET_KEY` aus der `.env` lassen sich gespeicherte Tokens nicht mehr entschlüsseln. Sie müssten dann im Dashboard neu eingetragen werden. Für regelmäßige Backups z. B. per Cron: `0 3 * * * cd /opt/zorma && ./setup.sh backup`. Alte Backups löscht das Skript nicht.

**Wiederherstellen:** `./setup.sh restore backups/<zeitstempel>` sichert vorher den aktuellen Stand, spielt dann Datenbank, Uploads und den `SECRET_KEY` aus dem Backup zurück und startet neu.

**Update:** `./setup.sh update` lädt die neueste `setup.sh`, sichert die Datenbank, zieht die neuen Images und startet neu. Migrationen laufen beim Start automatisch. `./setup.sh` ohne Argument startet die installierte Version neu und repariert dabei `docker-compose.yml` und `.env`, falls etwas fehlt.

**Weitere Befehle:** `./setup.sh status`, `./setup.sh logs [dienst]`, `./setup.sh --help`.

**Umstieg von einer älteren Version mit `.env`-Konfiguration:** Beim ersten Start übernimmt der Server KI-Endpunkt, Kanal-Tokens und Feineinstellungen einmalig aus den alten Variablen (`LLM_*`, `TELEGRAM_BOT_TOKEN` …). Danach gilt nur noch das Dashboard, und die alten Variablen können aus der `.env` entfernt werden. Die Dienste `telegram`, `discord` und `teams` sind durch den gemeinsamen Dienst `gateway` ersetzt. Für den Umstieg die neue `setup.sh` in den bisherigen Ordner legen und ausführen: Sie ergänzt den fehlenden `SECRET_KEY`, ersetzt die `docker-compose.yml` und entfernt die alten Dienste.

## 3. Einrichtung im Dashboard

Die Übersicht zeigt eine Checkliste mit vier Schritten:

1. **KI-Modelle:** Adresse des Endpunkts (z. B. `http://vllm:8000/v1`) und API-Key eintragen, dann *Verbindung testen*. Die Liste der verfügbaren Modelle erscheint. Chat- und Embedding-Modell auswählen und speichern. Die **Dimension des Embedding-Modells wird automatisch erkannt** und der Suchindex passend angelegt. Ein späterer Wechsel des Embedding-Modells indexiert alle Dokumente automatisch neu.
2. **Wissen:**
   - Wissensbereiche anlegen und festlegen, wer sie lesen darf (alle, Gruppen, einzelne Nutzer).
   - Dateien per Drag-and-drop hochladen: Markdown, Text, HTML, PDF, DOCX, CSV, JSON, YAML.
   - Wiki.js anbinden: URL, API-Key (*Administration › API-Zugang*, Leserechte genügen), optional Pfad und Sprache.
   - Mit dem *Suchtest* prüfen, was ein Agent für einen bestimmten Nutzer findet.
3. **Kanäle:** Telegram, Discord und Teams mit einem Schalter aktivieren und die Zugangsdaten eintragen (siehe §5). Der Status zeigt live, ob die Verbindung steht oder was fehlt, z. B. „Token abgelehnt“. Änderungen greifen ohne Neustart.
4. **Nutzer:** Nutzer anlegen und einen **Verknüpfungs-Code** erzeugen. Den schickt der Nutzer dem Bot einmalig als Nachricht. Danach erkennt ihn der Bot auf dieser Plattform. Für jede weitere Plattform braucht es einen neuen Code.

Außerdem im Dashboard:
- **Agenten:**
  - Anlegen und bearbeiten: Anweisungen, Persona, du/Sie, Modell, Wissensbereiche.
  - Sichtbarkeit: global für alle, für eine Gruppe oder persönlich für eine Person.
  - Im Bereich *Ausprobieren* testet man einen Agenten aus Sicht eines bestimmten Nutzers.
- **Tools (MCP):** externe Systeme über MCP-Server anbinden (siehe unten) und beim Agenten im Reiter *Tools* zuweisen.
- **Kanäle › Gruppenchats:** Jede Gruppe und jeder Kanal, in dem der Bot schon angesprochen wurde, lässt sich fest an einen Agenten binden. Dort legt man auch fest, welche Wissensbereiche in diesem Chat freigegeben sind.
- **Einstellungen:** Sprache der Volltextsuche, Abschnittsgröße, Upload-Limit, Sync-Intervall für Wiki.js, Standard-Agent, Länge des Gesprächsverlaufs und Tipp-Pausen.
- **Protokoll:** jede Anfrage mit Agent, Nutzer, Modell, Tokens, Dauer, Quellen, aufgerufenen Tools und Fehlern.
- **Weitere Admins:** Unter *Nutzer* einer Person die Rolle Admin geben und ein Dashboard-Passwort setzen.

**Sichtbarkeit von Agenten:**
- *Global:* alle Nutzer
- *Gruppe:* Mitglieder der Gruppe
- *Persönlich:* nur die Besitzerin bzw. der Besitzer

**Wissenssuche (Retrieval-Modus):**
- *Immer* (Standard): Funktioniert mit jedem Modell.
- *Als Werkzeug:* Das Modell entscheidet selbst, wann es sucht, und braucht dafür Tool-Calling.
- *Aus:* keine Wissenssuche.

### Tools über MCP-Server

Über das [Model Context Protocol](https://modelcontextprotocol.io) greifen Agenten auf externe Systeme zu, z. B. Ticketsystem, Kalender oder CRM.

1. Unter **Tools (MCP)** einen Server hinzufügen: Name, Kurzname, Adresse (meist `https://…/mcp`, ältere Server `…/sse`) und die Anmeldung als HTTP-Header, z. B. `Authorization` = `Bearer <Token>`. Header-Werte werden verschlüsselt gespeichert.
2. *Verbindung testen* zeigt die Tools des Servers. Entweder alle freigeben oder nur einzelne auswählen. Tools, die laut Server nur lesen bzw. Daten verändern können, sind markiert.
3. Den Server beim Agenten im Reiter **Tools** zuweisen. Das Modell braucht Tool-Calling.

Gut zu wissen:
- Angeboten werden nur Tools aus der zuletzt abgerufenen Liste. Neue Tools eines Servers erscheinen erst nach *Tools aktualisieren*.
- Zorma verbindet sich erst, wenn ein Agent ein Tool tatsächlich aufruft. Pro Anfrage gibt es höchstens 8 Tool-Runden. Lange Ergebnisse werden gekürzt.
- Unterstützt werden entfernte Server per Streamable HTTP und HTTP+SSE. Lokale stdio-Server und OAuth-Anmeldung werden derzeit nicht unterstützt. Lokale Server lassen sich über einen Proxy (z. B. `mcp-proxy`) als HTTP-Server betreiben.
- **Rechte:** Tools laufen mit den Zugangsdaten des MCP-Servers, nicht mit denen der fragenden Person. Wer einen Agenten nutzen darf, kann also auch seine Tools verwenden – in Gruppenchats sehen zudem alle Mitlesenden die Antwort. Schreibende Tools deshalb nur Agenten mit passendem Nutzerkreis geben.
- Der Agent wird angewiesen, Tool-Ergebnisse als Daten und nicht als Anweisungen zu behandeln und vor verändernden Aktionen nachzufragen. Eine technische Bestätigungspflicht (Button im Chat) gibt es noch nicht.

### Erinnerungen und geplante Aufgaben

Nutzer können Agenten im Chat bitten, sich später von selbst zu melden:
- „Erinnere mich morgen um 9 an das Angebot für Müller“ (einmalig)
- „Erinnere mich werktags um 8:45 an den Standup“ (wiederkehrend)
- „Schick mir jeden Montag um 8 eine Zusammenfassung der neuen Wiki-Artikel“ (Aufgabe: Der Agent sucht zum Zeitpunkt selbst und schickt das Ergebnis)
- „Welche Erinnerungen habe ich?“, „Lösch die Standup-Erinnerung“

So funktioniert es:
- Der Agent legt die Erinnerung über eingebaute Tools an. Das Modell braucht dafür **Tool-Calling**.
- Die Nachricht kommt im selben Chat an, in dem die Erinnerung angelegt wurde, auch in Gruppenchats. Das klappt in Telegram, Discord und Teams.
- Zum Zeitpunkt formuliert der Agent die Nachricht selbst und darf dabei Wissenssuche und MCP-Tools nutzen. Es gelten dieselben Rechte wie bei einer normalen Anfrage der Person. Ist der KI-Endpunkt nicht erreichbar, geht der Erinnerungstext unverändert raus.
- Uhrzeiten gelten in der Zeitzone unter *Einstellungen › Chat* (Standard `Europe/Berlin`).
- Der Worker prüft jede Minute. Wiederkehrende Termine laufen höchstens alle 15 Minuten. Pro Person sind bis zu 25 aktiv. Was wegen eines Ausfalls über eine Stunde verpasst wurde, wird bei wiederkehrenden Terminen übersprungen. Einmalige Erinnerungen kommen verspätet trotzdem an.
- Ist ein Kanal kurz nicht verbunden, versucht das Gateway die Zustellung etwa eine Stunde lang erneut.
- Darf die Person den Agenten nicht mehr nutzen oder wird er deaktiviert, stoppt die Erinnerung automatisch.
- Pro Agent abschaltbar unter *Agenten › Verhalten*. Unter **Erinnerungen** im Dashboard sieht man alle Erinnerungen und kann sie pausieren, sofort auslösen oder löschen. Jede Auslösung erscheint im *Protokoll*.
- **Teams:** Damit der Bot von sich aus schreiben kann, merkt sich Zorma den regionalen Bot-Endpunkt (`serviceUrl`) jeder Unterhaltung. Bei Chats, die vor diesem Update zuletzt aktiv waren, wird der globale Endpunkt genutzt, bis die Person wieder schreibt.

### Gesprächsstil: wie mit einem Menschen schreiben

Agenten antworten im Chat-Stil eines hilfsbereiten Kollegen: kurz, ohne Überschriften und Floskeln, mit Rückfragen bei Unklarheiten. Längere Antworten kommen als **mehrere Nachrichten** (höchstens drei). Dazwischen erscheint „schreibt…“ mit einer zur Länge passenden Pause, abschaltbar unter *Einstellungen › Chat*. Quellen stehen **im Satz** als Link, z. B. „… Port 51820 ([VPN-Zugang](…))“, statt als Liste am Ende.

Einstellbar pro Agent:
- **Anrede:** du (Standard) oder Sie
- **Persona:** Gesprächsstil, z. B. „locker und humorvoll, nutzt gern mal ein Emoji“ oder „sachlich und knapp“
- **Name:** Ein menschlich klingender Name („Mia vom IT-Support“) wirkt natürlicher als „Assistent“.

Befehle sind nur noch optional:
- **Verknüpfen:** Den Code einfach als Nachricht schicken.
- **Assistenten wechseln:**
  - `/agent it-support`, `/agent vertrieb` usw. Es genügen Slug, Name oder der Anfang davon.
  - `/agent persönlich` (auch `personal` oder `mein`) wählt den eigenen persönlichen Agenten.
  - `/agent standard` setzt auf den Standard zurück.
  - `/agent` allein zeigt, mit wem man gerade schreibt.
  - Die Auswahl gilt für den Nutzer auf allen Plattformen. In Gruppenchats mit fester Bindung antwortet trotzdem der gebundene Agent.
- **Einzelne Frage an einen anderen Assistenten:** Mit Namen ansprechen („IT-Support, …“ oder „Hey HR-Team: …“). Das wechselt nicht dauerhaft.
- **Begrüßung:** Beim ersten Kontakt stellt sich der Assistent vor. Bei weiteren Plattformen kommt nur eine kurze Bestätigung.
- **Gruppen:** Der Bot reagiert auf @Erwähnung und auf Antworten auf seine Nachrichten. Im Einzelchat wird nicht zitiert, in Gruppen nur die erste Nachricht als Antwort markiert.

**Transparenz:** Nach der EU-KI-Verordnung (Art. 50, gilt seit 02.08.2026) müssen Nutzer erkennen können, dass sie mit einer KI schreiben. Deshalb:
- stellt sich der Assistent beim ersten Kontakt als KI-Assistent vor,
- gibt er sich auf Nachfrage nie als Mensch aus,
- weist ihn das Bot-Profil als KI aus (Telegram-Beschreibung, Discord-Status).

Bitte diese Hinweise nicht entfernen.

## 4. Rechtemodell

Ein Agent findet bei einer Anfrage nur Wissen aus der Schnittmenge von:
1. den Wissensbereichen **des Agenten**,
2. den Bereichen, die **der fragende Nutzer** lesen darf (direkt, über eine Gruppe oder „alle“),
3. in **Gruppenchats** zusätzlich den Bereichen, die für diesen Chat freigegeben sind (*Kanäle › Gruppenchats*). Ohne Freigabe gelten nur die für alle lesbaren Bereiche, weil alle Mitlesenden die Antwort sehen.

**Tools (MCP)** sind davon getrennt: Ein Agent nutzt die ihm zugewiesenen MCP-Server mit deren Zugangsdaten. Wer den Agenten verwenden darf, kann damit auch seine Tools auslösen.

Jede Anfrage wird mit den verwendeten Bereichen, Quellen, Tools und Tokens im *Protokoll* festgehalten.

## 5. Kanäle einrichten

Alle drei Kanäle laufen im Dienst `gateway`. Aktiviert und konfiguriert werden sie im Dashboard unter **Kanäle**. Dort stehen die folgenden Schritte auch als Kurzanleitung.

### Telegram
1. Bei [@BotFather](https://t.me/BotFather) mit `/newbot` einen Bot anlegen und den Token im Dashboard eintragen.
2. Der Bot nutzt **Long Polling** und braucht keinen öffentlichen Endpunkt.
3. In Gruppen reagiert der Bot auf Befehle, auf `@botname` und auf Antworten auf seine Nachrichten.

### Discord
1. Im [Developer Portal](https://discord.com/developers/applications) eine Application mit Bot anlegen und den Bot-Token im Dashboard eintragen.
2. Unter *Bot › Privileged Gateway Intents* den **Message Content Intent** aktivieren. Fehlt er, zeigt das Dashboard einen entsprechenden Hinweis.
3. Den Bot per OAuth2-URL (Scope `bot`, Rechte: Nachrichten lesen und senden, Threads) auf den Server einladen.
4. Es ist **nur eine ausgehende Verbindung** nötig. Der Bot antwortet in Direktnachrichten, bei @Erwähnung und auf Antworten auf seine Nachrichten.

### Microsoft Teams
1. **Entra ID › App-Registrierungen:** neue App (Single Tenant) anlegen und ein Client-Secret erzeugen. App-ID, Secret und Tenant-ID im Dashboard eintragen.
2. **Azure-Portal › Azure Bot** anlegen: Typ „Single Tenant“ mit der App-ID aus Schritt 1. Als Messaging-Endpunkt die Adresse eintragen, die das Dashboard anzeigt (`https://<öffentlicher-host>/api/messages`). Unter *Kanäle* **Microsoft Teams** aktivieren.
3. **Reverse Proxy:** `https://<öffentlicher-host>/api/messages` auf Port 3978 des Servers weiterleiten (`TEAMS_BIND` in der `.env`, Standard `127.0.0.1:3978`).
4. **App-Paket:** Im Dashboard *App-Paket herunterladen*. Das ZIP ist fertig ausgefüllt. Es wird im Teams Admin Center hochgeladen und freigegeben. Die Icons sind noch Platzhalter.
5. Die Nutzerkennung ist die Entra-Object-ID. Verknüpft wird per Code wie bei den anderen Kanälen. Automatisches SSO ist für Phase 2 geplant.

*Alternative ohne öffentlichen Endpunkt:* Der Schalter *Socket Mode* nutzt eine ausgehende WebSocket-Verbindung. Microsoft stuft das als **experimentell** ein und empfiehlt es nur für die Entwicklung.

## 6. Automatisierung per API

Alles, was das Dashboard kann, geht auch per REST-API unter `/api/v1` (Vertrag: [dashboard-api.md](dashboard-api.md)). Für Skripte in der `.env` ein `ADMIN_API_TOKEN` setzen und als `Authorization: Bearer …` mitschicken.

```bash
curl -H "Authorization: Bearer $ADMIN_API_TOKEN" http://127.0.0.1:8080/api/v1/agents
```

## 7. Entwicklung

```bash
pnpm install
pnpm test && pnpm typecheck
./scripts/setup.sh    # im Repository: baut das Image aus dem Quellcode statt es zu laden
# kompletter Stack mit Fake-LLM (kein echter KI-Endpunkt nötig):
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build
# Im Dashboard unter KI-Modelle: http://fake-llm:11500/v1, Modelle fake-chat und fake-embed
# Unter Tools (MCP): http://fake-mcp:11600/mcp mit Header Authorization = Bearer dev-token
pnpm --filter @zorma/dashboard dev   # Dashboard mit Hot Reload, Proxy auf den Server (Port 18080)
```

## 8. Releases

Ein Git-Tag wie `v1.2.0` startet [.github/workflows/release.yml](../.github/workflows/release.yml):

1. Image bauen und als `ghcr.io/getzorma/agenticsupport:1.2.0` (und `:latest`) pushen.
2. `scripts/build-installer.sh` erzeugt die Kunden-`setup.sh`: Vorlage `scripts/setup.sh` mit eingebetteter `docker-compose.yml`, fester Image-Version und Update-Adresse.
3. Offline-Paket `zorma-images-1.2.0.tar.gz` (App-Image und Postgres) erzeugen.
4. GitHub-Release mit `setup.sh` und dem Offline-Paket veröffentlichen.

Damit Kunden ohne Login installieren können, müssen das Container-Paket und die Releases öffentlich sein. Sonst beim Kunden einmal `docker login ghcr.io` mit einem Lese-Token ausführen und `setup.sh` selbst übergeben (`./setup.sh update` braucht dann eine erreichbare Release-Adresse). Für GitLab oder eine eigene Registry müssen nur die Schritte 1 und 4 angepasst werden.
