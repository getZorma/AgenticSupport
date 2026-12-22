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
  web: { searchConfigured: boolean; provider: ""|"brave"|"tavily"|"searxng"|"searxng-builtin"; fetchEnabled: boolean }, // Internet global eingerichtet?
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
  web: WebSettings,           // Internet-Zugriff der Agenten (siehe unten), apiKey maskiert
  webSearchConfigured: boolean, // Anbieter samt nötiger Angaben eingetragen (brave/tavily: apiKey; searxng: baseUrl; searxng-builtin: Dienst installiert)
  searxngBuiltin: boolean,      // inkludiertes SearXNG installiert (./setup.sh --searxng, Umgebungsvariable ZORMA_SEARXNG_URL)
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
| `PUT /settings/web` | wie `settings.web` (ganzer Abschnitt; `apiKey` darf Maske sein = behalten) | `{ settings }` – ungültige Werte ergeben 400 mit Fehlertext; bei `provider: "searxng"` ist `baseUrl` (http/https) Pflicht, `provider: "searxng-builtin"` nur bei installiertem Dienst (sonst 400) |
| `POST /settings/web/test` | `{ settings?: Partial<WebSettings>, query?: string }` – Formularwerte über den gespeicherten Einstellungen (`apiKey` darf Maske sein = gespeicherter Schlüssel); `query` Standard `"Zorma"` | `{ ok: true, results: { title, url, snippet, published?: string }[] }` oder `{ ok: false, error: string }` (kein Anbieter gewählt, Schlüssel/Adresse fehlt, Anbieter nicht erreichbar, Schlüssel ungültig, Kontingent erschöpft …). Speichert nichts; ungültige Werte in `settings` → 400. |
| `POST /settings/web/fetch-test` | `{ url: string }` – ruft die Seite mit den **gespeicherten** Einstellungen ab (SSRF-Schutz, Domainlisten, Größen wie bei `web_fetch`) | `{ ok: true, status, title, finalUrl, chars, excerpt /*≤ 500 Zeichen*/ }` oder `{ ok: false, error: string, status?: number, finalUrl?: string }` (z. B. gesperrte Adresse, Zeitüberschreitung, HTTP 404, nicht unterstützter Typ, Abruf abgeschaltet). Fehler kommen immer mit HTTP 200; 400 nur bei fehlender `url`. |
| `PUT /settings/mail` | wie `settings.mail` | `{ settings }` – Domains werden klein geschrieben, ungültige Domains ergeben 400 |
| `GET /settings/m365` | – | `M365` (siehe unten) |
| `PUT /settings/m365` | `{ tenantId, clientId, clientSecret /*Maske = behalten*/, loginEnabled, dashboardUrl }` | `M365`. IDs müssen GUIDs sein. 400, wenn die Anmeldung oder der aktive Teams-Kanal ohne vollständige Zugangsdaten bliebe. Abschalten oder App-/Tenant-Wechsel beendet Microsoft-Sitzungen. Ein App-/Tenant-Wechsel löscht außerdem alle persönlichen Microsoft-365-Verbindungen (Tokens gelten nur für die alte App). |
| `POST /settings/m365/test` | `{ tenantId, clientId, clientSecret }` (Secret darf Maske sein) | `{ credentials: { ok, error?, appName? }, applicationPermissions: string[], botFramework: { ok, error? } }` |
| `GET /settings/m365/login-test/:id` | – | Ergebnis einer Test-Anmeldung, einmal abrufbar: `{ ok, error?, name?, emails?, delegatedPermissions?, graphMe?: { ok, error?, userPrincipalName?, mail? }, matchedAccount?: { displayName, email } \| null }` |

```ts
M365 = { tenantId: string; clientId: string; clientSecret: string /*maskiert*/; loginEnabled: boolean;
         dashboardUrl: string /* leer = Adresse der Anfrage */; redirectUri: string; configured: boolean;
         loginActive: boolean; teamsEnabled: boolean; linkedAdmins: number }
```

### Persönliche Integrationen (Microsoft 365)

Nutzer verbinden ihr eigenes Microsoft-365-Konto mit ihrem persönlichen Agenten (Betrieb: [betrieb.md](betrieb.md#persönliche-integrationen-microsoft-365-für-persönliche-agenten)).
Gespeichert im Einstellungsschlüssel `integrations.m365`; Verbindungen in der Tabelle `user_integrations`.

| Methode & Pfad | Body | Antwort |
|---|---|---|
| `GET /integrations/m365` | – | `PersonalM365` |
| `PUT /integrations/m365` | `{ enabled, calendarRead, calendarWrite, mailRead, mailSend, mailDraft }` – immer der **ganze Satz**: Fehlende Felder gelten als Standardwert (`enabled`, `calendarWrite`, `mailRead`, `mailSend`, `mailDraft` = false, `calendarRead` = true), nicht als „unverändert“. | `PersonalM365`. `calendarWrite` schließt `calendarRead` ein. 400 beim Einschalten ohne App-Registrierung, ohne `dashboardUrl` (Abschnitt `m365`) oder ohne Bereich. |
| `DELETE /integrations/m365/connections/:id` | – | 204, 404 wenn unbekannt. Löscht die Verbindung samt Refresh-Token; der Agent verliert sofort den Zugriff. Bei Microsoft wird nichts widerrufen (Zustimmung bleibt; die Person kann sie unter https://myapplications.microsoft.com zurückziehen). |

```ts
PersonalM365 = { enabled: boolean; calendarRead: boolean; calendarWrite: boolean; mailRead: boolean; mailSend: boolean; mailDraft: boolean;
                 configured: boolean;            // App-Registrierung vollständig
                 dashboardUrl: string;           // aus Abschnitt m365 – Basis für Links und Redirect-URI
                 ready: boolean;                 // eingerichtet: App-Registrierung, dashboardUrl und mindestens ein Bereich
                 redirectUri: string | null;     // <dashboardUrl>/api/v1/integrations/m365/callback, null ohne dashboardUrl
                 permissions: string[];          // delegierte Berechtigungen für die App-Registrierung, z. B. ["openid", …, "offline_access", "Calendars.Read"]
                 connections: PersonalM365Connection[] }
PersonalM365Connection = { id: string; userId: string; userName: string; userEmail: string | null;
                           accountEmail: string | null; accountName: string | null; accountDisplayName: string | null; // verbundenes Microsoft-Konto
                           scopes: string[];     // erteilte Berechtigungen
                           status: "active" | "invalid"; lastError: string | null; // invalid: Microsoft hat das Token abgelehnt, Person muss neu verbinden
                           connectedAt: string; lastUsedAt: string | null }
```
Tokens verlassen den Server nie, auch nicht maskiert.

Öffentliche Seiten (ohne Dashboard-Anmeldung, geschützt durch den Einmal-Link; HTML, nicht JSON):

| Methode & Pfad | Zweck |
|---|---|
| `GET /integrations/m365/connect/:token` | Landeseite des Links: wer, welcher Agent, welche Bereiche. Ändert nichts (Link-Vorschauen der Chat-Apps). 410, wenn abgelaufen oder benutzt. |
| `POST /integrations/m365/connect/:token` | Startet die Anmeldung: Zustand (state, nonce, PKCE-Verifier) serverseitig in `integration_oauth_flows`, Cookie `zorma_integration_state` (nur state, SameSite=Lax, Pfad `/api/v1/integrations/m365`, Secure bei `https:`-Adresse des Dashboards), 302 zu Microsoft mit `prompt=select_account`. 403, wenn `Origin` bzw. `Sec-Fetch-Site` nicht zur Adresse des Dashboards passen. |
| `GET /integrations/m365/callback` | Rücksprung von Microsoft. Verbraucht den Zustand genau einmal, prüft ID-Token und Identität. Ergebnis: verbunden, Bestätigungsseite oder Fehler (400/403/409/410). |
| `POST /integrations/m365/confirm` | Formular der Bestätigungsseite (`token`, `action=confirm\|cancel`), nur mit passendem Cookie, genau einmal. Herkunftsprüfung wie oben. |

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

```ts
WebSettings = {
  // Websuche (web_search)
  provider: ""|"brave"|"tavily"|"searxng"|"searxng-builtin",  // leer = Websuche für alle Agenten aus, Standard ""; searxng-builtin = inkludiertes SearXNG (Adresse kommt aus der Installation)
  apiKey: string /*maskiert*/,               // Brave, Tavily; bei SearXNG optional (Bearer)
  baseUrl: string,                           // nur SearXNG, z. B. "http://searxng:8080"
  hostIp: string, ignoreTlsErrors: boolean,  // feste IP / Zertifikatsprüfung des Suchanbieters
  maxResults: number,                        // Treffer pro Suche, 1–20, Standard 5
  language: string,                          // ISO-639-1 oder "", Standard "de"
  safeSearch: "off"|"moderate"|"strict",     // Standard "moderate"
  // Webseiten abrufen (web_fetch)
  fetchEnabled: boolean,                     // Standard true; aus = kein Agent bekommt web_fetch
  fetchTimeoutSeconds: number,               // 1–60, Standard 15
  fetchMaxKb: number,                        // Höchstgröße der Antwort, 16–20480, Standard 3072
  fetchMaxChars: number,                     // Höchstlänge des Textes pro Abruf, 1000–100000, Standard 15000
  allowPrivateNetworks: boolean,             // auch interne Adressen (SSRF-Schutz aus!), Standard false
  allowedDomains: string[],                  // leer = alle; sonst nur diese (inkl. Subdomains), "*.x.de" = nur Subdomains
  blockedDomains: string[],                  // immer gesperrt; filtert auch Suchtreffer
  allowedPorts: number[],                    // erlaubte Ziel-Ports von web_fetch, leer = alle, Standard [80, 443, 8080, 8443]
  blockedNetworks: string[],                 // IP oder CIDR, immer gesperrt (auch bei allowPrivateNetworks), höchstens 200
  // Proxy (web_fetch und Suche bei Brave/Tavily)
  proxyUrl: string,                          // "http(s)://host:port" ohne Pfad/Zugangsdaten, "" = direkt
  proxyUsername: string,
  proxyPassword: string /*maskiert*/,        // Maske gilt nur bei unveränderter proxyUrl und proxyUsername, sonst ""
  userAgent: string
}
```

Ein Agent bekommt `web_search` nur, wenn `Agent.webSearchEnabled` **und** `webSearchConfigured` gelten, `web_fetch` nur mit `Agent.webFetchEnabled` **und** `web.fetchEnabled`. Details: [internet-zugriff.md](internet-zugriff.md).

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

- `GET /users` → `{ id, displayName, email, role: "admin"|"user", hasPassword: boolean, m365Linked: boolean, defaultAgentId, identities: {channel, externalId, displayName, linkedAt, noticeUndelivered}[], groups: {id, name}[], createdAt }[]`
  - `linkedAt`: seit wann das Chat-Konto mit der Person verknüpft ist (Microsoft 365 erst 24 h danach, siehe betrieb.md). `noticeUndelivered`: Der Sicherheitshinweis zu dieser neuen Verknüpfung hat keinen bisherigen Chat der Person erreicht.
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

- `GET /agents` → Agent[] mit `{ id, slug, name, description, visibility: "global"|"group"|"personal", ownerUserId, ownerGroupId, model, instructions, retrievalMode: "always"|"tool"|"off", topK, temperature, enabled, addressForm: "du"|"sie", persona, remindersEnabled: boolean, webSearchEnabled: boolean, webFetchEnabled: boolean, email: string | null, emailSenderName: string | null, spaceIds: string[], mcpServerIds: string[], skillIds: string[], skillsWriteEnabled: boolean, computerId: string | null, requestsOutbound: boolean, requestsInbound: "off"|"all"|"selected", requestAgentIds: string[], requestGroupIds: string[] }`
- `POST /agents/instructions` – Prompt-Assistent, speichert nichts. Body `{ mode: "create"|"improve", request?: string, current?: string, agent?: { name, description, persona, addressForm, retrievalMode, remindersEnabled, webSearchEnabled, webFetchEnabled, email, spaceIds, mcpServerIds, skillIds } }` (aktueller, ggf. ungespeicherter Formularstand) → `{ instructions: string, model: string }`. Nutzt `settings.assist.model` (sonst Chat-Modell); Namen der Wissensbereiche, Skills und freigegebene MCP-Tools werden serverseitig ergänzt. 400 bei `improve` ohne `current`, 502 bei Fehlern des Endpunkts.
- `POST /agents` (alle Felder, `slug` Pflicht: `^[a-z0-9][a-z0-9-]*$`), `PATCH /agents/:id` (alles außer slug), `DELETE /agents/:id`

**Absendername (`emailSenderName`):** optional, Anzeigename des Absenders in den Mails des Agenten (`From: "Name" <adresse>`, auch in der Fußzeile `{name}` und in Test-Mails). `""`/`null`/nur Leerzeichen → Name des Agenten. Höchstens 100 Zeichen, keine Zeilenumbrüche (sonst 400).

**E-Mail-Adresse (`email`):** optional, eindeutig, wird klein geschrieben gespeichert. Ist `settings.mail.senderDomain` gesetzt, genügt bei POST und PATCH der Teil vor dem @ (`"it-support"` wird zu `it-support@firma.de`); eine volle Adresse ist nur mit genau dieser Domain erlaubt, sonst 400. Gespeichert und ausgeliefert wird immer die volle Adresse. Bei POST und PATCH bedeuten `""` und `null` „keine Adresse“ (der Agent verschickt dann keine Mails). Ungültige Adresse → 400 `Ungültige E-Mail-Adresse`. Ist die Adresse schon vergeben → 409 `{ "error": "Diese E-Mail-Adresse hat schon ein anderer Agent" }`.

**Internet (`webSearchEnabled`, `webFetchEnabled`):** optional, Standard je `false`; schalten die Tools `web_search` (Websuche) und `web_fetch` (Webseiten abrufen) pro Agent einzeln frei. Wirksam nur zusammen mit `settings.web` (siehe `webSearchConfigured` und `web.fetchEnabled` in `GET /settings`). Bei PATCH gilt wie sonst: nicht gesendete Felder bleiben unverändert.

**Computer (`computerId`):** optional, `null` = kein Computer (Standard). Ein Computer gehört höchstens einem Agenten: Ist er schon einem anderen zugewiesen, antworten POST und PATCH mit 409 `{ "error": "Dieser Computer ist schon dem Agenten <Name> zugewiesen" }`. Unbekannte ID → 400. Der Agent bekommt die Tools `computer_*` nur, solange der Computer aktiv (`enabled`) ist und der Dienst `computers` konfiguriert ist; siehe „Computer“.

**Agent-Kommunikation (`requestsOutbound`, `requestsInbound`, `requestAgentIds`, `requestGroupIds`):** optional, Standard `false`, `"off"`, `[]`, `[]`. `requestsOutbound` gibt dem Agenten im Direktchat die Tools `agent_list`, `agent_request_send` und `agent_request_list`. `requestsInbound` legt fest, ob andere Agenten ihn anfragen dürfen: `"off"` nie, `"all"` jeder Agent mit `requestsOutbound`, `"selected"` nur die Agenten aus `requestAgentIds` und Agenten, mit denen gerade ein Mitglied einer Gruppe aus `requestGroupIds` schreibt. Die Listen werden auch bei `"off"` und `"all"` gespeichert, wirken aber nur bei `"selected"`; der Agent selbst wird aus `requestAgentIds` entfernt. Siehe „Agent-Anfragen“ und [agent-kommunikation.md](agent-kommunikation.md).

**PATCH ändert nur die mitgeschickten Felder** (gilt für alle PATCH-Routen). `spaceIds`, `mcpServerIds`, `skillIds`, `requestAgentIds` bzw. `requestGroupIds` ersetzen, falls gesendet, die komplette Zuordnung.

## Skills

Anleitungen, die ein Agent bei Bedarf mit dem Tool `skill_load` lädt. Zugewiesen werden sie über `skillIds` am Agenten.

```ts
Skill = {
  id, slug /* max. 64 Zeichen, nicht änderbar */, name,
  description: string,    // wann der Skill passt, max. 1024 Zeichen – steht im System-Prompt
  instructions: string,   // Anleitung, max. 50 000 Zeichen – kommt erst mit skill_load ins Gespräch
  enabled: boolean,
  draft: boolean,         // von einem Agenten vorgeschlagen, noch nicht aktiviert (dann immer enabled = false)
  createdByAgentName: string | null, createdByUserName: string | null, // gesetzt, wenn ein Agent ihn geschrieben hat
  createdAt, updatedAt, agentIds: string[]
}
```

| Methode & Pfad | Body | Antwort |
|---|---|---|
| `GET /skills` | – | `Skill[]` |
| `POST /skills` | `{ slug, name, description, instructions, enabled? }` | `Skill` (201), 409 bei vergebenem `slug` |
| `PATCH /skills/:id` | wie POST ohne `slug` | `Skill`; `enabled: true` nimmt einen Entwurf an (`draft` wird `false`) |
| `DELETE /skills/:id` | – | 204 (Zuordnungen zu Agenten entfallen) |

**Selbst schreiben (`skillsWriteEnabled` am Agenten, Standard `false`):** gibt dem Agenten im Direktchat das Tool `skill_save`. Besitzer eines persönlichen Agenten und Admins geben den Text im Chat ausdrücklich frei, sonst entsteht ein Entwurf. Ablauf: [betrieb.md](betrieb.md#skills).

Den Import einer `SKILL.md` erledigt das Dashboard im Browser: Es füllt damit das Formular und legt den Skill über `POST /skills` an.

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
| `GET /mcp-servers/:id/approvals` | – | `{ userId, displayName, toolName, createdAt }[]` – Personen, die ein Tool dieses Servers per „Immer erlauben“ für sich freigegeben haben |
| `DELETE /mcp-servers/:id/approvals` | `{ userId, toolName }` | 204 – Freigabe widerrufen, die Person wird wieder gefragt |

Im Modell heißen die Tools `<slug>__<toolname>`.

**Bestätigung per Button.** Ein Tool braucht eine Bestätigung, wenn `confirmOverrides[toolname]` es verlangt (`true`) bzw. erlaubt (`false`), sonst nach `confirmMode`: `all` = jedes Tool, `mutating` = jedes, das der Server nicht mit `readOnly: true` meldet, `none` = keins. Solche Aufrufe führt der Server erst aus, wenn die anfragende Person im Chat bestätigt hat (Ablauf: [betrieb.md](betrieb.md)). In automatischen Läufen und im `POST /playground` gibt es niemanden, der bestätigen kann: Die Aufrufe werden nicht ausgeführt (`ToolCall.confirm: "blocked"`).

Interner Endpunkt für die Kanal-Adapter (Bearer `INTERNAL_API_TOKEN`, nicht für das Dashboard):
- `POST /internal/v1/messages` liefert bei Aufrufen, die auf Bestätigung warten, zusätzlich `confirmations: { id, text, approveLabel, denyLabel, expiresAt, approveText?, alwaysLabel? }[]` (`approveText` nur bei ausdrücklicher Freigabe, z. B. „freigeben 3fa9c1“; `approveLabel` ist dann „Freigeben“ – auch in der App. `alwaysLabel` – „Immer erlauben“ – nur bei MCP-Tools ohne ausdrückliche Freigabe: dritter Button mit `decision: "always"`). `messages` ist dann leer; `text` ist die Zusammenfassung.
- `POST /internal/v1/confirmations/:id` Body `{ channel, channelUserId, conversationId, decision: "approve"|"deny"|"always" }` → `{ notice: string, settled: "approved"|"denied"|"expired"|null, reply?: OutboundReply }`. Der Server prüft, dass `channelUserId` die Person ist, die den Aufruf angefragt hat, und dass `conversationId` der Chat der Anfrage ist (sonst `settled: null`). Die Entscheidung gilt nur einmal und nur 15 Minuten. Bei `approve` führt der Server den Aufruf aus (`always`: ebenso, und das Tool läuft für diese Person künftig ohne Rückfrage, sofern die Anfrage `alwaysLabel` hatte), `reply` enthält die Antwort des Modells (ggf. mit weiteren `confirmations`). 400 bei ungültiger ID.
- `GET /models` → `{ models: string[] }` (vom KI-Endpunkt; für Modell-Auswahl im Agenten)

## Computer

Linux-Desktops in eigenen Containern, die ein Agent per Computer-Use bedient (Technik: [computer-use.md](computer-use.md), Betrieb: [betrieb.md](betrieb.md)). Ein Computer gehört höchstens einem Agenten; die Zuweisung steht am Agenten (`computerId`). Den Laufzustand kennt nur Docker: Der Server fragt ihn beim Dienst `computers` ab. Das **Token** der Steuer-API wird nie ausgeliefert, auch nicht maskiert.

```ts
ComputerView = {
  id, slug /* ^[a-z0-9][a-z0-9-]*$, max. 40 Zeichen, eindeutig */, name, description, enabled: boolean,
  resolution: "1024x768"|"1280x720"|"1280x800"|"1366x768"|"1440x900"|"1920x1080",  // Standard "1280x800"
  cpuLimit: number,            // 0.5–16, Standard 2
  memoryMb: number,            // 1024–32768, Standard 2048
  allowShell: boolean,         // Tool computer_exec erlaubt, Standard false
  requireConfirmation: boolean,// Freigabe pro Anfrage per Button, Shell-Befehle einzeln; Standard true
  maxSteps: number,            // Modell-Züge mit Tools pro Anfrage, 5–100, Standard 30
  idleTimeoutMinutes: number,  // Leerlauf bis zum Stopp durch den Server, 1–1440, Standard 15
  lastError: string | null, lastStartedAt: string | null, lastUsedAt: string | null, createdAt: string, updatedAt: string,
  agentId: string | null, agentName: string | null,   // zugewiesener Agent
  state: "absent"|"stopped"|"running"|"unknown",      // laut Dienst „computers“; unknown = nicht erreichbar oder nicht konfiguriert
  busy: boolean,               // gerade von einem Agentenlauf belegt
  stateError: string | null    // zuletzt gemeldeter Grund, warum der Container nicht läuft, z. B. „Wegen Speichermangel beendet“
}
ComputerManagerStatus = {
  reachable: boolean, error: string | null, image: string | null,
  limits: { max: number; maxCpus: number; maxMemoryMb: number } | null   // Obergrenzen des Dienstes
}
```

| Methode & Pfad | Body | Antwort |
|---|---|---|
| `GET /computers` | – | `ComputerView[]`, nach Name sortiert. Ist der Dienst nicht erreichbar, haben alle `state: "unknown"`. |
| `GET /computers/manager` | – | `ComputerManagerStatus`. Ohne Konfiguration `{ reachable: false, error: "Computer sind nicht konfiguriert.", … }`, bei nicht erreichbarem Dienst `error: "Der Computer-Dienst ist nicht erreichbar. Er wird mit ./setup.sh --computers eingeschaltet."`, bei einer Fehlermeldung des Dienstes `error: "Der Computer-Dienst meldet einen Fehler: <Text>"` |
| `POST /computers` | `{ slug, name, description?, enabled?, resolution?, cpuLimit?, memoryMb?, allowShell?, requireConfirmation?, maxSteps?, idleTimeoutMinutes? }` | 201 `ComputerView`. Startet nichts, erzeugt das Token. 409 bei vergebenem Kurznamen. |
| `PATCH /computers/:id` | wie POST ohne `slug` | `ComputerView`. Auflösung, Limits und Shell gelten ab dem nächsten Start: Der Dienst erstellt den Container dann neu, das Volume bleibt. |
| `DELETE /computers/:id` | Query `force=true` (optional) | 204. Entfernt erst Container und Volume, dann den Datensatz. Der Agent verliert die Zuordnung. Dienst nicht erreichbar: 502 „Der Computer-Dienst ist nicht erreichbar. Container und Daten konnten nicht entfernt werden.“ – mit `force=true` wird dann nur der Datensatz gelöscht. Belegt: 409 „Der Computer wird gerade von einer Anfrage verwendet“, mit `force=true` wird trotzdem gelöscht. |
| `POST /computers/:id/start` | – | `ComputerView`. Startet den Container und wartet, bis die Steuer-API bereit ist. Zählt als Nutzung. Belegt und schon laufend: unverändert. Deaktiviert: 409 „Der Computer ist deaktiviert“. Meldet der Dienst einen Konflikt, 409 mit dessen Text (z. B. Image fehlt, Obergrenze erreicht), sonst 502. Nicht rechtzeitig bereit: 504. |
| `POST /computers/:id/stop` | `{ force?: boolean }` | `ComputerView`. Container und Volume bleiben. Belegt und ohne `force`: 409 „Der Computer wird gerade von einer Anfrage verwendet“. |
| `POST /computers/:id/reset` | `{ force?: boolean }` | `ComputerView` mit `state: "absent"`. Entfernt Container **und** Volume (Browser-Profil, Anmeldungen, Dateien), startet nichts. Belegt: wie bei Stop. |
| `GET /computers/:id/screenshot` | – | 200 `image/jpeg` bzw. `image/png`, höchstens 1280 Pixel breit, `cache-control: no-store`. Läuft der Computer nicht: 409 „Der Computer läuft nicht“. Zählt als Nutzung (verhindert den Leerlauf-Stopp). |
| `GET /computers/:id/vnc` | WebSocket | Live-Ansicht, siehe unten. Ohne Upgrade-Anfrage: 426. |

Unbekannte oder ungültige ID: 404 „Computer nicht gefunden“. Start, Stop, Reset und Screenshot antworten mit 409 „Computer sind nicht konfiguriert.“, wenn der Dienst nicht konfiguriert ist, und mit 502, wenn er nicht erreichbar ist. Screenshots werden nirgends gespeichert.

**Live-Ansicht (`GET /computers/:id/vnc`).** WebSocket-Upgrade auf `wss://<dashboard>/api/v1/computers/<id>/vnc`; der Browser spricht darüber das VNC-Protokoll (noVNC), ohne Passwort. Der Server reicht die Verbindung an die Steuer-API des Computers durch und wertet keine WebSocket-Rahmen aus. Im Gegensatz zu den übrigen Routen:
- Es gilt **nur das Sitzungs-Cookie** `zorma_session` eines Admins, nicht `ADMIN_API_TOKEN`.
- Der Header `Origin` ist Pflicht und muss zum `Host` (bzw. `X-Forwarded-Host`) passen, sonst 403 „Ungültige Herkunft“. Ohne gültige Sitzung 401 „Bitte anmelden“.
- Ohne konfigurierten Dienst: 409 „Computer sind nicht konfiguriert.“ Unbekannter Computer: 404. Läuft er nicht: 409 „Der Computer läuft nicht“ (der Proxy startet nichts). Dienst nicht erreichbar oder Steuer-API ohne Antwort: 502. Andere Upgrade-Pfade beantwortet der Server mit 404.
- Weitergegeben werden nur die `Sec-WebSocket-*`-Header. Cookie und `Authorization` des Browsers gehen nicht an den Computer; der Server meldet sich dort mit dem Token des Computers an. Umgekehrt kommen aus der Antwort des Computers nur die Header des WebSocket-Handshakes zurück (kein `Set-Cookie`).
- Die Ansicht zählt als Nutzung. Nach 30 Minuten trennt der Server, der Client verbindet neu (dabei wird die Sitzung erneut geprüft). Ein Reverse Proxy muss WebSockets durchlassen.

**Zusammenspiel mit Agenten.** Hat ein Agent einen aktiven Computer, erscheinen im Protokoll die Aufrufe der Tools `computer_screenshot`, `computer_click`, `computer_move`, `computer_drag`, `computer_type`, `computer_key`, `computer_scroll`, `computer_wait` und `computer_exec` als `ToolCall` mit `server: "computer"`. Bilddaten stehen nirgends im Protokoll. Mit `requireConfirmation` hält der Server den ersten Computer-Zugriff einer Anfrage zurück (`ToolCall.confirm: "pending"`, eine Bestätigung pro Anfrage, Shell-Befehle einzeln); in automatischen Läufen und im `POST /playground` ist das nicht möglich (`confirm: "blocked"`).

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

## Agent-Anfragen

Aufgaben und Anliegen, die sich Agenten gegenseitig schicken (Tools `agent_request_send`, `agent_request_reply`; Ablauf und Regeln in [agent-kommunikation.md](agent-kommunikation.md)). Das Dashboard zeigt sie an und kann offene abbrechen. Die Liste enthält bewusst **keinen Wortlaut**; `text` und `answer` liefert nur der Einzelabruf.

```ts
AgentRequest = {
  id, threadId /* Vorgang: ID der ersten Anfrage */, parentId: string | null /* Weiterleitung: auslösende Anfrage */,
  depth: number /* 1 = aus einem Chat, jede automatische Weiterleitung +1 */,
  mode: "auto" /* Fachagent antwortet automatisch */ | "owner" /* wird der Besitzerin bzw. dem Besitzer vorgelegt */,
  status: "open" | "working" /* auto: Lauf läuft; owner: vorgelegt, wartet auf Freigabe */ | "answered" | "declined" | "expired" | "failed",
  error: string | null, note: string | null /* z. B. „Noch kein Direktchat …“, „Zustellung fehlgeschlagen: …“ */,
  createdAt, notifiedAt: string | null /* owner: wann vorgelegt */, answeredAt: string | null,
  resultDeliveredAt: string | null /* Rückmeldung dem Gateway übergeben (App: im Verlauf gespeichert) */, expiresAt,
  fromAgentId, fromAgentName, fromAgentSlug, fromUserId, fromUserName,
  toAgentId, toAgentName, toAgentSlug, toUserId: string | null, toUserName: string | null /* nur mode "owner" */
}
AgentRequestDetail = AgentRequest & { text: string, answer: string | null }
```

| Methode & Pfad | Body | Antwort |
|---|---|---|
| `GET /agent-requests?status=<Status>&limit=100` | – | `AgentRequest[]`, neueste zuerst. `status` filtert (optional), `limit` 1–500 (Standard 100). |
| `GET /agent-requests/:id` | – | `AgentRequestDetail`. 404: unbekannt (auch nach dem Löschen eines beteiligten Agenten oder Nutzers) oder keine gültige ID. |
| `POST /agent-requests/:id/cancel` | – | `AgentRequest` mit `status: "failed"`, `error: "Von der Administration abgebrochen."`. Die anfragende Person bekommt die Rückmeldung im Chat. Eine gerade laufende automatische Bearbeitung wird nicht unterbrochen, ihr Ergebnis aber verworfen. 404: unbekannt oder keine gültige ID. 409: nicht mehr offen. |

Im Protokoll (`GET /runs`) erscheinen die Aufrufe als `ToolCall` mit `server: "agenten"` und dem Zielagenten in `detail`; gehaltene Aufrufe tragen `confirm: "pending"`, in automatischen Läufen gesperrte `confirm: "blocked"`. Der automatische Lauf eines Fachagenten beginnt mit dem Eintrag `agent_request` (`detail` = anfragender Agent).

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
- `ToolCall = { name, server /* MCP-Slug, "wissen" für search_knowledge, "erinnerungen" für reminder_*, "email" für email_send, "computer" für computer_*, "web" für web_search/web_fetch, "skills" für skill_load/skill_save, "agenten" für agent_* */, ok: boolean, ms, detail?: string /* Web-Tools: Suchanfrage bzw. aufgerufene Adresse, bei Weiterleitung „alt → neu“; Agent-Tools: Kurzname des Zielagenten; Skill-Tools: Kurzname des Skills */, confirm?: "pending" /* wartet auf Bestätigung */ | "blocked" /* niemand konnte bestätigen, nicht ausgeführt */ }`
