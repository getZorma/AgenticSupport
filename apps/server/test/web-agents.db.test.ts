/**
 * Agenten-API: Felder webSearchEnabled / webFetchEnabled (docs/internet-zugriff.md §4) gegen eine echte Postgres-Datenbank.
 * Läuft nur mit ZORMA_TEST_DATABASE_URL (Wegwerf-Datenbank mit pgvector, siehe packages/core/test/confirmation-flow.db.test.ts).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createSql, mailSettingsSchema, migrate, SecretBox, type Llm, type Sql } from "@zorma/core";
import { createApp } from "../src/app.ts";

const url = process.env.ZORMA_TEST_DATABASE_URL;
const skip = url ? false : "ZORMA_TEST_DATABASE_URL nicht gesetzt";

const tag = randomUUID().slice(0, 8);
const ADMIN = "admin-token-web-agents";
const admin = { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" };
const llm: Llm = { embed: async () => [], listModels: async () => [], chat: async () => Promise.reject(new Error("nicht benutzt")) };
const settings = {
  get: () => ({ llm: { chatModel: "m" }, mail: mailSettingsSchema.parse({}), chat: { historyMessages: 20, timezone: "Europe/Berlin", defaultAgent: `x-${tag}`, humanTyping: false } }),
  secrets: new SecretBox("test-key-test-key-test-key-0123456789"),
} as never;

let sql: Sql;
let app: ReturnType<typeof createApp>;

before(async () => {
  if (!url) return;
  sql = createSql({ DATABASE_URL: url }, { max: 4 });
  await migrate(sql, () => {});
  app = createApp({ sql, llm, settings, env: { INTERNAL_API_TOKEN: "internal", ADMIN_API_TOKEN: ADMIN } as never, enqueue: async () => {}, setupCode: { get: () => null, clear: () => {} } });
});

after(async () => {
  if (!sql) return;
  await sql`delete from agents where slug like ${`wa-${tag}%`}`;
  await sql.end({ timeout: 2 });
});

const call = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(`/api/v1${path}`, { method, headers: admin, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
};

test("Agenten: Internet-Schalter sind standardmäßig aus, lassen sich einzeln setzen und erscheinen in Liste und Detail", { skip }, async () => {
  const created = await call("POST", "/agents", { slug: `wa-${tag}-a`, name: `Web ${tag}`, visibility: "global", retrievalMode: "off" });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.deepEqual([created.json.webSearchEnabled, created.json.webFetchEnabled], [false, false]);
  const id = created.json.id as string;

  const search = await call("PATCH", `/agents/${id}`, { webSearchEnabled: true });
  assert.equal(search.status, 200, JSON.stringify(search.json));
  assert.deepEqual([search.json.webSearchEnabled, search.json.webFetchEnabled], [true, false]);

  // Nicht gesendete Felder bleiben unverändert
  const rename = await call("PATCH", `/agents/${id}`, { name: `Web2 ${tag}` });
  assert.deepEqual([rename.json.webSearchEnabled, rename.json.webFetchEnabled], [true, false]);

  const fetchOn = await call("PATCH", `/agents/${id}`, { webSearchEnabled: false, webFetchEnabled: true });
  assert.deepEqual([fetchOn.json.webSearchEnabled, fetchOn.json.webFetchEnabled], [false, true]);

  const listed = ((await call("GET", "/agents")).json as any[]).find((a) => a.id === id);
  assert.deepEqual([listed.webSearchEnabled, listed.webFetchEnabled], [false, true]);

  assert.equal((await call("PATCH", `/agents/${id}`, { webSearchEnabled: "ja" })).status, 400);
});

test("Agenten: Anlegen mit beiden Internet-Schaltern", { skip }, async () => {
  const res = await call("POST", "/agents", { slug: `wa-${tag}-b`, name: `Web B ${tag}`, visibility: "global", retrievalMode: "off", webSearchEnabled: true, webFetchEnabled: true });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  assert.deepEqual([res.json.webSearchEnabled, res.json.webFetchEnabled], [true, true]);
});
