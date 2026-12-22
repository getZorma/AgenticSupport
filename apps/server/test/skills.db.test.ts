/**
 * Skills: API, Zuordnung zum Agenten, Laden (skill_load) und selbst Schreiben (skill_save), gegen eine echte Postgres-Datenbank.
 * Läuft nur mit ZORMA_TEST_DATABASE_URL (Wegwerf-Datenbank mit pgvector, siehe packages/core/test/confirmation-flow.db.test.ts).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createSql, decideConfirmation, getAgentById, handleInbound, listUsableAgents, mailSettingsSchema, migrate, runAgent, SecretBox, type ChatCompletion, type ChatRequest, type Llm, type RuntimeDeps, type Sql } from "@zorma/core";
import { createApp } from "../src/app.ts";

const url = process.env.ZORMA_TEST_DATABASE_URL;
const skip = url ? false : "ZORMA_TEST_DATABASE_URL nicht gesetzt";

const tag = randomUUID().slice(0, 8);
const ADMIN = "admin-token-skills";
const requests: ChatRequest[] = [];
/** Aufrufe, die das Modell nacheinander macht; danach antwortet es mit Text. */
let script: { name: string; arguments: string }[] = [];
const llm: Llm = {
  embed: async () => [],
  listModels: async () => [],
  async chat(req) {
    requests.push(structuredClone(req));
    const call = script.shift();
    const message = { role: "assistant", content: call ? null : "Fertig.", refusal: null, ...(call ? { tool_calls: [{ id: `c${requests.length}`, type: "function", function: call }] } : {}) };
    return { id: "x", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, message, finish_reason: "stop", logprobs: null }] } as ChatCompletion;
  },
};
const settings = {
  get: () => ({ llm: { chatModel: "m" }, assist: { model: "" }, mail: mailSettingsSchema.parse({}), chat: { historyMessages: 20, timezone: "Europe/Berlin", defaultAgent: `x-${tag}`, humanTyping: false } }),
  secrets: new SecretBox("test-key-test-key-test-key-0123456789"),
} as never;

let sql: Sql;
let deps: RuntimeDeps;
let app: ReturnType<typeof createApp>;

before(async () => {
  if (!url) return;
  sql = createSql({ DATABASE_URL: url }, { max: 4 });
  await migrate(sql, () => {});
  deps = { sql, llm, settings };
  app = createApp({ ...deps, env: { INTERNAL_API_TOKEN: "internal", ADMIN_API_TOKEN: ADMIN } as never, enqueue: async () => {}, setupCode: { get: () => null, clear: () => {} } });
});

after(async () => {
  if (!sql) return;
  await sql`delete from agents where slug like ${`sk-${tag}%`}`;
  await sql`delete from skills where slug like ${`%-${tag}`}`;
  await sql`delete from conversations where external_id like ${`%-${tag}`}`;
  await sql`delete from users where email like ${`%-${tag}@firma.test`}`;
  await sql.end({ timeout: 2 });
});

const call = async (method: string, path: string, body?: unknown, token = ADMIN) => {
  const res = await app.request(`/api/v1${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
};
const newSkill = async (name: string, over: object = {}) => {
  const res = await call("POST", "/skills", { slug: `${name}-${tag}`, name, description: `Beschreibung ${name}`, instructions: `Anleitung ${name}`, ...over });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json;
};
const newAgent = async (suffix: string, skillIds: string[]) => {
  const res = await call("POST", "/agents", { slug: `sk-${tag}-${suffix}`, name: suffix, visibility: "global", retrievalMode: "off", remindersEnabled: false, skillIds });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json;
};
const run = async (agentId: string, calls: typeof script = []) => {
  requests.length = 0;
  script = [...calls];
  const out = await runAgent(deps, { agent: (await getAgentById(sql, agentId))!, userName: "Anna", text: "Hallo", history: [], spaceIds: [] });
  return { out, system: String(requests[0]!.messages[0]!.content), tools: requests[0]!.tools, last: String(requests.at(-1)!.messages.at(-1)!.content) };
};
const load = (name: string) => ({ name: "skill_load", arguments: JSON.stringify({ name }) });

test("Skills: anlegen, ändern, löschen – nur für Admins", { skip }, async () => {
  assert.equal((await call("GET", "/skills", undefined, "falsch")).status, 401);
  const s = await newSkill("crud");
  assert.deepEqual([s.enabled, s.agentIds, s.instructions], [true, [], "Anleitung crud"]);
  assert.equal((await call("POST", "/skills", { slug: s.slug, name: "x", description: "x", instructions: "x" })).status, 409);
  for (const bad of [{ slug: "Mit Leerzeichen" }, { description: " " }, { instructions: "" }, { description: "x".repeat(1025) }]) {
    assert.equal((await call("POST", "/skills", { slug: `bad-${tag}`, name: "x", description: "x", instructions: "x", ...bad })).status, 400, JSON.stringify(bad));
  }
  const patched = await call("PATCH", `/skills/${s.id}`, { enabled: false });
  assert.deepEqual([patched.json.enabled, patched.json.description], [false, "Beschreibung crud"]);
  assert.equal((await call("PATCH", `/skills/${randomUUID()}`, { name: "x" })).status, 404);
  assert.equal((await call("DELETE", `/skills/${s.id}`)).status, 204);
  assert.equal((await call("GET", "/skills")).json.some((x: any) => x.id === s.id), false);
});

test("Agenten: Zuordnung ersetzen, unverändert lassen und mit dem Skill entfernen", { skip }, async () => {
  const [a, b] = [await newSkill("eins"), await newSkill("zwei")];
  const agent = await newAgent("zuordnung", [a.id, a.id]);
  assert.deepEqual(agent.skillIds, [a.id]);
  assert.deepEqual((await call("PATCH", `/agents/${agent.id}`, { name: "Neu" })).json.skillIds, [a.id]);
  assert.deepEqual((await call("PATCH", `/agents/${agent.id}`, { skillIds: [b.id] })).json.skillIds, [b.id]);
  assert.deepEqual((await call("GET", "/skills")).json.find((x: any) => x.id === b.id).agentIds, [agent.id]);
  assert.equal((await call("PATCH", `/agents/${agent.id}`, { skillIds: [randomUUID()] })).status, 400);
  assert.deepEqual((await listUsableAgents(sql, randomUUID())).find((x) => x.id === agent.id)?.skillIds, [b.id]);
  await call("DELETE", `/skills/${b.id}`);
  assert.deepEqual((await getAgentById(sql, agent.id))?.skillIds, []);
});

test("Lauf: Prompt nennt nur die Beschreibung, skill_load liefert die Anleitung", { skip }, async () => {
  const mine = await newSkill("urlaub");
  const off = await newSkill("aus", { enabled: false });
  const foreign = await newSkill("fremd");
  const agent = await newAgent("lauf", [mine.id, off.id]);

  const { out, system, tools, last } = await run(agent.id, [load(mine.slug)]);
  assert.match(system, new RegExp(`- ${mine.slug}: Beschreibung urlaub`));
  assert.doesNotMatch(system, /Anleitung urlaub/);
  assert.doesNotMatch(system, /Beschreibung (aus|fremd)/);
  assert.deepEqual(tools?.map((t: any) => [t.function.name, t.function.parameters.properties.name.enum]), [["skill_load", [mine.slug]]]);
  assert.match(last, /Anleitung urlaub/);
  assert.deepEqual(out.tools.map((t: any) => [t.name, t.server, t.ok, t.detail]), [["skill_load", "skills", true, mine.slug]]);
  assert.deepEqual([out.text, out.untrusted, out.toolTrace], ["Fertig.", [], []]);

  // Deaktivierte, nicht zugewiesene und kaputte Aufrufe liefern nichts
  for (const bad of [load(off.slug), load(foreign.slug), { name: "skill_load", arguments: "{kaputt" }, { name: "skill_load", arguments: "null" }]) {
    const r = await run(agent.id, [bad]);
    assert.match(r.last, /^Fehler: Diesen Skill gibt es nicht/, bad.arguments);
    assert.equal(r.out.tools[0]?.ok, false);
  }
});

test("Lauf ohne aktive Skills: weder Prompt-Abschnitt noch Tool", { skip }, async () => {
  const off = await newSkill("still", { enabled: false });
  for (const ids of [[], [off.id]]) {
    const { system, tools } = await run((await newAgent(`ohne${ids.length}`, ids)).id);
    assert.doesNotMatch(system, /skill_load/);
    assert.equal(tools, undefined);
  }
});

test("Prompt-Assistent kennt die Skills des Agenten", { skip }, async () => {
  const s = await newSkill("assist");
  requests.length = 0;
  script = [];
  const res = await call("POST", "/agents/instructions", { mode: "create", request: "x", agent: { name: "A", skillIds: [s.id] } });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.match(String(requests[0]!.messages[1]!.content), /assist: Beschreibung assist/);
});

// ---- Selbst geschriebene Skills (skill_save) ---------------------------------------------------------------------------

type Person = { id: string; tg: string };
const newPerson = async (name: string, role = "user"): Promise<Person> => {
  const tg = `tg-${name}-${tag}`;
  const [u] = await sql<{ id: string }[]>`insert into users (display_name, email, role) values (${name}, ${`${name}-${tag}@firma.test`}, ${role}) returning id`;
  await sql`insert into channel_identities (channel, external_id, user_id) values ('telegram', ${tg}, ${u!.id})`;
  return { id: u!.id, tg };
};
const writer = async (suffix: string, owner?: Person) => {
  const res = await call("POST", "/agents", { slug: `sk-${tag}-${suffix}`, name: suffix, visibility: owner ? "personal" : "global", ownerUserId: owner?.id ?? null, retrievalMode: "off", remindersEnabled: false, skillsWriteEnabled: true });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json as { id: string };
};
const save = (slug: string, over: object = {}) => ({ name: "skill_save", arguments: JSON.stringify({ name: `${slug}-${tag}`, title: `Titel ${slug}`, description: `Wann ${slug}`, instructions: `Schritte ${slug}`, ...over }) });
/** Nachricht der Person an den Agenten; das Modell macht danach die Aufrufe aus `calls`. */
const say = async (p: Person, agentId: string, calls: typeof script, type: "direct" | "group" = "direct") => {
  await sql`update users set default_agent_id = ${agentId} where id = ${p.id}`;
  requests.length = 0;
  script = [...calls];
  return handleInbound(deps, { channel: "telegram", channelUserId: p.tg, conversationId: `${type}-${p.tg}`, conversationType: type, text: "Merk dir das als Skill" });
};
const decide = (p: Person, id: string, decision: "approve" | "deny" = "approve") => decideConfirmation(deps, { channel: "telegram", channelUserId: p.tg, conversationId: `direct-${p.tg}`, confirmationId: id, decision });
const stored = async (slug: string) => (await call("GET", "/skills")).json.find((s: any) => s.slug === `${slug}-${tag}`);
const lastTool = () => String(requests.at(-1)!.messages.filter((m) => m.role === "tool").at(-1)?.content);

test("skill_save im persönlichen Agenten: erst nach ausdrücklicher Freigabe aktiv, danach ladbar und änderbar", { skip }, async () => {
  const anna = await newPerson("anna");
  const agent = await writer("persoenlich", anna);

  const asked = await say(anna, agent.id, [save("ablauf")]);
  const c = asked.confirmations![0]!;
  assert.match(c.text, /Bitte freigeben[\s\S]*Wann ablauf[\s\S]*Schritte ablauf/);
  assert.ok(c.approveText, "nur ausdrückliche Freigabe, kein bloßes „ja“");
  assert.equal(c.alwaysLabel, undefined);
  assert.equal(await stored("ablauf"), undefined);

  const done = await decide(anna, c.id);
  assert.equal(done.settled, "approved");
  assert.match(lastTool(), /gespeichert und aktiv/);
  const s = await stored("ablauf");
  assert.deepEqual([s.enabled, s.draft, s.agentIds, s.createdByAgentName, s.createdByUserName], [true, false, [agent.id], "persoenlich", "anna"]);

  await say(anna, agent.id, [load(s.slug)]);
  assert.match(lastTool(), /Schritte ablauf/);

  // Ändern: abgelehnt bleibt alles, freigegeben gilt die neue Fassung; ein deaktivierter Skill wird dabei nicht eingeschaltet
  const denied = await say(anna, agent.id, [save("ablauf", { instructions: "Neu" })]);
  await decide(anna, denied.confirmations![0]!.id, "deny");
  assert.equal((await stored("ablauf")).instructions, "Schritte ablauf");
  await call("PATCH", `/skills/${s.id}`, { enabled: false });
  const changed = await say(anna, agent.id, [save("ablauf", { instructions: "Neu" })]);
  await decide(anna, changed.confirmations![0]!.id);
  assert.deepEqual([(await stored("ablauf")).instructions, (await stored("ablauf")).enabled], ["Neu", false]);
});

test("skill_save im geteilten Agenten: Nutzer erzeugen nur Entwürfe, Admins geben frei", { skip }, async () => {
  const [ben, cora, chef] = [await newPerson("ben"), await newPerson("cora"), await newPerson("chef", "admin")];
  const agent = await writer("geteilt");

  const reply = await say(ben, agent.id, [save("team")]);
  assert.equal(reply.confirmations, undefined);
  assert.match(lastTool(), /Entwurf gespeichert, noch NICHT aktiv/);
  const draft = await stored("team");
  assert.deepEqual([draft.enabled, draft.draft, draft.agentIds], [false, true, [agent.id]]);
  await say(cora, agent.id, []);
  assert.doesNotMatch(String(requests[0]!.messages[0]!.content), /Wann team/);

  // Eigener Entwurf änderbar, fremder nicht
  await say(cora, agent.id, [save("team", { instructions: "Von Cora" })]);
  assert.match(lastTool(), /^Fehler:.*anderen Person/);
  await say(ben, agent.id, [save("team", { instructions: "Fassung 2" })]);
  assert.equal((await stored("team")).instructions, "Fassung 2");

  // Admin nimmt an; danach kann Ben nichts mehr ändern
  assert.deepEqual((await call("PATCH", `/skills/${draft.id}`, { enabled: true })).json.draft, false);
  await say(ben, agent.id, [save("team", { instructions: "Heimlich" })]);
  assert.match(lastTool(), /^Fehler:.*nur noch ein Admin/);
  assert.equal((await stored("team")).instructions, "Fassung 2");

  const byAdmin = await say(chef, agent.id, [save("team", { instructions: "Vom Admin" })]);
  await decide(chef, byAdmin.confirmations![0]!.id);
  assert.equal((await stored("team")).instructions, "Vom Admin");

  // Rechte zählen beim Klick: Wer inzwischen kein Admin mehr ist, gibt nichts mehr frei
  const late = await say(chef, agent.id, [save("team", { instructions: "Zu spät" })]);
  await sql`update users set role = 'user' where id = ${chef.id}`;
  await decide(chef, late.confirmations![0]!.id);
  assert.equal((await stored("team")).instructions, "Vom Admin");
});

test("skill_save: fremde Skills, ungültige Angaben, Überlänge", { skip }, async () => {
  const dora = await newPerson("dora");
  const agent = await writer("grenzen", dora);
  const foreign = await newSkill("dashboard");
  for (const [bad, why] of [
    [save("dashboard"), /nicht selbst geschrieben/],
    [save("x", { name: "Mit Leerzeichen" }), /`name`/],
    [save("x", { description: "" }), /`description`/],
    [{ name: "skill_save", arguments: "{kaputt" }, /kein gültiges JSON/],
  ] as const) {
    const r = await say(dora, agent.id, [bad]);
    assert.equal(r.confirmations, undefined);
    assert.match(lastTool(), why);
  }
  assert.equal((await stored("dashboard")).instructions, foreign.instructions);

  // Was nicht vollständig in die Freigabe passt, wird Entwurf statt gekürzt
  const long = "Zeile\n".repeat(600);
  await say(dora, agent.id, [save("lang", { instructions: long })]);
  assert.match(lastTool(), /zu lang für die Freigabe/);
  const s = await stored("lang");
  assert.deepEqual([s.draft, s.enabled, s.instructions], [true, false, long.trim()]);

  // Auch anderen Agenten zugewiesen: nur noch Admins
  const own = await say(dora, agent.id, [save("breit")]);
  await decide(dora, own.confirmations![0]!.id);
  await newAgent("mitnutzer", [(await stored("breit")).id]);
  await say(dora, agent.id, [save("breit", { instructions: "Anders" })]);
  assert.match(lastTool(), /nutzen auch andere Agenten/);
});

test("skill_save gibt es nur mit Schalter und nur im Direktchat", { skip }, async () => {
  const eva = await newPerson("eva");
  const agent = await writer("schalter", eva);
  const toolNames = () => (requests[0]!.tools ?? []).map((t: any) => t.function.name);
  await say(eva, agent.id, []);
  assert.ok(toolNames().includes("skill_save"));
  // Ohne Person, die freigeben kann (Erinnerung, Test-Chat, automatische Anfrage)
  assert.equal((await run(agent.id)).tools, undefined);
  requests.length = 0;
  await runAgent(deps, { agent: (await getAgentById(sql, agent.id))!, userName: "eva", text: "x", history: [], spaceIds: [], confirm: { userId: eva.id, conversationId: randomUUID(), group: true } });
  assert.equal(requests[0]!.tools, undefined);

  // Schalter zwischen Anfrage und Klick ausgeschaltet
  const asked = await say(eva, agent.id, [save("spaet")]);
  await call("PATCH", `/agents/${agent.id}`, { skillsWriteEnabled: false });
  await decide(eva, asked.confirmations![0]!.id);
  assert.equal(await stored("spaet"), undefined);
  await say(eva, agent.id, []);
  assert.deepEqual(toolNames(), []);
});
