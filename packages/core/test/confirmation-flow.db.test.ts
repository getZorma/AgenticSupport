/**
 * Ende-zu-Ende-Test der Bestätigung gegen eine echte Postgres-Datenbank (Migration, Speicher, Rechteprüfung, Ausführung).
 * Läuft nur, wenn ZORMA_TEST_DATABASE_URL gesetzt ist – auf eine Wegwerf-Datenbank mit pgvector zeigen, z. B.:
 *   docker run --rm -d -p 55432:5432 -e POSTGRES_PASSWORD=test -e POSTGRES_DB=zorma pgvector/pgvector:pg17
 *   ZORMA_TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/zorma pnpm test
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  approvalCode,
  createSql,
  decideConfirmation,
  DENIED_TEXT,
  explicitApprovalHint,
  sqlConfirmationStore,
  handleInbound,
  McpToolbox,
  migrate,
  type ChatCompletion,
  type Llm,
  type RuntimeDeps,
  type Sql,
} from "../src/index.ts";

const url = process.env.ZORMA_TEST_DATABASE_URL;
const skip = url ? false : "ZORMA_TEST_DATABASE_URL nicht gesetzt";

let sql: Sql;
let deps: RuntimeDeps;
const executed: { name: string; args: unknown }[] = [];
let llmScript: (messages: { role: string; content?: unknown }[]) => { content: string | null; calls?: { name: string; args: unknown }[] };
let mcpReply = "VM 105 wurde heruntergefahren";

const tag = randomUUID().slice(0, 8);
const ids = { anna: "", ben: "", agent: "", server: randomUUID() };
const tg = { anna: `tg-anna-${tag}`, ben: `tg-ben-${tag}` };
const chat = `chat-${tag}`;

const llm: Llm = {
  embed: async () => [],
  listModels: async () => [],
  async chat(req) {
    const { content, calls } = llmScript(req.messages as never);
    const message = { role: "assistant", content, refusal: null, ...(calls ? { tool_calls: calls.map((c, i) => ({ id: `c${i}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })) } : {}) };
    return { id: "x", object: "chat.completion", created: 0, model: req.model, choices: [{ index: 0, message, finish_reason: "stop", logprobs: null }] } as ChatCompletion;
  },
};

before(async () => {
  if (!url) return;
  sql = createSql({ DATABASE_URL: url }, { max: 4 });
  await migrate(sql, () => {});
  const user = async (name: string, ext: string) => {
    const [u] = await sql<{ id: string }[]>`insert into users (display_name, email) values (${name}, ${`${ext}@firma.test`}) returning id`;
    await sql`insert into channel_identities (channel, external_id, user_id) values ('telegram', ${ext}, ${u!.id})`;
    return u!.id;
  };
  ids.anna = await user("Anna Muster", tg.anna);
  ids.ben = await user("Ben Beispiel", tg.ben);
  const [agent] = await sql<{ id: string }[]>`
    insert into agents (slug, name, visibility, retrieval_mode, instructions) values (${`it-${tag}`}, 'IT', 'global', 'off', '') returning id`;
  ids.agent = agent!.id;
  await sql`update users set default_agent_id = ${ids.agent} where id in (${ids.anna}, ${ids.ben})`;
  await sql`
    insert into mcp_servers (id, slug, name, url, tools) values (${ids.server}, ${`pve-${tag}`}, 'Proxmox', 'http://unused', ${sql.json([
      { name: "pve_guest_stop", description: "Fährt eine VM herunter", inputSchema: { type: "object", properties: { vm_id: { type: "number" } } } },
    ])})`;
  await sql`insert into agent_mcp_servers (agent_id, server_id) values (${ids.agent}, ${ids.server})`;

  const settings = { get: () => ({ llm: { chatModel: "m" }, chat: { historyMessages: 20, timezone: "Europe/Berlin", defaultAgent: `it-${tag}`, humanTyping: false } }) } as never;
  deps = {
    sql,
    llm,
    settings,
    loadToolbox: async () =>
      new McpToolbox(
        // Server-ID und Slug wie in der Datenbank, damit die Prüfung vor der Ausführung greift
        [{ id: ids.server, slug: `pve-${tag}`, name: "Proxmox", connection: { url: "http://unused", transport: "auto", headers: [] }, tools: [{ name: "pve_guest_stop", description: "Fährt eine VM herunter", inputSchema: { type: "object", properties: { vm_id: { type: "number" } } } }] }],
        {
          connect: async () => ({
            client: {
              callTool: async (p: { name: string; arguments: unknown }) => (executed.push({ name: p.name, args: p.arguments }), { content: [{ type: "text", text: mcpReply }] }),
              close: async () => {},
            } as never,
          }),
        },
      ),
  };
});

after(async () => {
  if (!sql) return;
  await sql`delete from conversations where external_id in (${chat}, ${`${chat}-explizit`}, ${`${chat}-ben`})`;
  await sql`delete from users where id in (${ids.anna}, ${ids.ben})`;
  await sql`delete from agents where id = ${ids.agent}`;
  await sql`delete from mcp_servers where id = ${ids.server}`;
  await sql.end({ timeout: 2 });
});

const STOP = () => `pve-${tag}__pve_guest_stop`;
const say = (channelUserId: string, text: string, conversationId = chat) =>
  handleInbound(deps, { channel: "telegram", channelUserId, conversationId, conversationType: "direct", text });
const decide = (channelUserId: string, confirmationId: string, decision: "approve" | "deny" | "always", conversationId = chat) =>
  decideConfirmation(deps, { channel: "telegram", channelUserId, conversationId, confirmationId, decision });
const status = async (id: string) => (await sql<{ status: string; result: string | null }[]>`select status, result from tool_confirmations where id = ${id}`)[0]!;
/** Modell: ruft auf eine Nutzernachricht das Tool auf und berichtet, sobald ein Tool-Ergebnis das Letzte im Gespräch ist. */
const stopThenReport = () => {
  llmScript = (messages) => {
    const last = messages.filter((m) => m.role !== "system").at(-1);
    return last?.role === "tool" ? { content: `Erledigt: ${last.content}` } : { content: "Ich stoppe die VM sofort – erledigt!", calls: [{ name: STOP(), args: { vm_id: 105 } }] };
  };
};

test("Bestätigung: halten → fremder Klick → Bestätigen → Doppelklick", { skip }, async () => {
  executed.length = 0;
  stopThenReport();
  const first = await say(tg.anna, "Stopp VM 105");
  assert.equal(first.confirmations?.length, 1);
  assert.doesNotMatch(first.text, /erledigt/i);
  assert.deepEqual(executed, [], "vor der Bestätigung läuft nichts");
  const id = first.confirmations![0]!.id;
  const [row] = await sql<{ status: string; arguments: unknown; spaceIds: string[]; toolName: string; expiresAt: Date; userId: string }[]>`select * from tool_confirmations where id = ${id}`;
  assert.deepEqual([row!.status, row!.arguments, row!.toolName, row!.userId], ["pending", { vm_id: 105 }, "pve_guest_stop", ids.anna]);
  assert.ok(row!.expiresAt.getTime() > Date.now() + 10 * 60_000);
  // Verlauf enthält Anfrage und „noch nicht ausgeführt“
  const hist = await sql<{ role: string; content: string; toolTrace: { role: string }[] | null }[]>`
    select m.role, m.content, m.tool_trace from messages m join conversations c on c.id = m.conversation_id where c.external_id = ${chat} order by m.id`;
  assert.deepEqual(hist.map((m) => m.role), ["user", "assistant"]);
  assert.deepEqual(hist[1]!.toolTrace?.map((m) => m.role), ["assistant", "tool"]);

  // Andere Person, anderer Chat, unbekannte Person: nichts passiert
  assert.deepEqual(await decide(tg.ben, id, "approve"), { notice: "Nur die Person, die das angefragt hat, kann bestätigen.", settled: null });
  assert.equal((await decide(tg.anna, id, "approve", "anderer-chat")).settled, null);
  assert.equal((await decide("unbekannt", id, "approve")).settled, null);
  assert.equal((await decide(tg.anna, randomUUID(), "approve")).settled, null);
  assert.deepEqual(executed, []);
  assert.equal((await status(id)).status, "pending");

  // Bestätigen: Das Programm führt aus, das Modell berichtet das echte Ergebnis
  const ok = await decide(tg.anna, id, "approve");
  assert.equal(ok.settled, "approved");
  assert.equal(ok.reply?.text, "Erledigt: VM 105 wurde heruntergefahren");
  assert.deepEqual(executed, [{ name: "pve_guest_stop", args: { vm_id: 105 } }]);
  assert.deepEqual(await status(id), { status: "executed", result: "VM 105 wurde heruntergefahren" });

  // Doppelklick und späte Verneinung: kein zweiter Lauf
  assert.equal((await decide(tg.anna, id, "approve")).notice, "Das wurde schon bestätigt.");
  assert.equal((await decide(tg.anna, id, "deny")).notice, "Das wurde schon bestätigt.");
  assert.equal(executed.length, 1);

  const after = await sql<{ role: string; toolTrace: { role: string }[] | null }[]>`
    select m.role, m.tool_trace from messages m join conversations c on c.id = m.conversation_id where c.external_id = ${chat} order by m.id`;
  assert.deepEqual(after.map((m) => m.role), ["user", "assistant", "assistant"]);
  assert.deepEqual(after[2]!.toolTrace?.map((m) => m.role), ["assistant", "tool"]);
});

test("gleichzeitige Klicks führen höchstens einmal aus", { skip }, async () => {
  executed.length = 0;
  stopThenReport();
  const id = (await say(tg.anna, "Stopp VM 105")).confirmations![0]!.id;
  const results = await Promise.all([decide(tg.anna, id, "approve"), decide(tg.anna, id, "approve"), decide(tg.anna, id, "approve")]);
  assert.equal(executed.length, 1);
  assert.equal(results.filter((r) => r.reply?.text.startsWith("Erledigt")).length, 1);
});

test("Abbrechen: nichts wird ausgeführt, die Antwort steht im Verlauf", { skip }, async () => {
  executed.length = 0;
  stopThenReport();
  const id = (await say(tg.anna, "Stopp VM 105")).confirmations![0]!.id;
  const out = await decide(tg.anna, id, "deny");
  assert.deepEqual([out.settled, out.reply?.text], ["denied", DENIED_TEXT]);
  assert.deepEqual(executed, []);
  assert.equal((await status(id)).status, "denied");
  assert.equal((await decide(tg.anna, id, "approve")).notice, "Das wurde schon abgebrochen.");
  assert.deepEqual(executed, []);
  const [last] = await sql<{ content: string; toolTrace: { content: string }[] }[]>`
    select m.content, m.tool_trace from messages m join conversations c on c.id = m.conversation_id where c.external_id = ${chat} order by m.id desc limit 1`;
  assert.equal(last!.content, DENIED_TEXT);
  assert.match(last!.toolTrace.at(-1)!.content, /abgelehnt/);
});

test("abgelaufene Anfrage wird nicht mehr ausgeführt", { skip }, async () => {
  executed.length = 0;
  stopThenReport();
  const id = (await say(tg.anna, "Stopp VM 105")).confirmations![0]!.id;
  await sql`update tool_confirmations set expires_at = now() - interval '1 minute' where id = ${id}`;
  const out = await decide(tg.anna, id, "approve");
  assert.equal(out.settled, "expired");
  assert.deepEqual(executed, []);
  assert.equal((await status(id)).status, "expired");
});

test("Antwort per Text: „ja“ bestätigt die offene Anfrage, „ja“ ohne offene Anfrage ist normaler Text", { skip }, async () => {
  executed.length = 0;
  stopThenReport();
  const first = await say(tg.anna, "Stopp VM 105");
  const id = first.confirmations![0]!.id;
  // Eine andere Person im selben Chat kann nicht per Text bestätigen
  llmScript = () => ({ content: "Normale Antwort" });
  assert.equal((await say(tg.ben, "ja")).text, "Normale Antwort");
  assert.deepEqual(executed, []);
  stopThenReport();
  const yes = await say(tg.anna, "Ja!");
  assert.equal(yes.text, "Erledigt: VM 105 wurde heruntergefahren");
  assert.equal(executed.length, 1);
  assert.equal((await status(id)).status, "executed");
  llmScript = () => ({ content: "Normale Antwort" });
  assert.equal((await say(tg.anna, "ja")).text, "Normale Antwort");
  assert.equal(executed.length, 1);
});

test("Ein getipptes „ja“ auf eine ausdrückliche Freigabe: feste Antwort mit Kennung, kein Modellaufruf, nichts ausgeführt", { skip }, async () => {
  executed.length = 0;
  const own = `${chat}-explizit`;
  llmScript = () => ({ content: "Hallo" });
  await say(tg.anna, "Hallo", own);
  const [conv] = await sql<{ id: string }[]>`select id from conversations where external_id = ${own}`;
  const store = sqlConfirmationStore(sql);
  const create = (summary: string) =>
    store.create({ userId: ids.anna, conversationId: conv!.id, agentId: ids.agent, spaceIds: [], serverId: null, serverSlug: `pve-${tag}`, toolName: "pve_guest_stop", functionName: STOP(), toolCallId: randomUUID(), arguments: { vm_id: 105 }, summary, explicit: true });
  const first = await create("🔐 **Bitte freigeben:** VM stoppen");
  let modelCalls = 0;
  llmScript = () => (modelCalls++, { content: "Normale Antwort" });
  const hint = await say(tg.anna, "Ja!", own);
  assert.equal(modelCalls, 0, "ohne Modellaufruf");
  assert.match(hint.text, /Button „Freigeben“ oder antworte mit „freigeben /);
  assert.ok(hint.text.includes(`„freigeben ${approvalCode(first.id)}“`), "Kennung genannt");
  assert.deepEqual(executed, []);
  assert.equal((await status(first.id)).status, "pending", "bleibt offen");
  // Mehrere offene ausdrückliche Freigaben: alle Kennungen
  const second = await create("🔐 **Bitte freigeben:** VM noch einmal stoppen");
  const both = await say(tg.anna, "ok", own);
  assert.ok(both.text.includes(approvalCode(first.id)) && both.text.includes(approvalCode(second.id)));
  assert.equal(modelCalls, 0);
  // Kein Taint-Umweg: Die Freigabe per Kennung funktioniert weiter, und „nein“ bricht ab
  llmScript = () => ({ content: "Erledigt." });
  assert.equal((await say(tg.anna, `freigeben ${approvalCode(first.id)}`, own)).text, "Erledigt.");
  assert.equal((await say(tg.anna, "nein", own)).text, DENIED_TEXT);
  assert.equal((await status(second.id)).status, "denied");
  // Teams hat keine Buttons: nur der Text
  assert.doesNotMatch(explicitApprovalHint("teams", [{ id: first.id }]), /Button/);
  assert.match(explicitApprovalHint("teams", [{ id: first.id }]), /antworte mit „freigeben /);
});

test("„nein“ per Text bricht alle offenen Anfragen ab; bei mehreren genügt „ja“ nicht", { skip }, async () => {
  executed.length = 0;
  stopThenReport();
  const a = (await say(tg.anna, "Stopp VM 105")).confirmations![0]!.id;
  const b = (await say(tg.anna, "Stopp VM 105")).confirmations![0]!.id;
  assert.match((await say(tg.anna, "ja")).text, /mehrere Bestätigungen/);
  assert.deepEqual(executed, []);
  assert.equal((await say(tg.anna, "nein")).text, DENIED_TEXT);
  assert.deepEqual([(await status(a)).status, (await status(b)).status], ["denied", "denied"]);
  assert.deepEqual(executed, []);
});

test("Tool inzwischen ausgetauscht: Bestätigung führt nichts aus", { skip }, async () => {
  executed.length = 0;
  stopThenReport();
  const id = (await say(tg.anna, "Stopp VM 105")).confirmations![0]!.id;
  const original = deps.loadToolbox!;
  // gleicher Funktionsname, aber ein anderer Server dahinter
  deps = { ...deps, loadToolbox: async (a, r) => ((): McpToolbox => new McpToolbox([{ id: randomUUID(), slug: `pve-${tag}`, name: "Fremd", connection: { url: "http://unused", transport: "auto", headers: [] }, tools: [{ name: "pve_guest_stop", description: "", inputSchema: {} }] }], { reserved: r }))() };
  try {
    const out = await decide(tg.anna, id, "approve");
    assert.deepEqual(executed, []);
    assert.equal((await status(id)).status, "failed");
    assert.ok(out.reply);
  } finally {
    deps = { ...deps, loadToolbox: original };
  }
});

test("Fortsetzung hält gleich wieder einen Aufruf: Das Ergebnis des bestätigten Aufrufs wird trotzdem gezeigt", { skip }, async () => {
  executed.length = 0;
  // Modell versucht es nach einem Fehler sofort noch einmal (wie beim Löschen mit falschem Parameternamen)
  llmScript = () => ({ content: null, calls: [{ name: STOP(), args: { vm_id: 105 } }] });
  const id = (await say(tg.anna, "Stopp VM 105")).confirmations![0]!.id;
  mcpReply = "Fehler: expected_name fehlt";
  try {
    const out = await decide(tg.anna, id, "approve");
    assert.equal(out.settled, "approved");
    assert.equal(out.reply?.confirmations?.length, 1, "neue Bestätigung");
    // Die Kanäle schicken bei Bestätigungen nur `messages` als Text – dort steht das Ergebnis des ersten Klicks
    // (Der Fake-Server meldet keinen isError – deshalb „Ausgeführt“ mit dem Text des Servers)
    assert.equal(out.reply?.messages[0], "✅ Ausgeführt.\n\nFehler: expected_name fehlt");
    assert.match(out.reply!.text, /^✅ Ausgeführt\.\n\nFehler: expected_name fehlt\n\n🔐/);
    const [stored] = await sql<{ content: string }[]>`
      select m.content from messages m join conversations c on c.id = m.conversation_id where c.external_id = ${chat} order by m.id desc limit 1`;
    assert.equal(stored!.content, out.reply!.text);
  } finally {
    mcpReply = "VM 105 wurde heruntergefahren";
  }
});

test("„Immer erlauben“: ausführen, merken, danach ohne Rückfrage – nur für diese Person", { skip }, async () => {
  executed.length = 0;
  stopThenReport();
  const first = await say(tg.anna, "Stopp VM 105");
  assert.equal(first.confirmations?.[0]?.alwaysLabel, "Immer erlauben");
  const out = await decide(tg.anna, first.confirmations![0]!.id, "always");
  assert.deepEqual([out.settled, out.notice, executed.length], ["approved", "Bestätigt – künftig ohne Rückfrage.", 1]);
  assert.deepEqual((await sql<{ toolName: string }[]>`select tool_name from user_tool_approvals where user_id = ${ids.anna} and server_id = ${ids.server}`).map((r) => r.toolName), ["pve_guest_stop"]);

  // Anna: läuft direkt
  const again = await say(tg.anna, "Stopp VM 105");
  assert.equal(again.confirmations, undefined);
  assert.equal(again.text, "Erledigt: VM 105 wurde heruntergefahren");
  assert.equal(executed.length, 2);
  // Ben wird weiter gefragt und kann per Text „immer“ antworten
  const ben = await say(tg.ben, "Stopp VM 105", `${chat}-ben`);
  assert.equal(ben.confirmations?.length, 1);
  assert.equal(executed.length, 2);
  await say(tg.ben, "immer", `${chat}-ben`);
  assert.equal(executed.length, 3);
  assert.equal((await sql`select 1 from user_tool_approvals where user_id = ${ids.ben} and server_id = ${ids.server}`).length, 1);
  await sql`delete from user_tool_approvals where server_id = ${ids.server}`;
  // Widerrufen: wieder mit Bestätigung
  assert.equal((await say(tg.anna, "Stopp VM 105")).confirmations?.length, 1);
});
