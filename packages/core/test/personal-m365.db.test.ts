/**
 * Persönliche Integration Microsoft 365 über Router und Bestätigung gegen eine echte Postgres-Datenbank:
 * Gruppenchats (auch mit fest gebundenem persönlichem Agenten) bekommen keine Tools, die bestätigte Ausführung prüft die
 * Zugriffsregel erneut. Microsoft (Token-Endpunkt, Graph) ist gefakt.
 * Läuft nur mit ZORMA_TEST_DATABASE_URL (siehe confirmation-flow.db.test.ts).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  createSql,
  decideConfirmation,
  handleInbound,
  McpToolbox,
  migrate,
  personalM365SettingsSchema,
  SecretBox,
  sqlIntegrationStore,
  type ChatCompletion,
  type Llm,
  type RuntimeDeps,
  type Sql,
} from "../src/index.ts";

const url = process.env.ZORMA_TEST_DATABASE_URL;
const skip = url ? false : "ZORMA_TEST_DATABASE_URL nicht gesetzt";

const tag = randomUUID().slice(0, 8);
const box = new SecretBox("test-key-personal-m365");
const ids = { anna: "", agent: "" };
const tg = `tg-anna-${tag}`;
const group = `gruppe-${tag}`;
const directChat = `direkt-${tag}`;

let sql: Sql;
let deps: RuntimeDeps;
let toolsSeen: string[][] = [];
let script: (last: string) => { content: string | null; calls?: { name: string; args: unknown }[] } = () => ({ content: "ok" });
const graph: { method: string; path: string; body: string }[] = [];

const llm: Llm = {
  embed: async () => [],
  listModels: async () => [],
  async chat(req) {
    toolsSeen.push((req.tools ?? []).map((t) => (t as { function: { name: string } }).function.name));
    const last = req.messages.at(-1) as { role: string; content?: unknown };
    const { content, calls } = last.role === "user" ? script(String(last.content)) : { content: "Erledigt.", calls: undefined };
    const message = { role: "assistant", content, refusal: null, ...(calls ? { tool_calls: calls.map((c, i) => ({ id: `c${i}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })) } : {}) };
    return { id: "x", object: "chat.completion", created: 0, model: req.model, choices: [{ index: 0, message, finish_reason: "stop", logprobs: null }] } as ChatCompletion;
  },
};

const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(input));
  if (u.pathname.endsWith("/oauth2/v2.0/token")) return Response.json({ access_token: "AT", refresh_token: "RT-neu", expires_in: 3600 });
  graph.push({ method: init?.method ?? "GET", path: u.pathname, body: String(init?.body ?? "") });
  if (u.pathname === "/v1.0/me/sendMail") return new Response(null, { status: 202 });
  return Response.json({ value: [] });
}) as typeof fetch;

before(async () => {
  if (!url) return;
  sql = createSql({ DATABASE_URL: url }, { max: 4 });
  await migrate(sql, () => {});
  const [u] = await sql<{ id: string }[]>`insert into users (display_name, email) values ('Anna Muster', ${`anna-${tag}@firma.test`}) returning id`;
  ids.anna = u!.id;
  await sql`insert into channel_identities (channel, external_id, user_id) values ('telegram', ${tg}, ${ids.anna})`;
  const [agent] = await sql<{ id: string }[]>`
    insert into agents (slug, name, visibility, owner_user_id, retrieval_mode, instructions) values (${`pm-${tag}`}, 'Annas Assistent', 'personal', ${ids.anna}, 'off', '') returning id`;
  ids.agent = agent!.id;
  await sql`update users set default_agent_id = ${ids.agent} where id = ${ids.anna}`;
  // Admin bindet Annas persönlichen Agenten an einen Gruppenchat
  await sql`insert into channel_bindings (channel, conversation_id, agent_id) values ('telegram', ${group}, ${ids.agent})`;
  const settings = {
    get: () => ({
      llm: { chatModel: "m" },
      chat: { historyMessages: 10, timezone: "Europe/Berlin", defaultAgent: `pm-${tag}`, humanTyping: false },
      m365: { tenantId: randomUUID(), clientId: randomUUID(), clientSecret: "geheim", loginEnabled: false, dashboardUrl: "https://agenthelper.test" },
      personalM365: personalM365SettingsSchema.parse({ enabled: true, calendarRead: true, mailRead: true, mailSend: true }),
    }),
    secrets: box,
  } as never;
  deps = { sql, llm, settings, m365: { fetch: fakeFetch }, loadToolbox: async (_a, reserved) => new McpToolbox([], { reserved }) };
  await sqlIntegrationStore(sql, box).save({ userId: ids.anna, provider: "m365", externalId: `oid-${tag}`, accountName: `anna-${tag}@firma.test`, accountEmail: `anna-${tag}@firma.test`, accountDisplayName: "Anna", scopes: ["Calendars.Read", "Mail.Read", "Mail.Send"], refreshToken: "RT-start" });
});

after(async () => {
  if (!sql) return;
  await sql`delete from channel_bindings where conversation_id = ${group}`;
  await sql`delete from conversations where external_id in ${sql([group, directChat])}`;
  await sql`delete from agents where id = ${ids.agent}`;
  await sql`delete from users where id = ${ids.anna}`;
  await sql.end({ timeout: 2 });
});

const send = (conversationId: string, conversationType: "direct" | "group", text: string) =>
  handleInbound(deps, { channel: "telegram", channelUserId: tg, conversationId, conversationType, text });

test("Persönlicher Agent im Gruppenchat (auch fest gebunden): keine Microsoft-365-Tools; im Direktchat schon", { skip }, async () => {
  toolsSeen = [];
  script = () => ({ content: "Dazu komme ich hier nicht." });
  await send(group, "group", "Was steht in meinen Mails?");
  assert.deepEqual(toolsSeen[0]!.filter((t) => t.startsWith("m365_")), []);
  toolsSeen = [];
  await send(directChat, "direct", "Was steht in meinen Mails?");
  assert.ok(toolsSeen[0]!.includes("m365_mails"));
});

test("Bestätigte Mail wird gesendet – aber nicht mehr, wenn der Agent inzwischen kein persönlicher mehr ist", { skip }, async () => {
  script = (text) => (/schick/i.test(text) ? { content: null, calls: [{ name: "m365_mail_senden", args: { an: ["ben@firma.test"], betreff: "Termin", text: "Passt Montag?" } }] } : { content: "ok" });
  const held = await send(directChat, "direct", "Schick Ben eine Mail: Passt Montag?");
  assert.equal(held.confirmations?.length, 1);
  assert.match(held.text, /E-Mail aus deinem Postfach senden/);
  assert.equal(graph.length, 0);
  const outcome = await decideConfirmation(deps, { channel: "telegram", channelUserId: tg, conversationId: directChat, confirmationId: held.confirmations![0]!.id, decision: "approve" });
  assert.equal(outcome.settled, "approved");
  const sent = graph.find((g) => g.path === "/v1.0/me/sendMail")!;
  assert.deepEqual(JSON.parse(sent.body).message.toRecipients, [{ emailAddress: { address: "ben@firma.test" } }]);
  const [c] = await sql<{ status: string; arguments: unknown }[]>`select status, arguments from tool_confirmations where id = ${held.confirmations![0]!.id}`;
  assert.equal(c!.status, "executed");

  // Zweite Mail gehalten, dann wird der Agent global → Freigabe führt nichts aus
  graph.length = 0;
  const second = await send(directChat, "direct", "Schick Ben noch eine Mail");
  await sql`update agents set visibility = 'global', owner_user_id = null where id = ${ids.agent}`;
  try {
    const blocked = await decideConfirmation(deps, { channel: "telegram", channelUserId: tg, conversationId: directChat, confirmationId: second.confirmations![0]!.id, decision: "approve" });
    assert.match(blocked.reply!.text, /Es wurde nichts ausgeführt/);
    assert.equal(graph.filter((g) => g.path === "/v1.0/me/sendMail").length, 0);
    const [c2] = await sql<{ status: string; result: string }[]>`select status, result from tool_confirmations where id = ${second.confirmations![0]!.id}`;
    assert.equal(c2!.status, "failed");
    assert.match(c2!.result, /Kein Zugriff auf Microsoft 365/);
  } finally {
    await sql`update agents set visibility = 'personal', owner_user_id = ${ids.anna} where id = ${ids.agent}`;
  }
  // Keine Tokens in Protokoll und Verlauf
  const dump = JSON.stringify(await sql`select tools, error from runs where agent_id = ${ids.agent}`) + JSON.stringify(await sql`select content, tool_trace from messages where agent_id = ${ids.agent}`);
  assert.ok(!dump.includes("RT-") && !dump.includes("\"AT\""));
});
