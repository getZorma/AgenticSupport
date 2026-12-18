/**
 * Admin-API der Inter-Agent-Kommunikation (docs/agent-kommunikation.md): Einstellungen pro Agent und das Protokoll der
 * Agent-Anfragen gegen eine echte Postgres-Datenbank.
 * Läuft nur mit ZORMA_TEST_DATABASE_URL (Wegwerf-Datenbank mit pgvector, siehe packages/core/test/confirmation-flow.db.test.ts).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createSql, mailSettingsSchema, migrate, SecretBox, type AgentRequestJob, type Llm, type Sql } from "@zorma/core";
import { createApp } from "../src/app.ts";

const url = process.env.ZORMA_TEST_DATABASE_URL;
const skip = url ? false : "ZORMA_TEST_DATABASE_URL nicht gesetzt";

const tag = randomUUID().slice(0, 8);
const ADMIN = "admin-token-agent-requests";
const admin = { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" };
const llm: Llm = { embed: async () => [], listModels: async () => [], chat: async () => Promise.reject(new Error("nicht benutzt")) };
const settings = {
  get: () => ({ llm: { chatModel: "m" }, mail: mailSettingsSchema.parse({}), chat: { historyMessages: 20, timezone: "Europe/Berlin", defaultAgent: `x-${tag}`, humanTyping: false } }),
  secrets: new SecretBox("test-key-test-key-test-key-0123456789"),
} as never;

let sql: Sql;
let app: ReturnType<typeof createApp>;
const queued: AgentRequestJob[] = [];
const ids = { anna: "", ben: "", group: "" };

before(async () => {
  if (!url) return;
  sql = createSql({ DATABASE_URL: url }, { max: 4 });
  await migrate(sql, () => {});
  app = createApp({
    sql,
    llm,
    settings,
    env: { INTERNAL_API_TOKEN: "internal", ADMIN_API_TOKEN: ADMIN } as never,
    enqueue: async () => {},
    setupCode: { get: () => null, clear: () => {} },
    agentRequestQueue: async (job) => void queued.push(job),
  });
  for (const key of ["anna", "ben"] as const) {
    const [u] = await sql<{ id: string }[]>`insert into users (display_name, email) values (${key === "anna" ? "Anna Muster" : "Ben Beispiel"}, ${`${key}-ar-${tag}@firma.test`}) returning id`;
    ids[key] = u!.id;
  }
  const [g] = await sql<{ id: string }[]>`insert into groups (slug, name) values (${`ar-${tag}`}, 'Vertrieb') returning id`;
  ids.group = g!.id;
});

after(async () => {
  if (!sql) return;
  await sql`delete from agents where slug like ${`ar-${tag}%`}`;
  await sql`delete from users where id in (${ids.anna}, ${ids.ben})`;
  await sql`delete from groups where id = ${ids.group}`;
  await sql.end({ timeout: 2 });
});

const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = admin) => {
  const res = await app.request(`/api/v1${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
};

test("Agenten: Agent-Kommunikation ist standardmäßig aus und lässt sich pro Agent einstellen", { skip }, async () => {
  const sales = await call("POST", "/agents", { slug: `ar-${tag}-vertrieb`, name: `Vertrieb ${tag}`, visibility: "global", retrievalMode: "off" });
  assert.equal(sales.status, 201, JSON.stringify(sales.json));
  assert.deepEqual([sales.json.requestsOutbound, sales.json.requestsInbound, sales.json.requestAgentIds, sales.json.requestGroupIds], [false, "off", [], []]);
  const anna = await call("POST", "/agents", { slug: `ar-${tag}-anna`, name: `Annas Assistent ${tag}`, visibility: "personal", ownerUserId: ids.anna, retrievalMode: "off", requestsOutbound: true });
  assert.deepEqual([anna.json.requestsOutbound, anna.json.requestsInbound], [true, "off"]);

  // Nur für ausgewählte Agenten und Gruppen erreichbar; der Agent selbst wird aus der Liste entfernt
  const selected = await call("PATCH", `/agents/${sales.json.id}`, { requestsInbound: "selected", requestAgentIds: [anna.json.id, sales.json.id], requestGroupIds: [ids.group] });
  assert.equal(selected.status, 200, JSON.stringify(selected.json));
  assert.deepEqual([selected.json.requestsInbound, selected.json.requestAgentIds, selected.json.requestGroupIds], ["selected", [anna.json.id], [ids.group]]);
  // Nicht gesendete Felder bleiben unverändert, gesendete Listen ersetzen die bisherigen
  const renamed = await call("PATCH", `/agents/${sales.json.id}`, { description: "Angebote und Kunden" });
  assert.deepEqual([renamed.json.requestsInbound, renamed.json.requestAgentIds, renamed.json.requestGroupIds], ["selected", [anna.json.id], [ids.group]]);
  const all = await call("PATCH", `/agents/${sales.json.id}`, { requestsInbound: "all", requestAgentIds: [] });
  assert.deepEqual([all.json.requestsInbound, all.json.requestAgentIds, all.json.requestGroupIds], ["all", [], [ids.group]]);
  assert.equal((await call("PATCH", `/agents/${sales.json.id}`, { requestsInbound: "manche" })).status, 400);
  const listed = (await call("GET", "/agents")).json.find((a: { id: string }) => a.id === sales.json.id);
  assert.deepEqual([listed.requestsOutbound, listed.requestsInbound], [false, "all"]);
});

test("Protokoll: Liste ohne Inhalte, Wortlaut nur im Einzelabruf, Abbrechen meldet der anfragenden Person zurück", { skip }, async () => {
  const [from] = await sql<{ id: string }[]>`select id from agents where slug = ${`ar-${tag}-anna`}`;
  const ben = await call("POST", "/agents", { slug: `ar-${tag}-ben`, name: `Bens Assistent ${tag}`, visibility: "personal", ownerUserId: ids.ben, retrievalMode: "off", requestsInbound: "all" });
  const id = randomUUID();
  await sql`
    insert into agent_requests (id, thread_id, from_agent_id, from_user_id, to_agent_id, to_user_id, mode, text, status, expires_at)
    values (${id}, ${id}, ${from!.id}, ${ids.anna}, ${ben.json.id}, ${ids.ben}, 'owner', 'Anna möchte über ihr Gehalt sprechen.', 'working', now() + interval '7 days')`;

  const list = await call("GET", "/agent-requests?limit=500");
  assert.equal(list.status, 200);
  const row = list.json.find((r: { id: string }) => r.id === id);
  assert.deepEqual(
    [row.status, row.mode, row.depth, row.threadId, row.fromUserName, row.fromAgentSlug, row.toUserName, row.toAgentSlug],
    ["working", "owner", 1, id, "Anna Muster", `ar-${tag}-anna`, "Ben Beispiel", `ar-${tag}-ben`],
  );
  assert.ok(!("text" in row) && !("answer" in row), "die Liste enthält keinen Wortlaut");
  assert.ok(!JSON.stringify(list.json).includes("Gehalt"));
  assert.ok((await call("GET", "/agent-requests?status=working")).json.some((r: { id: string }) => r.id === id));
  assert.ok(!(await call("GET", "/agent-requests?status=answered")).json.some((r: { id: string }) => r.id === id));

  const detail = await call("GET", `/agent-requests/${id}`);
  assert.deepEqual([detail.status, detail.json.text, detail.json.answer], [200, "Anna möchte über ihr Gehalt sprechen.", null]);
  assert.equal((await call("GET", `/agent-requests/${randomUUID()}`)).status, 404);
  // Keine UUID: 404 wie bei einer unbekannten Anfrage – kein Datenbankfehler (500)
  for (const bad of ["keine-uuid", "123", `${id}x`, "%27%20or%201=1"]) {
    assert.equal((await call("GET", `/agent-requests/${bad}`)).status, 404, bad);
    assert.equal((await call("POST", `/agent-requests/${bad}/cancel`)).status, 404, bad);
  }
  assert.equal((await call("POST", `/agent-requests/${randomUUID()}/cancel`)).status, 404, "unbekannte Anfrage");
  assert.equal(queued.length, 0, "nichts eingereiht");
  // Ohne Anmeldung gibt es weder Liste noch Inhalt
  assert.equal((await call("GET", "/agent-requests", undefined, {})).status, 401);
  assert.equal((await call("GET", `/agent-requests/${id}`, undefined, {})).status, 401);

  const cancelled = await call("POST", `/agent-requests/${id}/cancel`);
  assert.deepEqual([cancelled.status, cancelled.json.status, cancelled.json.error], [200, "failed", "Von der Administration abgebrochen."]);
  assert.deepEqual(queued.filter((j) => j.requestId === id), [{ requestId: id, step: "result" }]);
  assert.equal((await call("POST", `/agent-requests/${id}/cancel`)).status, 409);

  // Wird ein beteiligter Agent gelöscht, verschwinden seine Anfragen (on delete cascade)
  assert.equal((await call("DELETE", `/agents/${ben.json.id}`)).status, 204);
  assert.equal((await call("GET", `/agent-requests/${id}`)).status, 404);
});
