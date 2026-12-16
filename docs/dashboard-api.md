# Dashboard-API (Vertrag zwischen Server und Dashboard)

Basis: `/api/v1`. Alle JSON-Felder in camelCase. Fehler: HTTP-Status ≥ 400 mit `{ "error": "Text auf Deutsch" }`.

**Authentifizierung:** Session-Cookie `zorma_session` (httpOnly, SameSite=Strict), gesetzt durch `/auth/login` bzw. `/auth/setup`.
Alternativ `Authorization: Bearer <ADMIN_API_TOKEN>` für Skripte. Ohne gültige Session → `401`.
Schreibende Requests mit Cookie brauchen `content-type: application/json` (bzw. multipart beim Upload) – CSRF-Schutz.

**Geheimnisse** (API-Keys, Tokens, Passwörter) werden nie im Klartext zurückgegeben. Ist ein Wert gesetzt, liefert GET den Platzhalter
`"••••••••"` (Konstante `SECRET_MASK`), sonst `""`. Schickt das Dashboard beim Speichern genau diesen Platzhalter zurück, bleibt der alte Wert erhalten.

## Auth (ohne Session erreichbar)

| Methode & Pfad | Body | Antwort |
|---|---|---|
| `GET /auth/state` | – | `{ setupRequired: boolean, user: Me \| null, m365Login: boolean }` (`m365Login`: Anmeldung mit Microsoft eingeschaltet und eingerichtet) |
| `POST /auth/setup` | `{ setupCode, displayName, email, password }` (Passwort ≥ 10 Zeichen) | `Me` + Cookie. Nur solange `setupRequired`. |
| `POST /auth/login` | `{ email, password }` | `Me` + Cookie, sonst 401 |
| `POST /auth/logout` | – | 204 |
| `GET /auth/m365/start` | Query `mode=test` (nur mit Session) | 302 zu Microsoft. Setzt das kurzlebige Cookie `zorma_m365_flow` (state, nonce, PKCE-Verifier; verschlüsselt, SameSite=Lax). |
| `GET /auth/m365/callback` | Rücksprung von Microsoft (`code`, `state`) | HTML-Weiterleitung: Login → `/` mit Session-Cookie, Fehler → `/?loginError=…`, Test → `/einstellungen?m365test=<id>` bzw. `?m365test=error&message=…` |

`Me = { id, displayName, email }`

## Übersicht

`GET /overview` →
```ts
{
  checklist: { llm: boolean; knowledge: boolean; channels: boolean; users: boolean }, // erledigt?
  llm: { configured: boolean; chatModel: string; embeddingModel: string; dimensions: number | null },
  channels: ChannelStatus[],
  counts: { users: number; linkedUsers: number; agents: number; spaces: number; documents: number;
            documentsPending: number; documentsFailed: number; runs24h: number; errors24h: number },
  recentRuns: Run[] // die letzten 10
}
ChannelStatus = { channel: "telegram"|"discord"|"teams"; enabled: boolean;
                  state: "off"|"starting"|"running"|"error"; detail: string; account: string | null; updatedAt: string | null }
```

## Einstellungen

`GET /settings` →
```ts
{
  llm: { baseUrl: string; apiKey: string /*maskiert*/; chatModel: string; embeddingModel: string; embeddingBatchSize: number },
  knowledge: { textSearchConfig: "german"|"english"|"simple"|...; chunkSize: number; chunkOverlap: number; maxUploadMb: number; syncCron: string },
  chat: { defaultAgent: string /*Agent-Slug*/; historyMessages: number; humanTyping: boolean; timezone: string /*IANA, Standard "Europe/Berlin"*/ },
  mail: MailSettings,
  assist: { model: string },  // Modell des Prompt-Assistenten, leer = Standard-Chat-Modell
  speech: SpeechSettings,     // Mobile App, Spracherkennung und Sprachausgabe (siehe unten)
  index: { model: string; dimensions: number; textSearch: string } | null   // aktuell aufgebauter Suchindex, nur lesen
}
MailSettings = {
  senderDomain: string,               // feste Domain der Agent-Adressen, z. B. "firma.de"; leer = Adresse frei wählbar, Standard ""
  allowedRecipientDomains: string[],  // leer = an alle Domains; sonst nur an diese Domains (inkl. Subdomains), Standard []
  maxRecipients: number,              // Empfänger pro Mail (to + cc), 1–50, Standard 10
  maxPerAgentPerHour: number,         // 1–1000, Standard 20
  maxPerAgentPerDay: number,          // 1–10000, Standard 100
  footer: string                      // wird an jede Mail angehängt, {name} = Agentenname, leer = keine Fußzeile, max. 1000 Zeichen
}
```

| Methode & Pfad | Body | Antwort |
|---|---|---|
| `POST /settings/llm/test` | `{ baseUrl, apiKey, chatModel?, embeddingModel? }` (apiKey darf Maske sein) | `{ models: string[], modelsError?: string, chat?: { ok, ms, error? }, embedding?: { ok, dimensions?, error? } }` |
| `PUT /settings/llm` | wie `settings.llm` | `{ settings: Settings, reindex: boolean }` – prüft das Embedding-Modell, erkennt die Dimension selbst; `reindex: true` = alle Dokumente werden neu indexiert. 400 mit Fehlertext, wenn der Endpunkt nicht erreichbar ist. |
| `PUT /settings/knowledge` | wie `settings.knowledge` | `{ settings, reindex }` (Sprachwechsel baut die Volltextsuche neu auf) |
| `PUT /settings/chat` | wie `settings.chat` | `{ settings }` |
| `PUT /settings/assist` | `{ model: string }` | `{ settings }` |
| `PUT /settings/speech` | wie `settings.speech` (ganzer Abschnitt; `apiKey` darf Maske sein = behalten) | `{ settings }` – ungültige Werte ergeben 400 mit Fehlertext |
| `POST /settings/speech/test` | wie `settings.speech` (Formularstand, `apiKey` darf Maske sein) | `{ stt: { ok, error?, sample? } \| null, tts: { ok, error?, bytes? } \| null }` – `null`, wenn das jeweilige Modell leer ist; `sample` = erkannter Text eines Beispieltons, `bytes` = Größe des erzeugten Audios. Speichert nichts. |
| `POST /settings/speech/models` | wie `settings.speech` (Formularstand, `apiKey` darf Maske sein) | `{ stt: string[], tts: string[], voices: { [modell]: string[] }, error? }` – Sprachmodelle des Endpunkts (`GET /models?output_modalities=audio`). Nennt der Endpunkt Operationen und Stimmen (LLM Hub), zählen diese; sonst wird nach dem Modellnamen eingeordnet. Fehler stehen in `error`. |
| `PUT /settings/mail` | wie `settings.mail` | `{ settings }` – Domains werden klein geschrieben, ungültige Domains ergeben 400 |
| `GET /settings/m365` | – | `M365` (siehe unten) |
| `PUT /settings/m365` | `{ tenantId, clientId, clientSecret /*Maske = behalten*/, loginEnabled, dashboardUrl }` | `M365`. IDs müssen GUIDs sein. 400, wenn die Anmeldung oder der aktive Teams-Kanal ohne vollständige Zugangsdaten bliebe. Abschalten oder App-/Tenant-Wechsel beendet Microsoft-Sitzungen. |
| `POST /settings/m365/test` | `{ tenantId, clientId, clientSecret }` (Secret darf Maske sein) | `{ credentials: { ok, error?, appName? }, applicationPermissions: string[], botFramework: { ok, error? } }` |
| `GET /settings/m365/login-test/:id` | – | Ergebnis einer Test-Anmeldung, einmal abrufbar: `{ ok, error?, name?, emails?, delegatedPermissions?, graphMe?: { ok, error?, userPrincipalName?, mail? }, matchedAccount?: { displayName, email } \| null }` |

```ts
M365 = { tenantId: string; clientId: string; clientSecret: string /*maskiert*/; loginEnabled: boolean;
         dashboardUrl: string /* leer = Adresse der Anfrage */; redirectUri: string; configured: boolean;
         loginActive: boolean; teamsEnabled: boolean; linkedAdmins: number }
```

```ts
SpeechSettings = {
  appEnabled: boolean,       // Mobile App erlaubt, Standard true. Aus: Anmeldung und alle Sitzungen der App werden abgewiesen (403 app_disabled)
  sttModel: string,          // z. B. "whisper-1", "gpt-4o-transcribe"; leer = Spracherkennung aus
  sttLanguage: string,       // ISO-639-1, Standard "de"; leer = automatisch
  ttsModel: string,          // z. B. "tts-1", "gpt-4o-mini-tts"; leer = Sprachausgabe aus
  ttsVoice: string,          // z. B. "alloy"
  ttsSpeed: number,          // 0.5–2, Standard 1
  maxAudioMinutes: number,   // Standard 60
  // optionaler eigener Endpunkt (OpenAI-kompatibel: /audio/transcriptions, /audio/speech); leer = KI-Endpunkt aus settings.llm
  baseUrl: string, apiKey: string /*maskiert*/, hostIp: string, ignoreTlsErrors: boolean
}
```

## Kanäle

`GET /channels` →
```ts
{
  telegram: { enabled: boolean; botToken: string /*maskiert*/; status: ChannelStatus },
  discord:  { enabled: boolean; botToken: string; status: ChannelStatus },
  teams:    { enabled: boolean; socketMode: boolean;
              publicUrl: string /* z. B. https://bot.firma.de – für Anzeige des Messaging-Endpunkts */; status: ChannelStatus;
              m365: { configured: boolean; clientId: string } /* Zugangsdaten aus /settings/m365 */ }
}
```
- `PUT /channels/:channel` (telegram|discord|teams) – Body wie oben ohne `status` → aktualisierte `/channels`-Antwort. Der Gateway-Dienst verbindet sich innerhalb weniger Sekunden neu; Status über `GET /channels` pollen.
- `PUT /channels/teams` mit `enabled: true` ergibt 400, solange Microsoft 365 nicht eingerichtet ist.
- `GET /channels/teams/app-package` → ZIP-Download (`manifest.json`, Icons), fertig ausgefüllt mit der clientId aus Microsoft 365.

## Unterhaltungen & Kanalbindungen

- `GET /conversations` → `{ id, channel, externalId, type: "direct"|"group", title: string|null, lastMessageAt: string|null, binding: { agentId, agentName, allowedSpaceIds: string[] } | null }[]` – nur Gruppen-Unterhaltungen (alle, die der Bot je gesehen hat), neueste zuerst.
- `PUT /bindings` `{ channel, conversationId /*externalId*/, agentSlug, allowedSpaceIds: string[] }` → 204
- `DELETE /bindings/:channel/:conversationId` → 204

## Nutzer & Gruppen

- `GET /users` → `{ id, displayName, email, role: "admin"|"user", hasPassword: boolean, m365Linked: boolean, defaultAgentId, identities: {channel, externalId}[], groups: {id, name}[], createdAt }[]`
- `POST /users` `{ displayName, email?, role? }` → User
- `PATCH /users/:id` `{ displayName?, email?, role?, password? /* setzt das Passwort für Dashboard (nur Admins) und App (alle Nutzer), mind. 10 Zeichen */ }` → User
- `DELETE /users/:id` → 204 (eigener Account: 400)
- `POST /users/:id/link-codes` → `{ code, expiresAt }` (8 Zeichen, 7 Tage gültig; der Nutzer schickt ihn dem Bot)
- `DELETE /users/:id/identities/:channel` → 204 (Verknüpfung lösen)
- `GET /message-reports` → `{ id, createdAt, messageId: string|null, channel: "app", userId, userName, userEmail, agentId, agentName, content /* gemeldete Antwort */, question: string|null, reason }[]` – in der App gemeldete Antworten, neueste zuerst (höchstens 200)
- `DELETE /message-reports/:id` → 204 (Meldung erledigt; 404, wenn es sie nicht gibt)
- `GET /users/:id/app-sessions` → `{ id, deviceName, platform: "ios"|"android"|"web", createdAt, lastSeenAt, expiresAt }[]` – angemeldete Geräte der Mobile App
- `DELETE /users/:id/app-sessions/:sessionId` → 204 (Gerät abmelden; das Token der App ist sofort ungültig)
- `DELETE /users/:id/m365` → 204 (Microsoft-Verknüpfung lösen und Microsoft-Sitzungen beenden; wird bei der nächsten Anmeldung über die E-Mail neu gesetzt)
- `GET /groups` → `{ id, slug, name, members: number }[]`
- `POST /groups` `{ slug, name }`, `PATCH /groups/:id` `{ name }`, `DELETE /groups/:id`
- `GET /groups/:id/members` → `{ id, displayName, email }[]`
- `POST /groups/:id/members` `{ userId }`, `DELETE /groups/:id/members/:userId`

**Kanal `app`:** Die Mobile App ist ein weiterer Kanal. `identities[].channel` und `Conversation.channel`/`Reminder.channel` können `"app"` sein (Anzeigename „App“). Die Kanal-Identität `('app', <userId>)` legt der Server beim ersten Login in der App an. Die App hat keinen Eintrag in `GET /channels` und keinen Gateway-Status.

## Mobile App (App-API)

Die App spricht nicht mit dieser Admin-API, sondern mit einer eigenen Schnittstelle unter `/api/app/v1` (Bearer-Token statt Cookie, eigene Sitzungen pro Gerät): Anmeldung mit E-Mail und Passwort, Chat, Sprachnachrichten, Aufnahmen, Diktat, Vorlesen, Bestätigungen. Der Vertrag steht in [app-api.md](app-api.md). Eingerichtet wird alles über `settings.speech` und die Nutzer-Routen oben.

## Wissen

- `GET /spaces` → `{ id, slug, name, description, documents: number, access: { principalType: "everyone"|"group"|"user", principalId: string|null, permission }[] }[]`
- `POST /spaces` `{ slug, name, description? }`, `PATCH /spaces/:id` `{ name?, description? }`, `DELETE /spaces/:id` (löscht Dokumente)
- `POST /spaces/:id/access` `{ principalType, principalId?, permission? }`, `DELETE /spaces/:id/access` (Body `{ principalType, principalId? }`)
- `GET /spaces/:id/documents` → `{ id, title, uri, mimeType, status: "pending"|"indexed"|"failed", error, indexedAt, updatedAt, sourceType, sourceName, chunks }[]`
- `POST /spaces/:id/documents` – multipart, Feld `file` (+ optional `title`) → 202. Erlaubt: md, markdown, txt, csv, json, yaml, yml, html, htm, pdf, docx
- `POST /documents/:id/reindex`, `DELETE /documents/:id`
- `GET /sources` → `{ id, spaceId, type: "upload"|"wikijs", name, config: { baseUrl, apiKey /*maskiert*/, pathPrefix?, locale? }, documents: number, lastSyncAt: string|null, lastError: string|null }[]`
- `POST /sources` `{ spaceId, type: "wikijs", name, config: { baseUrl, apiKey, pathPrefix?, locale? } }`, `PATCH /sources/:id` `{ name?, config? }`, `DELETE /sources/:id`, `POST /sources/:id/sync` → 202

## Agenten

- `GET /agents` → Agent[] mit `{ id, slug, name, description, visibility: "global"|"group"|"personal", ownerUserId, ownerGroupId, model, instructions, retrievalMode: "always"|"tool"|"off", topK, temperature, enabled, addressForm: "du"|"sie", persona, remindersEnabled: boolean, email: string | null, emailSenderName: string | null, spaceIds: string[], mcpServerIds: string[] }`
- `POST /agents/instructions` – Prompt-Assistent, speichert nichts. Body `{ mode: "create"|"improve", request?: string, current?: string, agent?: { name, description, persona, addressForm, retrievalMode, remindersEnabled, email, spaceIds, mcpServerIds } }` (aktueller, ggf. ungespeicherter Formularstand) → `{ instructions: string, model: string }`. Nutzt `settings.assist.model` (sonst Chat-Modell); Namen der Wissensbereiche und freigegebene MCP-Tools werden serverseitig ergänzt. 400 bei `improve` ohne `current`, 502 bei Fehlern des Endpunkts.
- `POST /agents` (alle Felder, `slug` Pflicht: `^[a-z0-9][a-z0-9-]*$`), `PATCH /agents/:id` (alles außer slug), `DELETE /agents/:id`

**Absendername (`emailSenderName`):** optional, Anzeigename des Absenders in den Mails des Agenten (`From: "Name" <adresse>`, auch in der Fußzeile `{name}` und in Test-Mails). `""`/`null`/nur Leerzeichen → Name des Agenten. Höchstens 100 Zeichen, keine Zeilenumbrüche (sonst 400).

**E-Mail-Adresse (`email`):** optional, eindeutig, wird klein geschrieben gespeichert. Ist `settings.mail.senderDomain` gesetzt, genügt bei POST und PATCH der Teil vor dem @ (`"it-support"` wird zu `it-support@firma.de`); eine volle Adresse ist nur mit genau dieser Domain erlaubt, sonst 400. Gespeichert und ausgeliefert wird immer die volle Adresse. Bei POST und PATCH bedeuten `""` und `null` „keine Adresse“ (der Agent verschickt dann keine Mails). Ungültige Adresse → 400 `Ungültige E-Mail-Adresse`. Ist die Adresse schon vergeben → 409 `{ "error": "Diese E-Mail-Adresse hat schon ein anderer Agent" }`.

**PATCH ändert nur die mitgeschickten Felder** (gilt für alle PATCH-Routen). `spaceIds` bzw. `mcpServerIds` ersetzen, falls gesendet, die komplette Zuordnung.

## Tools (MCP-Server)

Entfernte MCP-Server per Streamable HTTP oder HTTP+SSE. Header-Werte (z. B. `Authorization`) sind Geheimnisse: verschlüsselt gespeichert, maskiert ausgeliefert, die Maske behält den alten Wert (Abgleich über den Header-Namen).

```ts
McpServer = {
  id, slug /* Präfix der Tool-Namen, max. 40 Zeichen */, name, description, url,
  transport: "auto"|"streamable-http"|"sse",
  headers: { name: string; value: string /*maskiert*/ }[],
  enabled: boolean,
  enabledTools: string[] | null,          // null = alle Tools des Servers
  confirmMode: "none"|"mutating"|"all",   // welche Tools vor der Ausführung per Button bestätigt werden (Standard "mutating")
  confirmOverrides: Record<string, boolean>, // Ausnahmen pro Toolname: true = immer, false = nie bestätigen
  tools: McpTool[],                       // zuletzt abgerufene Tool-Liste – nur diese werden Agenten angeboten
  serverInfo: { name, version, title?, transport } | null,
  lastCheckedAt: string | null, lastError: string | null,
  agentIds: string[]
}
McpTool = { name, title?, description, inputSchema, readOnly?: boolean, destructive?: boolean }
```

| Methode & Pfad | Body | Antwort |
|---|---|---|
| `GET /mcp-servers` | – | `McpServer[]` |
| `POST /mcp-servers/test` | `{ id?, url, transport?, headers? }` – mit `id` werden maskierte Header-Werte des gespeicherten Servers verwendet | `{ ok: true, ms, serverInfo, transport, tools }` oder `{ ok: false, ms, error }` – speichert nichts |
| `POST /mcp-servers` | `{ slug, name, description?, url, transport?, headers?, enabled?, enabledTools?, confirmMode?, confirmOverrides? }` | `McpServer` (201); ruft direkt die Tool-Liste ab, Verbindungsfehler stehen in `lastError` |
| `PATCH /mcp-servers/:id` | wie POST ohne `slug` | `McpServer`; bei geänderter URL, Protokoll oder Headern wird die Tool-Liste neu abgerufen |
| `POST /mcp-servers/:id/refresh` | – | `McpServer` mit aktualisierter Tool-Liste |
| `DELETE /mcp-servers/:id` | – | 204 (Zuordnungen zu Agenten entfallen) |

Im Modell heißen die Tools `<slug>__<toolname>`.

**Bestätigung per Button.** Ein Tool braucht eine Bestätigung, wenn `confirmOverrides[toolname]` es verlangt (`true`) bzw. erlaubt (`false`), sonst nach `confirmMode`: `all` = jedes Tool, `mutating` = jedes, das der Server nicht mit `readOnly: true` meldet, `none` = keins. Solche Aufrufe führt der Server erst aus, wenn die anfragende Person im Chat bestätigt hat (Ablauf: [betrieb.md](betrieb.md)). In automatischen Läufen und im `POST /playground` gibt es niemanden, der bestätigen kann: Die Aufrufe werden nicht ausgeführt (`ToolCall.confirm: "blocked"`).

Interner Endpunkt für die Kanal-Adapter (Bearer `INTERNAL_API_TOKEN`, nicht für das Dashboard):
- `POST /internal/v1/messages` liefert bei Aufrufen, die auf Bestätigung warten, zusätzlich `confirmations: { id, text, approveLabel, denyLabel, expiresAt }[]`. `messages` ist dann leer; `text` ist die Zusammenfassung.
- `POST /internal/v1/confirmations/:id` Body `{ channel, channelUserId, conversationId, decision: "approve"|"deny" }` → `{ notice: string, settled: "approved"|"denied"|"expired"|null, reply?: OutboundReply }`. Der Server prüft, dass `channelUserId` die Person ist, die den Aufruf angefragt hat, und dass `conversationId` der Chat der Anfrage ist (sonst `settled: null`). Die Entscheidung gilt nur einmal und nur 15 Minuten. Bei `approve` führt der Server den Aufruf aus, `reply` enthält die Antwort des Modells (ggf. mit weiteren `confirmations`). 400 bei ungültiger ID.
- `GET /models` → `{ models: string[] }` (vom KI-Endpunkt; für Modell-Auswahl im Agenten)

## Erinnerungen

Legen Nutzer im Chat an („erinnere mich werktags um 8 …“). Das Dashboard kann sie nur ansehen, pausieren, auslösen und löschen.

```ts
Reminder = {
  id, text, cron: string | null /* null = einmalig */, timezone,
  nextRunAt: string | null /* null = erledigt */, lastRunAt, lastError, runCount, active, createdAt,
  userId, userName, agentId, agentName, channel, conversationType: "direct"|"group", conversationTitle
}
```

| Methode & Pfad | Body | Antwort |
|---|---|---|
| `GET /reminders` | – | `Reminder[]` |
| `PATCH /reminders/:id` | `{ active: boolean }` | `Reminder`; beim Fortsetzen wird ein wiederkehrender Termin ab jetzt neu geplant, eine vergangene einmalige Erinnerung ergibt 400 |
| `POST /reminders/:id/run` | – | 202; der Worker löst sie innerhalb einer Minute aus (wiederkehrende laufen danach normal weiter) |
| `DELETE /reminders/:id` | – | 204 |

## E-Mail

Agenten mit Adresse (`Agent.email`) verschicken E-Mails über den Compose-Dienst `mail` (Postfix) mit dem eingebauten Tool `email_send`. Grenzen und Fußzeile stehen in `settings.mail`. Das Protokoll enthält jeden Versuch, auch abgelehnte. Für übergebene Mails kommt der **Zustellstatus** dazu: Der Server liest alle 15 Sekunden das Postfix-Log des Dienstes `mail` (HTTP, Port 8026, nur im Docker-Netz, Anmeldung mit `INTERNAL_API_TOKEN`) und speichert je Empfänger, ob die Mail zugestellt, verzögert oder zurückgewiesen wurde (Tabelle `email_deliveries`). Vorerst nur ausgehend, `direction` ist für eingehende Mails vorbereitet.

```ts
MailStatus = { smtp: string /* Host:Port aus SMTP_URL, z. B. "mail:25" */, hostname: string | null /* MAIL_HOSTNAME */,
               reachable: boolean, error: string | null,
               delivery: { enabled: boolean /* false: MAIL_LOG_URL=off */, lastSyncAt: string | null, error: string | null /* Log nicht abrufbar */ } }
EmailLog = {
  id: string; createdAt: string;
  direction: "outbound" | "inbound";
  status: "queued" | "failed" | "blocked";   // queued = an Postfix übergeben, failed = Übergabe fehlgeschlagen, blocked = von AgentHelper abgelehnt (Limit, Domain)
  error: string | null;
  agentId: string | null; agentName: string | null;
  userId: string | null; userName: string | null;   // wer den Versand ausgelöst hat; null z. B. bei Test-Mail ohne Nutzerbezug
  reminderId: string | null;                        // gesetzt, wenn eine Erinnerung/geplante Aufgabe die Mail verschickt hat
  fromAddress: string; toAddresses: string[]; ccAddresses: string[]; replyTo: string | null;
  subject: string; bodyText: string /* inkl. Fußzeile, genau wie versendet */; messageId: string | null;
  delivery: MailDelivery | null;                    // null, wenn status ≠ queued
}
MailDelivery = {
  state: "pending" | "delivered" | "deferred" | "bounced",   // gesamt über alle Empfänger: bounced > deferred > delivered; pending = noch keine (vollständige) Rückmeldung
  recipients: {
    recipient: string; status: "delivered" | "deferred" | "bounced"; dsn: string | null /* z. B. "5.7.1" */;
    detail: string | null /* Meldung des Empfänger-Servers */; relay: string | null; updatedAt: string;
    hint: string | null     // Erklärung und Abhilfe auf Deutsch, z. B. bei Blockliste, unbekanntem Empfänger, gesperrtem Port 25
  }[]
}
```

| Methode & Pfad | Body | Antwort |
|---|---|---|
| `GET /mail/status` | – | `MailStatus`. Prüft die Verbindung zum Mail-Dienst (EHLO, Timeout 5 s). Ist kein Mail-Dienst konfiguriert: `reachable: false, error: "Kein Mail-Dienst konfiguriert"`. |
| `POST /mail/test` | `{ agentId: uuid, to: string }` | `{ ok: true, id, messageId }`. Betreff „Testnachricht von <Agentenname>“ mit kurzem Text und Fußzeile, zählt bei den Limits mit. Hat der Agent keine Adresse: 400 `Dieser Agent hat keine E-Mail-Adresse`. Ungültige Adresse, Limit oder nicht erlaubte Domain: 400. Übergabe an den Mail-Dienst fehlgeschlagen: 502. |
| `GET /emails?agentId=<uuid>&limit=50` | – | `EmailLog[]`, neueste zuerst. `agentId` filtert (optional), `limit` 1–200 (Standard 50). |
| `POST /emails/:id/retry` | – | `{ ok: true, state: DeliveryState }`. Stellt eine **verzögerte** Mail sofort erneut zu (statt auf den nächsten Postfix-Versuch zu warten), wartet ca. 3 s, liest das Log neu und liefert den neuen Gesamtstatus. 404: Mail unbekannt. 409: Mail ist nicht verzögert (nur `delivery.state = "deferred"`). 502: Mail-Dienst nicht erreichbar bzw. zu alt (`./setup.sh update`). |

## Updates

Der Server prüft die GitHub-Releases (Adresse aus `ZORMA_RELEASE_URL`, 6 Stunden zwischengespeichert) und bittet den Dienst `updater`, `setup.sh update` auszuführen. Ein Update lässt sich nur auf die neueste, frisch geprüfte Version anstoßen.

```ts
type UpdateStatus = {
  current: string;            // laufende Version, „dev“ außerhalb eines Releases
  latest: string | null;      // neueste veröffentlichte Version
  available: boolean;         // latest ist neuer als current (nie bei „dev“)
  notes: string | null;       // Release-Notizen (Markdown, max. 4000 Zeichen)
  releaseUrl: string | null;
  publishedAt: string | null;
  checkedAt: string | null;
  error: string | null;       // warum die Prüfung nicht möglich war
  updater: {
    reachable: boolean;       // Dienst updater erreichbar (sonst nur Hinweis auf ./setup.sh update)
    error: string | null;
    status: { state: "idle" | "running" | "succeeded" | "failed"; startedAt: string | null; finishedAt: string | null; log: string } | null;
  };
};
```

| Route | Body | Antwort |
|---|---|---|
| `GET /update/status` | – | `UpdateStatus` (aus dem Zwischenspeicher). Während eines Updates ist der Server zeitweise nicht erreichbar; der Client fragt weiter, bis `current` die neue Version zeigt. |
| `POST /update/check` | – | `UpdateStatus` nach erneuter Prüfung. |
| `POST /update/apply` | – | 202 `{ ok: true, target }`. Startet das Update. 409: keine neuere Version bzw. es läuft schon ein Update. 502: Updater nicht erreichbar. |

## Test & Protokoll

- `POST /search` `{ userId, agentSlug, query, limit? }` → `{ spaceIds, hits: { title, uri, space, heading, content, score }[] }`
- `POST /playground` `{ userId, agentSlug, text }` → `{ text, messages: string[], sources, tools: ToolCall[] }` – Agent im Dashboard ausprobieren (wie Direktnachricht des Nutzers, wird nicht im Verlauf gespeichert)
- `GET /runs?limit=50` → `Run = { id, createdAt, agentSlug, userName, model, promptTokens, completionTokens, durationMs, toolCalls, tools: ToolCall[], sources, error }[]`
- `ToolCall = { name, server /* MCP-Slug, "wissen" für search_knowledge, "erinnerungen" für reminder_*, "email" für email_send */, ok: boolean, ms, confirm?: "pending" /* wartet auf Bestätigung */ | "blocked" /* niemand konnte bestätigen, nicht ausgeführt */ }`
