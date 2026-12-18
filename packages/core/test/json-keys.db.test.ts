/**
 * JSON-Schlüssel bleiben beim Lesen aus der Datenbank unverändert: Nur Spaltennamen werden in camelCase gewandelt
 * (`tool_trace` → `toolTrace`), die Schlüssel *in* jsonb-Werten (OpenAI-Tool-Trace, MCP-Schemas, Tool-Argumente) nicht.
 * Läuft nur, wenn ZORMA_TEST_DATABASE_URL gesetzt ist – auf eine Wegwerf-Datenbank mit pgvector zeigen, z. B.:
 *   docker run --rm -d -p 55432:5432 -e POSTGRES_PASSWORD=test -e POSTGRES_DB=zorma pgvector/pgvector:pg17
 *   ZORMA_TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/zorma pnpm test
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createSql, type Sql } from "../src/db.ts";
import { migrate } from "../src/migrate.ts";
import { SecretBox } from "../src/secrets.ts";
import { historyMessages, loadHistory } from "../src/runtime.ts";
import { loadAgentToolbox } from "../src/mcp.ts";
import { sqlConfirmationStore } from "../src/confirmations.ts";

const url = process.env.ZORMA_TEST_DATABASE_URL;
const skip = url ? false : "ZORMA_TEST_DATABASE_URL nicht gesetzt";

const tag = randomUUID().slice(0, 8);
const secrets = new SecretBox("test-schluessel-test-schluessel-test-schluessel");
let sql: Sql;
const ids = { user: "", agent: "", conversation: "", server: randomUUID() };

const trace = [
  { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "pve__vm_stop", arguments: '{"vm_id":105}' } }] },
  { role: "tool", tool_call_id: "call_1", content: "ok" },
];
const tool = {
  name: "vm_stop",
  description: "Stoppt eine VM",
  inputSchema: {
    type: "object",
    properties: { vm_id: { type: "number" }, force_stop: { type: "boolean" }, nested_obj: { type: "object", properties: { inner_key: { type: "string" } } } },
    required: ["vm_id"],
  },
};

before(async () => {
  if (!url) return;
  sql = createSql({ DATABASE_URL: url }, { max: 4 });
  await migrate(sql, () => {});
  const [user] = await sql<{ id: string }[]>`insert into users (display_name) values (${`Json ${tag}`}) returning id`;
  ids.user = user!.id;
  const [agent] = await sql<{ id: string }[]>`insert into agents (slug, name, visibility) values (${`json-${tag}`}, 'Json', 'global') returning id`;
  ids.agent = agent!.id;
  const [conv] = await sql<{ id: string }[]>`
    insert into conversations (channel, external_id, type, last_message_at) values ('telegram', ${`json-${tag}`}, 'direct', now()) returning id`;
  ids.conversation = conv!.id;
});

after(async () => {
  if (!sql) return;
  await sql`delete from conversations where id = ${ids.conversation}`;
  await sql`delete from users where id = ${ids.user}`;
  await sql`delete from agents where id = ${ids.agent}`;
  await sql`delete from mcp_servers where id = ${ids.server}`;
  await sql.end({ timeout: 2 });
});

test("Spaltennamen werden camelCase, Schlüssel in jsonb nicht", { skip }, async () => {
  const value = { snake_key: 1, camelKey: 2, nested: [{ inner_key: 3 }] };
  const [row] = await sql<{ userAgentId: unknown; data: unknown }[]>`select 1 as user_agent_id, ${sql.json(value)} as data`;
  assert.equal(row!.userAgentId, 1);
  assert.deepEqual(row!.data, value);
  // Einstellungen (jsonb) kommen mit genau den gespeicherten Schlüsseln zurück
  const key = `json-test-${tag}`;
  await sql`insert into settings (key, value) values (${key}, ${sql.json(value)})`;
  const [setting] = await sql<{ value: unknown }[]>`select value from settings where key = ${key}`;
  await sql`delete from settings where key = ${key}`;
  assert.deepEqual(setting!.value, value);
  // Schreibrichtung: sql(obj) wandelt camelCase-Feldnamen in Spaltennamen (snake_case)
  const [upd] = await sql<{ id: string }[]>`
    insert into mcp_servers (slug, name, url) values (${`col-${tag}`}, 'Spalten', 'http://unused') returning id`;
  await sql`update mcp_servers set ${sql({ ignore_tls_errors: true, hostIp: "10.0.0.1" })} where id = ${upd!.id}`;
  const [col] = await sql<{ ignoreTlsErrors: boolean; hostIp: string }[]>`select ignore_tls_errors, host_ip from mcp_servers where id = ${upd!.id}`;
  await sql`delete from mcp_servers where id = ${upd!.id}`;
  assert.deepEqual(col, { ignoreTlsErrors: true, hostIp: "10.0.0.1" });
});

test("tool_trace: tool_calls und tool_call_id überleben Speichern und Wiedereinspielen", { skip }, async () => {
  await sql`insert into messages (conversation_id, agent_id, user_id, role, content) values (${ids.conversation}, ${ids.agent}, ${ids.user}, 'user', 'Stopp VM 105')`;
  await sql`insert into messages (conversation_id, agent_id, user_id, role, content, tool_trace)
            values (${ids.conversation}, ${ids.agent}, ${ids.user}, 'assistant', 'Läuft noch nicht', ${sql.json(trace as never)})`;
  const [raw] = await sql<{ toolTrace: unknown }[]>`select tool_trace from messages where conversation_id = ${ids.conversation} and tool_trace is not null`;
  assert.deepEqual(raw!.toolTrace, trace);

  const history = await loadHistory(sql, ids.conversation, ids.agent, 10);
  const replay = historyMessages(history);
  assert.deepEqual(replay.map((m) => m.role), ["user", "assistant", "tool", "assistant"]);
  assert.equal((replay[1] as { tool_calls?: { function: { arguments: string } }[] }).tool_calls?.[0]?.function.arguments, '{"vm_id":105}');
  assert.equal((replay[2] as { tool_call_id?: string }).tool_call_id, "call_1");
});

test("MCP-Tool-Schema: Eigenschaftsnamen bleiben snake_case und passen zu required", { skip }, async () => {
  await sql`insert into mcp_servers (id, slug, name, url, tools, confirm_overrides)
            values (${ids.server}, ${`pve-${tag}`}, 'Proxmox', 'http://unused', ${sql.json([tool])}, ${sql.json({ vm_stop: true, vm_list: false })})`;
  await sql`insert into agent_mcp_servers (agent_id, server_id) values (${ids.agent}, ${ids.server})`;

  const [stored] = await sql<{ tools: unknown[]; confirmOverrides: unknown }[]>`select tools, confirm_overrides from mcp_servers where id = ${ids.server}`;
  assert.deepEqual(stored!.tools, [tool]);
  // Tool-Namen als Schlüssel von confirm_overrides dürfen nicht umbenannt werden, sonst greift die Einstellung nie
  assert.deepEqual(stored!.confirmOverrides, { vm_stop: true, vm_list: false });

  const toolbox = await loadAgentToolbox(sql, secrets, ids.agent);
  const params = (toolbox.definitions()[0] as { function: { parameters: unknown } }).function.parameters as { properties: Record<string, unknown>; required: string[] };
  assert.deepEqual(Object.keys(params.properties), ["vm_id", "force_stop", "nested_obj"]);
  assert.deepEqual(params.required, ["vm_id"]);
  for (const name of params.required) assert.ok(name in params.properties, `${name} fehlt in properties`);
});

test("Gehaltene Bestätigung: Argumente kommen unverändert zurück", { skip }, async () => {
  const store = sqlConfirmationStore(sql);
  const args = { vm_id: 105, force_stop: true, options: { grace_period: 30 }, list: [{ node_name: "pve1" }] };
  const { id } = await store.create({
    userId: ids.user, conversationId: ids.conversation, agentId: ids.agent, spaceIds: [], serverId: ids.server, serverSlug: `pve-${tag}`,
    toolName: "vm_stop", functionName: `pve-${tag}__vm_stop`, toolCallId: "call_1", arguments: args, summary: "VM stoppen",
  });
  const got = await store.get(id);
  assert.deepEqual(got!.arguments, args);
  assert.deepEqual((await store.pendingInChat("telegram", `json-${tag}`, ids.user))[0]!.arguments, args);
});
