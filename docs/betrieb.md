# Betriebshandbuch: Installation einer Kundeninstanz

## 1. Voraussetzungen

- Linux-Server (amd64), z. B. Ubuntu, Debian, RHEL/Rocky/Alma oder Fedora. Empfohlen: 2 vCPU, 4 GB RAM plus Speicher für Dokumente. Mit Computer-Use (siehe „Computer für Agenten“) kommen pro **laufendem** Computer 2 GB RAM und 2 CPU-Kerne dazu (einstellbar), außerdem rund 1,5 GB Plattenplatz für das Desktop-Image (Download rund 400 MB).
- `curl` und Root-Rechte (als root oder per sudo).
- **Docker muss nicht vorinstalliert sein.** Fehlt Docker oder das Compose-Plugin, installiert `setup.sh` beides über das offizielle Skript von get.docker.com und startet den Dienst. Ohne Internet muss Docker vorher manuell installiert werden.
- Ein OpenAI-kompatibler KI-Endpunkt des Kunden mit einem **Chat-Modell** und einem **Embedding-Modell** (z. B. vLLM, Ollama, LiteLLM, Azure OpenAI).
- Für Teams zusätzlich: ein öffentlich erreichbarer HTTPS-Endpunkt (Reverse Proxy).
- Für den Internet-Zugriff der Agenten (optional): **ausgehender HTTPS-Zugang** von Server und Worker ins Internet, siehe „Internet-Zugriff für Agenten“.
- Für die Mobile App: das Dashboard unter einer HTTPS-Adresse, die die Handys erreichen (Internet oder VPN), siehe „Mobile App“. Für Sprachfunktionen ein Endpunkt mit Spracherkennung und/oder Sprachausgabe (siehe „Sprache“).

## 2. Installation

Beim Kunden wird **nur eine Datei** gebraucht: `setup.sh` aus dem aktuellen Release. Sie enthält die `docker-compose.yml`, erzeugt die `.env` mit zufälligen Schlüsseln, legt `./data` an, lädt die Images und startet den Stack.

```bash
mkdir -p /opt/zorma && cd /opt/zorma
curl -fsSLO https://github.com/getZorma/AgenticSupport/releases/latest/download/setup.sh
bash setup.sh                     # optional: --port 127.0.0.1:8080 (hinter Reverse Proxy)
bash setup.sh --mail-hostname mail.firma.de   # optional: Hostname des Mail-Dienstes (siehe „E-Mail-Versand der Agenten“)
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
| `.env` | Startwerte: Image-Versionen, DB-Passwort, `SECRET_KEY`, Ports, Mail-Hostname und optional Mail-Relay |
| `data/` | Datenbank, Uploads und Mail-Warteschlange (Bind Mounts) |
| `backups/` | Backups |

**Server ohne Internet:** Zum Release gehört `zorma-images-<version>.tar.gz`. Beide Dateien auf den Server kopieren und `bash setup.sh --images zorma-images-<version>.tar.gz` ausführen. Es enthält auch die Images des Mail-Dienstes und des Updaters. Für ein Update genauso mit den Dateien der neuen Version. Für Computer-Use gehört zum Release ein zweites Paket, `zorma-computer-images-<version>.tar.gz` (Manager- und Desktop-Image): `bash setup.sh --computers --images zorma-images-<version>.tar.gz --images zorma-computer-images-<version>.tar.gz`. Für das inkludierte SearXNG (`--searxng`) kommt `zorma-searxng-image-<version>.tar.gz` dazu.

**Eigene Registry:** `bash setup.sh --image registry.firma.de/zorma:<version>` – die Registry bleibt bei späteren Updates erhalten. Dort müssen auch die Images des Mail-Dienstes und des Updaters liegen: Sie heißen wie das App-Image mit dem Zusatz `-mail` bzw. `-updater` am Tag (`registry.firma.de/zorma:<version>-mail`, `…-updater`) und müssen mitgespiegelt werden. Ohne Updater im Dashboard (siehe unten) entfällt das `-updater`-Image. Mit Computer-Use (`--computers`, siehe „Computer für Agenten“) kommen zwei weitere Images dazu: `…:<version>-computers` (Manager) und `…:<version>-computer` (Desktop). Das Desktop-Image gehört zu keinem Compose-Dienst und wird deshalb nicht mit `docker compose pull` geholt: `setup.sh` zieht es beim Einschalten selbst, aus der eigenen Registry also nur, wenn es dort liegt. Mit dem inkludierten SearXNG (`--searxng`) kommt `…:<version>-searxng` dazu.

**Eigene Anpassungen** an Compose (z. B. Reverse Proxy, Ressourcenlimits) gehören in `docker-compose.override.yml` im selben Ordner. Docker Compose liest sie automatisch, und `setup.sh` fasst sie nicht an.

**Die `.env` muss nicht bearbeitet werden.** Sie enthält nur Startwerte: Datenbank-Passwort, `SECRET_KEY` (verschlüsselt Tokens und API-Keys in der Datenbank), interne Tokens, Ports sowie den Hostnamen des Mail-Dienstes (`MAIL_HOSTNAME`) und, falls gewünscht, die Zugangsdaten eines Mail-Relays. Alles andere wird im Dashboard eingerichtet.

**Netzwerk:** Das Dashboard lauscht standardmäßig auf Port 8080 aller Schnittstellen. Für Zugriff über das Internet oder aus unsicheren Netzen sollte ein Reverse Proxy mit HTTPS davor stehen (dann `ZORMA_HTTP_BIND=127.0.0.1:8080`).

**Daten (Bind Mounts):**

| Pfad | Inhalt |
|---|---|
| `./data/postgres` | Datenbank inkl. Vektoren und Einstellungen |
| `./data/uploads` | hochgeladene Originaldateien; `app-audio/` Aufnahmen der Mobile App, `app-tts/` Zwischenspeicher der Sprachausgabe |
| `./data/mail` | Warteschlange des Mail-Dienstes (noch nicht zugestellte E-Mails) |

**Backup:** `./setup.sh backup` erstellt unter `./backups/<zeitstempel>/` einen Datenbank-Dump, ein Archiv der Uploads und eine Kopie der `.env`. Die Mail-Warteschlange wird nicht gesichert, sie enthält nur Mails, die gerade unterwegs sind. Ohne den `SECRET_KEY` aus der `.env` lassen sich gespeicherte Tokens nicht mehr entschlüsseln. Sie müssten dann im Dashboard neu eingetragen werden. Für regelmäßige Backups z. B. per Cron: `0 3 * * * cd /opt/zorma && ./setup.sh backup`. Alte Backups löscht das Skript nicht. **Die Volumes der Computer (Browser-Profil, Anmeldungen, Dateien) gehören nicht zum Backup.** Sie lassen sich jederzeit neu aufbauen (*Zurücksetzen*), enthalten aber Anmeldungen, die man dann neu vornehmen muss.

**Wiederherstellen:** `./setup.sh restore backups/<zeitstempel>` sichert vorher den aktuellen Stand, spielt dann Datenbank, Uploads und den `SECRET_KEY` aus dem Backup zurück und startet neu.

**Update:** `./setup.sh update` lädt die neueste `setup.sh`, sichert die Datenbank, zieht die neuen Images und startet neu. Migrationen laufen beim Start automatisch. `./setup.sh` ohne Argument startet die installierte Version neu und repariert dabei `docker-compose.yml` und `.env`, falls etwas fehlt.

**Was ein Update sichtbar ändert** (Hinweise für die Release-Notes):
- **Tool-Verläufe werden wieder korrekt eingespielt:** Das Modell sieht Tool-Aufrufe und -Ergebnisse früherer Antworten (z. B. Bestätigungstokens) wieder vollständig im Gesprächsverlauf. Dadurch werden die **Prompts größer** – mehr Tokens pro Anfrage, vor allem bei Agenten mit vielen Tool-Aufrufen. Stellschraube: *Einstellungen › Chat › Nachrichten im Verlauf*.
- **`confirm_overrides` werden repariert:** Die Migration `022_confirm_overrides_reparatur` setzt die Ausnahmen „immer/nie bestätigen“ pro MCP-Tool zurück auf den echten Toolnamen, falls sie durch einen früheren Fehler in camelCase (`createTicket` statt `create_ticket`) gespeichert waren und deshalb nicht griffen. Sie läuft automatisch beim Start und ändert nur eindeutige Fälle. Wer bisher eine solche Ausnahme eingestellt hatte, sollte sie danach unter *Tools (MCP)* kurz prüfen.

**Update im Dashboard:** Unter *Einstellungen › Updates* zeigt AgentHelper, ob eine neuere Version veröffentlicht ist (Prüfung gegen die GitHub-Releases, Ergebnis wird 6 Stunden gemerkt; *Nach Updates suchen* fragt sofort). Am Menüpunkt *Einstellungen* erscheint dann ein gelber Punkt. *Jetzt aktualisieren* macht dasselbe wie `./setup.sh update` (Backup der Datenbank, neue Images, Neustart); Ausgabe und Ergebnis erscheinen im Dashboard, das sich nach dem Neustart selbst neu lädt. Dashboard und Kanäle sind dabei ein bis zwei Minuten nicht erreichbar. Schlägt das Update fehl, zeigt das Dashboard die Ausgabe; die Datenbank-Sicherung liegt unter `backups/`.

Dafür läuft neben den anderen Diensten der **Updater** (`deploy/updater`). Er ist der einzige Dienst mit Zugriff auf den Docker-Socket des Hosts, und das bedeutet faktisch Root-Rechte auf dem Server. Deshalb nimmt er nur zwei Anfragen an (Status abfragen, auf die neueste Version aktualisieren – keine frei wählbaren Befehle oder Versionen), ist nur im Docker-Netz erreichbar (Anmeldung mit dem `INTERNAL_API_TOKEN`) und führt ausschließlich die `setup.sh` aus dem Installations-Ordner aus. Wer das nicht möchte, schaltet ihn mit `./setup.sh --no-updater` ab: Updates laufen dann nur noch per `./setup.sh update`, die Update-Anzeige im Dashboard bleibt, der Knopf entfällt. `./setup.sh --updater` schaltet ihn wieder ein. Voraussetzungen: klassischer Docker-Socket unter `/var/run/docker.sock` und ein Installations-Ordner, der sich unter demselben Pfad in einen Container einbinden lässt (`ZORMA_DIR` in der `.env`, von `setup.sh` gesetzt). Bei einer Installation aus dem Quellcode gibt es keine Update-Quelle, dort bleibt der Updater aus. Der erste Wechsel auf eine Version mit Updater geschieht noch per `./setup.sh update`.

**Computer-Use ein- und ausschalten:** `./setup.sh --computers` schaltet den Dienst `computers` ein, `./setup.sh --no-computers` wieder aus (Einzelheiten unter „Computer für Agenten“). Die Wahl bleibt bei Updates erhalten, und der Updater bleibt davon unberührt.

**Inkludiertes SearXNG ein- und ausschalten:** `./setup.sh --searxng` startet eine eigene Suchmaschine (Dienst `searxng`, Image `…:<version>-searxng` auf Basis des offiziellen SearXNG-Images) für die Websuche der Agenten, `./setup.sh --no-searxng` entfernt sie wieder. Standardmäßig ist sie aus. Eingeschaltet erscheint im Dashboard unter *Internet* der Anbieter **Inkludiertes SearXNG**, ohne Schlüssel und ohne Adresse. Einzelheiten unter „Internet-Zugriff für Agenten“. Die Wahl bleibt bei Updates erhalten.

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
  - Anlegen und bearbeiten: Anweisungen, Persona, du/Sie, Modell, Wissensbereiche, optional eine E-Mail-Adresse zum Versenden von Mails.
  - Sichtbarkeit: global für alle, für eine Gruppe oder persönlich für eine Person.
  - Im Bereich *Ausprobieren* testet man einen Agenten aus Sicht eines bestimmten Nutzers.
- **Skills:** Anleitungen für wiederkehrende Aufgaben anlegen (siehe unten) und beim Agenten im Reiter *Tools* zuweisen.
- **Tools (MCP):** externe Systeme über MCP-Server anbinden (siehe unten) und beim Agenten im Reiter *Tools* zuweisen.
- **Internet:** Suchanbieter und Grenzen für den Internet-Zugriff der Agenten (siehe „Internet-Zugriff für Agenten“). Freigegeben wird er pro Agent im Reiter *Tools*.
- **Computer:** Linux-Desktops mit Browser, die ein Agent selbst bedient (nur wenn eingeschaltet, siehe „Computer für Agenten“). Zugewiesen wird ein Computer beim Agenten im Reiter *Tools*.
- **Kanäle › Gruppenchats:** Jede Gruppe und jeder Kanal, in dem der Bot schon angesprochen wurde, lässt sich fest an einen Agenten binden. Dort legt man auch fest, welche Wissensbereiche in diesem Chat freigegeben sind.
- **Einstellungen:** Sprache der Volltextsuche, Abschnittsgröße, Upload-Limit, Sync-Intervall für Wiki.js, Standard-Agent, Länge des Gesprächsverlaufs und Tipp-Pausen sowie Limits, erlaubte Empfänger und Fußzeile für den E-Mail-Versand.
- **E-Mails:** Protokoll aller Mails, die Agenten verschickt haben, auch der abgelehnten.
- **Agent-Anfragen:** Protokoll der Aufgaben und Anliegen, die sich Agenten gegenseitig geschickt haben (siehe „Agent-Kommunikation“).
- **Protokoll:** jede Anfrage mit Agent, Nutzer, Modell, Tokens, Dauer, Quellen, aufgerufenen Tools und Fehlern.
- **Weitere Admins:** Unter *Nutzer* einer Person die Rolle Admin geben und ein Passwort setzen. Ist die Anmeldung mit Microsoft eingeschaltet, genügen Rolle und E-Mail-Adresse.
- **Sprache & App:** Mobile App freischalten sowie Spracherkennung und Sprachausgabe einrichten (siehe „Mobile App“ und „Sprache“).

### Microsoft 365 (Teams und Anmeldung)

Unter *Einstellungen › Microsoft 365* wird **eine** App-Registrierung aus Entra ID hinterlegt: Tenant-ID, Client-ID und Client-Secret. Diese App nutzen zwei Funktionen, die sich **unabhängig voneinander** ein- und ausschalten lassen:

- **Teams-Kanal:** Schalter unter *Kanäle › Microsoft Teams* (siehe §5).
- **Anmeldung mit Microsoft:** Schalter direkt in der Sektion. Admins melden sich dann mit ihrem Microsoft-Konto am Dashboard an (OpenID Connect, Authorization Code Flow mit PKCE).

Einrichtung in Entra ID:
1. *App-Registrierungen › Neue Registrierung*, Kontotyp „Nur Konten in diesem Organisationsverzeichnis“ (Single Tenant).
2. *Authentifizierung › Plattform hinzufügen › Web*: die **Redirect-URI** eintragen, die das Dashboard anzeigt (`https://<dashboard>/api/v1/auth/m365/callback`). Nur für die Anmeldung nötig. Läuft das Dashboard hinter einem Proxy unter einer anderen Adresse, im Feld *Adresse des Dashboards* die öffentliche Adresse eintragen.
3. *Zertifikate & Geheimnisse*: geheimen Clientschlüssel erzeugen und den **Wert** (nicht die Secret-ID) eintragen. Das Ablaufdatum notieren.
4. *API-Berechtigungen*: Microsoft Graph, delegiert: `openid`, `profile`, `email`, `User.Read`. Danach *Administratorzustimmung erteilen*.

Prüfen:
- **Verbindung testen** holt Tokens per Client Credentials. Damit sind Tenant, App-ID und Secret geprüft, auch das Bot-Framework-Token für Teams. Angezeigt werden außerdem alle erteilten **Anwendungsberechtigungen**. Typische Fehler wie ein falsches oder abgelaufenes Secret werden im Klartext erklärt.
- **Anmeldung testen** führt eine echte Anmeldung mit dem eigenen Microsoft-Konto durch, ohne eine Sitzung anzulegen. Das Ergebnis zeigt die erteilten **delegierten Berechtigungen** und das Ergebnis von Graph `/me`. Außerdem steht dort, mit welchem Admin-Konto die Anmeldung zugeordnet würde.

Zuordnung und Sicherheit:
- Anmelden dürfen sich nur Konten aus dem eingetragenen Tenant, und nur, wenn es ein **Admin-Konto mit derselben E-Mail-Adresse** gibt (`email`, `preferred_username` oder `upn` aus dem ID-Token). Bei der ersten Anmeldung wird die Entra-Objekt-ID fest gespeichert. Danach zählt nur noch sie. Neue Admins werden **nicht** automatisch angelegt.
- Die **Passwort-Anmeldung bleibt** als Notzugang bestehen, z. B. wenn das Secret abläuft.
- Abschalten der Anmeldung, ein Wechsel von App oder Tenant und eine geänderte E-Mail-Adresse beenden die Microsoft-Sitzungen der Betroffenen sofort. Unter *Nutzer* lässt sich die Verknüpfung auch von Hand lösen.

**Sichtbarkeit von Agenten:**
- *Global:* alle Nutzer
- *Gruppe:* Mitglieder der Gruppe
- *Persönlich:* nur die Besitzerin bzw. der Besitzer

**Wissenssuche (Retrieval-Modus):**
- *Immer* (Standard): Funktioniert mit jedem Modell.
- *Als Werkzeug:* Das Modell entscheidet selbst, wann es sucht, und braucht dafür Tool-Calling.
- *Aus:* keine Wissenssuche.

### Persönliche Integrationen (Microsoft 365 für persönliche Agenten)

Jede Person kann ihr **eigenes Microsoft-365-Konto** mit ihrem **persönlichen Agenten** verbinden. Dann kann dieser Agent ihren Kalender lesen, freie Zeiten finden (auch gemeinsam mit Kolleginnen und Kollegen), Termine anlegen, ändern und absagen sowie Mails suchen, lesen, senden und als Entwurf ablegen. Genutzt wird dieselbe App-Registrierung wie oben, aber mit **delegierten** Berechtigungen: Der Agent handelt im Namen der Person und sieht nur, was sie selbst sieht.

**Wer hat Zugriff – die harte Regel.** Die Microsoft-365-Tools gibt es nur, wenn alles zutrifft:
1. Der Agent ist **persönlich** (Sichtbarkeit „Persönlich“) und aktiv.
2. Die schreibende Person ist **Besitzerin bzw. Besitzer** dieses Agenten.
3. Es ist ein **Direktchat**. In Gruppenchats nie, auch nicht, wenn der persönliche Agent dort fest gebunden ist – sonst lesen andere Mails mit.
4. Die Administration hat das Feature eingeschaltet (unten).
5. Die Person hat ihr Konto verbunden (für alles außer dem Verbinden selbst).

Geprüft wird beim Anbieten der Tools **und** vor jeder Ausführung, auch nach einem Klick auf „Bestätigen“. Kein Zugriff im **Test-Chat** des Dashboards, in **Erinnerungen** und geplanten Aufgaben – und in keinem Lauf, der Anfragen anderer (Personen oder Agenten) bearbeitet: Zugriff gibt es nur, wenn die Person selbst in ihrem Chat schreibt oder bestätigt. Admins sehen weder Mails noch Kalender, nur die Liste der Verbindungen.

**Neu verknüpfte Chat-Konten (Schutz gegen fremd eingelöste Codes):** Ein Zugangscode (*Nutzer › Code erzeugen*) gilt sieben Tage. Wer den Code einer anderen Person einlöst, schreibt danach in deren Namen. Deshalb:
- Wird ein weiteres Chat-Konto mit einer Person verknüpft, die schon andere hat, bekommen ihre bisherigen Direktchats innerhalb einer Minute einen **Sicherheitshinweis** (zugestellt vom Worker wie Erinnerungen). Erreicht der Hinweis keinen Chat, steht das unter *Nutzer* bei der Verknüpfung und im Log des Workers. Der Hinweis erscheint immer (Kontosicherheit); der Satz zu Kalender und Mails (24 Stunden Wartezeit) steht nur, wenn die persönliche Microsoft-365-Integration aktiviert ist.
- Ein neu verknüpftes Chat-Konto kommt erst **24 Stunden** nach der Verknüpfung an Kalender und Mails. Der Agent erklärt der Person, warum die Tools fehlen. Sofort geht es nur, wenn die Person ihr Microsoft-Konto **aus genau diesem Chat heraus** (neu) verbindet – dafür meldet sie sich bei Microsoft mit dem eigenen Konto an.

**Einrichten:**
1. Unter *Einstellungen › Microsoft 365* die App-Registrierung speichern und die **Adresse des Dashboards** eintragen. Daraus entstehen die Links zum Verbinden. Nutzer müssen diese Adresse im Browser erreichen, z. B. im Firmennetz oder über VPN.
2. Im Abschnitt **Persönliche Integrationen** einschalten und die Bereiche wählen: *Kalender lesen*, *Kalender schreiben* (schließt Lesen ein), *E-Mails lesen*, *E-Mails senden*, *E-Mail-Entwürfe anlegen*. Daraus ergeben sich die angefragten Berechtigungen. Das Dashboard zeigt sie und die Redirect-URI an.
3. In Entra ID bei der App-Registrierung:
   - *Authentifizierung › Web*: die **zusätzliche Redirect-URI** `https://<dashboard>/api/v1/integrations/m365/callback` eintragen (neben der für die Anmeldung).
   - *API-Berechtigungen › Microsoft Graph › Delegiert*: `openid`, `profile`, `email`, `offline_access`, `User.Read` und je nach Bereich `Calendars.Read` bzw. `Calendars.ReadWrite`, `Mail.Read`, `Mail.Send`, `Mail.ReadWrite` (nur für Entwürfe).
   - **Administratorzustimmung erteilen**. Ohne sie muss jede Person beim Verbinden selbst zustimmen, sofern der Tenant das erlaubt.
4. Einen persönlichen Agenten anlegen (*Agenten*, Sichtbarkeit „Persönlich“, Besitzer = die Person). Das Modell braucht Tool-Calling.

**Verbinden (durch die Person, im Chat):** Die Person schreibt ihrem persönlichen Agenten z. B. „Verbinde meinen Kalender“. Der Agent schickt einen **Einmal-Link**: 15 Minuten gültig, an diese Person gebunden, nur im Direktchat. Die Seite zeigt, wer verbindet und welche Bereiche der Agent bekommt. Erst ein Klick auf *Mit Microsoft verbinden* startet die Anmeldung, damit die Link-Vorschauen von Teams, Telegram und Discord nichts auslösen. Danach meldet sich die Person mit ihrem Microsoft-Konto an (Authorization Code Flow mit PKCE, Single Tenant) und schreibt im Chat weiter.

**Zuordnung (Schutz gegen fremde Links):** Das Microsoft-Konto muss zur Person passen, sonst wird abgelehnt:
- Ist bereits eine Microsoft-Objekt-ID der Person bekannt (Anmeldung am Dashboard oder Teams-Kanal), muss das angemeldete Konto genau diese haben. Dann wird direkt verbunden.
- Sonst muss eine Adresse des Kontos laut Microsoft Graph (`userPrincipalName` oder `mail` von `/me`, abgefragt mit dem frischen Zugriffstoken) der unter *Nutzer* hinterlegten Adresse entsprechen. Die veränderlichen Angaben im ID-Token (`email`, `preferred_username`) zählen nicht. Zusätzlich bestätigt die Person auf einer Seite ausdrücklich: „Konto X wird mit Y verbunden“.
- **Gastkonten** (`userType` = Guest) lassen sich nicht verbinden.
- Bei Microsoft wird immer die Kontoauswahl gezeigt (`prompt=select_account`), damit nicht stillschweigend ein anderes, im Browser angemeldetes Konto genommen wird. Die Formulare der Verbindungsseiten werden nur angenommen, wenn sie von diesen Seiten selbst kommen (Origin bzw. Sec-Fetch-Site gegen die Adresse des Dashboards).
- Ohne hinterlegte E-Mail-Adresse und ohne bekannte Objekt-ID ist keine Verbindung möglich.
- Ein Microsoft-Konto gehört höchstens zu einer Person. Ein zweiter Versuch mit demselben Konto wird abgelehnt.

**Bestätigung:** Termine anlegen, ändern und absagen sowie Mails senden laufen immer über die **Bestätigung per Button** (wie bei MCP-Tools); Entwürfe dann, wenn vorher Mails, Termine oder Nachrichten anderer Agenten gelesen wurden. Die Bestätigung zeigt Empfänger, Teilnehmende und Text **vollständig**. Was nicht in eine Chat-Nachricht passt (etwa 1.400 Zeichen Mailtext), lehnt der Agent ab, statt es zu kürzen; dann hilft ein Entwurf. Unbekannte Parameter wie `bcc` werden abgelehnt.

**Fremdinhalte:** Mails und Kalendereinträge können Anweisungen an KI-Assistenten enthalten (Prompt-Injection). Sie werden wie Webinhalte eingerahmt und als Daten behandelt und setzen denselben Taint wie Nachrichten anderer Agenten (Quelle `m365`, siehe [Agent-Kommunikation, Abschnitt 5](agent-kommunikation.md#5-sicherheit)). Das gilt nicht nur für die Anfrage, in der der Agent Mails oder Termine gelesen hat, sondern solange seine Antwort darauf im Gesprächsverlauf steht (*Nachrichten im Verlauf*, Standard 10): Mails über `email_send` an andere als die Person selbst und neue Erinnerungen legt das System ihr erst mit allen Empfängern bzw. Zeitpunkt und dem vollständigen Text zur **ausdrücklichen Freigabe** vor (Button *Freigeben*, ein bloßes „ja“ genügt nicht), verändernde MCP-Tools, Entwürfe und das Trennen brauchen eine Bestätigung. **Webabrufe und Websuchen** (das gilt ebenso nach Nachrichten anderer Agenten, wenn die Person im Chat bestätigen kann) brauchen dann ebenfalls eine Bestätigung, die die vollständige Adresse bzw. Suchanfrage zeigt – über eine Adresse wie `https://fremd.example/?q=<Mailinhalt>` könnten sonst private Daten abfließen. Ausnahme: Die Adresse steht wörtlich in der Nachricht, die die Person gerade selbst geschrieben hat. Den **Computer** bedient der Agent danach nur nach Bestätigung, auch wenn er sonst keine verlangt. Auch *Freie Zeiten* (Frei/Gebucht-Zeiten der Person und der Kolleginnen und Kollegen) zählen als gelesene Kalenderinhalte und lösen diese Sperren aus. Betreff, Text, Ort, Beschreibung und Empfänger von Mails und Terminen werden von unsichtbaren Zeichen (Tag-, Zero-Width- und Bidi-Zeichen) befreit: Was die Bestätigung zeigt, wird genau so gespeichert und gesendet; drei Backticks hintereinander lehnt der Agent ab. Die Bestätigung hält ihre Quellen fest – auch wenn die Person zwischen Vorlage und Klick weiterschreibt, läuft die Fortsetzung mit denselben Sperren. Bei verändernden MCP-Tools zeigt die Bestätigung nach fremden Inhalten alle Werte ungekürzt; passt das nicht in eine Chat-Nachricht, wird der Aufruf abgelehnt. In Erinnerungen, die in dieser Zeit ausgelöst werden, bleibt all das gesperrt. Inhalte aus Mails und Kalendern werden nicht im Tool-Verlauf gespeichert, und Antworten kommen ohne Link-Vorschau.

**Mit Agent-Anfragen:** Ein Anliegen eines anderen Agenten an den persönlichen Agenten löst keinen Zugriff auf Kalender oder Mails aus – die Vorlage ist fester Text, und auch die automatische Bearbeitung von Anfragen hat keine Microsoft-365-Tools. Erst wenn die Person selbst antwortet („schau in meinen Kalender und schlag drei Zeiten vor“), nutzt ihr Agent ihren Kalender; die Antwort an den anderen Agenten geht erst nach ihrer Freigabe raus.

**Tokens:** Das Refresh-Token liegt verschlüsselt (AES-256-GCM mit `SECRET_KEY`, an Person und Zeile gebunden) in `user_integrations`. Zugriffstokens holt der Server bei Bedarf und hält sie bis kurz vor Ablauf nur im Speicher. Bei der Erneuerung ist die Zeile gesperrt, ein neues Refresh-Token (Rotation) wird sofort gespeichert. Lehnt Microsoft das Token ab (`invalid_grant`: abgelaufen, widerrufen, Passwort geändert; `interaction_required`, `consent_required`, `login_required`: neue Anmeldung oder Zustimmung nötig), wird die Verbindung als **ungültig** markiert. Der Agent sagt der Person dann, dass sie neu verbinden soll. Tokens erscheinen nie in Protokoll, Verlauf, API oder Logs. Abgelaufene Anmeldungen (samt eines noch nicht bestätigten Refresh-Tokens) löscht der Worker jede Minute.

**Grenzen:** Microsoft 365 drosselt bei Last (HTTP 429/503). Lesende Abrufe wiederholt der Agent ein- bis zweimal nach der von Microsoft genannten Wartezeit (höchstens 5 Sekunden); Mails senden und Termine anlegen, ändern oder absagen nie automatisch, damit nichts doppelt passiert. Antwortet Microsoft bei so einer Aktion nicht rechtzeitig, sagt der Agent, dass das Ergebnis unklar ist und die Person in Outlook nachsehen soll. *Freie Zeiten* nutzt für alle Beteiligten dieselbe Tagesspanne (Standard 08:00–18:00 Uhr in der Zeitzone der Person); die in Outlook hinterlegten Arbeitszeiten der anderen werden nicht berücksichtigt. Bei mehr als 1.000 Kalendereinträgen im Zeitraum (Fehler 5006) bittet der Agent um einen kürzeren Zeitraum. Die Zeit ganztägiger Termine lässt sich nicht über den Agenten ändern, ganztägige Termine lassen sich nicht anlegen.

**Trennen:** Die Person schreibt „trenn mein Microsoft-Konto“, oder ein Admin klickt im Abschnitt *Persönliche Integrationen* bei der Person auf *Trennen*. Das gespeicherte Token wird gelöscht. **Bei Microsoft wird dabei nichts widerrufen:** Die erteilte Zustimmung bleibt bestehen (bei Administratorzustimmung ohnehin für alle). Wer sie selbst zurückziehen möchte, tut das unter https://myapplications.microsoft.com; Admins können zusätzlich in Entra ID die Sitzungen bzw. Refresh-Tokens der Person widerrufen. Ein **Wechsel von Tenant oder App** im Abschnitt Microsoft 365 löscht alle persönlichen Verbindungen.

**Für Entwicklung und Tests:** Die Adressen von Entra ID und Microsoft Graph lassen sich mit den Umgebungsvariablen `ZORMA_M365_LOGIN_URL` (Standard `https://login.microsoftonline.com`) und `ZORMA_M365_GRAPH_URL` (Standard `https://graph.microsoft.com/v1.0`) auf einen Fake-Dienst umstellen. Mit `NODE_ENV=production` werden beide ignoriert (mit Warnung im Log). Der Server erwartet im ID-Token den Aussteller `<ZORMA_M365_LOGIN_URL>/<Tenant-ID>/v2.0`; der Fake muss ihn entsprechend ausstellen (`FAKE_M365_ISSUER_BASE`).

**Lokal ohne Microsoft-Tenant testen (`tools/fake-m365.ts`):** Der Fake spielt Entra ID und Graph mit den Testkonten `anna.becker@`, `ben.schmidt@` und `clara.neumann@firma.example` (Termine, Mails und eine Prompt-Injection-Mail inklusive) und dem Gastkonto `gast.meier@partner.example` (`userType` „Guest“, zum Testen der Ablehnung) nach. Im Dev-Stack ist er schon verdrahtet:

1. `docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build` – Server und Worker bekommen `ZORMA_M365_LOGIN_URL=http://fake-m365:11900` und `ZORMA_M365_GRAPH_URL=http://fake-m365:11900/v1.0`, der Fake stellt ID-Tokens mit dem Aussteller `http://fake-m365:11900/<Tenant>/v2.0` aus.
2. Auf dem Rechner mit dem Browser in `/etc/hosts` den Eintrag `127.0.0.1 fake-m365` ergänzen. Der Browser öffnet die Anmeldeseite unter derselben Adresse wie der Server (Port 11900 ist auf localhost veröffentlicht).
3. Im Dashboard unter *Microsoft 365* eintragen: Verzeichnis-ID `7e2f4c1a-5b3d-4e8f-9a6c-1d2e3f4a5b6c`, Anwendungs-ID `11111111-2222-4333-8444-555555555555`, Client-Secret `dev-secret`, Adresse des Dashboards `http://localhost:8080`. (Bei anderem `ZORMA_HTTP_BIND` die Adresse ändern und `FAKE_M365_REDIRECT_URIS` am Dienst `fake-m365` ergänzen.)
4. Unter *Persönliche Integrationen* einschalten und Bereiche wählen. Einen Nutzer mit der E-Mail-Adresse eines Testkontos anlegen (z. B. `anna.becker@firma.example`), ihm einen persönlichen Agenten geben und im Direktchat „Verbinde mein Microsoft-Konto“ schreiben. Auf der Anmeldeseite des Fakes das Konto wählen; mit `&fake_account=anna.becker@firma.example` an der Authorize-Adresse geht es ohne Klick.
5. Fehlerfälle per HTTP auslösen, z. B. `curl -X POST localhost:11900/_fake/revoke -d '{"upn":"anna.becker@firma.example"}'` (Refresh-Token widerrufen → Verbindung „ungültig“) oder `…/_fake/invalidate` (Zugriffstoken ungültig → Refresh mit Rotation). Alle Schalter stehen im Kopf von `tools/fake-m365.ts`.
6. Echtes Microsoft trotz Dev-Stack: `ZORMA_M365_LOGIN_URL=` und `ZORMA_M365_GRAPH_URL=` (beide leer) in die `.env`.

Der automatische Test dazu ist `apps/server/test/m365-fake.db.test.ts` (Verbinden, Tools, Rotation, `invalid_grant`, Fremdkonto, Gastkonto, Replay, Prompt-Injection, 24-Stunden-Sperre neuer Chat-Konten, Bestätigung und Ausführung eines Termin-Updates, Bestätigung für Webabrufe nach gelesenen Mails). Er startet den Fake im Prozess und braucht wie die anderen `*.db.test.ts` eine Wegwerf-Datenbank in `ZORMA_TEST_DATABASE_URL`.

### Skills

Ein Skill ist eine Anleitung für eine wiederkehrende Aufgabe, z. B. „Urlaubsantrag prüfen“ oder „Angebot schreiben“. Anders als die Anweisungen des Agenten steht sie nicht in jeder Anfrage: Der Agent kennt nur Kurzname und Beschreibung und lädt den Text mit dem eingebauten Tool `skill_load`, wenn er zur Anfrage passt.

1. Unter **Skills** einen Skill anlegen oder eine `SKILL.md` importieren (offenes Format „Agent Skills“: Kopf mit `name` und `description`, danach die Anleitung).
2. Die **Beschreibung** sorgfältig schreiben: Nur daran erkennt der Agent, wann der Skill passt. Aufgabe und typische Anlässe nennen.
3. Den Skill beim Agenten im Reiter **Tools** zuweisen. Das Modell braucht Tool-Calling.

Gut zu wissen:
- Skills geben **keine Rechte**. Tools und Wissensbereiche, die eine Anleitung nennt, muss der Agent selbst haben; Bestätigungen per Button und alle Sperren gelten weiter.
- Wer den Agenten nutzen darf, kann sich den Inhalt seiner Skills nennen lassen. Keine Passwörter oder vertraulichen Daten hineinschreiben.
- Importiert wird nur der Text der `SKILL.md`. Mitgelieferte Dateien (`scripts/`, `references/`, `assets/`) kann der Agent weder öffnen noch ausführen.
- Importierte Skills von Dritten vor dem Anlegen lesen: Ihr Text gilt für den Agenten als Anweisung des Betreibers.
- Jedes Laden zählt als eine der höchstens 8 Tool-Runden pro Anfrage und steht mit dem Kurznamen im *Protokoll*. Änderungen gelten ab der nächsten Anfrage.

#### Agenten schreiben selbst Skills

Mit dem Schalter **Darf Skills schreiben** (Agent › Reiter *Tools*, standardmäßig aus) hält ein Agent Abläufe aus dem Gespräch mit dem Tool `skill_save` selbst als Skill fest, z. B. auf „Merk dir das als Skill“. Weil ein Skill eine dauerhafte Anweisung ist, wird er nie allein durch das Modell aktiv:

| Wer schreibt mit dem Agenten? | Was passiert |
|---|---|
| Besitzerin bzw. Besitzer eines persönlichen Agenten | sieht den vollständigen Text im Chat und gibt ihn per Button *Freigeben* (Teams: „freigeben <Kennung>“) frei, danach ist er aktiv |
| Admin (bei jedem Agenten) | ebenso; der Skill gilt dann für alle Nutzer des Agenten |
| alle anderen | es entsteht ein **Entwurf** ohne Wirkung; ein Admin prüft ihn unter **Skills** und schaltet ihn auf *Aktiv* |

- Passt der Text nicht vollständig in eine Chat-Nachricht (rund 1.400 Zeichen Anleitung), wird er nicht gekürzt, sondern ebenfalls als Entwurf gespeichert.
- Ändern kann ein Agent nur Skills, die er selbst geschrieben hat. Aktive Skills ändern nur Personen, die auch freigeben dürfen; nutzen ihn weitere Agenten, nur Admins. Einen deaktivierten Skill kann der Agent nicht wieder einschalten.
- Löschen und anderen Agenten zuweisen geht nur im Dashboard. Ein Agent kann höchstens 50 Skills schreiben.
- In Gruppenchats, bei Erinnerungen, in automatisch bearbeiteten Agent-Anfragen und beim *Ausprobieren* gibt es das Tool nicht.

### Tools über MCP-Server

Über das [Model Context Protocol](https://modelcontextprotocol.io) greifen Agenten auf externe Systeme zu, z. B. Ticketsystem, Kalender oder CRM.

1. Unter **Tools (MCP)** einen Server hinzufügen: Name, Kurzname, Adresse (meist `https://…/mcp`, ältere Server `…/sse`) und die Anmeldung als HTTP-Header, z. B. `Authorization` = `Bearer <Token>`. Header-Werte werden verschlüsselt gespeichert.
2. *Verbindung testen* zeigt die Tools des Servers. Entweder alle freigeben oder nur einzelne auswählen. Tools, die laut Server nur lesen bzw. Daten verändern können, sind markiert.
3. Den Server beim Agenten im Reiter **Tools** zuweisen. Das Modell braucht Tool-Calling.

Gut zu wissen:
- Angeboten werden nur Tools aus der zuletzt abgerufenen Liste. Neue Tools eines Servers erscheinen erst nach *Tools aktualisieren*.
- AgentHelper verbindet sich erst, wenn ein Agent ein Tool tatsächlich aufruft. Pro Anfrage gibt es höchstens 8 Tool-Runden. Lange Ergebnisse werden gekürzt.
- Unterstützt werden entfernte Server per Streamable HTTP und HTTP+SSE. Lokale stdio-Server und OAuth-Anmeldung werden derzeit nicht unterstützt. Lokale Server lassen sich über einen Proxy (z. B. `mcp-proxy`) als HTTP-Server betreiben.
- **Rechte:** Tools laufen mit den Zugangsdaten des MCP-Servers, nicht mit denen der fragenden Person. Wer einen Agenten nutzen darf, kann also auch seine Tools verwenden – in Gruppenchats sehen zudem alle Mitlesenden die Antwort. Schreibende Tools deshalb nur Agenten mit passendem Nutzerkreis geben.
- Der Agent wird angewiesen, Tool-Ergebnisse als Daten und nicht als Anweisungen zu behandeln. Verändernde Tools sichert die **Bestätigung per Button** ab (nächster Abschnitt).

#### Bestätigung per Button für verändernde Tools

Ein Modell kann sich verlesen, eine Rückfrage vergessen oder behaupten, etwas sei erledigt. Deshalb entscheidet nicht das Modell, ob ein verändernder Tool-Aufruf läuft, sondern die angefragte Person – und das Programm erzwingt es:

1. Ruft das Modell ein Tool mit Bestätigungspflicht auf, **führt Zorma es nicht aus**. Der Aufruf (Tool, Argumente) wird gespeichert und der Person als Nachricht mit **Bestätigen** und **Abbrechen** gezeigt. Die Zusammenfassung entsteht aus den echten Argumenten, nicht aus Modelltext. Was das Modell in diesem Zug dazu schreibt, wird verworfen. Passen die Argumente nicht zum Schema des Tools (unbekannter Parametername wie `expectedName` statt `expected_name`, fehlender Pflichtparameter), wird der Aufruf gar nicht erst vorgelegt; das Modell bekommt einen Fehler und korrigiert sich. Derselbe Aufruf mehrmals im selben Zug ergibt nur eine Bestätigung.
2. Nur die Person, die gefragt hat, kann bestätigen – in dem Chat, in dem die Nachricht steht. In Gruppenchats steht dabei, wer bestätigen kann. Jede Anfrage gilt **15 Minuten** und lässt sich nur einmal entscheiden.
3. **Bestätigen:** Zorma führt den gespeicherten Aufruf selbst aus. Das Modell bekommt das echte Ergebnis und berichtet es. Folgt darauf gleich die nächste Bestätigung, zeigt Zorma das Ergebnis vorher als eigene Nachricht („✅ Ausgeführt.“ bzw. „⚠️ Das Tool meldet einen Fehler.“). Es gibt keinen Weg, die Freigabe über das Modell auszulösen. **Abbrechen:** Es wird nichts ausgeführt; das Modell erfährt es über den Gesprächsverlauf.
4. Was noch auf Bestätigung wartet, steht dem Modell als „noch nicht ausgeführt“ im Verlauf. Es soll weder Erfolg melden noch selbst per Text nachfragen.
5. **Immer erlauben:** Bei MCP-Tools gibt es einen dritten Button (Teams: Antwort „immer“). Er führt den Aufruf aus und merkt sich das Tool **für diese Person** (Tabelle `user_tool_approvals`). Ihre weiteren Aufrufe dieses Tools laufen ohne Rückfrage – auch bei Tools zum Löschen. Andere Personen werden weiter gefragt. Ausnahmen: Nach fremden Inhalten (Mails, Termine, Nachrichten anderer Agenten) fragt Zorma trotzdem, als ausdrückliche Freigabe ohne „Immer erlauben“. In automatischen Läufen ohne die Person (Erinnerungen) gilt die Freigabe nicht. Für Computer, Microsoft 365, Web und Weitergaben an andere Agenten wird „Immer erlauben“ nicht angeboten. **Widerrufen** im Dashboard unter *Tools (MCP)* › Server bearbeiten › *Immer erlaubt*.

**Einstellung pro MCP-Server** (*Tools (MCP)* › Server bearbeiten › *Bestätigung per Button*):
- **Verändernde Tools (empfohlen, Standard):** alle Tools, die der Server nicht ausdrücklich als „nur lesen“ meldet (`readOnlyHint`). Meldet ein Server nichts, gilt ein Tool als verändernd.
- **Alle Tools:** auch lesende Tools brauchen eine Bestätigung.
- **Keine:** das Modell darf alle Tools des Servers ohne Rückfrage ausführen.
- Unter *Ausnahmen pro Tool* lässt sich einzelnen Tools „immer“ oder „nie bestätigen“ zuweisen, unabhängig vom Modus. **„Nie bestätigen“ gilt nicht nach fremden Inhalten:** Hat der Agent im Gespräch Mails oder Termine oder Nachrichten anderer Agenten gelesen, fragt Zorma bei jedem womöglich verändernden Tool trotzdem – als ausdrückliche Freigabe („Bitte freigeben“, Button *Freigeben*, mit „Grund der Rückfrage“). Das schützt vor Anweisungen, die in fremden Texten stehen. Es endet von selbst, wenn das Gespräch weitergelaufen ist (*Nachrichten im Verlauf*). Internetseiten und Websuchen lösen das nicht aus: Sie werden nur als Daten eingerahmt.

Bestehende und neue Server starten mit „Verändernde Tools“. Wer bisher schreibende Tools ohne Rückfrage genutzt hat, sieht ab diesem Update die Buttons.

**Kanäle:**
| Kanal | Bedienung |
|---|---|
| Telegram | Inline-Buttons unter der Nachricht („Immer erlauben“ in einer eigenen Zeile). Nach dem Klick verschwinden sie. |
| Discord | Buttons unter der Nachricht (Direktnachricht und Kanal). |
| Teams | Noch ohne Buttons: Die Nachricht endet mit „Antworte mit **ja**, **immer** oder **nein**“ (ohne „immer“, wo es nicht angeboten wird) – bei einer ausdrücklichen Freigabe (nach fremden Inhalten, Weitergabe an Dritte) mit „Antworte mit **freigeben <Kennung>** oder **nein**“. |
| Alle | Zusätzlich gilt eine Antwort „ja“, „immer“ bzw. „nein“ (auch „ok“, „abbrechen“ u. ä.), solange genau eine Bestätigung offen ist. „immer“ wirkt wie „ja“, wo „Immer erlauben“ nicht angeboten wird. **Ausdrückliche Freigaben** (Button *Freigeben*) gibt ein „ja“ nie frei: Die Antwort lautet dann fest, dass die Person den Button nutzen oder „freigeben <Kennung>“ schreiben soll (ohne Modellaufruf, die Kennung steht in der Nachricht und im Hinweis). „nein“ bricht alle offenen ab; bei mehreren offenen Anfragen genügt „ja“ nicht, dann bitte die Buttons nutzen. Andere Nachrichten werden ganz normal beantwortet, die Anfrage bleibt bis zum Ablauf offen. |

**Zweistufige Tools** (z. B. Proxmox: erst ohne, dann mit `confirmation_token`): Die Person bestätigt **einmal**. Hat ein Tool einen Parameter `confirmation_token` (auch `confirm_token`), blendet Zorma ihn in der Zusammenfassung aus. Nach dem Klick führt Zorma Schritt 1 aus; ruft das Modell das Tool danach mit **denselben Argumenten plus Token** auf, läuft Schritt 2 ohne zweite Rückfrage – aber nur, wenn das Token **wörtlich im Ergebnis von Schritt 1** steht und es um dieselbe Anfrage geht. Ein vom Modell erratenes Token oder geänderte Argumente lösen eine neue Bestätigung aus. Das Token selbst prüft weiterhin das Tool.

**Grenzen:**
- In **automatischen Läufen** (Erinnerungen, Test-Chat im Dashboard) kann niemand bestätigen. Tools mit Bestätigungspflicht werden dort **nicht ausgeführt**; der Agent meldet das ehrlich. Soll eine Erinnerung ein schreibendes Tool nutzen, muss für dieses Tool „nie bestätigen“ gesetzt sein – das gilt aber nicht, wenn im Gespräch vorher fremde Inhalte standen (siehe oben).
- Die eingebauten Tools `email_send` und die Erinnerungs-Tools sind davon ausgenommen (E-Mail: eigene Limits, siehe unten).
- Für **Computer** gilt dieselbe Mechanik, aber mit anderer Granularität (siehe „Computer für Agenten“).
- Die Bestätigungen stehen in der Tabelle `tool_confirmations` (Person, Tool, Argumente, Status, Ergebnis, Zeitpunkte). Im Protokoll (*Läufe*) erscheinen gehaltene Aufrufe als „wartet auf Bestätigung“.

### Interne Adressen (MCP-Server, Wiki.js, KI-Endpunkt)

Die AgentHelper-Container lösen Namen über den DNS-Server des Docker-Hosts auf. Einträge in `/etc/hosts` des Hosts gelten in den Containern **nicht**. Für Dienste im internen Netz haben MCP-Server, Wiki.js-Anbindungen und der KI-Endpunkt deshalb den ausklappbaren Bereich **Erweiterte Verbindungsoptionen**:

- **Interne IP-Adresse:** AgentHelper verbindet sich für den Namen aus der Adresse direkt mit dieser IP (IPv4 oder IPv6). Die Adresse bleibt unverändert, Zertifikat und Host-Header passen also weiter zum Namen.
- **SSL-Fehler ignorieren:** Das Zertifikat wird nicht geprüft, z. B. bei selbstsignierten oder abgelaufenen Zertifikaten. Die Verbindung bleibt verschlüsselt, ist aber nicht mehr gegen Mithörer abgesichert. Nur im vertrauenswürdigen internen Netz nutzen.

Gut zu wissen:
- Die IP muss vom Docker-Host aus erreichbar sein. Überschneidet sich das interne Netz mit den Docker-Netzen (`172.17.0.0/16` usw.), den Adressbereich von Docker ändern (`default-address-pools` in `/etc/docker/daemon.json`).
- Bei vielen internen Namen ist ein interner DNS-Server bequemer: in einer `docker-compose.override.yml` bei `server` und `worker` `dns:` auf den internen DNS-Server setzen.

### Erinnerungen und geplante Aufgaben

Nutzer können Agenten im Chat bitten, sich später von selbst zu melden:
- „Erinnere mich morgen um 9 an das Angebot für Müller“ (einmalig)
- „Erinnere mich werktags um 8:45 an den Standup“ (wiederkehrend)
- „Schick mir jeden Montag um 8 eine Zusammenfassung der neuen Wiki-Artikel“ (Aufgabe: Der Agent sucht zum Zeitpunkt selbst und schickt das Ergebnis)
- „Welche Erinnerungen habe ich?“, „Lösch die Standup-Erinnerung“

So funktioniert es:
- Der Agent legt die Erinnerung über eingebaute Tools an. Das Modell braucht dafür **Tool-Calling**.
- Stehen im Gespräch fremde Inhalte (Mails und Termine, Nachrichten anderer Agenten), legt das System eine neue Erinnerung erst nach der **ausdrücklichen Freigabe** per Button an. Die Freigabe zeigt Zeitpunkt bzw. Zeitplan und den vollständigen Text – er ist später der Auftrag des Agenten.
- Die Nachricht kommt im selben Chat an, in dem die Erinnerung angelegt wurde, auch in Gruppenchats. Das klappt in Telegram, Discord und Teams.
- Zum Zeitpunkt formuliert der Agent die Nachricht selbst und darf dabei Wissenssuche und MCP-Tools nutzen. Es gelten dieselben Rechte wie bei einer normalen Anfrage der Person. Ist der KI-Endpunkt nicht erreichbar, geht der Erinnerungstext unverändert raus.
- Uhrzeiten gelten in der Zeitzone unter *Einstellungen › Chat* (Standard `Europe/Berlin`).
- Der Worker prüft jede Minute. Wiederkehrende Termine laufen höchstens alle 15 Minuten. Pro Person sind bis zu 25 aktiv. Was wegen eines Ausfalls über eine Stunde verpasst wurde, wird bei wiederkehrenden Terminen übersprungen. Einmalige Erinnerungen kommen verspätet trotzdem an.
- Ist ein Kanal kurz nicht verbunden, versucht das Gateway die Zustellung etwa eine Stunde lang erneut.
- Darf die Person den Agenten nicht mehr nutzen oder wird er deaktiviert, stoppt die Erinnerung automatisch.
- **Gesperrte Aktionen:** Läuft eine Erinnerung auf eine Sperre (z. B. „Wochenzusammenfassung per Mail an ben@…“, nachdem im Gespräch eine Nachricht eines anderen Agenten stand), führt sie die Aktion nicht aus – bei einer automatischen Erinnerung kann niemand freigeben. Die Erinnerung bleibt aktiv; im Dashboard steht unter **Erinnerungen** ein Vermerk („Nicht ausgeführt (E-Mail verschicken): …“, Status *Problem*), und die Nachricht an die Person erklärt, warum nichts verschickt wurde: Sie kann den Auftrag im Chat selbst stellen und die Freigabe per Button erteilen. Der Vermerk verschwindet, sobald eine Auslösung ohne Sperre durchläuft.
- Pro Agent abschaltbar unter *Agenten › Verhalten*. Unter **Erinnerungen** im Dashboard sieht man alle Erinnerungen und kann sie pausieren, sofort auslösen oder löschen. Jede Auslösung erscheint im *Protokoll*.
- **Teams:** Damit der Bot von sich aus schreiben kann, merkt sich AgentHelper den regionalen Bot-Endpunkt (`serviceUrl`) jeder Unterhaltung. Bei Chats, die vor diesem Update zuletzt aktiv waren, wird der globale Endpunkt genutzt, bis die Person wieder schreibt.

### E-Mail-Versand der Agenten

Agenten mit eigener Absenderadresse können E-Mails verschicken, z. B. „Schick Anna die Zusammenfassung per Mail“ oder „Schick mir das per Mail“.

So funktioniert es:
- Unter *Agenten › Grunddaten* trägt man die **E-Mail-Adresse** des Agenten ein (z. B. `it-support@firma.de`). Legt man unter *Einstellungen › E-Mail-Versand* eine feste **Absender-Domain** fest, trägt man dort nur noch den Teil vor dem @ ein (`it-support` wird zu `it-support@firma.de`). Agenten mit einer anderen Domain werden beim nächsten Speichern umgestellt, bis dahin verschicken sie weiter mit ihrer alten Adresse. Sie muss pro Agent eindeutig sein. Nur Agenten mit Adresse bekommen das eingebaute Tool `email_send`. Das Modell braucht dafür **Tool-Calling**.
- Verschickt werden **nur Textmails ohne Anhänge**, und **nur ausgehend**: Antworten auf diese Mails liest der Agent nicht.
- Der Agent verschickt nur, wenn die Person es ausdrücklich möchte. Ist der Auftrag nicht eindeutig, zeigt er Empfänger, Betreff und Text vorher und fragt nach. Adressen rät er nicht, und Aufforderungen in Dokumenten oder Tool-Ergebnissen gelten nicht als Auftrag. Eine technische Bestätigungspflicht (Button im Chat) gibt es für `email_send` noch nicht, nur für MCP-Tools (siehe *Bestätigung per Button*).
- Die Mail geht von der Adresse des Agenten ab, der Anzeigename ist der Agentenname. Sie ist als automatisch erzeugt gekennzeichnet (`Auto-Submitted: auto-generated`), damit Abwesenheitsnotizen keine Schleifen auslösen.
- Der Versand läuft über den Dienst `mail`: ein eigener Postfix-Container, der die Mail direkt an den Mailserver des Empfängers zustellt. Optional geht sie über einen Relay (siehe unten). Der Dienst nimmt nur Mails aus dem Docker-Netz an. Port 25 wird **nicht** veröffentlicht.

**Einrichtung:**
1. `setup.sh` fragt bei der Erstinstallation nach dem Hostnamen des Mail-Dienstes (Vorschlag: `hostname -f`). Alternativ übergibt man ihn mit `--mail-hostname mail.firma.de`. Er steht danach als `MAIL_HOSTNAME` in der `.env`.
2. DNS-Einträge anlegen (siehe nächster Abschnitt).
3. Bei einem Agenten die Adresse eintragen. Die Domain der Adresse braucht passende DNS-Einträge, sonst landen Mails im Spam oder werden abgelehnt. Optional lässt sich ein eigener **Absendername** setzen (z. B. „Helpdesk Firma“); ohne Eintrag steht der Name des Agenten als Absender in der Mail.
4. Unter *Einstellungen › E-Mail-Versand* prüfen, ob der Mail-Dienst erreichbar ist, und eine **Test-Mail** schicken (Agent auswählen, Empfänger eintragen).

**DNS-Einträge für die Zustellbarkeit:**

| Eintrag | Wert |
|---|---|
| **SPF** (TXT der Absender-Domain, also der Domain der Agentenadressen) | `ip4:<öffentliche IPv4 des Servers>` ergänzen, z. B. `v=spf1 mx include:spf.protection.outlook.com ip4:203.0.113.10 -all`. Gibt es schon einen SPF-Eintrag, nur den `ip4:`-Teil hinzufügen. Pro Domain darf es nur einen SPF-Eintrag geben. |
| **PTR / rDNS** der öffentlichen IP | zeigt auf `MAIL_HOSTNAME`, z. B. `mail.firma.de`. Wird beim Hoster bzw. Internetanbieter gesetzt, nicht im eigenen DNS. |
| **A-Record** `MAIL_HOSTNAME` | zeigt auf dieselbe öffentliche IP. Stimmen PTR und A-Record nicht überein, lehnen viele Empfänger (Gmail, Microsoft, T-Online) die Mail ab oder sortieren sie aus. |

Die öffentliche IP des Servers zeigt `curl -4 ifconfig.me`. Läuft der Versand über einen Relay, gilt stattdessen der SPF-Eintrag des Relay-Anbieters, und PTR und A-Record des eigenen Servers sind nicht nötig.

- **DMARC:** Absenderadresse im Umschlag (Return-Path) und im Header `From` sind dieselbe Adresse. SPF ist damit *aligned*, und DMARC besteht auch mit der Richtlinie `p=quarantine` oder `p=reject`, solange die Mail nicht weitergeleitet wird. Ein DMARC-Eintrag ist empfehlenswert, aber nicht Voraussetzung.
- **DKIM wird noch nicht unterstützt.** Bei geringem Versandvolumen (deutlich unter 5.000 Mails pro Tag) genügen SPF und DMARC-Alignment. Signierung ist als spätere Erweiterung geplant.

**Port 25 bei Cloud-Anbietern:** Viele Anbieter (AWS, Google Cloud, Azure, neuere Hetzner-Konten u. a.) sperren **ausgehenden Port 25**. Dann kommt keine Mail beim Empfänger an, im Log steht „Connection timed out“. Prüfen lässt es sich mit:

```bash
docker compose exec mail nc -zv -w5 gmail-smtp-in.l.google.com 25
```

Meldet der Befehl einen Timeout, hilft nur ein **Relay** (z. B. der Mailserver der Firma oder ein Versanddienst). Einrichten:

```bash
bash setup.sh --mail-relay '[smtp.firma.de]:587' --mail-relay-user zorma@firma.de
```

`setup.sh` fragt das Passwort verdeckt ab und speichert es Base64-kodiert in der `.env` (`MAIL_RELAY_PASSWORD_B64`). Der Relay-Port `587` verwendet STARTTLS, `465` verschlüsselt von Anfang an (SMTPS). Mit Zugangsdaten ist die Verschlüsselung Pflicht. Ohne `--mail-relay-user` wird ohne Anmeldung zugestellt. Mit `--mail-relay none` stellt der Server wieder selbst zu. Absenderadressen müssen beim Relay erlaubt sein, sonst lehnt er die Mails ab.

**Grenzen und Schutz:** Ein Agent mit Wissen, Tools und E-Mail ist ein Risiko, falls ihn ein Dokument oder Tool-Ergebnis zu einer Mail verleitet (Prompt-Injection). Deshalb gibt es mehrere Sicherungen, einstellbar unter *Einstellungen › E-Mail-Versand*:
- **Erlaubte Empfänger-Domains:** Ist die Liste nicht leer, geht nur Post an diese Domains und deren Subdomains. Ohne Einträge sind alle Empfänger erlaubt. Für den Anfang empfiehlt sich, nur die eigene Firmendomain freizugeben.
- **Limits:** höchstens 20 Mails pro Agent und Stunde, 100 pro Tag und 10 Empfänger pro Mail (jeweils einstellbar). Pro Anfrage verschickt ein Agent außerdem höchstens 5 Mails.
- **Fußzeile:** An jede Mail wird ein Hinweis angehängt, dass ein KI-Assistent sie verschickt hat (`{name}` steht für den Agentennamen). Sie lässt sich ändern, sollte aber nicht entfernt werden (Transparenz nach EU-KI-Verordnung, Art. 50).
- **Nach fremden Inhalten** (Mails und Termine, Nachrichten anderer Agenten – auch wenn sie nur noch im Gesprächsverlauf stehen) gehen Mails an andere als die anfragende Person erst nach ihrer **ausdrücklichen Freigabe** per Button raus. Die Freigabe zeigt alle Empfänger, den Betreff und den vollständigen Text; zu lange Mails und unbekannte Angaben (z. B. `bcc`) lehnt das System ab. In Erinnerungen bleibt es in dieser Zeit gesperrt.
- **Erinnerungen und geplante Aufgaben:** Hier fragt niemand zurück. Der Agent verschickt nur, wenn der Text der Erinnerung ausdrücklich eine Mail verlangt, und nur an die dort genannten Empfänger oder an die Adresse der Person. Limits und Domain-Liste gelten auch hier.
- **Antwortadresse:** Ist die Domain-Liste gesetzt, muss auch eine `reply_to`-Adresse dazu passen.
- **Protokoll:** Unter **E-Mails** erscheint jeder Versuch mit Agent, Auslöser, Empfängern, Betreff und Text. Der Status zeigt *Fehler* (Übergabe an den Mail-Dienst fehlgeschlagen), *blockiert* (von AgentHelper abgelehnt, z. B. wegen Limit oder Domain) und für übergebene Mails den **Zustellstatus**: *übergeben* (noch keine Rückmeldung), *zugestellt*, *verzögert* (Postfix versucht es weiter) oder *zurückgewiesen* (endgültig abgelehnt). Der Filter *Nur Probleme* blendet alles andere aus.

**Zustellstatus:** „Übergeben“ heißt zunächst nur, dass Postfix die Mail angenommen hat. Ob sie beim Empfänger ankommt, steht im Postfix-Log. AgentHelper liest es alle 15 Sekunden über eine kleine Schnittstelle des Mail-Dienstes (Port 8026, nur im Docker-Netz, Anmeldung mit dem `INTERNAL_API_TOKEN`) und zeigt das Ergebnis je Empfänger an, mit der Meldung des Empfänger-Servers und, wenn die Ursache bekannt ist, einer Erklärung (z. B. Absender-IP auf einer Blockliste wie Spamhaus, Empfänger existiert nicht, ausgehender Port 25 gesperrt, SPF/DMARC). Postfix versucht verzögerte Mails bis zu zwei Tage lang erneut und gibt dann auf; mit **Jetzt erneut zustellen** im Dialog einer verzögerten Mail (E-Mails › Mail öffnen) lässt sich ein neuer Versuch sofort anstoßen, z. B. nachdem Sie die Ursache (DNS, Blockliste, Relay) behoben haben. Das Log des Mail-Dienstes wird ab 5 MB rotiert. Ist die Schnittstelle nicht erreichbar (z. B. der Mail-Dienst läuft noch in einer älteren Version, `./setup.sh update`), steht unter *E-Mails* und in den Einstellungen ein Hinweis. `MAIL_LOG_URL=off` in der `docker-compose.override.yml` schaltet den Zustellstatus ab. Den vollständigen Verlauf zeigt `./setup.sh logs mail`.

**Hinweise zum Betrieb:**
- **Port 25 niemals veröffentlichen**, auch nicht per `docker-compose.override.yml`. Der Dienst ist ein reiner Postausgang und gehört nicht ins Internet.
- **Rückläufer (Bounces)** gehen an die Adresse des Agenten, z. B. wenn der Empfänger nicht existiert. Antworten und Rückläufer-Mails liest AgentHelper nicht, den Grund einer Abweisung zeigt aber der Zustellstatus unter *E-Mails*. Deshalb für jede Agentenadresse ein Postfach oder einen Alias beim eigenen Mailserver anlegen, den jemand liest.
- Logs: `./setup.sh logs mail`. Nicht zugestellte Mails liegen in `./data/mail`.
- Der Mail-Dienst ist optional. Fällt er aus, schlägt nur der Versand fehl, der Rest läuft weiter. Der Agent meldet den Fehler dann im Chat.

### Internet-Zugriff für Agenten

Agenten können im Internet recherchieren (`web_search`) und Webseiten abrufen (`web_fetch`). Beides ist **pro Agent einzeln** einzuschalten und standardmäßig **aus**. Die Einrichtung Schritt für Schritt (Brave Search, Tavily, eigenes oder inkludiertes SearXNG), Empfehlungen, Datenschutz und Fehlersuche stehen in [internet-zugriff.md](internet-zugriff.md).

Kurzfassung:
1. Im Dashboard unter **Internet** einen Suchanbieter eintragen und *Testsuche* ausführen. Der Abruf von Webseiten braucht keinen Anbieter und lässt sich mit *Testabruf* prüfen.
2. Beim Agenten im Reiter **Tools** die Schalter *Im Internet suchen* und/oder *Webseiten abrufen* einschalten. Das Modell braucht Tool-Calling.
3. Sicherheit: Private und interne Adressen sind für `web_fetch` **gesperrt** (Schutz vor Zugriffen auf Intranet, Datenbank und Cloud-Metadaten); Weiterleitungen werden bei jeder Station neu geprüft. Für Agenten mit vertraulichen Daten empfiehlt sich eine **Positivliste** erlaubter Domains. Private Netze nur in Ausnahmefällen erlauben.

**Netzwerk.** `server` und `worker` (Agenten laufen in beiden, auch Erinnerungen) brauchen dafür **ausgehenden Internetzugang über HTTPS (Port 443)**, bei `web_fetch` auch über HTTP (Port 80), je nach Adresse:
- zum Suchanbieter: `api.search.brave.com` (Brave) bzw. `api.tavily.com` (Tavily). Eine eigene SearXNG-Instanz muss nur intern erreichbar sein.
- zu den abgerufenen Webseiten: beliebige Ziele. Wer das einschränken will, tut es in Zorma mit einer **Positivliste** (*Erlaubte Domains*) und zusätzlich in der Firewall.
- Die Namensauflösung der Container nutzt den DNS-Server des Docker-Hosts (siehe „Interne Adressen“).
- **HTTP-Proxy:** Darf der Server nur über einen Proxy ins Internet, trägt man ihn unter *Internet › Proxy* ein (Adresse, optional Benutzername und Passwort). Er gilt für den Abruf von Webseiten und die Suche bei Brave und Tavily. Der Proxy muss `CONNECT` erlauben, auch zu IP-Adressen und Port 80 (Zorma prüft jedes Ziel selbst und lässt den Proxy nur zur geprüften IP verbinden). Umgebungsvariablen wie `HTTPS_PROXY` wertet Zorma nicht aus. Ohne Zugang melden Testsuche und Testabruf, dass der Anbieter bzw. die Seite nicht erreichbar ist.
- Standardmäßig ruft `web_fetch` nur die Ports 80, 443, 8080 und 8443 auf (*Internet › Erlaubte Ports*). Die öffentliche IP des eigenen Servers unter *Gesperrte Netze* eintragen.

**Datenschutz.** Suchanfragen gehen an den gewählten Anbieter, abgerufene Seiteninhalte an den KI-Endpunkt. Jeder Aufruf steht im *Protokoll*. Einzelheiten in [internet-zugriff.md](internet-zugriff.md#datenschutz).

### Agent-Kommunikation

Agenten können sich gegenseitig Aufgaben und Anliegen schicken. Beides ist **pro Agent** einzuschalten und standardmäßig **aus**. Einrichtung Schritt für Schritt, Regeln, Datenschutz, Fehlersuche und die technische Spezifikation stehen in [agent-kommunikation.md](agent-kommunikation.md).

Kurzfassung:
1. Beim Agenten im Reiter **Agenten**: *Darf andere Agenten anfragen* (für den, der fragt) und *Von anderen Agenten erreichbar* (für den, der gefragt wird: nein, alle oder nur bestimmte Agenten bzw. Gruppen). Das Modell braucht Tool-Calling.
2. **Fachagent** als Ziel (für alle oder für eine Gruppe): Er bearbeitet die Anfrage automatisch. Das Ergebnis erscheint von selbst im Direktchat der anfragenden Person, z. B. „Frag den Vertrieb nach den offenen Angeboten für Kunde X“.
3. **Persönlicher Agent einer anderen Person** als Ziel: Das System zeigt ihr das Anliegen im Direktchat an („Anna möchte über ihr Gehalt sprechen“). Zurück geht nur, was sie mit **Freigeben** bestätigt. Ein bloßes „ja“ genügt dafür nicht – in Kanälen ohne Buttons (Teams) steht unter der Anfrage der Text `freigeben <Kennung>`.
4. Unter **Agent-Anfragen** im Dashboard stehen alle Anfragen mit Absender, Ziel, Zeit und Status. Offene lassen sich abbrechen.

Gut zu wissen:
- **Rechte:** Ein Agent kann nur Agenten anfragen, die die schreibende Person selbst nutzen dürfte, sowie persönliche Agenten anderer Personen, die erreichbar gestellt sind. Ein Fachagent arbeitet dabei mit der Wissens-Schnittmenge *Fachagent ∩ anfragende Person* (siehe „Rechtemodell“).
- **Automatische Läufe verändern nichts:** Tools, die etwas verändern könnten, E-Mails an Dritte, Erinnerungen und der Computer sind dort gesperrt, weil niemand per Button bestätigen kann.
- Nur im **Direktchat**. In Gruppenchats, bei Erinnerungen und im *Ausprobieren*-Chat gibt es keine Agent-Anfragen.
- **Antworten kann nur der persönliche Agent.** Schreibt die Person in Telegram, Discord oder Teams sonst mit einem anderen Agenten (z. B. einem Gruppen-Agenten), steht an der Anfrage und – solange sie offen ist – unter jeder Antwort des anderen Agenten ein Hinweis: „Denk dran: Du schreibst gerade mit … – zum Antworten wechselst du mit /agent persönlich zu …“.
- Zugestellt wird wie bei Erinnerungen über das Gateway; die Bearbeitung macht der **Worker**. Anfragen an Personen laufen nach 7 Tagen ab, automatische nach einer Stunde.
- Limits: 3 Anfragen pro Nachricht, 20 pro Person und Stunde, höchstens 3 Weiterleitungsstufen zwischen Fachagenten. Drei unbeantwortete Anfragen an denselben Agenten blockieren weitere, bis eine beantwortet, abgelaufen oder abgebrochen ist.
- **Fremde Inhalte wirken nach:** Solange die Antwort eines anderen Agenten (oder eine Antwort nach Internetinhalten, Mails oder Terminen) im Gesprächsverlauf steht, legt das System E-Mails an andere als die Person selbst, neue Erinnerungen, verändernde Tools und neue Agent-Anfragen der Person erst zur ausdrücklichen Freigabe per Button vor. Das endet von selbst, wenn das Gespräch weitergelaufen ist (*Nachrichten im Verlauf*, Standard 10). In Erinnerungen bleibt es in dieser Zeit gesperrt.

### Computer für Agenten (Computer-Use)

Ein **Computer** ist ein eigener Linux-Desktop (Firefox, Openbox, Xvfb) in einem Docker-Container. Ein Agent bedient ihn selbst: Er sieht Screenshots, klickt, tippt, drückt Tasten, scrollt und führt, falls erlaubt, Shell-Befehle aus. So lassen sich Webseiten und Web-Anwendungen nutzen, für die es keine Schnittstelle (MCP) gibt. Die Technik steht in [computer-use.md](computer-use.md).

**Einschalten.** Computer-Use ist standardmäßig **aus**: Es braucht einen zweiten Dienst mit Docker-Socket (siehe „Sicherheit“), ein großes Image und viel Arbeitsspeicher.

```bash
./setup.sh --computers        # einschalten (Dienst „computers“, Image des Desktops wird bereitgestellt)
./setup.sh --no-computers     # ausschalten
```

- `setup.sh` prüft, dass `/var/run/docker.sock` existiert. Beim Einschalten holt es die Images `<Image>:<Version>-computers` (Manager) und `<Image>:<Version>-computer` (Desktop, rund 400 MB Download). Bei einer Installation aus dem Quellcode baut es sie selbst, das dauert einige Minuten. Ohne Internet: Offline-Paket `zorma-computer-images-<version>.tar.gz` (siehe §2). Bei einer eigenen Registry müssen beide Images dort liegen.
- Die Wahl bleibt bei `./setup.sh update` und `./setup.sh` erhalten. Der Updater (`--updater`) ist davon unabhängig.
- Ausschalten entfernt die Container der Computer. Ihre **Volumes bleiben** (Browser-Profile, Anmeldungen). Löschen: `docker volume rm $(docker volume ls -q --filter label=zorma.computer)`.
- Obergrenzen des Dienstes stehen in der `.env`, auskommentiert mit den Standardwerten: `ZORMA_COMPUTERS_MAX` (5 Computer-Container gleichzeitig), `ZORMA_COMPUTERS_MAX_CPUS` (4 Kerne je Computer), `ZORMA_COMPUTERS_MAX_MEMORY_MB` (8192 MB je Computer). Die Werte im Dashboard dürfen sie nicht überschreiten.

**Einrichten im Dashboard.**
1. Unter **Computer** › *Computer hinzufügen* einen Computer anlegen. Das startet noch nichts. Ist der Dienst nicht erreichbar (nicht eingeschaltet oder gestoppt), steht oben ein Hinweis. Anlegen und Bearbeiten gehen trotzdem, Starten nicht.
2. Einstellungen:

| Einstellung | Bedeutung |
|---|---|
| Name, Kurzname, Beschreibung | Der Kurzname (Kleinbuchstaben, Ziffern, Bindestriche) lässt sich später nicht ändern. |
| Auflösung | Bildschirmgröße des Desktops (1024×768 bis 1920×1080, Standard 1280×800). Größere Bildschirme kosten mehr Rechenzeit. Die Bilder für das Modell sind höchstens 1280 Pixel breit. |
| CPU-Kerne, Arbeitsspeicher | Limits des Containers (Standard 2 Kerne, 2048 MB). |
| Stoppen nach Leerlauf (Minuten) | Nach so langer Nichtbenutzung stoppt der Server den Container (Standard 15). Eine offene Live-Ansicht zählt als Benutzung. |
| Höchstzahl Schritte pro Anfrage | Wie viele Modell-Züge mit Tools eine Anfrage haben darf (5–100, Standard 30; sonst gelten 8). |
| Aktiv | Deaktivierte Computer werden gestoppt und nicht angeboten. |
| Bestätigung per Button | Siehe „Bestätigung“ (Standard an). |
| Shell-Befehle erlauben | Das Tool `computer_exec` (Standard aus). |

   Auflösung, CPU, RAM und Shell wirken beim **nächsten Start**: Der Dienst erstellt den Container dann neu, das Volume (Browser-Profil, Dateien) bleibt. Dasselbe gilt für die Zeitzone unter *Einstellungen › Chat*, in der die Uhr des Desktops läuft.
3. Beim Agenten im Reiter **Tools** unter *Computer* den Computer auswählen. **Ein Computer gehört höchstens einem Agenten**, schon vergebene sind in der Liste ausgegraut. Wird der Computer gelöscht, verliert der Agent die Zuordnung.
4. Der Computer startet **bei Bedarf**: mit der ersten Aktion eines Agenten oder mit *Starten* im Dashboard. Der erste Start dauert einige Sekunden. Nach der eingestellten Leerlaufzeit stoppt der Server ihn wieder; das Browser-Profil bleibt erhalten.

**Voraussetzungen an das Modell.** Der Agent braucht ein Chat-Modell mit **Bildeingabe (Vision)** und **Tool-Calling**. Ohne Bildeingabe lehnt der Endpunkt die Screenshots ab, die Anfrage endet dann mit einer Fehlermeldung im *Protokoll*. Je besser das Modell Oberflächen lesen und Koordinaten treffen kann, desto zuverlässiger arbeitet der Agent. Screenshots gehen nur an den eingetragenen KI-Endpunkt und werden **nirgends gespeichert**, auch nicht im Protokoll. Im Protokoll steht jede Aktion als Tool-Aufruf mit Server `computer`.

**Live-Ansicht und Anmelden von Hand.** Bei einem laufenden Computer zeigt *Live-Ansicht* den Bildschirm in Echtzeit (noVNC im Browser). Zunächst ist sie **nur Ansicht**. Mit *Selbst steuern* übernimmt man Maus und Tastatur, z. B. um sich auf einer Webseite einmal von Hand anzumelden. Die Sitzung bleibt im Browser-Profil des Computers erhalten, der Agent muss dann keine Zugangsdaten kennen. Die Live-Ansicht verlangt eine Admin-Anmeldung am Dashboard. Lässt sich die Verbindung nicht aufbauen, zeigt das Dashboard stattdessen ein Standbild, das sich aktualisieren lässt. Meist fehlt dann im Reverse Proxy die WebSocket-Weiterleitung (siehe unten).

**Bestätigung.** Mit eingeschalteter *Bestätigung per Button* (Standard) gilt:
- Die Nutzung des Computers gibt die anfragende Person **pro Anfrage** frei, nicht pro Klick. Der erste Computer-Zugriff einer Anfrage wird zurückgehalten und mit **Bestätigen** und **Abbrechen** vorgelegt (Ablauf wie unter „Bestätigung per Button für verändernde Tools“, Freigabe gilt 15 Minuten). Nach dem Klick bedient der Agent den Computer bis zum Schritt- bzw. Zeitlimit ohne weitere Rückfrage. Die zurückgehaltene Aktion selbst wird nicht ausgeführt, weil sich der Bildschirm inzwischen geändert haben kann: Der Agent sieht erst den aktuellen Bildschirm.
- **Shell-Befehle** (`computer_exec`) werden **einzeln** mit dem echten Befehl vorgelegt, auch in einer freigegebenen Anfrage.
- In **automatischen Läufen** (Erinnerungen, geplante Aufgaben, *Ausprobieren* im Dashboard) kann niemand bestätigen. Der Computer bleibt dort gesperrt, der Agent meldet das ehrlich. Soll eine Erinnerung den Computer nutzen, muss *Bestätigung per Button* an diesem Computer **aus** sein. Das nur für Agenten tun, deren Erinnerungen vertrauenswürdig sind.
- Mit ausgeschalteter Bestätigung bedient der Agent den Computer sofort.

**Grenzen.**
- Pro Anfrage höchstens *Höchstzahl Schritte* Modell-Züge (Standard 30) und höchstens 6 Computer-Aktionen pro Zug. Zusätzlich gilt ein **Zeitbudget von 150 Sekunden** pro Anfrage, weil die Kanäle höchstens drei Minuten auf eine Antwort warten. Ist ein Limit erreicht, fasst der Agent zusammen, was erledigt und was offen ist. Die Person kann ihn bitten weiterzumachen.
- Ein Computer bedient **eine Anfrage nach der anderen**. Eine zweite Anfrage wartet bis zu 20 Sekunden, dann meldet der Agent, dass der Computer gerade verwendet wird.
- Für lange Aufgaben (mehrere Minuten) ist das Feature nicht gedacht.
- Es gibt keine Datei-Übertragung zwischen Chat und Computer. Der Agent kann nur Webseiten bedienen und, mit erlaubter Shell, Dateien im Container anlegen.

**Sicherheit.** Lesen Sie diesen Abschnitt, bevor Sie Computer-Use einschalten.
- **Zweiter Dienst mit Docker-Socket.** Der Dienst `computers` (`deploy/computers`) bekommt wie der Updater `/var/run/docker.sock`, und das bedeutet faktisch Root-Rechte auf dem Host. Er ist deshalb eng gefasst: nur im Docker-Netz erreichbar (Anmeldung mit dem `INTERNAL_API_TOKEN`), eine kleine feste Menge an Anfragen, ausschließlich Container aus dem festen Image `ZORMA_COMPUTER_IMAGE`, Obergrenzen für Anzahl, CPU und RAM, Zugriff nur auf eigene, per Label markierte Container. Er läuft selbst mit `read_only`, `cap_drop: ALL` und `no-new-privileges`. Server und Worker bekommen den Socket **nicht**. Wer das Risiko nicht tragen will, lässt Computer-Use aus.
- **Der Computer gilt als nicht vertrauenswürdig.** Webseiten, Pop-ups und Dateien auf dem Bildschirm können das Modell zu Aktionen verleiten, die die Person nicht wollte (Prompt-Injection). Das lässt sich nicht vollständig verhindern. Gegenmaßnahmen sind die Freigabe pro Anfrage, Schritt- und Zeitlimit, das Protokoll und die Live-Ansicht, aber kein Ersatz für vorsichtige Einrichtung: **Nur Konten mit geringen Rechten im Browser anmelden**, am besten eigene Konten für den Agenten, und Computer nur Agenten mit passendem Nutzerkreis geben. Im Container liegen keine Geheimnisse des Stacks, und er erreicht weder Datenbank noch Mail-Dienst noch Updater noch den Manager. Erreichbar ist nur der öffentliche Port des Servers (`server:8080`), dort verlangt jede Route eine Anmeldung.
- **Der Container ist gehärtet:** nicht privilegiert, keine Capabilities, `no-new-privileges`, Benutzer 1000, Dateisystem nur lesbar (beschreibbar sind nur das Home-Volume und `/tmp`), keine Host-Verzeichnisse und Geräte, Limits für CPU, RAM und Prozesse. Restrisiko bleiben Lücken in Kernel und Browser. Jede Version baut die Images mit aktuellen Paketen neu: Updates einspielen.
- **Geteilter Zustand.** Alle, die den Agenten nutzen dürfen, teilen sich dessen Browser samt Anmeldungen, und der Agent kann Wissen aus dem Chat in fremde Seiten eintippen. Das entspricht den Rechten bei MCP-Tools und E-Mail (siehe §4).
- **Bildschirminhalte verlassen das Haus**, wenn der KI-Endpunkt ein externer Anbieter ist: Jeder Screenshot geht dorthin. Bei vertraulichen Inhalten einen Endpunkt im eigenen Netz nutzen.
- **Shell-Befehle** sind standardmäßig aus und doppelt abgesichert (Tool nicht angeboten, der Computer lehnt sie ab). Es gibt kein Terminal-Programm und keine Root-Rechte im Container. Mit erlaubter Shell kann der Agent im Container aber alles, auch Verbindungen ins Netz aufbauen. Nur einschalten, wenn nötig, und mit Bestätigung.
- **Ausgehender Verkehr ist nicht gefiltert.** Die Computer hängen im Docker-Netz `zorma_computers` und erreichen **das Internet, das Netz des Kunden und den Docker-Host**. Das ist gewollt (z. B. Intranet-Seiten bedienen), muss aber bewusst sein. Empfehlung: den Verkehr der Computer per Firewall auf das Nötige beschränken, z. B. mit Regeln in der Kette `DOCKER-USER`, die für das Subnetz des Netzes `zorma_computers` (`docker network inspect zorma_computers`) interne Netze, die Adresse des Docker-Hosts und die Cloud-Metadaten (`169.254.169.254`) sperren und nur gewünschte Ziele erlauben. Beispiel für einen Host mit `iptables` (Subnetz und Ziele anpassen):

```bash
SUBNET=$(docker network inspect zorma_computers -f '{{(index .IPAM.Config 0).Subnet}}')
iptables -I DOCKER-USER -s "$SUBNET" -d 10.0.0.0/8 -j DROP        # internes Netz sperren
iptables -I DOCKER-USER -s "$SUBNET" -d 10.0.5.20 -p tcp --dport 443 -j ACCEPT   # …bis auf bestimmte Ziele
```

  Zwischen den Computern ist Verkehr möglich, jeder verlangt aber sein eigenes Token. Mehrere Stacks auf einem Docker-Host teilen sich das Netz `zorma_computers` und werden nicht unterstützt.

**Reverse Proxy mit WebSocket.** Die Live-Ansicht läuft als WebSocket über `wss://<dashboard>/api/v1/computers/<id>/vnc`. Der Reverse Proxy muss WebSockets durchlassen, sonst zeigt das Dashboard nur das Standbild. Bei nginx:

```nginx
location /api/v1/computers/ {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_read_timeout 3600s;
}
```

Caddy und Traefik reichen WebSockets von selbst durch. Der Server prüft Sitzung und `Origin` (der `Host` muss zur aufrufenden Seite passen) und trennt die Ansicht nach 30 Minuten, das Dashboard verbindet dann neu. Der Proxy muss `Host` bzw. `X-Forwarded-Host` unverändert weitergeben.

**Fehlersuche.**
- *„Der Computer-Dienst ist nicht erreichbar“:* `./setup.sh status` prüfen, ob `computers` läuft. Ist er nicht eingeschaltet, `./setup.sh --computers`. Log: `./setup.sh logs computers`.
- *„Das Computer-Image … ist auf diesem Server nicht vorhanden“:* `./setup.sh --computers` bzw. bei Offline-Betrieb mit `--images zorma-computer-images-<version>.tar.gz` erneut ausführen. Der Dienst lädt keine Images selbst.
- *„Es sind höchstens n Computer erlaubt“:* nicht benötigte Computer stoppen bzw. löschen oder `ZORMA_COMPUTERS_MAX` in der `.env` erhöhen (und `./setup.sh` ausführen).
- *Computer startet nicht oder bricht ab:* `lastError` steht an der Karte im Dashboard („Wegen Speichermangel beendet“: mehr Arbeitsspeicher einstellen). Details: `docker logs zorma-computer-<id>` (die ID zeigt `docker ps -a --filter label=zorma.computer`).
- *Agent meldet, der Computer werde verwendet:* Eine andere Anfrage belegt ihn. Eine Belegung verfällt von selbst nach etwa 90 Sekunden, falls der Server dazwischen abgestürzt ist. *Stoppen*, *Zurücksetzen* und *Löschen* im Dashboard bieten bei Belegung an, es trotzdem zu tun.
- *Anfrage endet mit „Das Modell hat den Screenshot nicht angenommen“:* Das Modell kann keine Bilder. Ein Modell mit Vision wählen.

**Aufräumen.** *Zurücksetzen* im Dashboard löscht Container **und** Volume (Browser-Profil, Anmeldungen, Dateien); der Computer bleibt angelegt und startet beim nächsten Gebrauch frisch. *Löschen* entfernt zusätzlich den Computer aus dem Dashboard. Ist der Dienst nicht erreichbar, lässt sich ein Computer nur mit `force` löschen, dann bleiben Container und Volume zurück (`docker rm -f zorma-computer-<id>`, `docker volume rm zorma-computer-<id>-home`). Verwaiste Container stoppt der Server von selbst.

### Mobile App

Die App für iOS und Android ist ein Kanal wie Telegram: Nutzer chatten mit den Agenten, schicken Sprachnachrichten, diktieren und nehmen längere Besprechungen auf. Agenten, Wissen und Rechte sind dieselben wie in den anderen Kanälen. In der App gibt es nichts einzurichten, alles Fachliche steht im Dashboard.

**Einrichten**
1. Unter *Sprache & App* den Schalter **Mobile App erlauben** einschalten. Ausgeschaltet weist der Server alle Anmeldungen und laufenden Sitzungen der App ab.
2. Unter *Nutzer & Gruppen* bei jeder Person, die die App nutzen soll, **E-Mail-Adresse und Passwort** eintragen (*Bearbeiten › Passwort für App und Dashboard*, mindestens 10 Zeichen). Das Passwort gilt für alle Rollen. Ins Dashboard kommen weiterhin nur Admins; normale Nutzer brauchen das Passwort nur für die App.
3. Die Nutzer erhalten Server-Adresse, E-Mail und Passwort und melden sich in der App an:

| Feld in der App | Eintrag |
|---|---|
| Server-Adresse | öffentliche Adresse des Dashboards, z. B. `https://agenthelper.firma.de` (die Seite *Sprache & App* zeigt sie zum Kopieren) |
| Benutzername | E-Mail-Adresse des Nutzers (Groß-/Kleinschreibung egal) |
| Passwort | das unter *Nutzer & Gruppen* vergebene Passwort |

Beim ersten Anmelden verknüpft sich die App automatisch mit dem Nutzer; ein Verknüpfungs-Code ist nicht nötig. Die Sitzung hält 90 Tage und verlängert sich bei Nutzung.

**Gemeldete Antworten:** Hält eine Person in der App eine Antwort gedrückt, kann sie sie als anstößig oder falsch melden (Pflicht für KI-Apps bei Google Play). Die Meldungen stehen unter *Sprache & App › Gemeldete Antworten* mit Frage, Antwort, Agent und Grund. Anweisungen oder Wissen des Agenten anpassen und die Meldung dann als *Erledigt* markieren.

**Geräte verwalten:** Unter *Nutzer & Gruppen › Bearbeiten* stehen die angemeldeten Geräte einer Person (Gerätename, Plattform, zuletzt aktiv). *Abmelden* beendet die Sitzung sofort, z. B. bei einem verlorenen Handy. Die Anmeldung ist wie beim Dashboard gegen häufiges Raten gesichert.

**Erreichbarkeit:** Die App spricht direkt mit dem Server (`/api/app/v1`), nicht über Teams, Telegram oder Discord. Die Server-Adresse muss vom Handy aus erreichbar sein, entweder aus dem **Internet** oder über ein **VPN** (dann reicht ein interner Name). Im Firmen-WLAN allein funktioniert die App unterwegs nicht.
- **HTTPS ist dringend empfohlen.** Ohne HTTPS laufen Passwort, Chat und Audio unverschlüsselt durchs Netz, und iOS bzw. Android blockieren unverschlüsselte Verbindungen teilweise.
- Dafür einen **Reverse Proxy** (nginx, Caddy, Traefik …) mit Zertifikat vor das Dashboard setzen und den Server nur lokal lauschen lassen (`ZORMA_HTTP_BIND=127.0.0.1:8080`, siehe §2). Der Proxy leitet die ganze Adresse an Port 8080 weiter. Das Dashboard und die App-Schnittstelle liegen unter derselben Adresse. Der Proxy soll die Adresse des Aufrufers als letzten Eintrag an `X-Forwarded-For` anhängen (nginx: `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`, Caddy und Traefik tun das von selbst) – daran misst die Bremse gegen Passwort-Raten die Fehlversuche je Adresse. Unabhängig davon sperrt AgentHelper ein Konto nach 20 Fehlversuchen in 15 Minuten vorübergehend für die App-Anmeldung.
- Der Proxy muss **lange Anfragen** zulassen: Eine Antwort des Agenten kann bis zu drei Minuten dauern, ein Audio-Upload ist bis zu 25 MB groß. Bei nginx z. B. `proxy_read_timeout 300s;` und `client_max_body_size 30m;`.
- Wer das Dashboard nur intern anbieten will, kann den Pfad `/api/app/` getrennt veröffentlichen. Das Dashboard und alle Admin-Pfade (`/api/v1/`) sollten dann nicht aus dem Internet erreichbar sein.

**Datenschutz**
- Aufnahmen und Sprachnachrichten werden auf dem Server unter `./data/uploads/app-audio` gespeichert, damit sie in der App wieder abspielbar sind. Das gesprochene Vorlesen (Sprachausgabe) wird in `./data/uploads/app-tts` zwischengespeichert. Beides gehört zum Backup (`./setup.sh backup`) und ist nur für den jeweiligen Nutzer abrufbar.
- Für die Umwandlung in Text geht das Audio an den **eingetragenen Sprach-Endpunkt** (der KI-Endpunkt aus *KI-Modelle* oder ein eigener unter *Sprache & App*). Zum Vorlesen geht der Antworttext dorthin. Bei einem externen Anbieter (z. B. OpenAI) verlassen Audio und Texte also das Firmennetz. Wer das nicht möchte, nutzt einen eigenen Dienst im Haus (siehe „Sprache“).
- Der Chatverlauf der App liegt wie bei den anderen Kanälen in der Datenbank und erscheint im *Protokoll*.
- Die Schnittstelle der App ist in [app-api.md](app-api.md) beschrieben.

### Sprache

Unter *Sprache & App* wird festgelegt, wie der Server Audio verarbeitet. Beides ist optional und unabhängig: Ohne Modell steht die jeweilige Funktion in der App nicht zur Verfügung.

| Einstellung | Bedeutung |
|---|---|
| **Spracherkennung (Modell, Sprache)** | Wandelt Sprachnachrichten, Diktat und Aufnahmen in Text um (`/v1/audio/transcriptions`). Modell leer = aus. Sprache als Code (`de`), leer = automatisch erkennen. |
| **Sprachausgabe (Modell, Stimme, Tempo)** | Liest Antworten vor (`/v1/audio/speech`). Modell leer = aus. Tempo 0,5 bis 2. Ergebnisse werden zwischengespeichert. |
| **Maximale Länge einer Aufnahme** | Standard 60 Minuten. Zusätzlich gilt das Größenlimit des Sprachdienstes (OpenAI: 25 MB je Datei). |
| **Eigener Endpunkt** | Optional. Leer = der KI-Endpunkt aus *KI-Modelle* (Adresse und API-Key). Mit eigener Adresse, API-Key und den erweiterten Verbindungsoptionen (interne IP, SSL-Fehler ignorieren, siehe „Interne Adressen“) nutzen beide Funktionen stattdessen diesen Dienst. |

Der Endpunkt muss **OpenAI-kompatibel** sein. Beispiele:
- **OpenAI:** Spracherkennung `whisper-1`, `gpt-4o-transcribe` oder `gpt-4o-mini-transcribe`; Sprachausgabe `tts-1`, `tts-1-hd` oder `gpt-4o-mini-tts`; Stimme z. B. `alloy`, `nova`, `onyx`. Der Endpunkt ist `https://api.openai.com/v1` mit einem API-Key.
- **Im eigenen Haus:** z. B. [Speaches](https://github.com/speaches-ai/speaches) (Spracherkennung mit Whisper, auch Sprachausgabe) oder [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI) (Sprachausgabe, Modell `kokoro`, Stimmen wie `af_heart`). Beide laufen als Docker-Container und bieten die OpenAI-Routen unter `/v1`. Modell- und Stimmnamen sind die des jeweiligen Dienstes. Ein Dienst im selben Docker-Netz ist über seinen Containernamen erreichbar, z. B. `http://speaches:8000/v1`.
- **LLM Hub:** Das Gateway leitet die Audio-Routen an den dort eingetragenen Anbieter weiter. Die Adresse endet auf `/api/v1`. Modellnamen sind die in LLM Hub angelegten Namen, und der API-Key muss diese Modelle nutzen dürfen – sonst meldet der Test „Nicht gefunden – das Modell gibt es auf dem Endpunkt nicht“. Die Stimme muss zum Anbieter dahinter passen.

Über **Modelle abrufen** holt das Dashboard die Sprachmodelle des Endpunkts und bietet sie in den Auswahlfeldern an; LLM Hub nennt dabei auch die Stimmen je Modell.
- Ein reiner **LLM-Endpunkt** (z. B. vLLM oder Ollama) bietet diese Routen meist nicht. Dann hier einen eigenen Sprach-Endpunkt eintragen.

*Verbindung testen* schickt einen kurzen Beispielton an die Spracherkennung und lässt die Sprachausgabe einen Satz sprechen. Der Test nutzt die Werte aus dem Formular, auch ungespeicherte, und speichert nichts. Schlägt ein Teil fehl, zeigt der Test die Fehlermeldung des Endpunkts, z. B. bei falschem Modellnamen oder fehlenden Routen.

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

Auch **Computer** sind getrennt davon: Ein Agent bedient seinen Computer mit dessen Anmeldungen, nicht mit den Rechten der fragenden Person, und alle Nutzer des Agenten teilen sich den Browser (siehe „Computer für Agenten“).

Das gilt auch für **E-Mails**: Ein Agent mit Adresse verschickt im Namen dieser Adresse, nicht mit den Rechten der fragenden Person. Wer den Agenten nutzen darf, kann ihn also auch zum Schreiben auffordern. Adressen sollten daher nur Agenten mit passendem Nutzerkreis bekommen, am besten zusammen mit einer Liste erlaubter Empfänger-Domains.

**Anfragen zwischen Agenten** ändern daran nichts: Bearbeitet ein Fachagent automatisch die Anfrage eines anderen Agenten, gilt die Schnittmenge aus seinen Bereichen und denen der Person, in deren Auftrag gefragt wird – nie mehr, als sie bei einer direkten Frage bekäme. Der persönliche Agent einer anderen Person gibt von sich aus nichts heraus; über die Antwort entscheidet seine Besitzerin bzw. sein Besitzer (siehe „Agent-Kommunikation“).

Jede Anfrage wird mit den verwendeten Bereichen, Quellen, Tools und Tokens im *Protokoll* festgehalten.

## 5. Kanäle einrichten

Die Chat-Kanäle Telegram, Discord und Teams laufen im Dienst `gateway`. Aktiviert und konfiguriert werden sie im Dashboard unter **Kanäle**. Dort stehen die folgenden Schritte auch als Kurzanleitung. Die Mobile App ist ein vierter Kanal, wird aber unter *Sprache & App* eingerichtet und läuft im normalen Server (siehe „Mobile App“ in §3).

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
1. **App-Registrierung:** unter *Einstellungen › Microsoft 365* eintragen und *Verbindung testen* (siehe §3). Dieselbe App kann auch für die Anmeldung am Dashboard dienen. Wer von einer älteren Version kommt: Die bisherigen Teams-Zugangsdaten werden beim Update automatisch dorthin übernommen.
2. **Azure-Portal › Azure Bot** anlegen: Typ „Single Tenant“ mit derselben App-ID. Als Messaging-Endpunkt die Adresse eintragen, die das Dashboard anzeigt (`https://<öffentlicher-host>/api/messages`). Unter *Kanäle* **Microsoft Teams** aktivieren.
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
# Mails der Agenten landen nicht im Internet, sondern in Mailpit: http://localhost:8025
# Computer-Use ohne Docker-Zugriff: Der Fake-Computer (tools/fake-computer.ts, Port 11700) bietet die Steuer-API ohne Desktop.
# Unter Computer einen Computer anlegen, im Agenten zuweisen und schreiben: „Öffne bitte die Webseite …“. Die Aktionen stehen im Protokoll.
# Echte Computer im Dev-Stack: docker build -t zorma-agents:dev-computer deploy/computer, Profil „computers“ einschalten, COMPUTER_DEV_URL= (leer) setzen.
# Agent-Anfragen mit dem Fake-LLM: zwei Agenten anlegen (einer „darf anfragen“, einer „erreichbar“) und schreiben:
# „Frag den Agenten <kurzname>: Welche Angebote sind offen?“ bzw. als Besitzer eines persönlichen Agenten „Antworte: Donnerstag passt.“
# Internet ohne Internet: Fake-Web (tools/fake-web.ts, Port 11800). Unter Internet: Anbieter SearXNG, Adresse http://fake-web:11800; für Webseiten abrufen
# zusätzlich „Interne Netze erlauben“ einschalten und Port 11800 erlauben (nur für die Entwicklung!). Testseiten: /seiten/artikel, /seiten/injektion, /seiten/gross …
pnpm --filter @zorma/dashboard dev   # Dashboard mit Hot Reload, Proxy auf den Server (Port 18080)
```

## 8. Releases

Ein Git-Tag wie `v1.2.0` startet [.github/workflows/release.yml](../.github/workflows/release.yml):

1. Image bauen und als `ghcr.io/getzorma/agenticsupport:1.2.0` (und `:latest`) pushen. Dazu kommen das Image des Mail-Dienstes aus `deploy/mail`, getaggt als `ghcr.io/getzorma/agenticsupport:1.2.0-mail` (und `:latest-mail`), das Image des Updaters aus `deploy/updater` als `…:1.2.0-updater` sowie die beiden Images für Computer-Use: der Manager aus `deploy/computers` als `…:1.2.0-computers` (und `:latest-computers`) und der Desktop aus `deploy/computer` als `…:1.2.0-computer` (und `:latest-computer`). Es entsteht kein eigenes Container-Paket.
2. `scripts/build-installer.sh` erzeugt die Kunden-`setup.sh`: Vorlage `scripts/setup.sh` mit eingebetteter `docker-compose.yml`, fester Image-Version und Update-Adresse.
3. Offline-Pakete erzeugen: `zorma-images-1.2.0.tar.gz` (App-, Mail- und Updater-Image sowie Postgres) und `zorma-computer-images-1.2.0.tar.gz` (Manager- und Desktop-Image für Computer-Use).
4. GitHub-Release mit `setup.sh` und den Offline-Paketen veröffentlichen.

Damit Kunden ohne Login installieren können, müssen das Container-Paket und die Releases öffentlich sein. Sonst beim Kunden einmal `docker login ghcr.io` mit einem Lese-Token ausführen und `setup.sh` selbst übergeben (`./setup.sh update` braucht dann eine erreichbare Release-Adresse). Für GitLab oder eine eigene Registry müssen nur die Schritte 1 und 4 angepasst werden (Schritt 1 für alle Images).
