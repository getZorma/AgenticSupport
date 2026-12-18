# AgentHelper by Zorma – Architekturkonzept (Entwurf v0.2)

Stand: 07.12.2026. Baut auf [recherche-agent-frameworks.md](./recherche-agent-frameworks.md) auf.

## 0. Festgelegte Rahmenbedingungen

| Thema | Entscheidung | Konsequenz |
|---|---|---|
| Betriebsmodell | SaaS-Produkt, aber **eine eigene Instanz pro Kunde** | Keine Mandantentrennung in der Datenbank nötig. Eine Instanz entspricht einer Organisation |
| Hosting | **On-Premise beim Kunden** | Alles läuft offline-fähig im Kundennetz. Keine Abhängigkeit von Cloud-Diensten des Herstellers |
| KI | Der Kunde stellt eine **OpenAI-kompatible API** mit mehreren Modellen bereit (z. B. vLLM, Ollama, LiteLLM, Azure OpenAI) | Nur `/v1/chat/completions` und `/v1/embeddings` werden genutzt. Modelle sind pro Agent wählbar |
| Teams | Der Kunde registriert die App selbst (Entra-App plus Azure-Bot-Ressource) | AgentHelper liefert eine Anleitung und ein App-Manifest-Template |
| Wissensquellen | Upload und **Wiki.js** (weitere folgen) | Indexierung in Postgres mit **pgvector** |
| Auslieferung | **Fertiger Docker-Compose-Stack mit Bind Mounts** | Alle Daten liegen unter `./data/…` auf dem Host. Backup bedeutet: Verzeichnis sichern plus `pg_dump` |

### Netzwerk-Konsequenzen On-Premise

| Kanal | Verbindungsrichtung | Bedarf |
|---|---|---|
| Discord | nur **ausgehend** (Gateway-WebSocket) | Kein öffentlicher Endpunkt nötig |
| Telegram | **Long Polling**, also nur ausgehend (Standard). Webhook optional | Kein öffentlicher Endpunkt nötig |
| Teams | **eingehend**: Microsoft ruft `https://<host>/api/messages` auf | Öffentlich erreichbarer HTTPS-Endpunkt (Reverse Proxy oder DMZ) nötig. Das SDK bietet zusätzlich einen experimentellen „Socket Mode“ (nur ausgehend), laut Microsoft aber nur für die Entwicklung empfohlen. Er ist per Schalter aktivierbar |

Teams ist damit der einzige Kanal, der eine Freigabe in der Firewall des Kunden braucht.

## 1. Zielbild

Anders als Rakazo, OpenClaw oder Hermes (ein Bot mit eigenem Gedächtnis pro Person) setzt AgentHelper auf einen **zentralen Kern**:

- **Eine zentrale Wissensdatenbank** für die ganze Organisation, mit Zugriffsrechten.
- **Agenten als Konfigurationen** im Kern, also Rolle, Modell, Tools und Wissensbereiche. Sie besitzen keine eigenen Datensilos.
  - **Persönliche Agenten:** Ein Nutzer hat einen oder mehrere.
  - **Team-Agenten:** Für eine Gruppe freigegeben.
  - **Globale Agenten:** Für alle Nutzer verfügbar, z. B. „HR-Assistent“ oder „IT-Support“.
- **Kanäle sind nur Zugänge:** Microsoft Teams, Discord und Telegram, später Web oder API. Die gesamte Logik liegt im Kern, die Kanäle sind dünne Adapter.

```
 ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌──────────┐
 │  Teams   │ │ Discord  │ │ Telegram │ │ Web/API  │   Kanal-Adapter
 └────┬─────┘ └────┬─────┘ └────┬─────┘ └────┬─────┘   (normalisieren Nachrichten)
      └────────────┴─────┬──────┴────────────┘
                         ▼
 ┌─────────────────────────────────────────────────────────────┐
 │                     AGENTHELPER CORE                        │
 │  Identity & Rechte │ Router │ Agent-Registry │ Agent-Runtime │
 │  Wissensdatenbank (RAG) │ Gedächtnis │ Tools/MCP │ Routinen  │
 │  Model-Gateway │ Audit & Observability │ Admin-API          │
 └─────────────────────────────────────────────────────────────┘
                         ▼
        Postgres (+pgvector) · Objektspeicher · LLM-Provider
```

## 2. Kernkomponenten

### 2.1 Identity & Rechte
- Der Kern verwaltet Organisationen, Nutzer, Teams bzw. Gruppen und Rollen (Admin, Wissensredakteur, Nutzer).
- **Identity-Linking:** Eine Person hat genau einen AgentHelper-User. Daran hängen ihre Kanal-Identitäten: die Entra-ID bzw. AAD-Object-ID aus Teams, die Discord-User-ID und die Telegram-User-ID. Die Verknüpfung erfolgt über einen Einmal-Code oder Login-Link (`/link`) oder automatisch per SSO bei Teams.
- Unbekannte Kanal-Nutzer bekommen entweder nur globale, öffentliche Agenten oder werden abgewiesen. Das ist pro Kanal konfigurierbar.

### 2.2 Wissensdatenbank (zentral)
- **Wissensbereiche (Spaces/Collections)**, z. B. „Allgemein“, „Vertrieb“, „IT intern“, jeweils mit eigener Zugriffsliste (ACL).
- **Ingestion-Pipeline:** Upload (PDF, Office, Markdown), Konnektoren wie SharePoint, Confluence, Git-Repos oder Webseiten, danach Chunking, Embeddings und Indexierung. Läuft asynchron als Job.
- **Suche:** hybrid aus Vektorsuche (pgvector) und Volltext (Postgres FTS), optional mit Re-Ranking. Antworten werden **mit Quellenangabe** ausgegeben.
- Dokumente sind versioniert und haben Metadaten (Besitzer, Gültigkeit, Tags).

> **Zentrale Sicherheitsregel:** Ein Agent darf bei einer Anfrage nur Wissen abrufen, das **sowohl dem Agenten als auch dem anfragenden Nutzer** zugänglich ist:
> `abrufbar = Wissensbereiche(Agent) ∩ Wissensbereiche(Nutzer)`
> Bei Gruppen-Chats in Discord- oder Teams-Kanälen gilt zusätzlich die Freigabe des Kanals selbst, da alle Mitlesenden die Antwort sehen. Erzwungen wird das im Retrieval-Layer, also im SQL-Filter bzw. per Row-Level-Security, **nicht per Prompt**.

### 2.3 Gedächtnis (getrennt von der Wissensdatenbank)
| Ebene | Inhalt | Sichtbar für |
|---|---|---|
| Wissensdatenbank | kuratiertes Organisationswissen | laut ACL |
| Nutzer-Gedächtnis | Präferenzen und Fakten zu einer Person | nur diese Person (und deren Agenten) |
| Konversation | Verlauf eines Threads oder Chats | Teilnehmer |
| Agent-Lernwissen | Erkenntnisse, die ein Agent vorschlägt | erst **nach Freigabe** in der Wissensdatenbank |

Agenten dürfen also neues Wissen *vorschlagen*. In den zentralen Bestand gelangt es erst über einen Review-Workflow. Das verhindert, dass sich Halluzinationen oder vertrauliche Inhalte verbreiten.

### 2.4 Agent-Registry
Ein Agent ist ein Datensatz, kein eigener Prozess:
```yaml
id: it-support
name: IT-Support
visibility: global            # personal | team | global
owner: org                    # bzw. user-/team-id
model: { provider: openai-compatible, name: qwen3-32b }
instructions: "Du hilfst Mitarbeitenden bei IT-Fragen …"
knowledge_spaces: [allgemein, it-intern]
tools: [ticket.create, kb.search, web.search]
channels: [teams, discord, telegram]
limits: { max_steps: 15, monthly_budget_eur: 200 }
```
- Nutzer können persönliche Agenten aus Vorlagen erstellen. Wissensbereiche dürfen sie nur zuweisen, wenn sie selbst Zugriff darauf haben.
- Delegation (umgesetzt als Agent-Kommunikation): Ein Agent kann einem anderen Agenten eine Aufgabe oder ein Anliegen schicken (`agent_request_send`). Ein Fachagent bearbeitet sie automatisch mit der Rechte-Schnittmenge *Zielagent ∩ ursprünglicher Nutzer*; der persönliche Agent einer anderen Person legt ihr das Anliegen vor, und zurück geht nur, was sie per Button freigibt. Texte anderer Agenten gelten als Fremdeingabe (Rahmen, allgemeiner Taint). Siehe [agent-kommunikation.md](agent-kommunikation.md).

### 2.5 Router
Der Router entscheidet, welcher Agent auf eine eingehende Nachricht antwortet:
1. Explizit: `@agentname` oder ein Slash-Command `/ask it-support …`
2. Bindung: Kanal oder Chat ist fest an einen Agenten gebunden (z. B. Discord-Channel #support an IT-Support).
3. Direktnachricht: der Standard-Agent des Nutzers
4. Optional: automatische Auswahl per Klassifikation (später)

### 2.6 Agent-Runtime
- Agent-Loop mit Tool-Calls, Streaming, Schritt- und Budget-Limits.
- **Human-in-the-Loop:** Kritische Tools wie E-Mail-Versand oder Ticket-Schließen brauchen eine Bestätigung per Button im jeweiligen Kanal. Für MCP-Tools ist das umgesetzt: Das Programm hält den Aufruf zurück (`tool_confirmations`), zeigt der anfragenden Person eine Zusammenfassung aus den echten Argumenten mit „Bestätigen“/„Abbrechen“ und führt ihn erst nach dem Klick selbst aus. Das Modell kann nichts freigeben und keinen Erfolg vortäuschen. Konfiguration pro MCP-Server und Tool, Ablauf in [betrieb.md](betrieb.md). Der Adapter meldet den Klick über `POST /internal/v1/confirmations/:id` an den Kern; der Kern prüft Person und Chat. Für `email_send` steht das noch aus.
- Jede Anfrage läuft als Job in einer Queue. Dadurch gibt es keine Timeouts in den Kanälen, das System skaliert horizontal und Wiederholungen sind möglich.

### 2.7 Tools & Integrationen
- Interne Tools: `kb.search`, `kb.propose`, `memory.*`, `agent.delegate`
- **MCP** als Standard für externe Tools (HTTPS-MCP-Server), zusätzlich OpenAPI-Import.
- Credentials liegen verschlüsselt im Kern. Pro Tool gibt es Berechtigungen, die festlegen, welcher Agent und welche Rolle ein Tool nutzen dürfen.
- **Internet-Zugriff (umgesetzt):** Pro Agent einschaltbar sind die Tools `web_search` (Suchanbieter Brave, Tavily oder eigenes SearXNG) und `web_fetch` (Webseiten abrufen, Text extrahieren). `web_fetch` ist gegen SSRF gehärtet (private Adressen gesperrt, geprüfte IP, jede Weiterleitung neu geprüft), Domain-Listen begrenzen Abruf und Suchtreffer. Webinhalte gelten als nicht vertrauenswürdig und werden eingerahmt. Quellen erscheinen wie bei der Wissenssuche als Links. Siehe [internet-zugriff.md](internet-zugriff.md).
- **Persönliche Integrationen (umgesetzt, zuerst Microsoft 365):** Eine Person verbindet ihr eigenes Konto (OAuth, delegiert) mit ihrem persönlichen Agenten (`user_integrations`, Refresh-Token verschlüsselt). Die zentrale Zugriffsregel `personalIntegrationGate`/`personalM365Access` (packages/core/src/integrations.ts) verlangt persönlichen Agenten, handelnde Person = Besitzer, Direktchat, Freigabe durch den Admin und eine Verbindung. Sie wird beim Anbieten und vor jeder Ausführung geprüft. Tools `m365_*` nur gegen Graph `/me/…`, Schreibendes über die Bestätigung per Button. Siehe [betrieb.md](betrieb.md#persönliche-integrationen-microsoft-365-für-persönliche-agenten).
- **Computer-Use (Browser-Sandbox, umgesetzt):** Ein Agent kann einen eigenen Linux-Desktop in einem Docker-Container bedienen (Tools `computer_*`: Screenshot, Klick, Tippen, Tasten, Scrollen, optional Shell). Siehe unten und [computer-use.md](computer-use.md). Eine reine Code-Sandbox (E2B o. Ä.) steht weiter aus.

### 2.8 Routinen
Zeitgesteuerte oder ereignisgesteuerte Läufe (Cron, Webhook), z. B. eine tägliche Zusammenfassung in einen Teams-Kanal. Sie laufen über dieselbe Runtime mit einer Service-Identität.

### 2.9 Modell-Anbindung
- Der Kunde stellt **einen OpenAI-kompatiblen Endpunkt** bereit (`LLM_BASE_URL`, `LLM_API_KEY`). Pro Agent wird ein Chat-Modell gewählt. Das Embedding-Modell gilt instanzweit.
- Es wird nur der kleinste gemeinsame Nenner genutzt: Chat Completions (mit optionalem Tool-Calling) und Embeddings. Agenten haben deshalb zwei Retrieval-Modi:
  - `always`: Wissen wird vor jeder Antwort gesucht und mitgegeben. Funktioniert mit jedem Modell.
  - `tool`: Das Modell entscheidet selbst über `search_knowledge`. Das setzt Tool-Calling-Fähigkeit voraus.
- **Die Embedding-Dimension wird bei der Installation festgelegt** (`EMBEDDING_DIMENSIONS`). Wechselt man das Embedding-Modell, muss neu indexiert werden.
- Token-Verbrauch wird pro Agent und Nutzer protokolliert, als Basis für Kontingente.

### 2.10 Audit & Observability
Pro Antwort werden protokolliert: Wer hat was gefragt, welcher Agent hat geantwortet, welche Dokumente und Tools wurden genutzt, welche Tokens und Kosten sind entstanden. Tracing läuft über OpenTelemetry, optional mit Langfuse. Das ist auch die Grundlage für Evaluierungen.

## 3. Kanal-Adapter

Alle Adapter übersetzen in ein einheitliches internes Format:
```ts
type InboundMessage = {
  channel: "teams" | "discord" | "telegram" | "web";
  channelUserId: string;          // → Identity-Linking → zormaUserId
  conversationId: string;         // DM, Gruppe, Kanal, Thread
  conversationType: "direct" | "group";
  text: string;
  attachments: Attachment[];
  mentions: string[];             // erwähnte Agenten
  replyTo?: string;
};
```
Ausgehend unterstützen die Adapter Text bzw. Markdown, Streaming oder Zwischenstände (Typing-Indikator, Nachricht editieren), Quellen-Links und Bestätigungs-Buttons.

| Kanal | Bibliothek | Anbindung | Besonderheiten |
|---|---|---|---|
| **Microsoft Teams** | **Teams SDK** (`microsoft/teams.ts`) bzw. Microsoft 365 Agents SDK. *Das alte Bot Framework SDK ist archiviert.* | Azure-Bot-Registrierung (Entra-App), HTTPS-Webhook | Bei Bedarf SSO über Entra ID, Adaptive Cards für Buttons. Erfordert einen M365-Tenant und eine Admin-Freigabe der App |
| **Discord** | `discord.js` | Gateway-WebSocket (dauerhaft laufender Prozess) | Slash-Commands, Threads pro Anfrage, Buttons. *Message-Content-Intent* nötig, wenn ohne Erwähnung gelesen werden soll |
| **Telegram** | `grammY` | Long Polling (Standard), Webhook optional | Gruppen haben Privacy-Mode (der Bot sieht nur Commands und Erwähnungen), Inline-Keyboards für Bestätigungen |

Pro Kanal gilt **ein Bot pro Plattform, der viele Agenten bedient**, unterschieden per Erwähnung, Command oder Kanalbindung. Optional bekommen besonders wichtige globale Agenten einen eigenen Bot-Account, z. B. einen eigenen Telegram-Bot „AgentHelper IT“.

### Kanal App

Die Mobile-App (iOS, Android) ist ein weiterer Kanal, aber ohne Adapter im Gateway: Sie spricht direkt mit dem Server (`/api/app/v1`). Nutzer melden sich mit E-Mail und Passwort an und bekommen ein Bearer-Token (`app_sessions`, gespeichert nur als Hash). Pro Person gibt es eine Unterhaltung (`channel = 'app'`, `external_id = users.id`), die wie ein Direktchat durch den Router läuft. Agentenwahl, Rechte und Bestätigungen funktionieren wie in den anderen Kanälen.

Zwei Dinge sind anders. Die App zeigt ihren Verlauf selbst an, deshalb stehen für diesen Kanal auch Befehle und Hinweise ohne Agentenlauf in `messages` (mit `agent_id = null`, also außerhalb des Verlaufs fürs Modell). Und sie bringt Sprache mit: Sprachnachrichten und längere Aufnahmen werden auf dem Server transkribiert und als Text an den Agenten gegeben, Antworten lassen sich vorlesen. Beides läuft über OpenAI-kompatible Endpunkte (`/v1/audio/transcriptions`, `/v1/audio/speech`), eingerichtet im Dashboard. Vom Bot ausgehende Nachrichten (Erinnerungen) holt die App per Abruf; das Gateway stellt für diesen Kanal nichts zu. Details: [app-api.md](app-api.md).

### Menschliches Gesprächsgefühl (kanalübergreifend)

Die Logik liegt im Kern (`humanize.ts`), damit sich alle Plattformen gleich anfühlen:
- **Chat-Stil im System-Prompt:** kurz, kollegial, Anrede du/Sie pro Agent, frei definierbare Persona.
- **Zitate im Satz:** Marker `[n]` werden zu Links im Satz, eine Quellenliste entfällt.
- **Mehrere Nachrichten:** Die Antwort wird an Absätzen in bis zu drei Nachrichten geteilt. Die Adapter senden sie mit „schreibt…“ und längenabhängiger Pause (`deliverReply`).
- **Natürliche Sprache statt Befehlen:** Code einfach schicken, Agenten per Namen ansprechen, Begrüßung beim ersten Kontakt.
- **Transparenz:** Die KI bleibt erkennbar, wie es die EU-KI-Verordnung (Art. 50) verlangt.

## 4. Datenmodell (Kern, vereinfacht)

```
instanz ─────┬─ user ── channel_identity (teams|discord|telegram, external_id)
              ├─ group ── group_member
              ├─ knowledge_space ── space_access (user|group|everyone, read|write)
              │     ├─ source (upload|wikijs, config, letzter Sync)
              │     └─ document ── document_version ── chunk (embedding vector, tsvector)
              ├─ agent (visibility, owner) ── agent_space ── agent_tool
              ├─ channel_binding (channel, conversation_id → agent_id, space-Freigabe)
              ├─ conversation ── message ── run (tokens, kosten, tool_calls, quellen)
              ├─ agent_request (von agent/user → an agent, modus auto|owner, status, antwort, tiefe, vorgang)
              ├─ user_memory
              ├─ knowledge_proposal (status: offen|freigegeben|abgelehnt)
              ├─ tool / mcp_server ── credential (verschlüsselt)
              └─ routine (cron|webhook → agent)
```
Da jeder Kunde eine eigene Instanz hat, entfällt `organization`: **Eine Instanz entspricht einer Organisation.** Die Zugriffsprüfung auf Wissen erfolgt in jeder Suchabfrage (SQL-Filter auf die erlaubten Wissensbereiche).

Bei **Wiki.js** wird per GraphQL-API (API-Key) synchronisiert. Neue und geänderte Seiten werden über `updatedAt` und einen Content-Hash erkannt, gelöschte Seiten werden entfernt. Pro Wiki-Quelle gibt es einen Ziel-Wissensbereich, optional gefiltert nach Pfad-Präfix (z. B. `it/`). Mehrere Quellen pro Wiki sind möglich, um Bereiche unterschiedlich freizugeben.

## 5. Technologie & Auslieferung

| Bereich | Wahl | Begründung |
|---|---|---|
| Sprache | **TypeScript** auf Node 26 (native Type-Stripping, kein Build-Schritt), pnpm-Monorepo | Alle drei Kanal-SDKs sind TS-nativ (Teams SDK, discord.js, grammY) |
| LLM-Client | offizielles `openai`-npm-Paket mit `baseURL` | Funktioniert mit jedem OpenAI-kompatiblen Endpunkt |
| HTTP | Hono | Klein und schnell, Web-Standard-APIs |
| Datenbank | **Postgres 17 + pgvector** (Image `pgvector/pgvector`) | Relationen, Vektoren (HNSW) und Volltext in einer Datenbank |
| Jobs | **pg-boss** | Queue und Cron in Postgres, keine zusätzliche Infrastruktur |
| Parser | `unpdf` (PDF), `mammoth` (DOCX), Markdown, Text, HTML | Läuft ohne externe Dienste. Optional später Docling oder Tika für OCR |

**Ein Image, mehrere Dienste.** Der Compose-Stack startet dasselbe `zorma`-Image mit unterschiedlichen Kommandos:

| Dienst | Aufgabe | Bind Mount |
|---|---|---|
| `postgres` | Daten und Vektoren | `./data/postgres` |
| `server` | Dashboard, Admin-API, Nachrichten-API für das Gateway, Agent-Runtime | `./data/uploads` |
| `worker` | Indexierung, Wiki.js-Sync (Cron) | `./data/uploads` |
| `gateway` | Telegram, Discord und Teams in einem Prozess. Welche Kanäle laufen, wird im Dashboard festgelegt | – |
| `mail` | Postfix für ausgehende E-Mails der Agenten (eigenes Image aus `deploy/mail`, Tag `<Version>-mail`) | `./data/mail` |
| `updater` | Updates aus dem Dashboard (Image aus `deploy/updater`, Tag `<Version>-updater`). Zugriff auf den Docker-Socket, Profil `updater` | – |
| `computers` | Manager für Computer-Use (Image aus `deploy/computers`, Tag `<Version>-computers`). Zugriff auf den Docker-Socket, Profil `computers`, standardmäßig aus. Erstellt die Desktop-Container `zorma-computer-<id>` (Image `deploy/computer`, Tag `<Version>-computer`, Netz `zorma_computers`, Volume je Computer) | Docker-Volumes `zorma-computer-<id>-home` |

**Computer-Use.** Im Dashboard angelegte **Computer** (`computers`, Migration 017) sind Linux-Desktops (Xvfb, Openbox, Firefox ESR), die je höchstens einem Agenten gehören (`agents.computer_id`, eindeutig). Weil der Docker-Socket faktisch Root bedeutet, bekommt ihn weder `server` noch `worker`, sondern ein eigener Dienst `computers` (Manager, Profil `computers`, standardmäßig aus, `./setup.sh --computers`). Er erstellt, startet und stoppt die Desktop-Container (Image `…-computer`, kein Compose-Dienst) aus einer festen, eng geprüften Menge an Anfragen (Anmeldung mit `INTERNAL_API_TOKEN`) und ist ohne Datenbank und ohne Zustand. Die Desktop-Container hängen nur im Netz `zorma_computers`, in dem außer ihnen nur `server` und `worker` sind. Im Container läuft eine kleine Steuer-API (Node, Port 8700, Token pro Computer): Screenshot (JPEG, höchstens 1280 Pixel breit), Aktionen über xdotool, optional `/exec`, und die Durchreichung der VNC-Verbindung.

- **Ablauf:** Die Runtime (`computer-use.ts`) bietet dem Modell bei einem Agenten mit aktivem Computer die Tools `computer_*` an. Beim ersten Aufruf belegt sie den Computer (Lease mit Ablaufzeit und Heartbeat in der Tabelle `computers`, damit Server und Worker nicht gleichzeitig zugreifen), lässt den Manager den Container starten und wartet auf die Steuer-API. Nach jedem Zug mit Aktionen hängt sie **einen** Screenshot als `user`-Nachricht mit Bild an den Verlauf. Nur die letzten drei bleiben, ältere werden durch einen Platzhalter ersetzt. **Bilddaten werden nirgends gespeichert** (weder in `messages` noch in `runs` oder `tool_confirmations`); das Modell braucht Bildeingabe und Tool-Calling. Jede Aktion steht als `ToolCallLog` mit `server: "computer"` im Protokoll.
- **Leerlauf:** Gestoppt wird nach einer einstellbaren Zeit durch einen Timer im **Server**, der Nutzung und offene Live-Ansichten kennt. Container und Volume (Browser-Profil) bleiben, *Zurücksetzen* löscht beides.
- **Live-Ansicht:** Das Dashboard zeigt den Desktop per noVNC. Der Server reicht den WebSocket (`/api/v1/computers/<id>/vnc`) nach Prüfung von Admin-Sitzung und `Origin` mit dem Token des Computers an dessen Steuer-API durch, ohne Cookies weiterzugeben. Es gibt pro Computer einen Port und ein Token, kein VNC-Passwort.
- **Bestätigung:** Mit der Einstellung `require_confirmation` (Standard an) gibt die Person die Nutzung **pro Anfrage** frei, Shell-Befehle einzeln. Die bestehende Mechanik (`tool_confirmations`, Server-Slug `computer`) bleibt unverändert. In automatischen Läufen ist der Computer dann gesperrt.
- **Sicherheit:** Der Computer gilt als nicht vertrauenswürdig (Prompt-Injection über Bildschirminhalte ist nicht vollständig vermeidbar). Gegenmaßnahmen: gehärteter Container (keine Capabilities, nur lesbares Dateisystem, UID 1000, Limits), Manager mit festem Image und Obergrenzen, Token pro Computer verschlüsselt, Schritt- und Zeitlimit (150 s wegen der 180 s der Kanal-Adapter), Protokoll, Live-Ansicht. Ausgehender Verkehr der Computer (Internet, Kundennetz, Docker-Host) ist **nicht gefiltert**. Die Betriebsdoku empfiehlt eine Firewall (`DOCKER-USER`). Ein Allowlist-Proxy ist offen.

**E-Mail-Versand.** Ein Agent kann eine eigene Absenderadresse (`agents.email`, eindeutig) bekommen. Dann erhält er das eingebaute Tool `email_send`, das wie die Erinnerungs-Tools in der Tool-Schleife der Runtime behandelt wird. Server und Worker übergeben die Mail per SMTP (`SMTP_URL`, Standard `smtp://mail:25`) an den Dienst `mail`. Postfix stellt direkt an die Mailserver der Empfänger zu, optional über einen Relayhost. Er nimmt nur Verbindungen aus dem Docker-Netz an und veröffentlicht keinen Port. Seine Konfiguration entsteht beim Start vollständig aus Umgebungsvariablen, denn der Installer liefert keine weiteren Dateien mit. Jeder Versuch wird in `emails` protokolliert, auch von AgentHelper blockierte. Gegen Missbrauch (Prompt-Injection, Datenabfluss) gibt es Limits pro Agent, eine optionale Allowlist für Empfänger-Domains, höchstens 5 Mails pro Anfrage und eine KI-Fußzeile.

- **Zustellbarkeit:** SPF mit der öffentlichen IP des Servers, PTR auf den Mail-Hostnamen und ein passender A-Record. Envelope-From und Header-From sind dieselbe Adresse, damit besteht DMARC über SPF. Sperrt der Hoster ausgehenden Port 25, bleibt der Relayhost.
- **Ausblick eingehende Mails:** `agents.email` ordnet eine Mail genau einem Agenten zu. Die Tabelle `emails` kennt `direction` und `message_id`, `in_reply_to` und Threads kommen später per Migration. Postfix würde dann für eigene Domains annehmen und an einen neuen Kanal `email` im Gateway weiterreichen. Das Tool-Schema `email_*` ist dafür vorbereitet (`email_reply`, `email_list`).
- **Offen: DKIM.** Für geringe Mengen genügen SPF und DMARC-Alignment. Signierung braucht pro Absender-Domain einen Schlüssel, einen DNS-Eintrag und einen Milter (z. B. OpenDKIM im `mail`-Image) samt Schlüsselverwaltung im Dashboard.
- Eine Bestätigung per Button vor dem Versand (siehe Human-in-the-Loop, §2.6) ist für `email_send` noch nicht umgesetzt; für MCP-Tools gibt es sie bereits.

**Konfiguration im Dashboard statt in der `.env`.**
- Die `.env` enthält nur Startwerte, die `setup.sh` automatisch erzeugt: DB-Passwort, `SECRET_KEY`, interne Tokens und Ports, dazu Hostname und optional Relay-Zugang des Mail-Dienstes.
- KI-Endpunkt, Kanal-Zugangsdaten und Feineinstellungen liegen in der Tabelle `settings`. Geheimnisse sind dort mit AES-256-GCM verschlüsselt, abgeleitet aus `SECRET_KEY`.
- Beim Speichern verschickt Postgres ein `NOTIFY`. Server, Worker und Gateway laden die Einstellungen daraufhin neu.
- Das Gateway verbindet nur die geänderten Kanäle neu und meldet den Zustand in `channel_status` zurück.
- Die Embedding-Dimension wird beim Speichern des Modells per Probeaufruf erkannt. `applySearchIndex` passt dann Vektorspalte und HNSW-Index an und stößt bei Bedarf eine Neuindexierung an.
- Anmeldung im Dashboard: E-Mail und Passwort (scrypt) mit Session-Cookie (httpOnly, SameSite=Strict). Das erste Admin-Konto wird mit einem Einmal-Code angelegt, den der Server ins Log schreibt.

Monorepo-Struktur:
```
apps/
  server/            # Hono-API, Dashboard-Auslieferung, Router, Agent-Runtime
  dashboard/         # React-Dashboard (Vite, HeroUI)
  worker/            # pg-boss-Worker: Ingestion, Wiki.js-Sync
  gateway/           # startet/stoppt die Adapter nach Dashboard-Einstellungen
  adapter-teams/     # Teams SDK (HTTP oder Socket Mode)
  adapter-discord/   # discord.js (Gateway)
  adapter-telegram/  # grammY (Long Polling)
packages/
  core/              # Konfiguration, DB, Migrationen, LLM, Wissen, Agenten, Rechte, Router
  channel-sdk/       # Nachrichtenformat und Client für Adapter → Server
deploy/
  mail/              # Postfix-Image (Alpine) für den E-Mail-Versand, Konfiguration über Umgebungsvariablen
  updater/           # Updater-Dienst für Updates aus dem Dashboard
  computers/         # Manager-Dienst für Computer-Use (Docker-Socket, erstellt die Desktop-Container)
  computer/          # Image des Desktop-Containers: Xvfb, Openbox, Firefox, Steuer-API (Node)
tools/               # Fakes für Entwicklung und Tests: fake-llm, fake-mcp, fake-computer
```

## 6. Abgrenzung zu bestehenden Lösungen

| | Rakazo / OpenClaw / Hermes | n8n | **AgentHelper** |
|---|---|---|---|
| Wissen | pro Bot bzw. Person | pro Workflow | **zentral, mit Rechten** |
| Agenten | ein Bot = eigene Welt | Knoten im Workflow | **Konfigurationen auf gemeinsamem Kern** |
| Mehrbenutzer | begrenzt bzw. Team-Instanz | ja (Workflows) | **Kernkonzept: persönlich / Team / global** |
| Kanäle | Messenger bzw. eigene Apps | Trigger-Nodes | Teams, Discord, Telegram |

## 7. Umsetzung in Phasen

1. **MVP (Grundgerüst in diesem Repo):** Kern mit Nutzern, Gruppen, Wissensbereichen und Rechten. Upload und Wiki.js-Sync, Indexierung in pgvector, hybride Suche mit Rechte-Schnittmenge. Agenten (persönlich, Gruppe, global) mit Quellenangabe, Identity-Linking per `/link`, alle drei Adapter, Admin-API per Token, Docker-Compose-Stack.
2. ~~Admin-Web-UI~~ (umgesetzt: Dashboard mit lokaler Anmeldung), Login per OIDC (Entra ID oder Keycloak beim Kunden), Teams-SSO für automatisches Identity-Linking.
3. ~~MCP~~ (umgesetzt: entfernte MCP-Server per Streamable HTTP/SSE, Header-Anmeldung, Tool-Freigabe pro Server, Zuordnung pro Agent), OAuth für MCP, OpenAPI-Tools, ~~Human-in-the-Loop-Bestätigungen~~ (umgesetzt für MCP-Tools: Button in Telegram und Discord, Textantwort in Teams), Nutzer-Gedächtnis, Wissensvorschläge mit Review.
4. Routinen, weitere Konnektoren (SharePoint, Confluence, Dateifreigaben), Evaluierungen, Verbrauchs-Dashboards.
5. Installer/Updater für Kundeninstanzen, signierte Images, Lizenzschlüssel.

## 8. Offene Punkte

- **Admin-Oberfläche und Login:** Welcher Identity-Provider ist beim Kunden üblich (Entra ID, Keycloak, LDAP)?
- **Updates der Kundeninstanzen:** Über eine eigene Registry (`docker compose pull`) oder Offline-Pakete (`docker save`)?
- **OCR** für gescannte PDFs nötig?
- **Teams-Endpunkt:** Steht beim Kunden ein Reverse Proxy mit öffentlichem Zertifikat zur Verfügung?
- **E-Mail:** DKIM-Signierung, eingehende Mails (Antworten an Agenten) und Bestätigung per Button vor dem Versand (für MCP-Tools umgesetzt, für `email_send` offen); Buttons in Teams (Adaptive Cards).
