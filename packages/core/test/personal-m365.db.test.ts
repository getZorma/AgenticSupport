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
  cleanupIntegrationFlows,
  createLinkCode,
  createSql,
  decideConfirmation,
  handleInbound,
  processIdentityLinkEvents,
  redeemLinkCode,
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
const tgNew = `tg-neu-${tag}`;
const newChat = `direkt-neu-${tag}`;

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

const event = { id: "EV1", subject: "Planung", start: { dateTime: "2026-12-21T09:00:00", timeZone: "UTC" }, end: { dateTime: "2026-12-21T10:00:00", timeZone: "UTC" }, attendees: [{ emailAddress: { address: "ben@firma.test" } }] };
let isOrganizer = true;
const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(input));
  if (u.pathname.endsWith("/oauth2/v2.0/token")) return Response.json({ access_token: "AT", refresh_token: "RT-neu", expires_in: 3600 });
  const method = init?.method ?? "GET";
  graph.push({ method, path: u.pathname, body: String(init?.body ?? "") });
  if (u.pathname === "/v1.0/me/sendMail") return new Response(null, { status: 202 });
  if (u.pathname === "/v1.0/me/events/EV1" && method === "GET") return Response.json({ ...event, isOrganizer });
  if (u.pathname.startsWith("/v1.0/me/events/EV1")) return method === "PATCH" ? Response.json(event) : new Response(null, { status: 202 });
  return Response.json({ value: [] });
}) as typeof fetch;

before(async () => {
  if (!url) return;
  sql = createSql({ DATABASE_URL: url }, { max: 4 });
  await migrate(sql, () => {});
  const [u] = await sql<{ id: string }[]>`insert into users (display_name, email) values ('Anna Muster', ${`anna-${tag}@firma.test`}) returning id`;
  ids.anna = u!.id;
  // Seit zwei Tagen verknüpft: Die Wartezeit für neue Chat-Konten (24 h) ist vorbei
  await sql`insert into channel_identities (channel, external_id, user_id, linked_at) values ('telegram', ${tg}, ${ids.anna}, now() - interval '2 days')`;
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
      personalM365: personalM365SettingsSchema.parse({ enabled: true, calendarRead: true, calendarWrite: true, mailRead: true, mailSend: true }),
    }),
    secrets: box,
  } as never;
  deps = { sql, llm, settings, m365: { fetch: fakeFetch }, loadToolbox: async (_a, reserved) => new McpToolbox([], { reserved }) };
  await sqlIntegrationStore(sql, box).save({ userId: ids.anna, provider: "m365", externalId: `oid-${tag}`, accountName: `anna-${tag}@firma.test`, accountEmail: `anna-${tag}@firma.test`, accountDisplayName: "Anna", scopes: ["Calendars.ReadWrite", "Mail.Read", "Mail.Send"], refreshToken: "RT-start" });
});

after(async () => {
  if (!sql) return;
  await sql`delete from channel_bindings where conversation_id = ${group}`;
  await sql`delete from conversations where external_id in ${sql([group, directChat, newChat])}`;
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

test("Termin ändern bzw. absagen: Argumente überstehen tool_confirmations (jsonb) und werden nach der Bestätigung ausgeführt", { skip }, async () => {
  graph.length = 0;
  script = (text) =>
    /verschieb/i.test(text)
      ? { content: null, calls: [{ name: "m365_termin_aendern", args: { terminId: "EV1", beginn: "2026-12-21T14:00" } }] }
      : /absag/i.test(text)
        ? { content: null, calls: [{ name: "m365_termin_absagen", args: { terminId: "EV1", kommentar: "Bin krank" } }] }
        : { content: "ok" };
  const held = await send(directChat, "direct", "Verschieb die Planung auf 14 Uhr");
  assert.equal(held.confirmations?.length, 1, held.text);
  const id = held.confirmations![0]!.id;
  const [stored] = await sql<{ arguments: Record<string, unknown> }[]>`select arguments from tool_confirmations where id = ${id}`;
  assert.deepEqual(stored!.arguments, { terminId: "EV1", beginn: "2026-12-21T14:00", ende: "2026-12-21T15:00" });
  graph.length = 0;
  const outcome = await decideConfirmation(deps, { channel: "telegram", channelUserId: tg, conversationId: directChat, confirmationId: id, decision: "approve" });
  assert.equal(outcome.settled, "approved");
  const patch = graph.find((g) => g.method === "PATCH")!;
  assert.equal(patch.path, "/v1.0/me/events/EV1");
  assert.deepEqual(JSON.parse(patch.body), { start: { dateTime: "2026-12-21T13:00:00", timeZone: "UTC" }, end: { dateTime: "2026-12-21T14:00:00", timeZone: "UTC" } });
  const [after1] = await sql<{ status: string }[]>`select status from tool_confirmations where id = ${id}`;
  assert.equal(after1!.status, "executed");

  // Absagen einer fremden Einladung (ablehnen) mit Kommentar
  isOrganizer = false;
  try {
    const cancel = await send(directChat, "direct", "Bitte den Termin absagen");
    const cid = cancel.confirmations![0]!.id;
    assert.match(cancel.text, /Einladung ablehnen/);
    graph.length = 0;
    await decideConfirmation(deps, { channel: "telegram", channelUserId: tg, conversationId: directChat, confirmationId: cid, decision: "approve" });
    const decline = graph.find((g) => g.method === "POST")!;
    assert.equal(decline.path, "/v1.0/me/events/EV1/decline");
    assert.deepEqual(JSON.parse(decline.body), { comment: "Bin krank", sendResponse: true });
    const [after2] = await sql<{ status: string }[]>`select status from tool_confirmations where id = ${cid}`;
    assert.equal(after2!.status, "executed");
  } finally {
    isOrganizer = true;
  }
});

test("Fremd eingelöster Code: bisheriger Chat bekommt einen Hinweis, das neue Chat-Konto 24 h keine Mails – außer es verbindet selbst", { skip }, async () => {
  const { code } = await createLinkCode(sql, ids.anna);
  const user = await redeemLinkCode(sql, { code, channel: "telegram", externalId: tgNew, displayName: "Mallory" });
  assert.equal(user?.id, ids.anna);
  const [event] = await sql<{ id: string }[]>`select id from identity_link_events where user_id = ${ids.anna} and external_id = ${tgNew}`;
  assert.ok(event, "Ereignis angelegt");

  // Neues Chat-Konto: nur „verbinden“, der Agent erklärt warum
  toolsSeen = [];
  let system = "";
  const original = llm.chat;
  llm.chat = async (req) => ((system = String((req.messages[0] as { content: string }).content)), original(req));
  script = () => ({ content: "Das geht hier gerade nicht." });
  try {
    await handleInbound(deps, { channel: "telegram", channelUserId: tgNew, conversationId: newChat, conversationType: "direct", text: "Was steht in meinen Mails?" });
  } finally {
    llm.chat = original;
  }
  assert.deepEqual(toolsSeen[0]!.filter((t) => t.startsWith("m365_")), ["m365_verbinden"]);
  assert.match(system, /erst vor Kurzem mit dem Konto der Person verknüpft/);

  // Worker: Hinweis an den bisherigen Direktchat (dort hat Anna vorher geschrieben), nicht an den neuen
  const unreachable: string[] = [];
  const jobs = await processIdentityLinkEvents(sql, { timeZone: "Europe/Berlin", onUnreachable: (e) => unreachable.push(e.id) });
  const mine = jobs.filter((j) => j.conversationId === directChat || j.conversationId === newChat);
  assert.deepEqual(mine.map((j) => [j.channel, j.conversationId, j.conversationType]), [["telegram", directChat, "direct"]]);
  assert.match(mine[0]!.reply.text, /Sicherheitshinweis.*Telegram \(„Mallory“\)/s);
  const [stored] = await sql<{ content: string }[]>`
    select m.content from messages m join conversations c on c.id = m.conversation_id where c.external_id = ${directChat} and m.role = 'assistant' order by m.id desc limit 1`;
  assert.match(stored!.content, /Sicherheitshinweis/);
  const [processed] = await sql<{ notifiedChats: number }[]>`select notified_chats from identity_link_events where id = ${event!.id}`;
  assert.equal(processed!.notifiedChats, 1);
  assert.deepEqual(unreachable.filter((u) => u === event!.id), []);
  // Nur einmal
  assert.equal((await processIdentityLinkEvents(sql, { timeZone: "Europe/Berlin" })).filter((j) => j.conversationId === directChat).length, 0);

  // Verbindet die Person aus dem neuen Chat-Konto heraus neu, darf es sofort
  await sqlIntegrationStore(sql, box).save({ userId: ids.anna, provider: "m365", externalId: `oid-${tag}`, accountName: `anna-${tag}@firma.test`, accountEmail: `anna-${tag}@firma.test`, accountDisplayName: "Anna", scopes: ["Calendars.ReadWrite", "Mail.Read", "Mail.Send"], refreshToken: "RT-2", connectedChannel: "telegram", connectedExternalId: tgNew });
  toolsSeen = [];
  await handleInbound(deps, { channel: "telegram", channelUserId: tgNew, conversationId: newChat, conversationType: "direct", text: "Und jetzt?" });
  assert.ok(toolsSeen[0]!.includes("m365_mails"));
  // … das bisherige Chat-Konto (älter als 24 h) natürlich weiterhin
  toolsSeen = [];
  await send(directChat, "direct", "Und hier?");
  assert.ok(toolsSeen[0]!.includes("m365_mails"));
  await sql`delete from channel_identities where external_id = ${tgNew}`;
});

test("Neue Verknüpfung ohne erreichbaren bisherigen Chat: vermerkt (notified_chats = 0) und gemeldet", { skip }, async () => {
  const [u] = await sql<{ id: string }[]>`insert into users (display_name, email) values ('Ohne Chat', ${`ohne-${tag}@firma.test`}) returning id`;
  try {
    await sql`insert into channel_identities (channel, external_id, user_id) values ('discord', ${`dc-${tag}`}, ${u!.id})`;
    const { code } = await createLinkCode(sql, u!.id);
    await redeemLinkCode(sql, { code, channel: "telegram", externalId: `tg-ohne-${tag}` });
    const unreachable: string[] = [];
    await processIdentityLinkEvents(sql, { timeZone: "Europe/Berlin", onUnreachable: (e) => unreachable.push(e.userId) });
    assert.ok(unreachable.includes(u!.id));
    const [row] = await sql<{ notifiedChats: number }[]>`select notified_chats from identity_link_events where user_id = ${u!.id}`;
    assert.equal(row!.notifiedChats, 0);
    // Erstes Chat-Konto überhaupt bzw. erneutes Einlösen fürs selbe Konto: kein Hinweis
    const { code: again } = await createLinkCode(sql, u!.id);
    await redeemLinkCode(sql, { code: again, channel: "telegram", externalId: `tg-ohne-${tag}` });
    assert.equal((await sql`select 1 from identity_link_events where user_id = ${u!.id}`).length, 1);
  } finally {
    await sql`delete from users where id = ${u!.id}`;
  }
});

test("markInvalid trifft keine neu hergestellte Verbindung; abgelaufene Anmeldungen werden aufgeräumt", { skip }, async () => {
  const store = sqlIntegrationStore(sql, box);
  const before = (await store.connection(ids.anna, "m365"))!;
  await new Promise((r) => setTimeout(r, 5));
  const fresh = await store.save({ userId: ids.anna, provider: "m365", externalId: `oid-${tag}`, accountName: null, accountEmail: `anna-${tag}@firma.test`, accountDisplayName: null, scopes: ["Calendars.ReadWrite", "Mail.Read", "Mail.Send"], refreshToken: "RT-3" });
  assert.equal(fresh.id, before.id);
  await store.markInvalid(before.id, "invalid_grant (alt)", before.connectedAt);
  assert.equal((await store.connection(ids.anna, "m365"))!.status, "active", "alter Fehler trifft die neue Verbindung nicht");
  await store.markInvalid(fresh.id, "invalid_grant (neu)", fresh.connectedAt);
  assert.equal((await store.connection(ids.anna, "m365"))!.status, "invalid");
  await store.save({ userId: ids.anna, provider: "m365", externalId: `oid-${tag}`, accountName: null, accountEmail: `anna-${tag}@firma.test`, accountDisplayName: null, scopes: ["Calendars.ReadWrite", "Mail.Read", "Mail.Send"], refreshToken: "RT-4" });

  // Abgelaufene Anmeldung mit unbestätigtem (verschlüsseltem) Refresh-Token
  const { token } = await store.createLink(ids.anna, ids.agent, "m365");
  const { linkTokenHash } = await import("../src/index.ts");
  await sql`
    insert into integration_oauth_flows (id, link_token_hash, user_id, provider, secret, redirect_uri, pending, expires_at)
    values (${`flow-${tag}`}, ${linkTokenHash(token)}, ${ids.anna}, 'm365', 'enc:v1b:x', 'https://x', 'enc:v1b:geheim', now() - interval '1 minute')`;
  assert.ok((await cleanupIntegrationFlows(sql)) >= 1);
  assert.equal((await sql`select 1 from integration_oauth_flows where id = ${`flow-${tag}`}`).length, 0);
});
