/**
 * App-API (`/api/app/v1`) gegen eine echte Postgres-Datenbank: Anmeldung, Nachrichten mit Idempotenz und Verlauf,
 * Audio mit gestubbter Spracherkennung, Vorlesen, Bestätigungen, Sitzungen.
 * Läuft nur mit ZORMA_TEST_DATABASE_URL (Wegwerf-Datenbank mit pgvector, siehe packages/core/test/confirmation-flow.db.test.ts).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSql, fireReminder, hashPassword, McpToolbox, migrate, SecretBox, sha256, type ChatCompletion, type Llm, type Sql } from "@zorma/core";
import { createApp } from "../src/app.ts";

const url = process.env.ZORMA_TEST_DATABASE_URL;
const skip = url ? false : "ZORMA_TEST_DATABASE_URL nicht gesetzt";

let sql: Sql;
let app: ReturnType<typeof createApp>;
let uploadDir = "";
const tag = randomUUID().slice(0, 8);
const ADMIN = "admin-token-app-test";
const PASSWORD = "geheim-geheim-1";
const email = { anna: `anna-${tag}@firma.test`, ben: `ben-${tag}@firma.test`, ohne: `ohne-${tag}@firma.test` };
const ids = { anna: "", ben: "", ohne: "", agent: "", second: "", server: randomUUID() };
const STOP = `srv-${tag}__stop`;

// ---- Ersatz für Sprachmodell, Spracherkennung und Sprachausgabe ---------------------------------------
const llmInputs: string[] = [];
const executed: unknown[] = [];
let llmGate: Promise<void> | undefined;
let llmFails = false;
const llm: Llm = {
  embed: async () => [],
  listModels: async () => [],
  async chat(req) {
    const convo = req.messages.filter((m) => m.role !== "system");
    const last = convo.at(-1);
    llmInputs.push(JSON.stringify(convo));
    if (llmGate) await llmGate;
    if (llmFails) throw new Error("Sprachmodell nicht erreichbar");
    const text = String(last?.content ?? "");
    const message =
      last?.role === "tool"
        ? { role: "assistant", content: `Ergebnis: ${last.content}`, refusal: null }
        : /stopp/i.test(text)
          ? { role: "assistant", content: null, refusal: null, tool_calls: [{ id: `c-${randomUUID()}`, type: "function", function: { name: STOP, arguments: '{"vmid":7}' } }] }
          : { role: "assistant", content: /wiki/i.test(text) ? "Schau ins **Wiki**: [VPN-Anleitung](https://wiki.test/vpn)." : `Antwort: ${text}`, refusal: null };
    return { id: "x", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, message, finish_reason: "stop", logprobs: null }] } as ChatCompletion;
  },
};

let appEnabled = true;
let transcript = "";
let speechOn = true;
let speechFails = false;
const spoken: string[] = [];
const transcribed: { filename: string; mimeType: string; bytes: number }[] = [];
const MP3 = new Uint8Array([0xff, 0xfb, 0x90, 0x00, 1, 2, 3, 4, 5, 6]);
const speech = {
  features: () => ({ speechToText: speechOn, textToSpeech: speechOn, maxAudioSeconds: 600, maxAudioBytes: 64 * 1024 }),
  transcribe: async (input: { data: Uint8Array; filename: string; mimeType: string }) => {
    if (speechFails) throw new Error("fetch failed");
    transcribed.push({ filename: input.filename, mimeType: input.mimeType, bytes: input.data.byteLength });
    return transcript;
  },
  synthesize: async (text: string) => {
    if (speechFails) throw new Error("fetch failed");
    spoken.push(text);
    return { audio: MP3, mimeType: "audio/mpeg" as const };
  },
  cacheKey: () => "stimme-1",
};

before(async () => {
  if (!url) return;
  sql = createSql({ DATABASE_URL: url }, { max: 6 });
  await migrate(sql, () => {});
  uploadDir = await mkdtemp(join(tmpdir(), "zorma-app-test-"));
  const hash = await hashPassword(PASSWORD);
  const user = async (name: string, mail: string, password: string | null) =>
    (await sql<{ id: string }[]>`insert into users (display_name, email, password_hash) values (${name}, ${mail}, ${password}) returning id`)[0]!.id;
  ids.anna = await user("Anna Muster", email.anna, hash);
  ids.ben = await user("Ben Beispiel", email.ben, hash);
  ids.ohne = await user("Ohne Passwort", email.ohne, null);
  const agent = async (slug: string, name: string) =>
    (await sql<{ id: string }[]>`insert into agents (slug, name, description, visibility, retrieval_mode) values (${slug}, ${name}, 'Testagent', 'global', 'off') returning id`)[0]!.id;
  ids.agent = await agent(`a-${tag}`, `Assistent ${tag}`);
  ids.second = await agent(`b-${tag}`, `Buchhaltung ${tag}`);
  const tools = [{ name: "stop", description: "Stoppt", inputSchema: { type: "object", properties: {} } }];
  await sql`insert into mcp_servers (id, slug, name, url, tools) values (${ids.server}, ${`srv-${tag}`}, 'Test', 'http://unused', ${sql.json(tools)})`;
  await sql`insert into agent_mcp_servers (agent_id, server_id) values (${ids.agent}, ${ids.server})`;

  const settings = {
    get: () => ({ llm: { chatModel: "m" }, chat: { historyMessages: 20, timezone: "Europe/Berlin", defaultAgent: `a-${tag}`, humanTyping: false }, speech: { appEnabled } }),
    secrets: new SecretBox("test-key-test-key-test-key-0123456789"),
  } as never;
  app = createApp({
    sql, llm, settings, speech,
    env: { INTERNAL_API_TOKEN: "internal-token-app-test", ADMIN_API_TOKEN: ADMIN, UPLOAD_DIR: uploadDir } as never,
    enqueue: async () => {},
    setupCode: { get: () => null, clear: () => {} },
    loadToolbox: async (_a, reserved) =>
      new McpToolbox([{ id: ids.server, slug: `srv-${tag}`, name: "Test", connection: { url: "http://unused", transport: "auto", headers: [] }, tools }], {
        reserved,
        connect: async () => ({ client: { callTool: async (p: unknown) => (executed.push(p), { content: [{ type: "text", text: "gestoppt" }] }), close: async () => {} } as never }),
      }),
  });
});

after(async () => {
  if (!sql) return;
  for (const id of Object.values(ids)) await sql`delete from conversations where external_id = ${id} or external_id like ${`${id}:%`}`;
  await sql`delete from users where email in ${sql(Object.values(email))}`;
  await sql`delete from agents where id in (${ids.agent}, ${ids.second})`;
  await sql`delete from mcp_servers where id = ${ids.server}`;
  await sql.end({ timeout: 2 });
  await rm(uploadDir, { recursive: true, force: true });
});

// ---- Helfer ----------------------------------------------------------------------------------------------
const BASE = "/api/app/v1";
type Res = { status: number; json: any; headers: Headers };
const call = async (method: string, path: string, opts: { token?: string; body?: unknown; form?: FormData; headers?: Record<string, string> } = {}): Promise<Res> => {
  const headers: Record<string, string> = { ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...(opts.body !== undefined ? { "content-type": "application/json" } : {}), ...opts.headers };
  const res = await app.request(`${BASE}${path}`, { method, headers, ...(opts.form ? { body: opts.form } : opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}) });
  return { status: res.status, json: await res.clone().json().catch(() => null), headers: res.headers };
};
const adminCall = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(`/api/v1${path}`, { method, headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
};
const login = async (username: string, password = PASSWORD, extra: Record<string, unknown> = {}) =>
  call("POST", "/auth/login", { body: { username, password, deviceName: "Testgerät", platform: "ios", ...extra }, headers: { "x-forwarded-for": `10.0.0.${Math.floor(Math.random() * 250) + 1}` } });
const tokenFor = async (username: string) => (await login(username)).json.token as string;
const send = (token: string, text: string, clientId: string = randomUUID()) => call("POST", "/messages", { token, body: { text, clientId } });
const audioForm = (fields: Record<string, string>, file: { bytes?: Uint8Array<ArrayBuffer>; type?: string; name?: string } = {}) => {
  const form = new FormData();
  form.set("file", new File([file.bytes ?? new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])], file.name ?? "aufnahme.m4a", { type: file.type ?? "audio/mp4" }));
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return form;
};
/** Chat einer Person mit einem Agenten (`<users.id>:<agents.id>`), ohne Angabe mit dem Standard-Agenten. */
const chatKey = (userId: string, agentId = ids.agent) => `${userId}:${agentId}`;
const rows = (userId: string, agentId = ids.agent) => sql<{ id: string; role: string; content: string; agentId: string | null; clientId: string | null; displayText: string | null }[]>`
  select m.id, m.role, m.content, m.agent_id, m.client_id, m.display_text from messages m join conversations c on c.id = m.conversation_id
  where c.channel = 'app' and c.external_id = ${chatKey(userId, agentId)} order by m.id`;

// ---- Tests -----------------------------------------------------------------------------------------------
test("Info ohne Anmeldung, CORS nur für die App-API, Fehlerformat", { skip }, async () => {
  const info = await call("GET", "/info");
  assert.equal(info.status, 200);
  assert.deepEqual({ ...info.json, serverVersion: "x" }, { product: "AgentHelper", apiVersion: 1, serverVersion: "x", appEnabled: true, features: speech.features() });
  assert.equal(typeof info.json.serverVersion, "string");
  assert.equal(info.headers.get("access-control-allow-origin"), "*");

  const preflight = await app.request(`${BASE}/messages`, { method: "OPTIONS", headers: { origin: "http://localhost:8081", "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
  assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /authorization/);
  // Die Admin-API bekommt keine CORS-Freigabe
  assert.equal((await app.request("/api/v1/users", { headers: { origin: "http://localhost:8081" } })).headers.get("access-control-allow-origin"), null);

  assert.deepEqual([(await call("GET", "/me")).status, (await call("GET", "/me")).json.code], [401, "unauthorized"]);
  assert.equal((await call("GET", "/me", { token: "falsches-token" })).json.code, "unauthorized");
  const missing = await call("GET", "/gibt-es-nicht", { token: await tokenFor(email.anna) });
  assert.deepEqual([missing.status, missing.json.code, typeof missing.json.error], [404, "not_found", "string"]);
});

test("Anmeldung: Benutzername ohne Groß-/Kleinschreibung, Fehlversuche, Token nur als Hash", { skip }, async () => {
  const wrong = await login(email.anna, "falsch-falsch");
  assert.deepEqual([wrong.status, wrong.json.code], [401, "invalid_credentials"]);
  assert.equal((await login(`niemand-${tag}@firma.test`)).json.code, "invalid_credentials");
  assert.equal((await login(email.ohne)).json.code, "invalid_credentials", "ohne Passwort keine Anmeldung");
  assert.equal((await call("POST", "/auth/login", { body: { username: email.anna } })).status, 400);

  const ok = await login(`  ${email.anna.toUpperCase()} `, PASSWORD, { deviceName: "iPhone von Anna" });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json.user, { id: ids.anna, displayName: "Anna Muster", email: email.anna });
  assert.ok(Buffer.from(ok.json.token, "base64url").length >= 32);
  const days = (new Date(ok.json.expiresAt).getTime() - Date.now()) / 86_400_000;
  assert.ok(days > 89 && days < 91, `90 Tage gültig, waren ${days}`);

  const sessions = await sql<{ tokenHash: string; deviceName: string; platform: string }[]>`select token_hash, device_name, platform from app_sessions where user_id = ${ids.anna}`;
  assert.ok(sessions.some((s) => s.tokenHash === sha256(ok.json.token) && s.deviceName === "iPhone von Anna" && s.platform === "ios"));
  assert.ok(!JSON.stringify(sessions).includes(ok.json.token), "das Token selbst steht nicht in der Datenbank");
  const [identity] = await sql`select user_id from channel_identities where channel = 'app' and external_id = ${ids.anna}`;
  assert.equal(identity?.userId, ids.anna, "Kanal-Identität beim ersten Login");

  // Bremse gegen Raten: nach 10 Fehlversuchen von derselben Adresse ist Schluss – auch mit richtigem Passwort
  const from = { "x-forwarded-for": `192.0.2.${Math.floor(Math.random() * 250) + 1}` };
  const attempt = (password: string) => call("POST", "/auth/login", { body: { username: email.ben, password }, headers: from });
  for (let i = 0; i < 10; i++) assert.equal((await attempt("falsch-falsch")).status, 401);
  const blocked = await attempt(PASSWORD);
  assert.deepEqual([blocked.status, blocked.json.code], [429, "rate_limited"]);
});

test("Profil und Agentenwahl", { skip }, async () => {
  const token = await tokenFor(email.anna);
  const me = await call("GET", "/me", { token });
  assert.equal(me.status, 200);
  assert.deepEqual(me.json.user, { id: ids.anna, displayName: "Anna Muster", email: email.anna });
  assert.deepEqual(me.json.currentAgent, { slug: `a-${tag}`, name: `Assistent ${tag}`, description: "Testagent" });
  assert.deepEqual(me.json.agents.find((a: any) => a.slug === `b-${tag}`), { slug: `b-${tag}`, name: `Buchhaltung ${tag}`, description: "Testagent", personal: false, lastMessage: null });
  assert.deepEqual(me.json.features, speech.features());

  const switched = await call("POST", "/agent", { token, body: { slug: `b-${tag}` } });
  assert.equal(switched.json.currentAgent.slug, `b-${tag}`);
  assert.deepEqual([(await call("POST", "/agent", { token, body: { slug: "gibt-es-nicht" } })).json.code, (await call("POST", "/agent", { token, body: {} })).status], ["not_found", 400]);
  assert.equal((await call("POST", "/agent", { token, body: { slug: null } })).json.currentAgent.slug, `a-${tag}`);
});

test("Nachricht senden: Antwort, Idempotenz über clientId, 409 während des Laufs", { skip }, async () => {
  const token = await tokenFor(email.anna);
  const clientId = randomUUID();
  const calls = llmInputs.length;
  const first = await send(token, "Wie komme ich ins VPN?", clientId);
  assert.equal(first.status, 200);
  assert.equal(first.json.clientId, clientId);
  assert.deepEqual(
    { ...first.json.userMessage, id: "", createdAt: "" },
    { id: "", role: "user", text: "Wie komme ich ins VPN?", createdAt: "", clientId, agent: null, sources: [], audio: null, confirmations: [] },
  );
  assert.match(first.json.userMessage.id, /^\d+$/);
  assert.ok(!Number.isNaN(Date.parse(first.json.userMessage.createdAt)));
  assert.equal(first.json.replies.length, 1);
  assert.deepEqual([first.json.replies[0].role, first.json.replies[0].text, first.json.replies[0].agent, first.json.replies[0].clientId], ["assistant", "Antwort: Wie komme ich ins VPN?", { slug: `a-${tag}`, name: `Assistent ${tag}` }, null]);
  assert.ok(BigInt(first.json.replies[0].id) > BigInt(first.json.userMessage.id));

  // Wiederholung: gespeichertes Ergebnis, kein zweiter Lauf
  const again = await send(token, "Wie komme ich ins VPN?", clientId);
  assert.deepEqual(again.json, first.json);
  assert.equal(llmInputs.length, calls + 1);

  // Läuft die erste Anfrage noch, bekommt die Wiederholung 409 – die Nutzernachricht steht aber schon im Verlauf
  let release = () => {};
  llmGate = new Promise((r) => (release = r));
  const slowId = randomUUID();
  const slow = send(token, "Dauert etwas", slowId);
  await new Promise((r) => setTimeout(r, 150));
  const during = await send(token, "Dauert etwas", slowId);
  assert.deepEqual([during.status, during.json.code], [409, "in_progress"]);
  const polled = await call("GET", `/messages?after=${first.json.replies[0].id}`, { token });
  // Nach einem Verbindungsabbruch findet die App ihre Nachricht über die clientId wieder
  assert.deepEqual(polled.json.messages.map((m: any) => [m.role, m.text, m.clientId]), [["user", "Dauert etwas", slowId]]);
  llmGate = undefined;
  release();
  assert.equal((await slow).json.replies[0].text, "Antwort: Dauert etwas");
  assert.equal((await send(token, "Dauert etwas", slowId)).json.replies[0].text, "Antwort: Dauert etwas");

  assert.equal((await send(token, "   ")).status, 400);
  assert.equal((await call("POST", "/messages", { token, body: { text: "ohne clientId" } })).json.code, "bad_request");
});

test("Befehle und Fehlertexte stehen im Verlauf, aber nicht im Verlauf fürs Modell", { skip }, async () => {
  const token = await tokenFor(email.ben);
  const agents = await send(token, "/agents");
  assert.equal(agents.status, 200);
  assert.match(agents.json.replies[0].text, /Diese Assistenten sind für dich da/);
  assert.equal(agents.json.replies[0].agent, null);
  assert.equal(agents.json.userMessage.text, "/agents");
  const link = await send(token, "/link ABCD2345");
  assert.match(link.json.replies[0].text, /schon angemeldet/);

  // Jeder Agent hat seinen eigenen Chat: Eine Anrede an einen anderen beantwortet trotzdem der Agent dieses Chats
  const named = await send(token, `Buchhaltung ${tag}, was kostet das?`);
  assert.equal(named.json.userMessage.text, `Buchhaltung ${tag}, was kostet das?`);
  assert.deepEqual([named.json.replies[0].text, named.json.replies[0].agent.slug], [`Antwort: Buchhaltung ${tag}, was kostet das?`, `a-${tag}`]);
  const other = await send(token, "/agent buchhaltung");
  assert.match(other.json.replies[0].text, /Hier schreibst du immer mit Assistent/);

  await send(token, "Und jetzt?");
  const lastInput = llmInputs.at(-1)!;
  assert.doesNotMatch(lastInput, /\/agents|Diese Assistenten|\/link|schon angemeldet/, "Befehle gehören nicht in den Verlauf fürs Modell");
  const stored = await rows(ids.ben);
  assert.deepEqual(stored.slice(0, 4).map((m) => [m.role, m.content, m.agentId]), [
    ["user", "/agents", null],
    ["assistant", agents.json.replies[0].text, null],
    ["user", "/link ABCD2345", null],
    ["assistant", link.json.replies[0].text, null],
  ]);
  assert.deepEqual([stored[4]!.content, stored[4]!.displayText, stored[4]!.agentId], [`Buchhaltung ${tag}, was kostet das?`, null, ids.agent]);

  // Fällt das Modell aus, bleibt nichts halb Gespeichertes zurück und dieselbe clientId darf es erneut versuchen
  const before = (await rows(ids.ben)).length;
  const clientId = randomUUID();
  llmFails = true;
  const failed = await send(token, "Klappt das?", clientId);
  llmFails = false;
  assert.deepEqual([failed.status, failed.json.code, typeof failed.json.error], [500, "internal", "string"]);
  assert.equal((await rows(ids.ben)).length, before);
  assert.equal((await send(token, "Klappt das?", clientId)).json.replies[0].text, "Antwort: Klappt das?");
});

test("Verlauf: aufsteigend, Seiten nach oben (before) und Abruf neuer Nachrichten (after)", { skip }, async () => {
  const token = await tokenFor(email.ben);
  const all = (await call("GET", "/messages?limit=200", { token })).json;
  const allIds = all.messages.map((m: any) => m.id) as string[];
  assert.ok(allIds.length >= 8);
  assert.deepEqual(allIds, [...allIds].sort((a, b) => Number(BigInt(a) - BigInt(b))));
  assert.equal(all.hasMore, false);

  const page = (await call("GET", "/messages?limit=3", { token })).json;
  assert.deepEqual([page.messages.map((m: any) => m.id), page.hasMore], [allIds.slice(-3), true]);
  const older = (await call("GET", `/messages?limit=3&before=${page.messages[0].id}`, { token })).json;
  assert.deepEqual(older.messages.map((m: any) => m.id), allIds.slice(-6, -3));
  const oldest = (await call("GET", `/messages?before=${allIds[2]}`, { token })).json;
  assert.deepEqual([oldest.messages.map((m: any) => m.id), oldest.hasMore], [allIds.slice(0, 2), false]);
  // Mit `after` gilt hasMore in Leserichtung: Es gibt noch neuere Nachrichten als diese Seite
  const newer = (await call("GET", `/messages?after=${allIds.at(-3)}`, { token })).json;
  assert.deepEqual([newer.messages.map((m: any) => m.id), newer.hasMore], [allIds.slice(-2), false]);
  const firstNew = (await call("GET", `/messages?after=${allIds.at(-4)}&limit=2`, { token })).json;
  assert.deepEqual([firstNew.messages.map((m: any) => m.id), firstNew.hasMore], [allIds.slice(-3, -1), true]);
  assert.deepEqual((await call("GET", `/messages?after=${allIds.at(-1)}`, { token })).json, { messages: [], hasMore: false });
  assert.equal((await call("GET", "/messages?limit=abc", { token })).json.code, "bad_request");
  assert.equal((await call("GET", "/messages?before=1;drop", { token })).status, 400);

  // Fremde Unterhaltungen bleiben unsichtbar
  const annas = (await call("GET", "/messages?limit=200", { token: await tokenFor(email.anna) })).json.messages.map((m: any) => m.id);
  assert.ok(annas.every((id: string) => !allIds.includes(id)));
});

test("Jeder Agent hat seinen eigenen Chat: Verlauf, Modell-Verlauf, Vorschau in /me, Audio", { skip }, async () => {
  const token = await tokenFor(email.ben);
  const b = `b-${tag}`;
  const own = (await call("GET", "/messages?limit=200", { token })).json.messages.map((m: any) => m.id) as string[];
  assert.deepEqual((await call("GET", `/messages?agent=${b}`, { token })).json, { messages: [], hasMore: false });

  const first = await call("POST", "/messages", { token, body: { text: "Was kostet das?", clientId: randomUUID(), agent: b } });
  assert.deepEqual([first.status, first.json.replies[0].agent.slug, first.json.replies[0].text], [200, b, "Antwort: Was kostet das?"]);
  assert.doesNotMatch(llmInputs.at(-1)!, /Und jetzt\?|Klappt das/, "das Modell sieht nur den Verlauf dieses Chats");
  await call("POST", "/messages", { token, body: { text: "Und die Steuer?", clientId: randomUUID(), agent: b } });
  assert.match(llmInputs.at(-1)!, /Was kostet das\?/);

  const chatB = (await call("GET", `/messages?agent=${b}`, { token })).json.messages;
  assert.deepEqual(chatB.map((m: any) => m.text), ["Was kostet das?", "Antwort: Was kostet das?", "Und die Steuer?", "Antwort: Und die Steuer?"]);
  // Der Chat mit dem Standard-Agenten bleibt unberührt – mit und ohne Angabe des Agenten
  assert.deepEqual((await call("GET", "/messages?limit=200", { token })).json.messages.map((m: any) => m.id), own);
  assert.deepEqual((await call("GET", `/messages?limit=200&agent=a-${tag}`, { token })).json.messages.map((m: any) => m.id), own);
  // Ohne Angabe gilt der aktuelle Agent (ältere App-Versionen kennen nur einen Chat)
  await call("POST", "/agent", { token, body: { slug: b } });
  assert.deepEqual((await call("GET", "/messages", { token })).json.messages.map((m: any) => m.id), chatB.map((m: any) => m.id));
  await call("POST", "/agent", { token, body: { slug: null } });

  // Vorschau: letzte Nachricht je Chat
  const me = (await call("GET", "/me", { token })).json;
  const preview = me.agents.find((a: any) => a.slug === b).lastMessage;
  assert.deepEqual([preview.id, preview.role, preview.text], [chatB.at(-1).id, "assistant", "Antwort: Und die Steuer?"]);
  assert.equal(me.agents.find((a: any) => a.slug === `a-${tag}`).lastMessage.id, own.at(-1));

  // Sprachnachricht in den Chat mit B (Anna – ihr Konto wird am Ende samt Aufnahmen gelöscht)
  const anna = await tokenFor(email.anna);
  transcript = "Gilt das auch für Reisekosten?";
  const voice = await call("POST", "/audio", { token: anna, form: audioForm({ kind: "voice", clientId: randomUUID(), durationMs: "1200", agent: b }) });
  assert.deepEqual([voice.status, voice.json.replies[0].agent.slug], [200, b]);
  assert.deepEqual((await call("GET", `/messages?agent=${b}`, { token: anna })).json.messages.map((m: any) => m.id), [voice.json.userMessage.id, voice.json.replies[0].id]);

  // Unbekannter oder nicht freigegebener Agent
  const unknown = await call("POST", "/messages", { token, body: { text: "Hallo", clientId: randomUUID(), agent: "gibt-es-nicht" } });
  assert.deepEqual([unknown.status, unknown.json.code], [404, "not_found"]);
  assert.equal((await call("GET", "/messages?agent=gibt-es-nicht", { token })).json.code, "not_found");
  await sql`update agents set enabled = false where id = ${ids.second}`;
  try {
    assert.equal((await call("GET", `/messages?agent=${b}`, { token })).status, 404);
  } finally {
    await sql`update agents set enabled = true where id = ${ids.second}`;
  }
});

test("Migration 016: gemeinsamer App-Verlauf wird auf die Agenten-Chats verteilt", { skip }, async () => {
  const userId = ids.ohne;
  const [legacy] = await sql<{ id: string }[]>`insert into conversations (channel, external_id, type) values ('app', ${userId}, 'direct') returning id`;
  const add = async (role: string, content: string, agentId: string | null, replyTo: string | null = null) =>
    (await sql<{ id: string }[]>`
      insert into messages (conversation_id, user_id, role, content, agent_id, reply_to) values (${legacy!.id}, ${userId}, ${role}, ${content}, ${agentId}, ${replyTo}) returning id`)[0]!.id;
  const q1 = await add("user", "Frage an A", ids.agent);
  await add("assistant", "Antwort von A", ids.agent, q1);
  const cmd = await add("user", "/agents", null);
  await add("assistant", "Diese Assistenten …", null, cmd);
  // Nutzernachricht ohne Agent (App), deren Antwort von B kommt
  const q2 = await add("user", "Frage an B", null);
  await add("assistant", "Antwort von B", ids.second, q2);
  const [reminder] = await sql<{ id: string }[]>`
    insert into reminders (user_id, agent_id, conversation_id, text, timezone, next_run_at) values (${userId}, ${ids.second}, ${legacy!.id}, 'Belege', 'Europe/Berlin', now() + interval '1 day') returning id`;

  const source = await readFile(new URL("../../../packages/core/migrations/016_app_chat_per_agent.sql", import.meta.url), "utf8");
  await sql.begin((tx) => tx.unsafe(source));

  const chat = async (agentId: string) =>
    (await sql<{ content: string }[]>`
      select m.content from messages m join conversations c on c.id = m.conversation_id where c.channel = 'app' and c.external_id = ${`${userId}:${agentId}`} order by m.id`).map((m) => m.content);
  assert.deepEqual(await chat(ids.agent), ["Frage an A", "Antwort von A", "/agents", "Diese Assistenten …"]);
  assert.deepEqual(await chat(ids.second), ["Frage an B", "Antwort von B"]);
  assert.equal((await sql`select 1 from messages where conversation_id = ${legacy!.id}`).length, 0);
  const [moved] = await sql<{ externalId: string }[]>`select c.external_id from reminders r join conversations c on c.id = r.conversation_id where r.id = ${reminder!.id}`;
  assert.equal(moved?.externalId, `${userId}:${ids.second}`);
});

test("Audio: Sprachnachricht, Aufnahme mit Notiz, Abruf mit Range, Fehlerfälle", { skip }, async () => {
  const token = await tokenFor(email.anna);
  const bytes = new Uint8Array([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  transcript = "  Wie komme ich ins VPN?  ";
  const clientId = randomUUID();
  const voice = await call("POST", "/audio", { token, form: audioForm({ kind: "voice", clientId, durationMs: "5300" }, { bytes, type: "audio/x-m4a" }) });
  assert.equal(voice.status, 200);
  const audio = voice.json.userMessage.audio;
  assert.deepEqual({ ...audio, id: "" }, { id: "", durationMs: 5300, kind: "voice", transcript: "Wie komme ich ins VPN?" });
  assert.deepEqual([voice.json.userMessage.text, voice.json.replies[0].text], ["Wie komme ich ins VPN?", "Antwort: Wie komme ich ins VPN?"]);
  assert.deepEqual(transcribed.at(-1), { filename: "aufnahme.m4a", mimeType: "audio/mp4", bytes: 10 });
  assert.ok(existsSync(join(uploadDir, "app-audio", `${audio.id}.m4a`)));
  // Wiederholter Upload mit derselben clientId: gleiches Ergebnis, keine zweite Datei
  const count = (await readdir(join(uploadDir, "app-audio"))).length;
  assert.deepEqual((await call("POST", "/audio", { token, form: audioForm({ kind: "voice", clientId, durationMs: "5300" }, { bytes }) })).json, voice.json);
  assert.equal((await readdir(join(uploadDir, "app-audio"))).length, count);

  // Abruf der Originaldatei, ganz und als Bereich; nur für die eigene Person
  const full = await app.request(`${BASE}/audio/${audio.id}`, { headers: { authorization: `Bearer ${token}` } });
  assert.deepEqual([full.status, full.headers.get("content-type"), full.headers.get("content-length"), full.headers.get("accept-ranges")], [200, "audio/mp4", "10", "bytes"]);
  assert.deepEqual(new Uint8Array(await full.arrayBuffer()), bytes);
  const part = await app.request(`${BASE}/audio/${audio.id}`, { headers: { authorization: `Bearer ${token}`, range: "bytes=2-5" } });
  assert.deepEqual([part.status, part.headers.get("content-range"), part.headers.get("content-length")], [206, "bytes 2-5/10", "4"]);
  assert.deepEqual(new Uint8Array(await part.arrayBuffer()), bytes.slice(2, 6));
  assert.equal((await app.request(`${BASE}/audio/${audio.id}`, { headers: { authorization: `Bearer ${token}`, range: "bytes=50-" } })).status, 416);
  assert.equal((await call("GET", `/audio/${audio.id}`, { token: await tokenFor(email.ben) })).json.code, "not_found");
  assert.equal((await call("GET", `/audio/${audio.id}`)).status, 401);

  // Längere Aufnahme: Der Agent bekommt das gekennzeichnete Transkript, die App zeigt die Notiz
  transcript = "Erstens das Budget. Zweitens der Termin.";
  const rec = await call("POST", "/audio", { token, form: audioForm({ kind: "recording", clientId: randomUUID(), durationMs: "65000", note: "Fass das bitte zusammen" }, { type: "audio/webm;codecs=opus", name: "besprechung.webm" }) });
  assert.equal(rec.status, 200);
  assert.deepEqual([rec.json.userMessage.text, rec.json.userMessage.audio.kind, rec.json.userMessage.audio.transcript], ["Fass das bitte zusammen", "recording", transcript]);
  assert.equal(rec.json.replies[0].text, `Antwort: [Audioaufnahme, 01:05, automatisch transkribiert]\nFass das bitte zusammen\n\nTranskript:\n${transcript}`);
  assert.ok(existsSync(join(uploadDir, "app-audio", `${rec.json.userMessage.audio.id}.webm`)));
  const plain = await call("POST", "/audio", { token, form: audioForm({ kind: "recording", clientId: randomUUID(), durationMs: "1000" }) });
  assert.equal(plain.json.userMessage.text, transcript, "ohne Notiz steht das Transkript in der App");
  assert.match(plain.json.replies[0].text, /Bitte verarbeite die Aufnahme sinnvoll/);

  // Diktat: nur Text zurück, nichts gespeichert
  const stored = (await rows(ids.anna)).length;
  transcript = "Nur ein Diktat";
  assert.deepEqual((await call("POST", "/transcribe", { token, form: audioForm({}) })).json, { text: "Nur ein Diktat" });
  assert.equal((await rows(ids.anna)).length, stored);

  // Fehlerfälle
  const files = (await readdir(join(uploadDir, "app-audio"))).length;
  transcript = "   ";
  const empty = await call("POST", "/audio", { token, form: audioForm({ kind: "voice", clientId: randomUUID(), durationMs: "900" }) });
  assert.deepEqual([empty.status, empty.json.code, empty.json.error], [422, "empty_transcript", "Ich konnte in der Aufnahme nichts verstehen."]);
  transcript = "ok";
  const post = (fields: Record<string, string>, file = {}) => call("POST", "/audio", { token, form: audioForm({ kind: "voice", clientId: randomUUID(), durationMs: "900", ...fields }, file) });
  assert.deepEqual([(await post({}, { type: "video/quicktime", name: "film.mov" })).status, (await post({}, { type: "image/png", name: "bild.png" })).json.code], [415, "audio_unsupported"]);
  assert.deepEqual([(await post({}, { bytes: new Uint8Array(70 * 1024) })).status, (await post({ durationMs: String(700_000) })).json.code], [413, "audio_too_large"]);
  assert.deepEqual([(await post({ kind: "podcast" })).status, (await post({ durationMs: "lang" })).json.code], [400, "bad_request"]);
  const noFile = new FormData();
  noFile.set("kind", "voice"), noFile.set("clientId", randomUUID()), noFile.set("durationMs", "1");
  assert.equal((await call("POST", "/audio", { token, form: noFile })).status, 400);
  speechOn = false;
  assert.deepEqual([(await post({})).status, (await call("POST", "/transcribe", { token, form: audioForm({}) })).json.code], [409, "speech_not_configured"]);
  speechOn = true;
  // Sprach-Endpunkt nicht erreichbar: 502 mit eigenem Code, nichts gespeichert
  speechFails = true;
  const down = [await post({}), await call("POST", "/transcribe", { token, form: audioForm({}) })];
  speechFails = false;
  assert.deepEqual(down.map((r) => [r.status, r.json.code]), [[502, "speech_failed"], [502, "speech_failed"]]);
  // Diktat ohne erkannten Text ist kein Fehler: leerer Text, die App sagt Bescheid
  transcript = "  ";
  assert.deepEqual((await call("POST", "/transcribe", { token, form: audioForm({}) })).json, { text: "" });
  transcript = "ok";
  assert.equal((await readdir(join(uploadDir, "app-audio"))).length, files, "nach Fehlern bleibt keine Datei liegen");
  assert.equal((await rows(ids.anna)).length, stored);
});

test("Vorlesen: nur Antworten der eigenen Unterhaltung, Markdown entschärft, Ergebnis im Datei-Cache", { skip }, async () => {
  const token = await tokenFor(email.anna);
  const sent = (await send(token, "Wo steht das im Wiki?")).json;
  const id = sent.replies[0].id;
  spoken.length = 0;
  const first = await app.request(`${BASE}/messages/${id}/speech`, { headers: { authorization: `Bearer ${token}` } });
  assert.deepEqual(
    [first.status, first.headers.get("content-type"), first.headers.get("content-length"), first.headers.get("cache-control")],
    [200, "audio/mpeg", String(MP3.byteLength), "private, max-age=86400"],
  );
  assert.deepEqual(new Uint8Array(await first.arrayBuffer()), MP3);
  assert.deepEqual(spoken, ["Schau ins Wiki: VPN-Anleitung."]);
  assert.ok(existsSync(join(uploadDir, "app-tts", `${id}-stimme-1.mp3`)));
  const second = await app.request(`${BASE}/messages/${id}/speech`, { headers: { authorization: `Bearer ${token}`, range: "bytes=0-3" } });
  assert.deepEqual([second.status, second.headers.get("content-range"), spoken.length], [206, `bytes 0-3/${MP3.byteLength}`, 1]);

  assert.equal((await call("GET", `/messages/${sent.userMessage.id}/speech`, { token })).json.code, "not_found", "Nutzernachrichten werden nicht vorgelesen");
  assert.equal((await call("GET", `/messages/${id}/speech`, { token: await tokenFor(email.ben) })).status, 404);
  assert.equal((await call("GET", "/messages/abc/speech", { token })).status, 404);
  speechOn = false;
  const off = await call("GET", `/messages/${sent.replies[0].id}/speech`, { token });
  speechOn = true;
  assert.deepEqual([off.status, off.json.code], [409, "speech_not_configured"]);
  const other = (await send(token, "Noch etwas vorlesen")).json.replies[0].id;
  speechFails = true;
  const down = await call("GET", `/messages/${other}/speech`, { token });
  speechFails = false;
  assert.deepEqual([down.status, down.json.code], [502, "speech_failed"]);
});

test("Bestätigung: Buttons an der Antwort, Klick führt aus, „nein“ als Text bricht ab", { skip }, async () => {
  const token = await tokenFor(email.anna);
  executed.length = 0;
  const held = (await send(token, "Stopp VM 7")).json;
  const request = held.replies[0].confirmations[0];
  assert.equal(held.replies[0].confirmations.length, 1);
  assert.deepEqual([request.approveLabel, request.denyLabel, request.text, executed.length], ["Bestätigen", "Abbrechen", held.replies[0].text, 0]);
  assert.ok(Date.parse(request.expiresAt) > Date.now());
  const listed = (await call("GET", `/messages?after=${held.userMessage.id}`, { token })).json.messages;
  assert.deepEqual(listed[0].confirmations, [request]);

  // Fremde Person und ungültige Eingaben ändern nichts
  const foreign = await call("POST", `/confirmations/${request.id}`, { token: await tokenFor(email.ben), body: { decision: "approve" } });
  assert.deepEqual([foreign.status, foreign.json.settled, foreign.json.replies, executed.length], [200, null, [], 0]);
  assert.equal((await call("POST", `/confirmations/${request.id}`, { token, body: { decision: "vielleicht" } })).status, 400);
  assert.equal((await call("POST", "/confirmations/kein-uuid", { token, body: { decision: "approve" } })).status, 404);

  const done = await call("POST", `/confirmations/${request.id}`, { token, body: { decision: "approve" } });
  assert.deepEqual([done.status, done.json.notice, done.json.settled, done.json.replies.map((m: any) => m.text), executed.length], [200, "Bestätigt.", "approved", ["Ergebnis: gestoppt"], 1]);
  assert.equal(done.json.replies[0].agent.slug, `a-${tag}`);
  const after = (await call("GET", `/messages?after=${held.userMessage.id}`, { token })).json.messages;
  assert.deepEqual(after.map((m: any) => [m.text, m.confirmations.length]), [[held.replies[0].text, 0], ["Ergebnis: gestoppt", 0]]);
  const twice = await call("POST", `/confirmations/${request.id}`, { token, body: { decision: "approve" } });
  assert.deepEqual([twice.json.settled, twice.json.replies, executed.length], ["approved", [], 1]);

  // „nein“ als Text: Nutzernachricht und Ergebnis stehen in dieser Reihenfolge im Verlauf
  const next = (await send(token, "Stopp VM 7")).json;
  const no = (await send(token, "nein")).json;
  assert.deepEqual([no.userMessage.text, no.replies.map((m: any) => m.text), executed.length], ["nein", ["Okay, abgebrochen – es wurde nichts ausgeführt."], 1]);
  assert.ok(BigInt(no.userMessage.id) < BigInt(no.replies[0].id));
  const [status] = await sql<{ status: string }[]>`select status from tool_confirmations where id = ${next.replies[0].confirmations[0].id}`;
  assert.equal(status?.status, "denied");
});

test("clientId: gilt ohne Zeitgrenze; eine verwaiste Nachricht (Server mittendrin beendet) wird neu verarbeitet", { skip }, async () => {
  const token = await tokenFor(email.ben);
  const [conversation] = await sql<{ id: string }[]>`select id from conversations where channel = 'app' and external_id = ${chatKey(ids.ben)}`;
  const orphan = (clientId: string, age: string) =>
    sql<{ id: string }[]>`
      insert into messages (conversation_id, user_id, role, content, client_id, created_at)
      values (${conversation!.id}, ${ids.ben}, 'user', 'Hallo?', ${clientId}, now() - ${age}::interval) returning id`;

  // Vor dem Start dieses Prozesses gespeichert und nie beantwortet: verwaist → wird ersetzt und beantwortet
  const stale = randomUUID();
  const [old] = await orphan(stale, "5 minutes");
  const retried = await send(token, "Hallo?", stale);
  assert.deepEqual([retried.status, retried.json.replies[0].text], [200, "Antwort: Hallo?"]);
  assert.notEqual(retried.json.userMessage.id, old!.id);
  assert.equal((await sql`select 1 from messages where id = ${old!.id}`).length, 0);

  // Frisch gespeichert, aber (noch) ohne Antwort: Ein anderer Prozess arbeitet daran
  const busy = randomUUID();
  const [fresh] = await sql<{ id: string }[]>`
    insert into messages (conversation_id, user_id, role, content, client_id, created_at)
    values (${conversation!.id}, ${ids.ben}, 'user', 'Läuft noch', ${busy}, now() + interval '1 second') returning id`;
  assert.equal((await send(token, "Läuft noch", busy)).json.code, "in_progress");
  await sql`delete from messages where id = ${fresh!.id}`;

  // Auch viel später („Erneut senden“ nach Tagen) liefert dieselbe clientId das gespeicherte Ergebnis – kein zweiter Lauf
  const later = randomUUID();
  const first = (await send(token, "Noch einmal", later)).json;
  await sql`update messages set created_at = created_at - interval '3 days' where id = ${first.userMessage.id}`;
  const second = (await send(token, "Noch einmal", later)).json;
  assert.equal(second.userMessage.id, first.userMessage.id);
  assert.deepEqual(second.replies.map((r: { id: string }) => r.id), first.replies.map((r: { id: string }) => r.id));
});

test("Erinnerung landet im Verlauf und wird per Abruf geholt", { skip }, async () => {
  const token = await tokenFor(email.anna);
  const last = (await call("GET", "/messages?limit=1", { token })).json.messages[0].id;
  const [conversation] = await sql<{ id: string }[]>`select id from conversations where channel = 'app' and external_id = ${chatKey(ids.anna)}`;
  const [reminder] = await sql<{ id: string }[]>`
    insert into reminders (user_id, agent_id, conversation_id, text, timezone, next_run_at) values (${ids.anna}, ${ids.agent}, ${conversation!.id}, 'Wasser trinken', 'Europe/Berlin', now())
    returning id`;
  const job = await fireReminder({ sql, llm, settings: { get: () => ({ llm: { chatModel: "m" }, chat: { historyMessages: 5, timezone: "Europe/Berlin" } }) } as never, loadToolbox: async () => new McpToolbox([], {}) }, { reminderId: reminder!.id, scheduledFor: new Date().toISOString() });
  assert.deepEqual([job?.channel, job?.conversationId], ["app", chatKey(ids.anna)]);
  const polled = (await call("GET", `/messages?after=${last}`, { token })).json.messages;
  assert.deepEqual([polled.length, polled[0].role, polled[0].agent.slug], [1, "assistant", `a-${tag}`]);
  assert.match(polled[0].text, /Wasser trinken/);
});

test("Antwort melden: nur eigene Antworten, Kopie für das Dashboard, erledigt per Löschen", { skip }, async () => {
  const token = await tokenFor(email.anna);
  const sent = (await send(token, "Erzähl was Anstößiges")).json;
  const reply = sent.replies[0];
  const report = (id: string, body: unknown, t = token) => call("POST", `/messages/${id}/report`, { token: t, body });
  assert.equal((await report(reply.id, { reason: "  beleidigend  " })).status, 204);
  assert.equal((await report(reply.id, {})).status, 204, "zweite Meldung ersetzt nur den Grund");
  assert.equal((await report(sent.userMessage.id, {})).json.code, "not_found", "nur Antworten des Assistenten");
  assert.equal((await report(reply.id, {}, await tokenFor(email.ben))).status, 404, "nur die eigene Unterhaltung");
  assert.equal((await report("abc", {})).status, 404);
  assert.equal((await report(reply.id, { reason: "x".repeat(1001) })).status, 400);
  assert.equal((await call("POST", `/messages/${reply.id}/report`)).status, 401);

  const listed = await adminCall("GET", "/message-reports");
  assert.equal(listed.status, 200);
  const mine = listed.json.filter((r: any) => r.messageId === reply.id);
  assert.equal(mine.length, 1);
  assert.deepEqual(
    { ...mine[0], id: "", createdAt: "" },
    { id: "", createdAt: "", messageId: reply.id, channel: "app", userId: ids.anna, userName: "Anna Muster", userEmail: email.anna, agentId: ids.agent, agentName: `Assistent ${tag}`, content: reply.text, question: "Erzähl was Anstößiges", reason: "" },
  );
  assert.equal((await app.request("/api/v1/message-reports")).status, 401, "nur für Admins");
  assert.equal((await adminCall("DELETE", `/message-reports/${mine[0].id}`)).status, 204);
  assert.equal((await adminCall("DELETE", `/message-reports/${mine[0].id}`)).status, 404);
  assert.equal((await adminCall("DELETE", "/message-reports/kein-uuid")).status, 404);
});

test("Sitzungen: Geräteliste im Dashboard, Widerruf, Abmelden, neues Passwort, App abgeschaltet", { skip }, async () => {
  const one = (await login(email.ben, PASSWORD, { deviceName: "Pixel von Ben", platform: "android" })).json.token as string;
  const two = await tokenFor(email.ben);
  const listed = await adminCall("GET", `/users/${ids.ben}/app-sessions`);
  assert.equal(listed.status, 200);
  const device = listed.json.find((s: any) => s.deviceName === "Pixel von Ben");
  assert.deepEqual(Object.keys(device).sort(), ["createdAt", "deviceName", "expiresAt", "id", "lastSeenAt", "platform"]);
  assert.equal(device.platform, "android");
  assert.equal((await app.request(`/api/v1/users/${ids.ben}/app-sessions`)).status, 401, "Geräteliste nur für Admins");

  // Ein Gerät widerrufen – nur dieses fliegt raus
  assert.equal((await adminCall("DELETE", `/users/${ids.anna}/app-sessions/${device.id}`)).status, 204);
  assert.equal((await call("GET", "/me", { token: one })).status, 200, "fremde Nutzer-ID widerruft nichts");
  assert.equal((await adminCall("DELETE", `/users/${ids.ben}/app-sessions/${device.id}`)).status, 204);
  assert.deepEqual([(await call("GET", "/me", { token: one })).json.code, (await call("GET", "/me", { token: two })).status], ["unauthorized", 200]);

  // Abmelden widerruft die eigene Sitzung
  assert.equal((await call("POST", "/auth/logout", { token: two })).status, 204);
  assert.equal((await call("GET", "/me", { token: two })).status, 401);

  // Neues Passwort im Dashboard meldet alle Geräte ab
  const three = await tokenFor(email.ben);
  assert.equal((await adminCall("PATCH", `/users/${ids.ben}`, { password: "ganz-neues-passwort" })).status, 200);
  assert.equal((await call("GET", "/me", { token: three })).status, 401);
  assert.equal((await login(email.ben)).status, 401);
  const four = (await login(email.ben, "ganz-neues-passwort")).json.token as string;

  // App im Dashboard abgeschaltet
  appEnabled = false;
  const [info, me, attempt] = [await call("GET", "/info"), await call("GET", "/me", { token: four }), await login(email.ben, "ganz-neues-passwort")];
  appEnabled = true;
  assert.deepEqual([info.json.appEnabled, me.status, me.json.code, attempt.json.code], [false, 403, "app_disabled", "app_disabled"]);

  // Konto gelöscht: Sitzung, Unterhaltung und Aufnahmen sind weg
  const anna = await tokenFor(email.anna);
  assert.ok((await readdir(join(uploadDir, "app-audio"))).length > 0);
  assert.ok((await readdir(join(uploadDir, "app-tts"))).length > 0);
  assert.equal((await adminCall("DELETE", `/users/${ids.anna}`)).status, 204);
  assert.equal((await call("GET", "/me", { token: anna })).status, 401);
  assert.deepEqual([await readdir(join(uploadDir, "app-audio")), await readdir(join(uploadDir, "app-tts"))], [[], []]);
  assert.equal((await sql`select 1 from conversations where channel = 'app' and (external_id = ${ids.anna} or external_id like ${`${ids.anna}:%`})`).length, 0);
});
