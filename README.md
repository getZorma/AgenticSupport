<img src="assets/icon.svg" width="64" height="64" alt="">

# AgentHelper by Zorma

KI-Agenten mit **zentraler Wissensdatenbank** für Unternehmen, erreichbar über **Microsoft Teams, Discord und Telegram**. Jede Kundeninstanz läuft **on-premise** als Docker-Compose-Stack und nutzt den **OpenAI-kompatiblen KI-Endpunkt des Kunden**.

- **Ein zentraler Kern** für Wissen, Agenten, Rechte und Protokollierung. Agenten sind Konfigurationen auf diesem Kern: persönlich, für ein Team oder global.
- **Rechte-Schnittmenge:** Ein Agent findet nur Wissen, das sowohl ihm selbst als auch dem fragenden Nutzer zugänglich ist. In Gruppenchats muss es zusätzlich für den Chat freigegeben sein.
- **Alles im Dashboard:** KI-Endpunkt, Kanäle, Agenten, Wissen, Nutzer und Rechte werden im Web-Dashboard eingerichtet. Änderungen greifen ohne Neustart.
- **Tools über MCP:** Externe Systeme (Ticketsystem, CRM, Kalender …) werden als MCP-Server angebunden. Pro Server wird festgelegt, welche Tools freigegeben sind, pro Agent, welche Server er nutzen darf.
- **Skills:** Anleitungen für wiederkehrende Aufgaben werden zentral gepflegt (oder als `SKILL.md` importiert) und Agenten zugewiesen. Der Agent lädt sie erst, wenn sie zur Anfrage passen. Auf Wunsch schreibt er selbst welche – aktiv werden sie erst nach Freigabe.
- **E-Mail-Versand:** Agenten mit eigener Adresse verschicken auf Wunsch E-Mails (nur Text, nur ausgehend) über einen mitgelieferten Postfix-Dienst, optional über einen Relay. Limits, Empfänger-Allowlist, KI-Fußzeile und ein Protokoll im Dashboard begrenzen den Missbrauch.
- **Updates im Dashboard:** Neue Versionen werden unter Einstellungen › Updates angezeigt und mit einem Klick installiert (Datenbank-Backup, neue Images, Neustart). Dafür läuft ein schlanker Updater-Dienst mit Docker-Zugriff, abschaltbar mit `./setup.sh --no-updater`.
- **Computer-Use (optional):** Agenten können einen eigenen Linux-Desktop mit Browser bedienen: Sie sehen den Bildschirm, klicken und tippen. Die Computer laufen als abgeschottete Container und werden im Dashboard angelegt und Agenten zugewiesen. Standardmäßig aus, einschalten mit `./setup.sh --computers`. Dafür läuft ein zweiter Dienst mit Docker-Zugriff, siehe [Betriebshandbuch](docs/betrieb.md#computer-für-agenten-computer-use) und [Spezifikation](docs/computer-use.md).
- **Internet-Zugriff (optional, pro Agent):** Agenten können im Internet recherchieren (Brave Search, Tavily, eigenes SearXNG oder das mitinstallierbare SearXNG, `./setup.sh --searxng`) und Webseiten abrufen. Beides schaltet man pro Agent im Dashboard ein, Anbieter und Grenzen stehen auf der Seite „Internet“. Standardmäßig aus; interne Netze sind gesperrt, Domain-Listen begrenzen den Zugriff. Siehe [Betriebshandbuch](docs/betrieb.md#internet-zugriff-für-agenten) und [Anleitung und Spezifikation](docs/internet-zugriff.md).
- **Persönliche Integrationen (optional):** Jede Person verbindet ihr eigenes Microsoft-365-Konto über einen Einmal-Link im Chat mit ihrem persönlichen Agenten. Der Agent liest dann Kalender und Mails, findet freie Zeiten, legt Termine an und sendet Mails, alles Schreibende erst nach Bestätigung per Button. Zugriff gibt es nur im Direktchat mit der Besitzerin bzw. dem Besitzer, nie in Gruppenchats. Bereiche schaltet der Admin unter Einstellungen › Microsoft 365 frei. Siehe [Betriebshandbuch](docs/betrieb.md#persönliche-integrationen-microsoft-365-für-persönliche-agenten).
- **Agent-Kommunikation (optional, pro Agent):** Agenten schicken sich Aufgaben und Anliegen. Ein Fachagent (z. B. Vertrieb) bearbeitet die Aufgabe automatisch mit den Rechten der anfragenden Person, das Ergebnis erscheint von selbst im Chat. Der persönliche Agent einer anderen Person legt ihr das Anliegen nur vor; zurück geht, was sie per Button freigibt. Wer wen anfragen darf, steht beim Agenten; alle Anfragen stehen im Protokoll „Agent-Anfragen“. Standardmäßig aus. Siehe [Betriebshandbuch](docs/betrieb.md#agent-kommunikation) und [Anleitung und Spezifikation](docs/agent-kommunikation.md).
- **Wissensquellen:** Datei-Upload (Markdown, Text, HTML, PDF, DOCX) und Wiki.js, indexiert in Postgres mit pgvector. Die Suche kombiniert Vektor- und Volltextsuche, Antworten kommen mit Quellenangaben.

## Struktur

```
apps/server            Dashboard-Auslieferung, Admin-API, Nachrichten-API, Agent-Runtime
apps/dashboard         Web-Dashboard (React)
apps/worker            Indexierung, Wiki.js-Sync (Cron)
apps/gateway           betreibt die Kanal-Adapter, gesteuert über das Dashboard
apps/adapter-*         Teams, Discord, Telegram
packages/core          Domänenlogik, DB-Migrationen, Wissen, Rechte, Router
packages/channel-sdk   Nachrichtenformat und Client für die Adapter
deploy/mail            Postfix-Image für den E-Mail-Versand der Agenten
deploy/updater         Updater-Dienst für Updates aus dem Dashboard
deploy/computers       Manager-Dienst für Computer-Use (erstellt die Desktop-Container, nur mit Profil „computers“)
deploy/computer        Image des Desktop-Containers (Xvfb, Firefox, Steuer-API) für Computer-Use
deploy/searxng         Inkludiertes SearXNG für die Websuche (nur mit Profil „searxng“)
tools/fake-llm.ts      OpenAI-kompatibler Fake für Entwicklung und Tests
tools/fake-mcp.ts      Demo-MCP-Server für Entwicklung und Tests
tools/fake-computer.ts Fake-Computer (Steuer-API ohne Desktop) für Entwicklung und Tests
tools/fake-web.ts      Fake-Suchanbieter (SearXNG-Format) mit Testseiten für Entwicklung und Tests
tools/fake-m365.ts     Fake für Microsoft Entra ID und Graph (Anmeldung, Kalender, Mail) für Entwicklung und Tests
```

## Schnellstart

```bash
# beim Kunden: nur die setup.sh aus dem Release – sie bringt docker-compose.yml und .env selbst mit
curl -fsSLO https://github.com/getZorma/AgenticSupport/releases/latest/download/setup.sh && bash setup.sh

# im Repository (baut das Image aus dem Quellcode)
./scripts/setup.sh
```

## Mitarbeit

`pnpm install` aktiviert die Git-Hooks aus `.githooks/` (`core.hooksPath`). Der `commit-msg`-Hook lehnt Commit-Messages
mit Co-Author- oder „Generated with“-Zeilen und Werkzeughinweisen ab; im Ausnahmefall `git commit --no-verify`.

## Dokumentation

- [Betriebshandbuch](docs/betrieb.md): Installation, Einrichtung im Dashboard, Kanäle
- [Architekturkonzept](docs/architektur-konzept.md)
- [Dashboard-API](docs/dashboard-api.md)
- [Internet-Zugriff](docs/internet-zugriff.md): Einrichtung für Betreiber und Spezifikation der Websuche und des Webabrufs für Agenten
- [Agent-Kommunikation](docs/agent-kommunikation.md): Einrichtung für Betreiber und Spezifikation der Anfragen von Agent zu Agent
- [Computer-Use](docs/computer-use.md): Spezifikation für Computer, die Agenten bedienen
- [App-API](docs/app-api.md): Schnittstelle der Mobile-App (Kanal „App“)
- [Recherche bestehender Agent-Frameworks](docs/recherche-agent-frameworks.md)
