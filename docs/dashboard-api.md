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
| `GET /auth/state` | – | `{ setupRequired: boolean, user: Me \| null }` |
| `POST /auth/setup` | `{ setupCode, displayName, email, password }` (Passwort ≥ 10 Zeichen) | `Me` + Cookie. Nur solange `setupRequired`. |
| `POST /auth/login` | `{ email, password }` | `Me` + Cookie, sonst 401 |
| `POST /auth/logout` | – | 204 |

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
  index: { model: string; dimensions: number; textSearch: string } | null   // aktuell aufgebauter Suchindex, nur lesen
}
```

| Methode & Pfad | Body | Antwort |
|---|---|---|
| `POST /settings/llm/test` | `{ baseUrl, apiKey, chatModel?, embeddingModel? }` (apiKey darf Maske sein) | `{ models: string[], modelsError?: string, chat?: { ok, ms, error? }, embedding?: { ok, dimensions?, error? } }` |
| `PUT /settings/llm` | wie `settings.llm` | `{ settings: Settings, reindex: boolean }` – prüft das Embedding-Modell, erkennt die Dimension selbst; `reindex: true` = alle Dokumente werden neu indexiert. 400 mit Fehlertext, wenn der Endpunkt nicht erreichbar ist. |
| `PUT /settings/knowledge` | wie `settings.knowledge` | `{ settings, reindex }` (Sprachwechsel baut die Volltextsuche neu auf) |
| `PUT /settings/chat` | wie `settings.chat` | `{ settings }` |

## Kanäle

`GET /channels` →
```ts
{
  telegram: { enabled: boolean; botToken: string /*maskiert*/; status: ChannelStatus },
  discord:  { enabled: boolean; botToken: string; status: ChannelStatus },
  teams:    { enabled: boolean; clientId: string; clientSecret: string; tenantId: string; socketMode: boolean;
              publicUrl: string /* z. B. https://bot.firma.de – für Anzeige des Messaging-Endpunkts */; status: ChannelStatus }
}
```
- `PUT /channels/:channel` (telegram|discord|teams) – Body wie oben ohne `status` → aktualisierte `/channels`-Antwort. Der Gateway-Dienst verbindet sich innerhalb weniger Sekunden neu; Status über `GET /channels` pollen.
- `GET /channels/teams/app-package` → ZIP-Download (`manifest.json`, Icons), fertig ausgefüllt mit clientId.

## Unterhaltungen & Kanalbindungen

- `GET /conversations` → `{ id, channel, externalId, type: "direct"|"group", title: string|null, lastMessageAt: string|null, binding: { agentId, agentName, allowedSpaceIds: string[] } | null }[]` – nur Gruppen-Unterhaltungen (alle, die der Bot je gesehen hat), neueste zuerst.
- `PUT /bindings` `{ channel, conversationId /*externalId*/, agentSlug, allowedSpaceIds: string[] }` → 204
- `DELETE /bindings/:channel/:conversationId` → 204

## Nutzer & Gruppen

- `GET /users` → `{ id, displayName, email, role: "admin"|"user", hasPassword: boolean, defaultAgentId, identities: {channel, externalId}[], groups: {id, name}[], createdAt }[]`
- `POST /users` `{ displayName, email?, role? }` → User
- `PATCH /users/:id` `{ displayName?, email?, role?, password? /* setzt Dashboard-Passwort */ }` → User
- `DELETE /users/:id` → 204 (eigener Account: 400)
- `POST /users/:id/link-codes` → `{ code, expiresAt }` (8 Zeichen, 7 Tage gültig; der Nutzer schickt ihn dem Bot)
- `DELETE /users/:id/identities/:channel` → 204 (Verknüpfung lösen)
- `GET /groups` → `{ id, slug, name, members: number }[]`
- `POST /groups` `{ slug, name }`, `PATCH /groups/:id` `{ name }`, `DELETE /groups/:id`
- `GET /groups/:id/members` → `{ id, displayName, email }[]`
- `POST /groups/:id/members` `{ userId }`, `DELETE /groups/:id/members/:userId`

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

- `GET /agents` → Agent[] mit `{ id, slug, name, description, visibility: "global"|"group"|"personal", ownerUserId, ownerGroupId, model, instructions, retrievalMode: "always"|"tool"|"off", topK, temperature, enabled, addressForm: "du"|"sie", persona, remindersEnabled: boolean, spaceIds: string[], mcpServerIds: string[] }`
- `POST /agents` (alle Felder, `slug` Pflicht: `^[a-z0-9][a-z0-9-]*$`), `PATCH /agents/:id` (alles außer slug), `DELETE /agents/:id`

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
| `POST /mcp-servers` | `{ slug, name, description?, url, transport?, headers?, enabled?, enabledTools? }` | `McpServer` (201); ruft direkt die Tool-Liste ab, Verbindungsfehler stehen in `lastError` |
| `PATCH /mcp-servers/:id` | wie POST ohne `slug` | `McpServer`; bei geänderter URL, Protokoll oder Headern wird die Tool-Liste neu abgerufen |
| `POST /mcp-servers/:id/refresh` | – | `McpServer` mit aktualisierter Tool-Liste |
| `DELETE /mcp-servers/:id` | – | 204 (Zuordnungen zu Agenten entfallen) |

Im Modell heißen die Tools `<slug>__<toolname>`.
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

## Test & Protokoll

- `POST /search` `{ userId, agentSlug, query, limit? }` → `{ spaceIds, hits: { title, uri, space, heading, content, score }[] }`
- `POST /playground` `{ userId, agentSlug, text }` → `{ text, messages: string[], sources, tools: ToolCall[] }` – Agent im Dashboard ausprobieren (wie Direktnachricht des Nutzers, wird nicht im Verlauf gespeichert)
- `GET /runs?limit=50` → `Run = { id, createdAt, agentSlug, userName, model, promptTokens, completionTokens, durationMs, toolCalls, tools: ToolCall[], sources, error }[]`
- `ToolCall = { name, server /* MCP-Slug, "wissen" für search_knowledge, "erinnerungen" für reminder_* */, ok: boolean, ms }`
