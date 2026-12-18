/**
 * Bestätigungs-Einstellungen der MCP-Server und der interne Endpunkt für Button-Klicks, gegen eine echte Postgres-Datenbank.
 * Läuft nur mit ZORMA_TEST_DATABASE_URL (Wegwerf-Datenbank mit pgvector, siehe packages/core/test/confirmation-flow.db.test.ts).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createSql, McpToolbox, migrate, SecretBox, type ChatCompletion, type Llm, type Sql } from "@zorma/core";
import { createApp } from "../src/app.ts";

const url = process.env.ZORMA_TEST_DATABASE_URL;
const skip = url ? false : "ZORMA_TEST_DATABASE_URL nicht gesetzt";

let sql: Sql;
let app: ReturnType<typeof createApp>;
const tag = randomUUID().slice(0, 8);
const ADMIN = "admin-token";
const INTERNAL = "internal-token";
const admin = { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" };
const internal = { authorization: `Bearer ${INTERNAL}`, "content-type": "application/json" };
const executed: unknown[] = [];

const llm: Llm = {
  embed: async () => [],
  listModels: async () => [],
  async chat(req) {
    const last = req.messages.filter((m) => m.role !== "system").at(-1);
    const message =
      last?.role === "tool"
        ? { role: "assistant", content: `Ergebnis: ${last.content}`, refusal: null }
        : { role: "assistant", content: null, refusal: null, tool_calls: [{ id: "c1", type: "function", function: { name: `srv-${tag}__stop`, arguments: '{"vmid":7}' } }] };
    return { id: "x", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, message, finish_reason: "stop", logprobs: null }] } as ChatCompletion;
  },
};

before(async () => {
  if (!url) return;
  sql = createSql({ DATABASE_URL: url }, { max: 4 });
  await migrate(sql, () => {});
  const settings = { get: () => ({ llm: { chatModel: "m" }, chat: { historyMessages: 20, timezone: "Europe/Berlin", defaultAgent: `a-${tag}`, humanTyping: false } }), secrets: new SecretBox("test-key-test-key-test-key-0123456789") } as never;
  app = createApp({
    sql, llm, settings,
    env: { INTERNAL_API_TOKEN: INTERNAL, ADMIN_API_TOKEN: ADMIN } as never,
    enqueue: async () => {},
    setupCode: { get: () => null, clear: () => {} },
    loadToolbox: async (_a, reserved) =>
      new McpToolbox([{ id: serverId, slug: `srv-${tag}`, name: "Test", connection: { url: "http://unused", transport: "auto", headers: [] }, tools: [{ name: "stop", description: "Stoppt", inputSchema: { type: "object", properties: {} } }] }], {
        reserved,
        connect: async () => ({ client: { callTool: async (p: unknown) => (executed.push(p), { content: [{ type: "text", text: "gestoppt" }] }), close: async () => {} } as never }),
      }),
  });
});

let serverId = "";
after(async () => {
  if (!sql) return;
  await sql`delete from conversations where external_id = ${`chat-${tag}`}`;
  await sql`delete from users where email = ${`u-${tag}@firma.test`}`;
  await sql`delete from agents where slug = ${`a-${tag}`}`;
  await sql`delete from mcp_servers where slug = ${`srv-${tag}`}`;
  await sql.end({ timeout: 2 });
});

const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = admin) => {
  const res = await app.request(path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
};

test("MCP-Server: Bestätigung ist standardmäßig an und lässt sich pro Server und Tool einstellen", { skip }, async () => {
  const created = await call("POST", "/api/v1/mcp-servers", { slug: `srv-${tag}`, name: "Test", url: "http://127.0.0.1:1/mcp" });
  assert.equal(created.status, 201);
  serverId = created.json.id;
  assert.deepEqual([created.json.confirmMode, created.json.confirmOverrides], ["mutating", {}]);
  const patched = await call("PATCH", `/api/v1/mcp-servers/${serverId}`, { confirmMode: "all", confirmOverrides: { list: false } });
  assert.deepEqual([patched.json.confirmMode, patched.json.confirmOverrides], ["all", { list: false }]);
  // PATCH ohne die Felder lässt sie unverändert
  assert.deepEqual((await call("PATCH", `/api/v1/mcp-servers/${serverId}`, { description: "x" })).json.confirmMode, "all");
  assert.equal((await call("PATCH", `/api/v1/mcp-servers/${serverId}`, { confirmMode: "manchmal" })).status, 400);
  assert.equal((await call("PATCH", `/api/v1/mcp-servers/${serverId}`, { confirmOverrides: { x: "ja" } })).status, 400);
  assert.deepEqual((await call("GET", "/api/v1/mcp-servers")).json.find((s: any) => s.id === serverId).confirmMode, "all");
});

test("interner Endpunkt: Token Pflicht, Klick bestätigt und führt aus", { skip }, async () => {
  const [u] = await sql<{ id: string }[]>`insert into users (display_name, email) values ('Anna', ${`u-${tag}@firma.test`}) returning id`;
  await sql`insert into channel_identities (channel, external_id, user_id) values ('telegram', ${`tg-${tag}`}, ${u!.id})`;
  const [a] = await sql<{ id: string }[]>`insert into agents (slug, name, visibility, retrieval_mode) values (${`a-${tag}`}, 'IT', 'global', 'off') returning id`;
  await sql`update users set default_agent_id = ${a!.id} where id = ${u!.id}`;
  await sql`update mcp_servers set tools = ${sql.json([{ name: "stop", description: "Stoppt", inputSchema: {} }])} where id = ${serverId}`;
  await sql`insert into agent_mcp_servers (agent_id, server_id) values (${a!.id}, ${serverId})`;

  const msg = { channel: "telegram", channelUserId: `tg-${tag}`, conversationId: `chat-${tag}`, conversationType: "direct", text: "Stopp VM 7" };
  assert.equal((await call("POST", "/internal/v1/messages", msg, { "content-type": "application/json" })).status, 401);
  const first = await call("POST", "/internal/v1/messages", msg, internal);
  assert.equal(first.status, 200);
  const c = first.json.confirmations[0];
  assert.deepEqual([first.json.messages, executed.length], [[], 0]);

  const click = { channel: "telegram", channelUserId: `tg-${tag}`, conversationId: `chat-${tag}`, decision: "approve" };
  assert.equal((await call("POST", `/internal/v1/confirmations/${c.id}`, click, { "content-type": "application/json" })).status, 401);
  assert.equal((await call("POST", "/internal/v1/confirmations/kein-uuid", click, internal)).status, 400);
  assert.equal((await call("POST", `/internal/v1/confirmations/${c.id}`, { ...click, decision: "vielleicht" }, internal)).status, 400);
  const done = await call("POST", `/internal/v1/confirmations/${c.id}`, click, internal);
  assert.equal(done.status, 200);
  assert.deepEqual([done.json.settled, done.json.reply.text, executed.length], ["approved", "Ergebnis: gestoppt", 1]);
});

test("„Immer erlauben“ über den internen Endpunkt; im Dashboard einsehen und widerrufen", { skip }, async () => {
  executed.length = 0;
  const msg = { channel: "telegram", channelUserId: `tg-${tag}`, conversationId: `chat-${tag}`, conversationType: "direct", text: "Stopp VM 7" };
  const first = (await call("POST", "/internal/v1/messages", msg, internal)).json;
  assert.equal(first.confirmations[0].alwaysLabel, "Immer erlauben");
  const click = { channel: "telegram", channelUserId: `tg-${tag}`, conversationId: `chat-${tag}`, decision: "always" };
  const done = await call("POST", `/internal/v1/confirmations/${first.confirmations[0].id}`, click, internal);
  assert.deepEqual([done.status, done.json.settled, executed.length], [200, "approved", 1]);

  const listed = await call("GET", `/api/v1/mcp-servers/${serverId}/approvals`);
  assert.deepEqual(listed.json.map((a: any) => [a.displayName, a.toolName]), [["Anna", "stop"]]);
  assert.equal((await call("GET", `/api/v1/mcp-servers/${serverId}/approvals`, undefined, { "content-type": "application/json" })).status, 401);
  // Ohne Rückfrage
  const second = (await call("POST", "/internal/v1/messages", msg, internal)).json;
  assert.deepEqual([second.confirmations, executed.length], [undefined, 2]);
  // Widerrufen → wieder mit Bestätigung
  assert.equal((await call("DELETE", `/api/v1/mcp-servers/${serverId}/approvals`, { userId: listed.json[0].userId, toolName: "stop" })).status, 204);
  assert.deepEqual((await call("GET", `/api/v1/mcp-servers/${serverId}/approvals`)).json, []);
  assert.equal((await call("POST", "/internal/v1/messages", msg, internal)).json.confirmations.length, 1);
});
