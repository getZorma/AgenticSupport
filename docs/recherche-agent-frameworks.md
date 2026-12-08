# Recherche: Bestehende KI-Agent-Frameworks

Stand: 07.12.2026. GitHub-Sterne und Aktivität wurden am selben Tag per GitHub-API abgefragt.

## Kurzfassung

Der Markt teilt sich grob in drei Kategorien:

1. **„Persönliche/Team-Agenten“ als fertiges Produkt** (self-hosted): Rakazo, OpenClaw, Hermes Agent.
   Jeder Bot hat Gedächtnis, Routinen, Tools und oft einen eigenen Rechner bzw. eine Sandbox. Nutzer chatten über eine App oder einen Messenger mit ihm.
2. **Visuelle Workflow-/Low-Code-Plattformen mit Agent-Bausteinen**: n8n, Dify, Langflow, Activepieces (Flowise ist inzwischen archiviert).
   Der Agent ist hier ein Knoten in einem Workflow und wird über Trigger und Integrationen gesteuert.
3. **Code-Frameworks/SDKs**: LangGraph, CrewAI, OpenAI Agents SDK, Google ADK, Microsoft Agent Framework, Pydantic AI, Mastra, Agno, smolagents, LlamaIndex.
   Diese Bibliotheken dienen dazu, eigene Agenten zu programmieren.

Was alle aktuellen Kandidaten gemeinsam haben: **MCP** als Standard für Tool-Anbindung, freie Modellwahl (BYO-Key, OpenRouter, lokale Modelle) und Self-Hosting.

---

## 1. Persönliche bzw. Team-Agenten (Produkte)

| Projekt | Sterne | Lizenz | Sprache | Kernidee |
|---|---|---|---|---|
| [OpenClaw](https://github.com/openclaw/openclaw) | ~396k | MIT | TypeScript | Persönlicher Assistent auf eigener Hardware, in 20+ Messengern erreichbar |
| [Hermes Agent](https://github.com/NousResearch/hermes-agent) (Nous Research) | ~269k | MIT | Python | Selbstlernender Agent, der aus Erfahrung eigene Skills erstellt |
| [Rakazo](https://github.com/elie222/rakazo) | ~11k | Apache-2.0 | TypeScript | „AI teammates you own“: mehrere Bots mit eigenem Rechner, Gruppen-Chats |

### Rakazo
- Bezeichnet sich als Open-Source-, self-hosted Alternative zu „Grok Bot“, OpenClaw, Hermes Agent u. a. Seit 08/2026 öffentlich, sehr aktiv.
- **Features:** Jeder Bot hat einen Job und ein eigenes Gedächtnis. Routinen laufen per Zeitplan, E-Mail oder Webhook. Jeder Bot bekommt einen **eigenen Computer** (Browser, Terminal, Desktop) mit „Take-over“ für Logins. Dazu kommen Gruppen-Chats, in denen Bots per @-Mention zusammenarbeiten, Delegation und Subagents, „Pages“ (vom Bot gebaute Dashboards und Docs, per Link teilbar) sowie Voice.
- **Integrationen:** Composio, Pipedream Connect oder DigitalOcean Action Gateway (optional), dazu eigene HTTPS-MCP-Server und OpenAPI-Tools. stdio-MCP lässt sich nur per Allowlist aktivieren.
- **Sandboxes:** Docker lokal oder Remote-Anbieter (E2B, Daytona, Novita, Railway, DigitalOcean …).
- **Stack:** TypeScript, Postgres mit Row-Level-Security, Prisma, Docker Compose. Clients für Web, Electron-Desktop, iOS und Android (Expo).
- Hat bereits Forks und Ableger (z. B. CogineBot), eine Android-Community-App und eine Prompt-Directory (botdirectory.ai).

### OpenClaw
- Ein lokales **Gateway** dient als Control-Plane für Sessions, Tools, Events und Channels. Erreichbar ist der Assistent über WhatsApp, Telegram, Slack, Discord, Signal, iMessage, Teams usw.
- Modelle und auch Agent-Harnesses (Cloud-Anbieter und lokale Modelle) sind als Plugins austauschbar. Es gibt Skills, Plugins und einen Marktplatz (ClawHub).
- Betrieben wird das Projekt von der OpenClaw Foundation (501(c)(3)), ohne Bezahl-Tier. Sicherheitsmodell: „trusted gateway, untrusted execution“. Wichtig dabei: Tools laufen **ohne explizite Sandbox-Konfiguration direkt auf dem Host**.

### Hermes Agent
- Fokus auf einer **Lernschleife**: Der Agent erstellt und verbessert Skills aus Erfahrung, durchsucht seine früheren Gespräche und baut über Sessions hinweg ein Nutzerprofil auf.
- Läuft auf einem VPS, einem GPU-Cluster oder serverless. Bedienung über CLI/TUI und ein Messaging-Gateway (Telegram, Discord …). Modelle sind frei wählbar, optional über ein Nous-Portal-Abo.

---

## 2. Workflow-/Low-Code-Plattformen

| Projekt | Sterne | Lizenz | Bemerkung |
|---|---|---|---|
| [n8n](https://github.com/n8n-io/n8n) | ~213k | Sustainable Use License (fair-code, **nicht** OSI-Open-Source) | Workflow-Automation mit 400+ Integrationen und AI-Agent-Node |
| [Dify](https://github.com/langgenius/dify) | ~163k | modifizierte Apache-2.0 (Einschränkungen u. a. für Multi-Tenant-SaaS) | Agentic Workflows, RAG, Modell-Management |
| [Langflow](https://github.com/langflow-ai/langflow) | ~157k | MIT | Visueller Builder für Agenten und Flows (Python) |
| [Activepieces](https://github.com/activepieces/activepieces) | ~26k | MIT-Kern plus Enterprise-Teile | n8n-Alternative mit ca. 400 MCP-Servern |
| [Flowise](https://github.com/FlowiseAI/Flowise) | ~56k | – | **Archiviert** (siehe „Future of Flowise“), für Neuprojekte ungeeignet |

### n8n Agents
- **AI-Agent-Node** als Root-Node. Daran hängen Sub-Nodes für Chat-Modell (verschiedene Cloud-Anbieter, Ollama …), Memory, Tools (mindestens eins nötig) und Output-Parser. Die Implementierung basiert auf LangChain-Konzepten.
- Seit v1.82 arbeiten alle Agent-Nodes als „Tools Agent“, die alte Auswahl des Agent-Typs ist deprecated.
- Jeder andere n8n-Node bzw. jede Integration kann als Tool dienen. Es gibt MCP-Client-Anbindung (Registry-MCP-Server per Klick) und einen MCP-Server-Trigger. Workflows lassen sich als Sub-Agents oder Tools verschachteln. Dazu kommen Vector-Stores für RAG und **Evaluations** zum Testen von AI-Workflows.
- **Stärke:** Trigger (Webhooks, Cron, Mail …) und die riesige Integrationsbibliothek. Der Agent ist dabei ein Baustein in deterministischen Abläufen.
- **Schwäche:** Für langlebige, autonome Agenten mit eigenem Rechner oder Sandbox ist n8n nicht gedacht. Die Lizenz schränkt kommerzielle Weiterverwendung ein, etwa n8n als Teil eines eigenen SaaS-Produkts.

---

## 3. Code-Frameworks und SDKs

| Framework | Sterne | Lizenz | Sprache | Charakter |
|---|---|---|---|---|
| [LangGraph](https://github.com/langchain-ai/langgraph) | ~46k | MIT | Python, JS | Graph- bzw. State-Machine-basiert, Checkpointing, Human-in-the-Loop. Quasi-Standard für kontrollierte Agenten |
| [CrewAI](https://github.com/crewAIInc/crewAI) | ~62k | MIT | Python | Rollenbasierte Multi-Agent-„Crews“ plus deterministische „Flows“ |
| [OpenAI Agents SDK](https://github.com/openai/openai-agents-python) | ~31k | MIT | Python, JS | Leichtgewichtig: Agents, Handoffs, Guardrails, Tracing |
| [Google ADK](https://github.com/google/adk-python) | ~23k | Apache-2.0 | Python u. a. | Code-first, Evaluierung, Deployment auf Vertex/Cloud Run, A2A-Protokoll |
| [Microsoft Agent Framework](https://github.com/microsoft/agent-framework) | (neu) | MIT | Python, .NET | Nachfolger von AutoGen und Semantic Kernel, 1.0 mit LTS, A2A und MCP. **AutoGen ist archiviert** |
| [Pydantic AI](https://github.com/pydantic/pydantic-ai) | ~22k | MIT | Python | Typsicher, modell-agnostisch, gute DX |
| [Mastra](https://github.com/mastra-ai/mastra) | ~30k | Apache-2.0 plus Enterprise-Teile | TypeScript | TS-Framework: Agents, Workflows, Memory, Evals |
| [Agno](https://github.com/agno-agi/agno) | ~43k | Apache-2.0 | Python | Agent-Framework plus Runtime bzw. Plattform |
| [smolagents](https://github.com/huggingface/smolagents) | ~31k | Apache-2.0 | Python | Minimalistisch: „Code-Agents“, die Python statt JSON-Tool-Calls schreiben |
| [LlamaIndex](https://github.com/run-llama/llama_index) | ~53k | MIT | Python, TS | Fokus auf Dokumentverarbeitung und RAG, Agent-Workflows |
| [AutoGPT](https://github.com/Significant-Gravitas/AutoGPT) | ~188k | Polyform/MIT gemischt | Python | Heute eine Plattform mit Block-basiertem Agent-Builder |

Dazu kommen die Agent-SDKs der Modellanbieter selbst. Diese werden zunehmend als austauschbare „Engine“ in Produkte wie OpenClaw eingebunden.

---

## Querschnitts-Trends (Ende 2026)

- **MCP** ist überall Standard für Tools, **A2A** (Agent-to-Agent) für Interoperabilität zwischen Agenten, vor allem bei Google und Microsoft.
- **Sandboxes bzw. ein eigener Computer pro Agent** (E2B, Daytona, Docker) sind ein Differenzierungsmerkmal. Rakazo baut darauf, bei OpenClaw ist es optional.
- **Messenger als UI** statt eigener App (OpenClaw, Hermes) oder beides (Rakazo).
- **Gedächtnis und Selbstverbesserung** (Hermes-Skills, Rakazo-Memory) sowie **Routinen und Trigger** (Cron, Webhook, E-Mail) gehören inzwischen zum Grundumfang.
- **Konsolidierung:** AutoGen ist archiviert und in das Microsoft Agent Framework übergegangen, Flowise ist archiviert. Bei der Wahl eines Unterbaus sind Governance und Wartung wichtig.

## Einordnung für zorma-agents

| Wenn das Ziel ist … | naheliegende Basis bzw. Vorbild |
|---|---|
| ein eigenes Produkt à la „KI-Teammitglieder“ | Rakazo (Apache-2.0, forkbar, TS) als Referenz-Architektur. OpenClaw für Messenger-Gateway und Plugin-Modell |
| Agenten in Geschäftsprozesse einbetten | n8n (Lizenz beachten) oder Activepieces (MIT-Kern) |
| eigene Agent-Logik programmieren | TS: Mastra oder OpenAI Agents JS. Python: LangGraph oder Pydantic AI |

Offene Punkte zur Vertiefung: Zielgruppe und Einsatzfall von zorma-agents, Sprache bzw. Stack, Lizenzanforderungen (eigenes SaaS?) und Sandbox-Bedarf.
