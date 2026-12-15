# App-API (Kanal „App“)

Schnittstelle der Mobile-App unter `/api/app/v1`. **Verbindlich ist der Vertrag im App-Repository:**
`zorma-agents-app/docs/api-contract.md` (Endpunkte, Formen, Fehlercodes). Diese Seite beschreibt nur die Server-Sicht.
Einrichtung für Betreiber: [betrieb.md](betrieb.md), Abschnitt „Mobile App“.

## Einordnung

Die App ist ein Kanal wie Telegram oder Teams, hängt aber nicht am Gateway, sondern spricht direkt mit dem Server.
Pro Person **und Agent** gibt es einen eigenen Chat (`conversations.channel = 'app'`,
`external_id = <users.id>:<agents.id>`, `type = 'direct'`) und die Kanal-Identität `('app', users.id)`. Nachrichten laufen
durch denselben Router wie alle Kanäle (`processInbound` in `packages/core/src/router.ts`), Bestätigungen durch
`decideConfirmation`.

**Agenten-Chats.** Der Router erkennt einen Agenten-Chat an der Unterhaltungs-ID (`pinnedAppAgentId`) und behandelt ihn
wie eine feste Kanalbindung, nur strenger: Es antwortet immer dieser Agent (keine Anrede „IT-Support, …“, kein `@slug`,
kein Ausweichen auf den Standard-Agenten). `/agent <name>` ändert dort nichts, sondern verweist auf die Agentenwahl der
App. Die App wählt den Chat mit dem Feld `agent` (Slug) an `GET /messages`, `POST /messages` und `POST /audio`; ohne
Angabe gilt der aktuelle Agent der Person (`users.default_agent_id` bzw. globaler Standard) – so bleiben ältere
App-Versionen mit nur einem Chat lauffähig. Die frühere gemeinsame Unterhaltung (`external_id = users.id`) wird nur
noch genutzt, wenn für die Person gar kein Agent erreichbar ist. Migration 016 hat ihren Verlauf (samt Erinnerungen,
Bestätigungen, Läufen) auf die Agenten-Chats verteilt; Zeilen ohne Agent (Befehle, Hinweise) landen beim Agenten, mit dem
davor bzw. danach geschrieben wurde.

| Datei | Inhalt |
|---|---|
| `apps/server/src/routes/app.ts` | Endpunkte, Anmeldung per Bearer-Token, CORS, Fehlerformat, Uploads, Auslieferung mit `Range` |
| `packages/core/src/app-channel.ts` | Sitzungen, Verlauf in der Form des Vertrags, Idempotenz über `clientId`, Audio-Ablage |
| `packages/core/migrations/013_app_channel.sql` | Tabelle `app_sessions`, neue Spalten an `messages` und `tool_confirmations` |
| `packages/core/migrations/014_message_reports.sql` | Tabelle `message_reports` (gemeldete Antworten) |
| `packages/core/migrations/016_app_chat_per_agent.sql` | Gemeinsamen App-Verlauf auf die Agenten-Chats verteilen |

## Daten

**`app_sessions`**: `id`, `token_hash`, `user_id`, `device_name`, `platform`, `created_at`, `last_seen_at`, `expires_at`.
Eine Zeile pro angemeldetem Gerät. Das Dashboard zeigt sie unter *Nutzer* und kann einzelne widerrufen
(`GET`/`DELETE /api/v1/users/:id/app-sessions`, siehe [dashboard-api.md](dashboard-api.md)).

**`messages`** ist der Verlauf der App. Neu sind:

| Spalte | Bedeutung |
|---|---|
| `client_id` | Idempotenz-Schlüssel der App an der Nutzernachricht |
| `reply_to` | Antwort gehört zu dieser Nutzernachricht (daraus entsteht das Ergebnis einer wiederholten Anfrage) |
| `audio` | Aufnahme zur Nutzernachricht: `{ id, kind, durationMs, transcript, mimeType, bytes, note? }` |
| `display_text` | Text für die Anzeige, wenn er vom Inhalt fürs Modell abweicht („IT-Support, …“, Notiz zu einer Aufnahme) |
| `sources` | Quellen der Antwort |

**`message_reports`**: gemeldete Antworten (`POST /messages/:id/report`, Pflicht für KI-Inhalte bei Google Play). Kopie von
Antwort (`content`) und Frage (`question`) zum Zeitpunkt der Meldung, `reason` (optional), Agent und Person. Eine Meldung je
Antwort und Person, eine zweite ersetzt den Grund. Admins sehen sie im Dashboard unter *Sprache & App* und erledigen sie
dort (`GET`/`DELETE /api/v1/message-reports`). Mit dem Konto verschwinden auch seine Meldungen.

`tool_confirmations.message_id` verknüpft eine Bestätigungsanfrage mit der Antwort, unter der die App die Buttons zeigt.

**Vollständiger Verlauf.** In den anderen Kanälen steht in `messages` nur, was durch einen Agenten lief. Für die App
speichert der Router zusätzlich Befehle (`/agents`, `/agent …`), Hinweise und Fehlertexte – mit `agent_id = null`.
Der Verlauf fürs Modell filtert auf `agent_id` und bleibt davon unberührt. Die Nutzernachricht wird sofort gespeichert
und erst mit der Antwort dem Agenten zugeordnet; scheitert der Lauf, wird sie wieder entfernt.

**Idempotenz.** Dieselbe `clientId` liefert immer das gespeicherte Ergebnis (eindeutiger Index pro Unterhaltung, Migration 015). Läuft die erste Anfrage noch,
antwortet der Server mit 409 `in_progress`. Laufende Anfragen merkt sich der Serverprozess im Speicher (auch während
der Spracherkennung, bevor etwas gespeichert ist). Eine Nachricht, die ein beendeter Prozess unbeantwortet hinterlassen
hat, wird bei der Wiederholung neu verarbeitet.

## Dateien

| Pfad | Inhalt |
|---|---|
| `<UPLOAD_DIR>/app-audio/<uuid>.<endung>` | Originalaufnahmen (Sprachnachrichten, längere Aufnahmen). Abruf nur durch die Person selbst |
| `<UPLOAD_DIR>/app-tts/<messageId>-<hash>.mp3` | Zwischenspeicher vorgelesener Antworten. Der Hash ändert sich mit Modell, Stimme und Tempo |

Der Zwischenspeicher räumt sich selbst auf (Dateien, die älter als 30 Tage sind). Aufnahmen bleiben, bis das Konto
gelöscht wird: Dann entfernt der Server alle App-Chats samt Aufnahmen und vorgelesenen Antworten.
Diktate (`POST /transcribe`) werden nirgends gespeichert.

## Sicherheit

- **Anmeldung:** E-Mail und Passwort des Nutzers (scrypt, dasselbe Passwort wie fürs Dashboard). Anmelden darf jede
  Person mit Passwort, unabhängig von der Rolle. Ins Dashboard kommen weiterhin nur Admins.
- **Token:** 32 zufällige Bytes, gespeichert nur als SHA-256-Hash. Gültig 90 Tage, verlängert sich bei Nutzung.
  Keine Cookies, deshalb ist `Access-Control-Allow-Origin: *` für `/api/app/*` unkritisch. Die Admin-API bekommt keine
  CORS-Freigabe.
- **Widerruf:** Abmelden in der App, einzelnes Gerät im Dashboard, neues Passwort (alle Geräte), Konto gelöscht,
  Schalter „Mobile App erlauben“ aus (`403 app_disabled` für alle Sitzungen).
- **Bremse gegen Passwort-Raten:** wie beim Dashboard, höchstens 10 Fehlversuche je Adresse und Benutzername in
  15 Minuten.
- **Grenzen:** JSON-Anfragen bis 256 KB, Uploads bis zur erlaubten Audiogröße (25 MB) plus Formularfelder; Länge laut
  Einstellung „Höchstlänge einer Aufnahme“.
- **Eigene Daten:** Verlauf, Aufnahmen, Vorlesen und Bestätigungen sind an die Chats der angemeldeten Person
  gebunden. Einen Agenten-Chat gibt es nur für Agenten, die die Person nutzen darf (sonst 404 `not_found`). Ein Verknüpfungs-Code (`/link`) wird in der App nicht angenommen, damit sich eine Sitzung nicht auf ein
  anderes Konto umhängen lässt.
- **Rechte:** Es gelten dieselben wie in jedem Direktchat – Wissen nur aus der Schnittmenge von Agent und Person.

## Erinnerungen

Eine fällige Erinnerung schreibt der Worker wie üblich nach `messages`. Für den Kanal `app` stellt er keinen
Zustellauftrag ein (ohne Gateway bliebe er liegen): Die App holt neue Nachrichten selbst mit `GET /messages?after=<id>`.
Ältere Aufträge aus der Warteschlange hakt das Gateway ohne Zustellung ab. Push-Benachrichtigungen gibt es nicht.

## Fehler der Sprach-Endpunkte

Ist Spracherkennung bzw. Sprachausgabe nicht eingerichtet: 409 `speech_not_configured`. Antwortet der eingetragene
Sprach-Endpunkt nicht oder mit einem Fehler: 502 `speech_failed` (Ursache im Server-Log, `[app] Spracherkennung
fehlgeschlagen`). In beiden Fällen ist nichts gespeichert. Ein Diktat ohne erkannten Text ist kein Fehler
(`{ "text": "" }`), eine Sprachnachricht ohne erkannten Text schon (422 `empty_transcript`).

## Tests

`apps/server/test/app-api.db.test.ts` spielt die Schnittstelle gegen eine echte Datenbank durch (braucht
`ZORMA_TEST_DATABASE_URL`). Spracherkennung und Sprachausgabe sind dort ersetzt (`AppDeps.speech`). Lokal lassen sie
sich mit `tools/fake-llm.ts` ausprobieren (Modelle `fake-stt` und `fake-tts`).
