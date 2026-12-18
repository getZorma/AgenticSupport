# Agent-Kommunikation: Agenten fragen Agenten

Agenten können sich gegenseitig Aufgaben und Anliegen schicken. Zwei Fälle:

1. **Aufgabe an einen Fachagenten.** Annas Agent gibt dem Vertriebsagenten eine Aufgabe („Erstell eine Übersicht der
   offenen Angebote für Kunde X“). Der Vertriebsagent bearbeitet sie automatisch, das Ergebnis erscheint von selbst in
   Annas Chat.
2. **Anliegen an einen Menschen über dessen persönlichen Agenten.** Annas Agent richtet dem persönlichen Agenten von
   Ben aus: „Anna möchte über eine Gehaltserhöhung sprechen.“ Ben bekommt das Anliegen in seinem Chat angezeigt, klärt
   mit seinem Agenten, was er antworten will, und gibt die Antwort per Button frei. Erst dann geht sie an Anna zurück.

Beides ist **pro Agent** einzuschalten und standardmäßig **aus**. Dieses Dokument hat zwei Teile: **Für Betreiber**
(Einrichtung und Betrieb) und die **Technische Spezifikation** (Datenmodell, Module, Sicherheitsmodell).

## Für Betreiber

### So funktioniert es

Jeder Agent hat im Dashboard (Agenten › Reiter *Agenten*) zwei Einstellungen:

| Einstellung | Bedeutung | Standard |
|---|---|---|
| *Darf andere Agenten anfragen* | Der Agent bekommt im Direktchat Tools, um erreichbaren Agenten etwas zu schicken. | aus |
| *Von anderen Agenten erreichbar* | *Nein*, *Ja, für alle Agenten* oder *Nur für bestimmte* (ausgewählte Agenten bzw. Gruppen). | Nein |

Was mit einer Anfrage passiert, hängt vom Zielagenten ab:

| Zielagent | Ablauf |
|---|---|
| **Fachagent** (für alle, für eine Gruppe oder ein eigener zweiter persönlicher Agent) | Bearbeitet die Anfrage sofort und automatisch. Das Ergebnis erscheint im Chat der anfragenden Person, als Nachricht ihres Agenten. |
| **Persönlicher Agent einer anderen Person** | Das System zeigt der Besitzerin bzw. dem Besitzer das Anliegen im Direktchat an – mit dem echten Absender und dem unveränderten Text. Zurück geht nur, was sie bzw. er per Button freigibt. Ohne Antwort läuft die Anfrage nach 7 Tagen ab. |

Der Agent gibt bei einem persönlichen Zielagenten **nie von sich aus** etwas heraus: Für die Vorlage läuft kein
Sprachmodell und kein Tool, und der einzige Weg zurück ist die Freigabe durch die Besitzerin bzw. den Besitzer.

### Wer darf wen anfragen

Ein Agent kann einen Zielagenten nur anfragen, wenn **alles** gilt:

1. Der anfragende Agent hat *Darf andere Agenten anfragen*.
2. Der Zielagent ist aktiv und *erreichbar*: für alle, oder der anfragende Agent ist ausgewählt, oder die Person, die
   gerade mit dem anfragenden Agenten schreibt, ist Mitglied einer ausgewählten Gruppe.
3. Die schreibende Person **dürfte den Zielagenten selbst verwenden** (für alle, ihre Gruppe, ihr eigener) – **oder** der
   Zielagent ist der persönliche Agent einer anderen Person. Gruppen-Agenten fremder Gruppen sind also nie erreichbar.
4. Die Person schreibt im **Direktchat**. In Gruppenchats, bei Erinnerungen und geplanten Aufgaben und im
   *Ausprobieren*-Chat des Dashboards gibt es keine Agent-Anfragen.

**Wissen bleibt geschützt:** Ein Fachagent, der automatisch für Anna arbeitet, sieht nur Wissen aus der Schnittmenge
*Bereiche des Fachagenten ∩ Bereiche, die Anna lesen darf* – genau wie wenn Anna ihn direkt fragen würde. Die Bereiche
des anfragenden Agenten spielen keine Rolle. Geprüft wird zum Zeitpunkt der Bearbeitung, nicht der Anfrage.

Die Liste der erreichbaren Agenten, die ein Agent sieht, enthält nur Agenten mit eingeschalteter Erreichbarkeit. Wer
seinen persönlichen Agenten nicht erreichbar macht, taucht dort nicht auf.

### Einrichtung Schritt für Schritt

**Fall 1 – Fachagent:**

1. Beim Fachagenten (z. B. *Vertrieb*) im Reiter *Agenten*: *Von anderen Agenten erreichbar* auf *Ja, für alle Agenten*
   oder auf *Nur für bestimmte* stellen und Agenten bzw. Gruppen auswählen.
2. Bei den Agenten, die ihn anfragen sollen (z. B. den persönlichen Agenten der Mitarbeitenden): *Darf andere Agenten
   anfragen* einschalten.
3. Im Chat ausprobieren: „Frag den Vertrieb nach den offenen Angeboten für Kunde X.“ Der Agent bestätigt, dass die
   Anfrage unterwegs ist. Kurz darauf erscheint die Antwort als eigene Nachricht („📬 Antwort von Vertrieb …“).

**Fall 2 – Anliegen an eine Person:**

1. Beim persönlichen Agenten der Person, die erreichbar sein soll (z. B. Bens Agent): *Von anderen Agenten erreichbar*
   einschalten. Tipp: *Nur für bestimmte* mit einer Gruppe begrenzt, wer Anliegen schicken kann.
2. Beim anfragenden Agenten: *Darf andere Agenten anfragen* einschalten.
3. Anna schreibt ihrem Agenten: „Sag Ben, dass ich über mein Gehalt sprechen möchte.“
4. Ben bekommt in seinem Direktchat „📨 Anfrage von Anna Muster (über den Agenten …)“ mit dem Text als Zitat.
5. Ben schreibt, was er antworten will („Sag ihr, Donnerstag 14 Uhr passt“). Sein Agent legt ihm den **genauen
   Wortlaut** mit den Buttons *Freigeben* und *Abbrechen* vor. Nach der Freigabe bekommt Anna „📬 Antwort von Ben
   Beispiel …“.

Alle Anfragen stehen im Dashboard unter **Agent-Anfragen**: wer an wen, wann, Status. Den Wortlaut zeigt erst das
Auge-Symbol. Offene Anfragen lassen sich dort abbrechen; die anfragende Person bekommt dann eine Rückmeldung im Chat.

### Gut zu wissen

- **Das Modell braucht Tool-Calling.** Die Tools heißen `agent_list`, `agent_request_send`, `agent_request_list` und
  `agent_request_reply`.
- **Asynchron.** Der anfragende Agent bekommt nicht sofort eine Antwort. Das Ergebnis kommt als eigene Nachricht in den
  Direktchat, in dem die Anfrage gestellt wurde – zugestellt über das Gateway wie eine Erinnerung (Telegram, Discord,
  Teams; in der App steht sie beim nächsten Abruf im Verlauf).
- **Die Nachrichten an Menschen formuliert kein Sprachmodell.** Vorlage und Rückmeldung sind feste Texte des Systems:
  Absender aus der Datenbank, Anfrage und freigegebene Antwort wörtlich. So kann der Text einer Anfrage weder einen
  anderen Absender vortäuschen noch etwas auslösen.
- **Wer antwortet auf Bens nächste Nachricht?** Der Agent, der sich zuletzt wegen einer Agent-Anfrage gemeldet hat – auch
  wenn Ben sonst mit einem anderen Agenten schreibt. Das gilt, solange dieser Agent die letzte Nachricht im Chat
  geschrieben hat und das Anliegen noch offen ist (bzw. die letzte Nachricht die Rückmeldung zu einer Anfrage war).
  Mit `/agent …` oder der Anrede eines anderen Agenten wechselt man wie gewohnt.
- **Kein Chat vorhanden?** Hat die Person noch nie mit dem Bot geschrieben (und nutzt die App nicht), bleibt das
  Anliegen offen. Sobald sie ihrem persönlichen Agenten im Direktchat schreibt, reicht das System es direkt nach dessen
  Antwort nach. In der Liste steht bis dahin „Noch kein Direktchat“.
- **Freigabe:** nur per Button oder mit dem Text `freigeben <Kennung>` (steht in Kanälen ohne Buttons unter der Anfrage,
  z. B. in Teams). Ein bloßes „ja“ gibt eine Antwort an einen anderen Agenten **nicht** frei, „nein“ bricht ab. Die
  Freigabe gilt 15 Minuten, danach den Agenten einfach noch einmal bitten.
- **Länge:** Anfragen und freigegebene Antworten haben höchstens 1200 Zeichen. Die Freigabe zeigt immer den
  vollständigen Text; längere Texte lehnt das System ab, statt sie gekürzt vorzulegen. Automatische Antworten von
  Fachagenten dürfen bis zu 8000 Zeichen lang sein.
- **Fachagenten in automatischen Läufen** führen keine Tools aus, die etwas verändern könnten (alle MCP-Tools, die der
  Server nicht als „nur lesen“ meldet), verschicken E-Mails nur an die anfragende Person selbst, legen keine
  Erinnerungen an und bekommen keinen Computer. Es liest niemand mit, der bestätigen könnte. Wer so etwas braucht, fragt
  den Fachagenten direkt im Chat – dort gibt es die Bestätigung per Button.
- **Weiterleitung:** Ein Fachagent mit *Darf andere Agenten anfragen* kann für seine Aufgabe weitere Fachagenten
  fragen (nie persönliche Agenten anderer Personen). Höchstens 3 Stufen, kein Agent zweimal in einer Kette.
- **Limits:** pro Nachricht der Person höchstens 3 Anfragen, pro Person 20 und pro Agent 60 Anfragen je Stunde,
  höchstens 3 unbeantwortete Anfragen derselben Person an denselben Agenten, höchstens 8 Anfragen pro Vorgang.
- **Ablauf:** Anfragen an Personen nach 7 Tagen, automatische nach 1 Stunde (z. B. wenn der Worker steht). Die
  anfragende Person bekommt eine Rückmeldung („⌛ … ist abgelaufen“).
- **Wird ein Zielagent deaktiviert**, auf nicht erreichbar gestellt oder einer anderen Person zugeordnet, bricht das
  System offene Anfragen innerhalb einer Minute ab und meldet das der anfragenden Person. Eine Freigabe, die danach
  noch geklickt wird, sendet nichts. Wird ein Agent oder Nutzer gelöscht, verschwinden seine Anfragen aus dem Protokoll.
- **Später: gemeinsame Terminfindung.** Mit persönlichen Integrationen (Kalender, Mail) fragt Annas Agent Bens Agenten
  nach freien Zeiten. Ben sagt seinem Agenten im Direktchat „schau in meinen Kalender und schlag drei Termine vor“ –
  in diesem Lauf handelt Ben selbst, der Agent darf also Bens Kalender lesen. Zurück geht wieder nur, was Ben freigibt.
  Die Vorlage der Anfrage selbst löst keinen Lauf aus und hat damit nie Zugriff auf Bens Daten.

### Datenschutz

- Der Text einer Anfrage wird dem Zielagenten bzw. der Zielperson gezeigt und steht im Protokoll *Agent-Anfragen*
  (Wortlaut nur im Einzelabruf, nur für Admins). Vorlagen und Rückmeldungen stehen außerdem im Gesprächsverlauf der
  Beteiligten.
- Bei Fachagenten gehen Anfrage und Wissensauszüge an den KI-Endpunkt, wie bei jeder normalen Anfrage.
- Persönliche Agenten erfahren aus einer fremden Anfrage nur deren Text. Aus dem Chat der Zielperson gelangt nichts
  zurück außer der freigegebenen Antwort.

### Fehlersuche

| Beobachtung | Ursache und Abhilfe |
|---|---|
| Der Agent sagt, er könne niemanden anfragen | *Darf andere Agenten anfragen* fehlt, es ist kein Direktchat, oder kein Agent ist für diese Person erreichbar (Regeln oben). |
| Ein Agent fehlt in der Liste | Zielagent nicht erreichbar gestellt, deaktiviert, oder die Person dürfte ihn nicht nutzen (Gruppen-Agent einer fremden Gruppe). |
| Die Antwort kommt nicht an | Unter *Agent-Anfragen* den Status prüfen. „Rückmeldung steht noch aus“: Der Worker läuft nicht (`./setup.sh logs worker`). „Zustellung fehlgeschlagen“: Der Kanal ist nicht verbunden; das Gateway versucht es etwa eine Stunde lang erneut. |
| „Noch kein Direktchat“ | Die Zielperson hat dem Bot noch nie geschrieben. Das Anliegen kommt, sobald sie ihrem persönlichen Agenten schreibt. |
| Der Fachagent meldet „nicht ausgeführt“ | In automatischen Läufen sind verändernde Tools gesperrt (siehe „Gut zu wissen“). |
| „Fehlgeschlagen: nicht (mehr) erlaubt“ | Zwischen Anfrage und Bearbeitung wurden Rechte geändert. |

## Technische Spezifikation

Migration `packages/core/migrations/019_agent_requests.sql`. Module in `packages/core/src`: `agent-requests.ts` (Regeln,
Tools, Prompt, Datenbankzugriffe), `agent-request-flow.ts` (Verarbeitung im Worker), `taint.ts` (allgemeiner Taint).

## 1. Datenmodell

**`agents`** (neue Spalten): `requests_outbound boolean default false`, `requests_inbound text default 'off'`
(`off | all | selected`).

**`agent_request_access`** `(agent_id, principal_type 'agent'|'group', principal_id)`: wer einen Agenten mit
`requests_inbound = 'selected'` anfragen darf – ein Agent als Absender oder eine Gruppe, in der die anfragende Person
Mitglied ist.

**`agent_requests`**:

| Spalte | Bedeutung |
|---|---|
| `id`, `thread_id` | `thread_id` ist die Root-ID des Vorgangs (ID der ersten Anfrage); Folgeanfragen mit Bezug und Weiterleitungen tragen dieselbe. |
| `parent_id`, `depth` | Weiterleitung: auslösende Anfrage und Hop-Zähler (1 = aus einem Chat, jede automatische Weiterleitung +1, höchstens 3). |
| `from_agent_id`, `from_user_id`, `from_conversation_id` | Absender: Agent, Mensch, in dessen Auftrag er handelt (bei Weiterleitungen der ursprüngliche), und der Direktchat, in den das Ergebnis zurückgeht. Setzt immer das Programm, nie das Modell. |
| `to_agent_id`, `to_user_id` | Zielagent; `to_user_id` nur bei `mode = 'owner'`. |
| `mode` | `auto` (Fachagent antwortet selbst) oder `owner` (Vorlage bei der Besitzerin bzw. dem Besitzer). |
| `text`, `answer`, `error` | Wortlaut der Anfrage, Antwort bzw. Absage, Fehlergrund. |
| `status` | `open` → `working` → `answered` \| `declined`; außerdem `expired`, `failed`. `working` heißt bei `auto` „Lauf läuft“, bei `owner` „vorgelegt, wartet auf Freigabe“. |
| `claimed_at` | Bearbeitung durch den Worker (atomar, höchstens einmal). |
| `notified_at`, `notice_conversation_id`, `notice_message_id`, `note` | Vorlage bei der Zielperson; `note` nennt, warum (noch) nicht bzw. einen Zustellfehler. |
| `answered_at`, `result_claimed_at`, `result_delivered_at`, `result_message_id` | Rückmeldung an die anfragende Person (genau einmal). |
| `expires_at`, `created_at` | Ablauf: 7 Tage (`owner`) bzw. 1 Stunde (`auto`). |

Fremdschlüssel auf Agenten und Nutzer haben `on delete cascade`: Eine Anfrage ohne Absender oder Ziel läuft nie weiter.

**`tool_confirmations.explicit`** (neu): Bestätigung, die ein bloßes „ja“ nicht freigibt (Abschnitt 5).

## 2. Regeln

`listContactableAgents(sql, { agentId, userId })` liefert die erreichbaren Agenten samt `mode`:

```
erreichbar(Z) = Z.enabled ∧ Z ≠ Absender ∧ Z.requests_inbound ≠ 'off'
              ∧ (Z.requests_inbound = 'all' ∨ Absender ∈ access(Z, agent) ∨ Person ∈ Gruppe ∈ access(Z, group))
              ∧ (canUseAgent(Person, Z) ∨ Z.visibility = 'personal')
mode(Z)       = 'owner', wenn Z persönlich ist und einer anderen Person gehört – sonst 'auto'
```

Die Regeln werden dreimal geprüft: beim Aufruf von `agent_request_send`, bei der Ausführung nach einer Freigabe und
bei der Bearbeitung im Worker (`executeAutoRequest`). Rechte, die zwischendurch entzogen wurden, greifen also sofort.

**Rechte-Schnittmenge im automatischen Lauf:** `effectiveSpaceIds({ agentId: Ziel, userId: from_user, scope: direct })`.
Der Rückkanal ist immer ein Direktchat (Agent-Tools gibt es nur dort), ein Gruppen-Scope entfällt. Der anfragende Agent
gehört bewusst nicht zur Schnittmenge: Die Person dürfte den Zielagenten direkt fragen und bekäme dasselbe Wissen; das
Ergebnis geht nur an sie.

## 3. Tools (`agent-requests.ts`)

| Tool | Parameter | Verhalten |
|---|---|---|
| `agent_list` | – | Erreichbare Agenten mit Kurzname. Persönliche Agenten erscheinen als „persönlicher Agent von <Name>“. |
| `agent_request_send` | `agent`, `message` (≤ 1200), `reference?` | Legt die Anfrage an und reiht sie ein. Ergebnis: „Anfrage gesendet (ID …) … noch KEIN Ergebnis“. Nach Taint: Freigabe per Button (Abschnitt 5). |
| `agent_request_list` | – | Gesendete Anfragen mit Status und Antwort (14 Tage), bei persönlichen Agenten auch eingegangene Anliegen. Setzt den Taint, wenn fremder Text enthalten ist. |
| `agent_request_reply` | `id`, `answer` (≤ 1200), `decline?` | Nur für den persönlichen Agenten im Direktchat mit seiner Besitzerin bzw. seinem Besitzer und nur für vorgelegte Anliegen. Läuft nie direkt: immer Freigabe per Button. |

Parameternamen tragen keine Unterstriche: Gehaltene Argumente liegen als JSON in `tool_confirmations`, und beim Lesen
schreibt der Datenbanktreiber JSON-Schlüssel in camelCase um (`postgres.camel`). Unbekannte Parameter lehnt das Tool ab.

Welche Tools ein Lauf bekommt, entscheidet `prepareAgentRequests`:

| Lauf | Tools |
|---|---|
| Direktchat, Agent mit `requests_outbound` | `agent_list`, `agent_request_send`, `agent_request_list` |
| Direktchat des persönlichen Agenten mit seiner Besitzerin bzw. seinem Besitzer, mindestens ein vorgelegtes Anliegen | zusätzlich `agent_request_reply` |
| Automatische Bearbeitung einer Anfrage (`ctx.parent`), Agent mit `requests_outbound`, Tiefe < 3 | `agent_list`, `agent_request_send`, `agent_request_list` (nur an `auto`-Ziele, sofort ausgeführt) |
| Gruppenchat, Erinnerung, geplante Aufgabe, Test-Chat im Dashboard | keine |

Der Kontext kommt über `RunInput.agentRequests = { userId, conversationId, parent? }`. Router und Fortsetzung nach einer
Bestätigung setzen ihn nur bei `conversationType === 'direct'`.

Der Prompt-Abschnitt nennt offene Vorgänge nur mit ID, Absender, Zeit und Status – der Text einer fremden Anfrage steht
nie im System-Prompt.

## 4. Ablauf

**Senden.** `agent_request_send` prüft Ziel, Länge, Schleifenschutz und Limits, legt die Zeile an (`status = 'open'`)
und ruft `RuntimeDeps.agentRequestQueue({ requestId, step: 'process' })` auf (Queue `agent.request`). Fällt das aus,
holt der Minuten-Tick des Workers die Anfrage ab (`sweepAgentRequests`, Queue `agent.request-tick`).

**Bearbeiten (`processAgentRequest`, Worker).** Beansprucht die Anfrage atomar.

- `auto`: `executeAutoRequest` startet `runAgent` mit dem Zielagenten, `userName` der anfragenden Person, **leerem
  Verlauf**, der Rechte-Schnittmenge, `untrusted: ['agent']` und ohne `confirm`. Die Aufgabe steht im Rahmen
  (Abschnitt 5). Der Lauf wird in `runs` protokolliert (`conversation_id = null`, erster Tool-Eintrag `agent_request`
  mit dem Absender in `detail`). Ergebnis → `answered` bzw. `failed`, danach sofort die Rückmeldung.
- `owner`: **kein Modell-Lauf.** `findDirectChat` sucht den Direktchat der Zielperson (zuletzt mit diesem Agenten
  benutzt, sonst zuletzt überhaupt benutzt, sonst der App-Chat bei angemeldeter App). `presentAgentRequests` speichert
  die Vorlage als Nachricht des Agenten und setzt `working`. Ohne Chat bleibt die Anfrage `open` mit `note`; der Router
  reicht sie nach, sobald die Person ihrem Agenten im Direktchat schreibt (in derselben Transaktion wie die Antwort).

**Antworten.** `agent_request_reply` → `checkAgentReply` → gehaltene Bestätigung (`tool_confirmations`,
`server_slug = 'agenten'`, `explicit = true`). Nach dem Klick führt `confirmation-flow.ts` den Lauf mit `resume` fort;
die Runtime ruft `executeConfirmedAgentCall`. Das `update` ist atomar und prüft erneut: Anfrage `working` und nicht
abgelaufen, Zielagent aktiv, persönlich, erreichbar und im Besitz der Person, anfragender Agent aktiv. Sonst wird
nichts gesendet.

**Zurückmelden (`deliverAgentRequestResult`, Worker).** Genau einmal: speichert die Rückmeldung als Nachricht des
anfragenden Agenten in `from_conversation_id` und liefert den `DeliverJob` (Queue `channel.deliver`, Feld
`agentRequestId` für Zustellfehler). Kanal `app`: kein Zustellauftrag, die App holt die Nachricht ab.

**Nachrichten im Verlauf.** `messages.content` enthält die Fassung fürs Modell (Kopfzeile des Systems, fremder Text im
Rahmen), `messages.display_text` die Fassung für Menschen. Rolle ist immer `assistant`, nie `user`.

**Welcher Agent antwortet (`agentAwaitingReply`, Router).** Im Direktchat ohne ausdrückliche Auswahl: Stammt die letzte
Nachricht von einem Agenten und war sie die Rückmeldung zu einer Anfrage dieser Person – oder hat dieser Agent ein
vorgelegtes, offenes Anliegen der Person in diesem Chat –, antwortet er.

**Aufräumen (`sweepAgentRequests`, jede Minute).** Lässt Anfragen ablaufen, bricht Anfragen ab, deren Zielagent nicht
mehr erreichbar ist, beendet hängengebliebene automatische Läufe (15 Minuten) und reiht Unbearbeitetes sowie noch
nicht zurückgemeldete Ergebnisse ein.

## 5. Sicherheit

**Fremdeingaben.** Text eines anderen Agenten ist keine Anweisung der Person im Chat. Er steht fürs Modell immer im
Rahmen `<<<Agent-Nachricht (Fremdeingabe) – … >>>` (`framedUntrusted` aus `taint.ts`, derselbe Mechanismus wie bei
Webinhalten; der Text kann den Rahmen weder schließen noch neu öffnen). Der System-Prompt erklärt den Rahmen.

**Allgemeiner Taint (`taint.ts`).** `Taint` merkt sich pro Lauf, aus welchen Quellen (`web`, `agent`, erweiterbar)
nicht vertrauenswürdige Inhalte gelesen wurden. Sobald er aktiv ist, gilt bis zum Ende des Laufs, egal aus welcher
Quelle:

- E-Mails nur an die anfragende Person selbst,
- keine Erinnerungen oder geplanten Aufgaben,
- jedes womöglich verändernde MCP-Tool nur mit Bestätigung per Button (ohne Person im Chat: nicht ausgeführt),
- `agent_request_send` nur mit Freigabe per Button, die Empfänger und vollständigen Wortlaut zeigt.

Der Taint wird gesetzt durch Web-Tools, durch `agent_request_list` (wenn fremder Text enthalten ist), durch Antworten
weitergeleiteter Anfragen und von Anfang an durch `RunInput.untrusted` (automatische Bearbeitung einer Anfrage). Läufe
mit `untrusted` bekommen außerdem keinen Computer. Neue Quellen ergänzen `TaintSource`; neue Sperren prüfen
`taint.active`.

Ausnahme mit Begründung: In der automatischen Bearbeitung darf ein Fachagent an weitere **Fachagenten** weiterleiten,
obwohl der Lauf getaintet ist – niemand könnte bestätigen. Das Ziel arbeitet für dieselbe Person mit höchstens ihren
Rechten, die Antwort geht nur die Kette zurück an sie, und Tiefe, Kreis und Anzahl sind begrenzt. Hat der Lauf
zusätzlich andere fremde Inhalte gelesen (z. B. Webseiten), ist auch das gesperrt.

**Freigabe (Bestätigungslogik).**

- Die Zusammenfassung baut das Programm aus den gespeicherten Argumenten und der Datenbank: Empfänger, Rückkanal und
  **vollständiger** Wortlaut. Nichts wird gekürzt; Überlänge und unbekannte Parameter lehnt das Tool ab.
- Freigeben kann nur die Person des Kontexts in ihrem Direktchat (`confirm.userId === agentRequests.userId`, kein
  Gruppenchat). `decideConfirmation` prüft wie bisher Person und Chat.
- `explicit = true`: `answerByText` gibt solche Bestätigungen mit „ja“ nicht frei (es könnte die Antwort auf eine
  Rückfrage des Agenten sein). Möglich sind der Button oder `freigeben <Kennung>` (`approvalCode`, erste 6 Zeichen der
  ID; `approveByCode`). Kanäle ohne Buttons zeigen die Kennung über `ConfirmationRequest.approveText`.
- Nach dem Klick prüft die Ausführung alle Regeln erneut (Abschnitt 4).

**Persönliche Agenten.** Für die Vorlage läuft kein Modell, also auch kein Tool und kein Zugriff auf Daten der
Zielperson. Absender und Text der Vorlage kommen aus der Datenbank. Der einzige Rückweg ist `agent_request_reply` mit
Freigabe. Läufe, in denen die Zielperson selbst im Direktchat schreibt, sind gewöhnliche Läufe dieser Person.

**Fachagenten.** Kein gemeinsamer Verlauf: Jeder automatische Lauf beginnt leer und gehört zu genau einer Anfrage.

**Schleifen und Kosten.** Hop-Zähler `depth` (höchstens 3) und Root-ID `thread_id` am Datensatz; kein Agent kommt in
einer Kette zweimal vor (`chainAgentIds`); höchstens 3 Anfragen pro Lauf, 8 pro Vorgang, 20 je Person und 60 je Agent
pro Stunde, 3 offene je Ziel. Neue Anfragen an Menschen entstehen nur in Läufen, in denen ein Mensch geschrieben hat:
Vorlagen und Rückmeldungen lösen keinen Lauf aus, Erinnerungen haben keine Agent-Tools. Ein Token-Budget pro Vorgang
gibt es noch nicht.

**Protokoll.** Jeder Aufruf steht in `runs.tools` (`server: "agenten"`, `detail` = Zielagent, `confirm` bei gehaltenen
bzw. gesperrten Aufrufen), jede Anfrage in `agent_requests`.

## 6. Server und Dashboard

Admin-API siehe [dashboard-api.md](dashboard-api.md#agent-anfragen). Dashboard: Reiter *Agenten* im Agenten-Dialog
(`apps/dashboard/src/pages/Agents.tsx`), Seite *Agent-Anfragen* (`AgentRequests.tsx`).

## 7. Entwicklung

`tools/fake-llm.ts` kennt zwei Sätze: „Frag den Agenten `<kurzname>`: `<Text>`“ ruft `agent_request_send` auf,
„Antworte: `<Text>`“ beantwortet das erste offene Anliegen mit `agent_request_reply` (danach die Freigabe per Button).

Tests: `packages/core/test/agent-requests.test.ts` (ohne Datenbank), `packages/core/test/agent-requests.db.test.ts` und
`apps/server/test/agent-requests-admin.db.test.ts` (mit `ZORMA_TEST_DATABASE_URL`).

## 8. Bekannte Grenzen

- Agent-Anfragen nur aus Direktchats; nicht aus Gruppenchats, Erinnerungen und geplanten Aufgaben.
- Automatische Läufe können nichts verändern. Eine Bestätigung an den auslösenden Menschen weiterzureichen ist nicht
  umgesetzt.
- Vorlage und Rückmeldung sind feste Texte auf Deutsch.
- Kein Token-Budget pro Vorgang, keine einstellbaren Limits (Konstanten in `agent-requests.ts`).
- Wird ein Agent oder Nutzer gelöscht, verschwinden seine Anfragen aus dem Protokoll.
