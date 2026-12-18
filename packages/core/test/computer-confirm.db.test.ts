/**
 * Computer-Use mit Bestätigung gegen eine echte Postgres-Datenbank (docs/computer-use.md §7.6):
 * `handleInbound` → Freigabe gehalten → `decideConfirmation` → Fortsetzung bedient den Fake-Computer.
 * Dazu: Shell-Befehle einzeln, Ablehnen, entfernter Computer und die Zusicherung, dass nirgends Bilddaten gespeichert werden.
 * Läuft nur, wenn ZORMA_TEST_DATABASE_URL gesetzt ist, z. B.:
 *   ZORMA_TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/zorma pnpm test
 * (Wegwerf-Datenbank mit pgvector, siehe packages/core/test/confirmation-flow.db.test.ts)
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import {
  COMPUTER_GRANTED_RESULT,
  computerInputSchema,
  createComputer,
  createComputerControlClient,
  createSql,
  createStaticComputerManager,
  decideConfirmation,
  DENIED_TEXT,
  handleInbound,
  McpToolbox,
  migrate,
  SecretBox,
  sqlComputerStore,
  type ChatCompletion,
  type Computer,
  type Llm,
  type RuntimeDeps,
  type Sql,
} from "../src/index.ts";
import { createFakeComputer, type FakeComputer } from "../../../tools/fake-computer.ts";

const url = process.env.ZORMA_TEST_DATABASE_URL;
const skip = url ? false : "ZORMA_TEST_DATABASE_URL nicht gesetzt";

type Msg = { role: string; content?: unknown };
type Turn = { content: string | null; calls?: { name: string; args: unknown }[] };

let sql: Sql;
let deps: RuntimeDeps;
let fake: FakeComputer;
let fakeUrl = "";
let computer: Computer;
let agentId = "";
const ids = { anna: "", ben: "" };
const tag = randomUUID().slice(0, 8);
const tg = { anna: `tg-anna-${tag}`, ben: `tg-ben-${tag}` };
const chat = `chat-${tag}`;
const secrets = new SecretBox("test-key-test-key-test-key-0123456789");

/** Antwort des Modells, abhängig vom Verlauf des aktuellen Laufs. */
let llmScript: (messages: Msg[], n: number) => Turn;
let llmCalls = 0;
const llm: Llm = {
  embed: async () => [],
  listModels: async () => [],
  async chat(req) {
    const { content, calls } = llmScript(req.messages as Msg[], llmCalls++);
    const message = { role: "assistant", content, refusal: null, ...(calls ? { tool_calls: calls.map((c, i) => ({ id: `c${llmCalls}_${i}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })) } : {}) };
    return { id: "x", object: "chat.completion", created: 0, model: req.model, choices: [{ index: 0, message, finish_reason: "stop", logprobs: null }] } as ChatCompletion;
  },
};

/**
 * Modell: Zug 0 ruft `first` auf (wird gehalten). Nach der Freigabe kommt – falls angegeben – ein Aufruf aus `afterResume`,
 * danach der Bericht.
 */
const script = (first: { name: string; args: unknown }[], afterResume: { name: string; args: unknown }[] = []): typeof llmScript => (messages, n) => {
  if (n === 0) return { content: "Ich öffne die Seite sofort – erledigt!", calls: first };
  if (n === 1 && afterResume.length > 0) return { content: null, calls: afterResume };
  const tool = String(messages.filter((m) => m.role === "tool").at(-1)?.content ?? "");
  return { content: tool.startsWith("Exit-Code") ? `Erledigt: ${tool.slice(0, 60)}` : "Bericht: Der Bildschirm zeigt die Seite." };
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
  computer = await createComputer(sql, secrets, computerInputSchema.parse({ slug: `pc-${tag}`, name: "Büro-PC", allowShell: true, requireConfirmation: true }));
  // Der Fake-Computer prüft das Token, das die Runtime aus der Datenbank entschlüsselt
  fake = createFakeComputer({ token: await sqlComputerStore(sql, secrets).token(computer.id), allowExec: true });
  await new Promise<void>((resolve) => fake.server.listen(0, "127.0.0.1", resolve));
  fakeUrl = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;
  const [agent] = await sql<{ id: string }[]>`
    insert into agents (slug, name, visibility, retrieval_mode, instructions, computer_id) values (${`it-${tag}`}, 'IT', 'global', 'off', '', ${computer.id}) returning id`;
  agentId = agent!.id;
  await sql`update users set default_agent_id = ${agentId} where id in (${ids.anna}, ${ids.ben})`;

  const settings = { secrets, get: () => ({ llm: { chatModel: "m" }, chat: { historyMessages: 20, timezone: "Europe/Berlin", defaultAgent: `it-${tag}`, humanTyping: false } }) } as never;
  deps = {
    sql,
    llm,
    settings,
    loadToolbox: async (_a, reserved) => new McpToolbox([], { reserved }),
    // Store: Standard (Tabelle `computers`), damit auch die Belegung in der Datenbank mitgeprüft wird
    computers: { manager: createStaticComputerManager(fakeUrl), control: (u, t) => createComputerControlClient({ url: u, token: t }) },
  };
});

after(async () => {
  if (fake) await new Promise<void>((resolve) => (fake.server.closeAllConnections(), fake.server.close(() => resolve())));
  if (!sql) return;
  await sql`delete from conversations where external_id = ${chat}`;
  await sql`delete from users where id in (${ids.anna}, ${ids.ben})`;
  await sql`delete from agents where id = ${agentId}`;
  await sql`delete from computers where slug = ${`pc-${tag}`}`;
  await sql.end({ timeout: 2 });
});

const say = (channelUserId: string, text: string) => handleInbound(deps, { channel: "telegram", channelUserId, conversationId: chat, conversationType: "direct", text });
const decide = (channelUserId: string, confirmationId: string, decision: "approve" | "deny", conversationId = chat) =>
  decideConfirmation(deps, { channel: "telegram", channelUserId, conversationId, confirmationId, decision });
const row = async (id: string) =>
  (await sql<{ status: string; result: string | null; serverId: string | null; serverSlug: string; toolName: string; functionName: string; arguments: unknown; summary: string }[]>`select * from tool_confirmations where id = ${id}`)[0]!;
const lock = async () => (await sql<{ lockOwner: string | null; lastUsedAt: Date | null }[]>`select lock_owner, last_used_at from computers where id = ${computer.id}`)[0]!;
let shotsBase = 0;
const shots = () => fake.screenshots - shotsBase;
const reset = (turns: typeof llmScript) => ((fake.actions.length = 0), (fake.execTimeouts.length = 0), (shotsBase = fake.screenshots), (llmCalls = 0), (llmScript = turns));
const CLICK = { name: "computer_click", args: { x: 640, y: 400 } };

test("Freigabe pro Anfrage: halten → fremder Klick → Bestätigen → Fortsetzung bedient den Computer", { skip }, async () => {
  reset(script([CLICK], [CLICK]));
  const first = await say(tg.anna, "Öffne bitte die Webseite example.org");
  assert.equal(first.confirmations?.length, 1);
  assert.doesNotMatch(first.text, /erledigt/i);
  assert.match(first.text, /^🔐 \*\*Bitte bestätigen:\*\* Computer „Büro-PC“ verwenden\n\nIT möchte für diese Anfrage den Computer bedienen/);
  assert.deepEqual(fake.actions, [], "vor der Freigabe wird nichts am Computer getan");
  assert.equal(shots(), 0);
  assert.equal((await lock()).lockOwner, null, "gehaltene Aufrufe belegen den Computer nicht");

  const id = first.confirmations![0]!.id;
  const held = await row(id);
  assert.deepEqual([held.status, held.serverId, held.serverSlug, held.toolName, held.functionName, held.arguments], ["pending", null, "computer", "computer_use", "computer_click", { x: 640, y: 400 }]);

  // Andere Person, anderer Chat: nichts passiert
  assert.deepEqual(await decide(tg.ben, id, "approve"), { notice: "Nur die Person, die das angefragt hat, kann bestätigen.", settled: null });
  assert.equal((await decide(tg.anna, id, "approve", "anderer-chat")).settled, null);
  assert.deepEqual(fake.actions, []);
  assert.equal((await row(id)).status, "pending");

  const ok = await decide(tg.anna, id, "approve");
  assert.equal(ok.settled, "approved");
  assert.equal(ok.reply?.text, "Bericht: Der Bildschirm zeigt die Seite.");
  // Der gehaltene Klick selbst läuft nicht (der Bildschirm kann sich geändert haben); der Klick der Fortsetzung schon, ohne Rückfrage
  assert.partialDeepStrictEqual(fake.actions, [{ type: "click", x: 640, y: 400 }]);
  assert.equal(fake.actions.length, 1);
  assert.ok(shots() >= 2, "frischer Screenshot nach der Freigabe und nach dem Klick");
  assert.deepEqual(await row(id).then((r) => [r.status, r.result]), ["executed", COMPUTER_GRANTED_RESULT]);
  assert.equal(ok.reply?.confirmations, undefined);

  // Belegung frei, Nutzung vermerkt
  const l = await lock();
  assert.equal(l.lockOwner, null);
  assert.ok(l.lastUsedAt && Date.now() - l.lastUsedAt.getTime() < 60_000);

  // Doppelklick: kein zweiter Lauf
  const actions = fake.actions.length;
  assert.equal((await decide(tg.anna, id, "approve")).notice, "Das wurde schon bestätigt.");
  assert.equal(fake.actions.length, actions);
});

test("Shell-Befehl wird einzeln mit dem echten Befehl vorgelegt und nach „Bestätigen“ genau so ausgeführt", { skip }, async () => {
  const command = "ls -la /home/computer";
  reset(script([{ name: "computer_exec", args: { command } }], []));
  const first = await say(tg.anna, "Öffne den Browser und liste Dateien");
  assert.equal(first.confirmations?.length, 1);
  assert.match(first.text, new RegExp(`^🔐 \\*\\*Bitte bestätigen:\\*\\* Shell-Befehl auf dem Computer „Büro-PC“\\n\\nBefehl: \`${command.replaceAll(".", "\\.")}\``));
  assert.deepEqual(fake.actions, []);
  const id = first.confirmations![0]!.id;
  const held = await row(id);
  assert.deepEqual([held.serverId, held.serverSlug, held.toolName, held.functionName, held.arguments], [null, "computer", "computer_exec", "computer_exec", { command }]);

  const ok = await decide(tg.anna, id, "approve");
  assert.equal(ok.settled, "approved");
  assert.deepEqual(fake.actions, [{ type: "exec", command }]);
  const done = await row(id);
  assert.equal(done.status, "executed");
  assert.match(done.result!, /^Exit-Code 0\n[\s\S]*fake: ls -la \/home\/computer/);
  assert.match(ok.reply!.text, /^Erledigt: Exit-Code 0/);
  assert.equal((await lock()).lockOwner, null);
});

test("Shell-Befehl mit timeout_seconds: Schlüssel bleiben in der Datenbank unverändert, das Zeitlimit kommt beim Computer an", { skip }, async () => {
  const args = { command: "sleep 3; echo fertig", timeout_seconds: 7 };
  reset(script([{ name: "computer_exec", args }], []));
  const first = await say(tg.anna, "Führe den Befehl aus");
  assert.equal(first.confirmations?.length, 1);
  const id = first.confirmations![0]!.id;
  assert.deepEqual((await row(id)).arguments, args, "timeout_seconds wird beim Lesen nicht zu timeoutSeconds");
  assert.deepEqual(fake.actions, []);

  const ok = await decide(tg.anna, id, "approve");
  assert.equal(ok.settled, "approved");
  assert.deepEqual(fake.actions, [{ type: "exec", command: args.command }]);
  assert.deepEqual(fake.execTimeouts, [7000]);
  const done = await row(id);
  assert.equal(done.status, "executed");
  assert.match(done.result!, /^Exit-Code 0\n/);
});

test("Abbrechen: nichts wird am Computer getan, die Antwort steht im Verlauf", { skip }, async () => {
  reset(script([CLICK]));
  const id = (await say(tg.anna, "Öffne bitte die Webseite example.org")).confirmations![0]!.id;
  const out = await decide(tg.anna, id, "deny");
  assert.deepEqual([out.settled, out.reply?.text], ["denied", DENIED_TEXT]);
  assert.deepEqual(fake.actions, []);
  assert.equal(shots(), 0);
  assert.equal((await row(id)).status, "denied");
  assert.equal((await decide(tg.anna, id, "approve")).notice, "Das wurde schon abgebrochen.");
  assert.deepEqual(fake.actions, []);
  const [last] = await sql<{ content: string }[]>`
    select m.content from messages m join conversations c on c.id = m.conversation_id where c.external_id = ${chat} order by m.id desc limit 1`;
  assert.equal(last!.content, DENIED_TEXT);
});

test("Antwort per Text: „ja“ gibt die Nutzung des Computers frei", { skip }, async () => {
  reset(script([CLICK], [CLICK]));
  const id = (await say(tg.anna, "Öffne bitte die Webseite example.org")).confirmations![0]!.id;
  const yes = await say(tg.anna, "Ja");
  assert.equal(yes.text, "Bericht: Der Bildschirm zeigt die Seite.");
  assert.equal((await row(id)).status, "executed");
  assert.equal(fake.actions.length, 1);
});

test("Computer inzwischen entfernt: Bestätigung führt nichts aus", { skip }, async () => {
  reset(script([CLICK], []));
  const id = (await say(tg.anna, "Öffne bitte die Webseite example.org")).confirmations![0]!.id;
  // Zuordnung gelöst (z. B. Computer im Dashboard gelöscht: on delete set null)
  await sql`update agents set computer_id = null where id = ${agentId}`;
  try {
    llmScript = () => ({ content: "Der Computer ist leider nicht mehr da." });
    const out = await decide(tg.anna, id, "approve");
    assert.equal(out.settled, "approved");
    assert.deepEqual(fake.actions, []);
    assert.equal(shots(), 0);
    const done = await row(id);
    assert.equal(done.status, "failed");
    assert.match(done.result ?? "", /^Der Computer ist nicht mehr verfügbar/);
  } finally {
    await sql`update agents set computer_id = ${computer.id} where id = ${agentId}`;
  }
});

test("Nirgends Bilddaten: nicht in messages, runs, tool_confirmations", { skip }, async () => {
  const hasImage = /data:image|;base64|iVBORw0KGgo/;
  const messages = await sql<{ content: string; toolTrace: unknown; displayText: string | null }[]>`
    select m.content, m.tool_trace, m.display_text from messages m join conversations c on c.id = m.conversation_id where c.external_id = ${chat}`;
  assert.ok(messages.length > 0);
  for (const m of messages) {
    assert.doesNotMatch(JSON.stringify(m), hasImage);
    // Nur die feste „Abgebrochen“-Antwort (Ablehnen, confirmation-flow.ts) speichert den abgelehnten Aufruf; sonst keine Computer-Aufrufe im Verlauf
    if (m.content !== DENIED_TEXT) assert.doesNotMatch(JSON.stringify(m.toolTrace ?? []), /computer_/, "Computer-Aufrufe kommen nicht in den gespeicherten Verlauf");
  }
  const runs = await sql`select r.* from runs r join conversations c on c.id = r.conversation_id where c.external_id = ${chat}`;
  assert.ok(runs.length > 0);
  for (const r of runs) assert.doesNotMatch(JSON.stringify(r), hasImage);
  const confirmations = await sql`select t.* from tool_confirmations t join conversations c on c.id = t.conversation_id where c.external_id = ${chat}`;
  assert.ok(confirmations.length >= 4);
  for (const t of confirmations) assert.doesNotMatch(JSON.stringify(t), hasImage);
  // Das Protokoll der Läufe kennt die Computer-Aufrufe (ohne Bilder)
  const logged = JSON.stringify(runs.map((r) => r.tools));
  assert.match(logged, /"server":"computer"/);
});
