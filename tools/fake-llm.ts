/**
 * Minimaler OpenAI-kompatibler Fake-Endpunkt für Entwicklung und Tests – ohne echtes Modell.
 *  - /v1/embeddings: deterministische Bag-of-Words-Hash-Vektoren (ähnliche Texte → ähnliche Vektoren)
 *  - /v1/chat/completions: ruft bei verfügbarem Tool einmal search_knowledge auf und zitiert danach Auszug [1];
 *    „Erinnere mich in N Minuten …“ legt eine einmalige Erinnerung an, sonst „erinner…“ werktags um 8 Uhr
 *  - /v1/audio/transcriptions (multipart): immer „Das ist eine Testaufnahme.“ (JSON bzw. Klartext bei response_format=text)
 *  - /v1/audio/speech: ein gültiges MP3 mit ~1 s Stille (audio/mpeg)
 *  - Computer-Use: Passt die Nutzernachricht zu „computer|browser|webseite|öffne“ und gibt es computer_*-Tools, ruft er nacheinander
 *    computer_screenshot, computer_click und computer_type auf und meldet dann „Erledigt: …“. Screenshots (Nachrichten mit
 *    Array-Inhalt) gelten nicht als Nutzernachricht. Dazu passt tools/fake-computer.ts.
 *  - Agent-Anfragen (docs/agent-kommunikation.md): „Frag den Agenten <kurzname>: <Text>“ ruft agent_request_send auf,
 *    „Antworte: <Text>“ beantwortet das erste offene Anliegen aus dem System-Prompt mit agent_request_reply (danach folgt
 *    die Freigabe per Button). Sonst werden die Agent-Tools nicht benutzt.
 *  - Skills: Kommt „skill“ in der Nachricht vor und hat der Agent Skills, ruft er skill_load auf und gibt die Anleitung wieder.
 *    „Schreib einen Skill <kurzname>: <Text>“ ruft skill_save auf (Agent mit Schalter „Darf Skills schreiben“).
 * Modelle: fake-chat, fake-embed, fake-stt, fake-tts (die Modellnamen werden nicht geprüft)
 * Start: node tools/fake-llm.ts  (PORT, FAKE_DIMENSIONS)
 */
import { createServer } from "node:http";
import { createHash } from "node:crypto";

const DIMS = Number(process.env.FAKE_DIMENSIONS ?? 256);
const PORT = Number(process.env.PORT ?? 11500);

function embed(text: string): number[] {
  const v = new Array<number>(DIMS).fill(0);
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []) {
    const h = createHash("md5").update(word).digest();
    v[h.readUInt32LE(0) % DIMS]! += 1;
  }
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}

type Msg = { role: string; content: string | unknown[] | null; tool_calls?: unknown[] };
type Tool = { function: { name: string; parameters?: { properties?: Record<string, { type?: string; enum?: string[] }>; required?: string[] } } };

const isReminderTool = (t: Tool) => t.function.name.startsWith("reminder_");
const isEmailTool = (t: Tool) => t.function.name === "email_send";
const isComputerTool = (t: Tool) => t.function.name.startsWith("computer_");
const isSkillTool = (t: Tool) => t.function.name === "skill_load";
const isAgentTool = (t: Tool) => t.function.name.startsWith("agent_");
const SKILL_WRITE = /(?:schreib|erstell|leg|merk)\S* .*?skill ([a-z0-9-]+)\s*:\s*([\s\S]+)/i;
const AGENT_SEND = /frag(?:e)? (?:bitte )?(?:den |die )?agent(?:en|in)? @?([a-z0-9][a-z0-9-]*)\s*[:,]?\s*([\s\S]*)/i;
const AGENT_REPLY = /^antworte[^:]*:\s*([\s\S]+)/i;

/** Text einer Nachricht; Nachrichten mit Array-Inhalt (Screenshots) haben für den Fake keinen. */
const textOf = (m: Msg | undefined): string => (typeof m?.content === "string" ? m.content : "");
/** Die Runtime ersetzt ältere Screenshots durch diesen Text (computer-use.ts) – er ist keine Nutzernachricht. */
const SCREENSHOT_PLACEHOLDER = "[Älterer Screenshot entfernt]";
const isUserText = (m: Msg) => m.role === "user" && typeof m.content === "string" && m.content !== SCREENSHOT_PLACEHOLDER;

/** Folge der Computer-Aufrufe, gezählt an den Tool-Ergebnissen des Zugs. */
const COMPUTER_STEPS: { name: string; arguments: unknown }[] = [
  { name: "computer_screenshot", arguments: {} },
  { name: "computer_click", arguments: { x: 640, y: 400 } },
  { name: "computer_type", arguments: { text: "hallo", enter: true } },
];

/** Werkzeuge, die der Fake für die Nachricht aufrufen würde – Erinnerungs-Tools nur bei „erinner…“, E-Mail-Tool nur bei „mail“, Computer-Tools nur bei „computer|browser|webseite|öffne“. */
function usableTools(tools: Tool[], text: string): Tool[] {
  if (AGENT_SEND.test(text) && tools.some((t) => t.function.name === "agent_request_send")) return tools.filter((t) => t.function.name === "agent_request_send");
  if (AGENT_REPLY.test(text) && tools.some((t) => t.function.name === "agent_request_reply")) return tools.filter((t) => t.function.name === "agent_request_reply");
  tools = tools.filter((t) => !isAgentTool(t));
  if (SKILL_WRITE.test(text) && tools.some((t) => t.function.name === "skill_save")) return tools.filter((t) => t.function.name === "skill_save");
  tools = tools.filter((t) => t.function.name !== "skill_save");
  if (/skill/i.test(text) && tools.some(isSkillTool)) return tools.filter(isSkillTool);
  tools = tools.filter((t) => !isSkillTool(t));
  if (/erinner/i.test(text)) return tools.filter(isReminderTool);
  if (/mail/i.test(text) && tools.some(isEmailTool)) return tools.filter(isEmailTool);
  if (/computer|browser|webseite|öffne/i.test(text) && tools.some(isComputerTool)) return tools.filter(isComputerTool);
  return tools.filter((t) => !isReminderTool(t) && !isEmailTool(t) && !isComputerTool(t));
}

/** Zeitpunkt als „JJJJ-MM-TTTHH:MM“ in Ortszeit Europe/Berlin (Format des Tools reminder_create). */
function localMinute(ms: number): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(ms)
      .map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/** Wählt search_knowledge, sonst das erste Tool, dessen Name im Text vorkommt, sonst das erste Tool. */
function pickTool(tools: Tool[], text: string, system = ""): { name: string; arguments: string } {
  // „Frag den Agenten vertrieb: Welche Angebote sind offen?“ → Anfrage an diesen Agenten
  if (tools[0]?.function.name === "agent_request_send") {
    const [, agent = "", message = ""] = AGENT_SEND.exec(text) ?? [];
    return { name: "agent_request_send", arguments: JSON.stringify({ agent, message: message.trim() || text }) };
  }
  // „Antworte: Donnerstag passt.“ → Antwort auf das erste offene Anliegen (die ID steht im System-Prompt)
  if (tools[0]?.function.name === "agent_request_reply") {
    const id = /Anfrage-ID ([0-9a-f-]{36})/.exec(system)?.[1] ?? "";
    return { name: "agent_request_reply", arguments: JSON.stringify({ id, answer: AGENT_REPLY.exec(text)?.[1]?.trim() ?? text }) };
  }
  // „Schreib einen Skill urlaub: 1. Zeitraum erfragen …“ → schreibt diesen Skill
  if (tools[0]?.function.name === "skill_save") {
    const [, name = "", instructions = ""] = SKILL_WRITE.exec(text) ?? [];
    return { name: "skill_save", arguments: JSON.stringify({ name: name.toLowerCase(), title: name, description: `Nutzen bei Fragen zu ${name}.`, instructions }) };
  }
  // „Nutze den Skill urlaubsantrag“ → lädt den im Text genannten Skill, sonst den ersten
  if (tools[0] && isSkillTool(tools[0])) {
    const slugs = tools[0].function.parameters?.properties?.name?.enum ?? [];
    return { name: "skill_load", arguments: JSON.stringify({ name: slugs.find((s) => text.toLowerCase().includes(s)) ?? slugs[0] ?? "" }) };
  }
  // „Erinnere mich in 2 Minuten …“ → einmalig zur nächsten vollen Minute danach (Ortszeit Europe/Berlin),
  // sonst werktags um 8 Uhr – damit sich der Ablauf ohne echtes Modell ausprobieren lässt
  if (tools.some((t) => t.function.name === "reminder_create")) {
    const minutes = /in (\d+) minute/i.exec(text)?.[1];
    if (minutes) return { name: "reminder_create", arguments: JSON.stringify({ text, at: localMinute(Date.now() + (Number(minutes) + 1) * 60_000) }) };
    return { name: "reminder_create", arguments: JSON.stringify({ text, cron: "0 8 * * 1-5" }) };
  }
  // „Schick eine Mail an test@example.com …“ → Mail an die erste Adresse im Text (sonst test@example.com)
  if (tools.some(isEmailTool)) {
    const to = text.match(/[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+/)?.[0] ?? "test@example.com";
    return { name: "email_send", arguments: JSON.stringify({ to: [to], subject: "Test von AgentHelper", body: text }) };
  }
  const tool =
    tools.find((t) => t.function.name === "search_knowledge") ??
    tools.find((t) => text.toLowerCase().includes(t.function.name.split("__").pop()!.toLowerCase())) ??
    tools[0]!;
  const params = tool.function.parameters;
  const args = Object.fromEntries(
    (params?.required ?? []).filter((p) => params?.properties?.[p]?.type === "string").map((p) => [p, text]),
  );
  if (tool.function.name === "search_knowledge") args.query = text;
  return { name: tool.function.name, arguments: JSON.stringify(args) };
}

function chat(body: { model: string; messages: Msg[]; tools?: Tool[] }) {
  const messages = body.messages;
  // Maßgeblich ist die letzte Nutzernachricht mit Text – Screenshots (Array-Inhalt) sind keine
  const lastUserIndex = messages.findLastIndex(isUserText);
  const lastUser = textOf(messages[lastUserIndex]);
  // Nur Tool-Ergebnisse dieses Zugs zählen – ältere stehen ggf. im Verlauf (Tool-Spuren früherer Antworten)
  const turn = messages.slice(lastUserIndex + 1);
  const usedTool = turn.some((m) => m.role === "tool");
  let message: Record<string, unknown>;
  const tools = usableTools(body.tools ?? [], lastUser);
  if (textOf(messages[0]).startsWith("Du schreibst Anweisungen")) {
    // Prompt-Assistent: feste Beispiel-Anweisungen
    message = { role: "assistant", content: "Du hilfst bei Fragen rund um [Themengebiet].\n\n- Bei Störungen verweist du auf [Link zum Ticketsystem].\n- Passwörter setzt du nie selbst zurück." };
  } else if (tools.length && tools.every(isComputerTool)) {
    // Computer-Use: Screenshot → Klick → Eingabe → Antwort
    const step = COMPUTER_STEPS[turn.filter((m) => m.role === "tool").length];
    if (step && tools.some((t) => t.function.name === step.name)) {
      message = { role: "assistant", content: null, tool_calls: [{ id: `call_${turn.filter((m) => m.role === "tool").length + 1}`, type: "function", function: { name: step.name, arguments: JSON.stringify(step.arguments) } }] };
    } else {
      message = { role: "assistant", content: "Erledigt: Ich habe den Computer bedient (Screenshot, Klick, Eingabe)." };
    }
  } else if (tools.length && !usedTool) {
    message = { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: pickTool(tools, lastUser, textOf(messages[0])) }] };
  } else if (usedTool && !turn.some((m) => m.role === "tool" && textOf(m).includes("[1]"))) {
    // Ergebnis eines externen Tools (MCP) einfach wiedergeben
    const result = textOf([...turn].reverse().find((m) => m.role === "tool"));
    message = { role: "assistant", content: `Erledigt: ${result.slice(0, 300)}` };
  } else {
    const contextMessage = [...messages].reverse().find((m) => (m.role === "tool" || m.role === "system") && textOf(m).includes("[1]"));
    const context = contextMessage ? textOf(contextMessage) : undefined;
    const lines = context?.split("\n") ?? [];
    const start = lines.findIndex((l) => l.startsWith("[1]"));
    const excerpt = start >= 0 ? lines.slice(start + 1, start + 4).filter((l) => l && !l.startsWith("#") && l !== "---").join(" ").slice(0, 160) : undefined;
    message = { role: "assistant", content: excerpt ? `Klar! ${excerpt} [1]\n\nSag Bescheid, falls noch was hakt.` : `Echo: ${lastUser}` };
  }
  return {
    id: "chatcmpl-fake",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: body.model,
    choices: [{ index: 0, message, finish_reason: message.tool_calls ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
}

const TRANSCRIPT = "Das ist eine Testaufnahme.";

/** ~1 s Stille als MP3: MPEG-1 Layer III, 32 kbit/s, 44,1 kHz, mono; Rahmen ohne Audiodaten = Stille. */
const SILENT_MP3 = (() => {
  const frameLen = Math.floor((144 * 32_000) / 44_100); // 104 Byte
  const frame = Buffer.alloc(frameLen);
  frame.set([0xff, 0xfb, 0x10, 0xc0]);
  return Buffer.concat(Array.from({ length: 39 }, () => frame)); // 39 × 1152 Samples ≈ 1,02 s
})();

/** Liest ein Textfeld aus einem multipart/form-data-Body (reicht für den Fake). */
function formField(raw: Buffer, name: string): string | undefined {
  const m = new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)\\r\\n`).exec(raw.toString("latin1"));
  return m?.[1];
}

createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks);
  const isJson = (req.headers["content-type"] ?? "").includes("json");
  const body = raw.length && isJson ? JSON.parse(raw.toString()) : {};
  const send = (status: number, data: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(data));
  };
  if (req.url?.endsWith("/audio/transcriptions")) {
    if (!/name="file"/.test(raw.toString("latin1"))) return send(400, { error: { message: "file fehlt" } });
    if (formField(raw, "response_format") === "text") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      return res.end(`${TRANSCRIPT}\n`);
    }
    return send(200, { text: TRANSCRIPT });
  }
  if (req.url?.endsWith("/audio/speech")) {
    if (!body.input) return send(400, { error: { message: "input fehlt" } });
    res.writeHead(200, { "content-type": "audio/mpeg", "content-length": SILENT_MP3.length });
    return res.end(SILENT_MP3);
  }
  if (req.url?.endsWith("/embeddings")) {
    const input: string[] = Array.isArray(body.input) ? body.input : [body.input];
    return send(200, { object: "list", model: body.model, data: input.map((t, index) => ({ object: "embedding", index, embedding: embed(t) })), usage: { prompt_tokens: 0, total_tokens: 0 } });
  }
  if (req.url?.endsWith("/chat/completions")) return send(200, chat(body));
  if (req.url?.endsWith("/models")) return send(200, { object: "list", data: ["fake-chat", "fake-embed", "fake-stt", "fake-tts"].map((id) => ({ id, object: "model" })) });
  send(404, { error: { message: "not found" } });
}).listen(PORT, () => console.log(`Fake-LLM auf http://0.0.0.0:${PORT}/v1 (${DIMS} Dimensionen)`));
