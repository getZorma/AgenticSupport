/**
 * Datenzugriff für Computer gegen eine echte Postgres-Datenbank (Migration, CRUD, Token, Belegung, Zuordnung zum Agenten).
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
import { getAgentById } from "../src/agents.ts";
import {
  computerInputSchema,
  createComputer,
  createComputerIdleSweeper,
  createStaticComputerManager,
  deleteComputer,
  getComputer,
  getComputerOverview,
  listComputers,
  sqlComputerStore,
  updateComputer,
  type ComputerInput,
} from "../src/computers.ts";

const url = process.env.ZORMA_TEST_DATABASE_URL;
const skip = url ? false : "ZORMA_TEST_DATABASE_URL nicht gesetzt";

const tag = randomUUID().slice(0, 8);
const secrets = new SecretBox("test-schluessel-test-schluessel-test-schluessel");
let sql: Sql;
let sql2: Sql;
const created: string[] = [];
const agents: string[] = [];

const input = (name: string, extra: Partial<ComputerInput> = {}): ComputerInput =>
  computerInputSchema.parse({ slug: `pc-${tag}-${name}`, name: `${name}-${tag}`, ...extra });
const make = async (name: string, extra: Partial<ComputerInput> = {}) => {
  const c = await createComputer(sql, secrets, input(name, extra));
  created.push(c.id);
  return c;
};
const makeAgent = async (name: string) => {
  const [row] = await sql.unsafe<{ id: string }[]>("insert into agents (slug, name, visibility) values ($1, $2, 'global') returning id", [`ag-${tag}-${name}`, `Agent ${name}`]);
  agents.push(row!.id);
  return row!.id;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  if (!url) return;
  sql = createSql({ DATABASE_URL: url }, { max: 4 });
  sql2 = createSql({ DATABASE_URL: url }, { max: 4 });
  await migrate(sql, () => {});
});

after(async () => {
  if (!url) return;
  if (agents.length) await sql.unsafe("delete from agents where id = any($1::uuid[])", [agents] as never[]);
  if (created.length) await sql.unsafe("delete from computers where id = any($1::uuid[])", [created] as never[]);
  await sql.end();
  await sql2.end();
});

test("Migration legt Tabelle und Spalte am Agenten an", { skip }, async () => {
  const [t] = await sql<{ n: number }[]>`select count(*)::int as n from information_schema.columns where table_name = 'computers'`;
  assert.equal(t!.n, 20);
  const [a] = await sql<{ n: number }[]>`select count(*)::int as n from information_schema.columns where table_name = 'agents' and column_name = 'computer_id'`;
  assert.equal(a!.n, 1);
  const [m] = await sql<{ n: number }[]>`select count(*)::int as n from schema_migrations where name = '017_computers.sql'`;
  assert.equal(m!.n, 1);
  await migrate(sql, () => {}); // idempotent
});

test("anlegen, lesen, ändern, löschen", { skip }, async () => {
  const c = await make("crud", { description: "Test", cpuLimit: 0.7, resolution: "1920x1080", allowShell: true });
  assert.equal(c.slug, `pc-${tag}-crud`);
  assert.equal(c.description, "Test");
  assert.equal(c.cpuLimit, 0.7);
  assert.equal(c.resolution, "1920x1080");
  assert.equal(c.allowShell, true);
  assert.equal(c.requireConfirmation, true);
  assert.equal(c.maxSteps, 30);
  assert.equal(c.lastUsedAt, null);
  assert.ok(c.createdAt instanceof Date);
  assert.deepEqual(Object.keys(c).filter((k) => /token|lock/i.test(k)), []);
  assert.deepEqual(await getComputer(sql, c.id), c);

  const updated = await updateComputer(sql, c.id, { name: "Neu", maxSteps: 50, requireConfirmation: false, allowShell: undefined });
  assert.equal(updated!.name, "Neu");
  assert.equal(updated!.maxSteps, 50);
  assert.equal(updated!.requireConfirmation, false);
  assert.equal(updated!.allowShell, true);
  assert.equal(updated!.slug, c.slug);
  assert.ok(updated!.updatedAt.getTime() >= c.updatedAt.getTime());
  assert.equal((await updateComputer(sql, c.id, {}))!.name, "Neu");
  assert.equal(await updateComputer(sql, randomUUID(), { name: "x" }), undefined);

  assert.equal(await deleteComputer(sql, c.id), true);
  assert.equal(await deleteComputer(sql, c.id), false);
  assert.equal(await getComputer(sql, c.id), undefined);
});

test("doppelter Slug und ungültige Werte scheitern in der Datenbank", { skip }, async () => {
  const c = await make("dup");
  await assert.rejects(createComputer(sql, secrets, { ...input("dup2"), slug: c.slug }), /unique|eindeutig|duplicate/i);
  await assert.rejects(updateComputer(sql, c.id, { maxSteps: 3 }), /check/i);
});

test("Token wird verschlüsselt gespeichert und ist entschlüsselbar", { skip }, async () => {
  const c = await make("token");
  const other = await make("token2");
  const [raw] = await sql<{ token: string }[]>`select token from computers where id = ${c.id}`;
  assert.match(raw!.token, /^enc:v1:/);
  const store = sqlComputerStore(sql, secrets);
  const plain = await store.token(c.id);
  assert.match(plain, /^[0-9a-f]{64}$/);
  assert.equal(secrets.decrypt(raw!.token), plain);
  assert.notEqual(await store.token(other.id), plain);
  await assert.rejects(store.token(randomUUID()), /nicht gefunden/);
});

test("Belegen, Verlängern, Freigeben", { skip }, async () => {
  const c = await make("lock");
  const store = sqlComputerStore(sql, secrets);
  assert.equal((await store.get(c.id))!.lastUsedAt, null);

  assert.equal(await store.renewLock(c.id, "a"), false, "ohne Belegung nichts zu verlängern");
  assert.equal(await store.acquireLock(c.id, "a"), true);
  assert.ok((await store.get(c.id))!.lastUsedAt, "Belegen setzt last_used_at");
  assert.equal((await getComputerOverview(sql, c.id))!.busy, true);
  assert.equal(await store.acquireLock(c.id, "b"), false);
  assert.equal(await store.acquireLock(c.id, "a"), true, "derselbe Besitzer darf erneut belegen");
  assert.equal(await store.renewLock(c.id, "b"), false);
  assert.equal(await store.renewLock(c.id, "a"), true);

  await store.releaseLock(c.id, "b"); // Fremder gibt nichts frei
  assert.equal(await store.acquireLock(c.id, "b"), false);
  await store.releaseLock(c.id, "a");
  assert.equal((await getComputerOverview(sql, c.id))!.busy, false);
  assert.equal(await store.renewLock(c.id, "a"), false);
  assert.equal(await store.acquireLock(c.id, "b"), true);
  await store.releaseLock(c.id, "b");
});

test("Belegung ist über zwei Verbindungen hinweg exklusiv und läuft von selbst ab", { skip }, async () => {
  const c = await make("expire");
  const a = sqlComputerStore(sql, secrets);
  const b = sqlComputerStore(sql2, secrets);

  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).acquireLock(c.id, `owner-${i}`, 60_000)));
  assert.equal(results.filter(Boolean).length, 1, "genau ein Lauf gewinnt");
  const [winner] = await sql<{ lockOwner: string }[]>`select lock_owner from computers where id = ${c.id}`;
  await a.releaseLock(c.id, winner!.lockOwner);

  assert.equal(await a.acquireLock(c.id, "kurz", 200), true);
  assert.equal(await b.acquireLock(c.id, "anderer", 200), false);
  assert.equal((await getComputerOverview(sql2, c.id))!.busy, true);
  await sleep(350);
  assert.equal((await getComputerOverview(sql2, c.id))!.busy, false, "abgelaufen: nicht mehr belegt");
  assert.equal(await a.renewLock(c.id, "kurz"), true, "der alte Besitzer kann noch verlängern, solange niemand übernahm");
  await sleep(0);
  await sql.unsafe("update computers set lock_expires_at = now() - interval '1 second' where id = $1", [c.id]);
  assert.equal(await b.acquireLock(c.id, "anderer"), true, "abgelaufene Belegung wird übernommen");
  assert.equal(await a.renewLock(c.id, "kurz"), false, "der verdrängte Lauf verliert die Belegung");
  await b.releaseLock(c.id, "anderer");
});

test("touch, markStarted, setError", { skip }, async () => {
  const c = await make("state");
  const store = sqlComputerStore(sql, secrets);
  await store.touch(c.id);
  assert.ok((await store.get(c.id))!.lastUsedAt);
  await store.setError(c.id, "Wegen Speichermangel beendet");
  assert.equal((await store.get(c.id))!.lastError, "Wegen Speichermangel beendet");
  assert.equal((await store.get(c.id))!.lastStartedAt, null);
  await store.markStarted(c.id);
  const after = (await store.get(c.id))!;
  assert.ok(after.lastStartedAt);
  assert.equal(after.lastError, null);
  await store.setError(c.id, "x");
  await store.setError(c.id, null);
  assert.equal((await store.get(c.id))!.lastError, null);
});

test("Zuordnung zum Agenten ist eindeutig, Übersicht zeigt Agent", { skip }, async () => {
  const c = await make("agent");
  const a1 = await makeAgent("eins");
  const a2 = await makeAgent("zwei");
  assert.equal((await getAgentById(sql, a1))!.computerId, null);
  assert.equal((await getComputerOverview(sql, c.id))!.agentId, null);

  await sql.unsafe("update agents set computer_id = $2 where id = $1", [a1, c.id]);
  assert.equal((await getAgentById(sql, a1))!.computerId, c.id);
  await assert.rejects(sql.unsafe("update agents set computer_id = $2 where id = $1", [a2, c.id]), /agents_computer_unique|unique/i);

  const overview = (await listComputers(sql)).find((o) => o.id === c.id)!;
  assert.equal(overview.agentId, a1);
  assert.equal(overview.agentName, "Agent eins");
  assert.equal(overview.busy, false);
  assert.deepEqual((await getComputerOverview(sql, c.id))!, overview);

  // Mehrere Agenten ohne Computer sind erlaubt
  await sql.unsafe("update agents set computer_id = null where id = $1", [a1]);
  await sql.unsafe("update agents set computer_id = $2 where id = $1", [a2, c.id]);
});

test("Computer löschen setzt computer_id des Agenten auf null", { skip }, async () => {
  const c = await make("setnull");
  const a = await makeAgent("setnull");
  await sql.unsafe("update agents set computer_id = $2 where id = $1", [a, c.id]);
  assert.equal(await deleteComputer(sql, c.id), true);
  assert.equal((await getAgentById(sql, a))!.computerId, null);
});

test("listComputers sortiert nach Name", { skip }, async () => {
  await make("zzz", { name: `Zebra-${tag}` });
  await make("aaa", { name: `Affe-${tag}` });
  const names = (await listComputers(sql)).map((c) => c.name).filter((n) => n.endsWith(`-${tag}`));
  assert.ok(names.indexOf(`Affe-${tag}`) < names.indexOf(`Zebra-${tag}`));
});

test("Leerlauf-Stopp gegen die Datenbank", { skip }, async () => {
  const idle = await make("sw-idle", { idleTimeoutMinutes: 1 });
  const fresh = await make("sw-fresh", { idleTimeoutMinutes: 1 });
  const busy = await make("sw-busy", { idleTimeoutMinutes: 1 });
  const off = await make("sw-off", { enabled: false });
  const viewed = await make("sw-viewed", { idleTimeoutMinutes: 1 });
  const ghost = randomUUID();
  await sql.unsafe("update computers set last_used_at = now() - interval '5 minutes' where id = any($1::uuid[])", [[idle.id, busy.id, viewed.id]] as never[]);
  await sql.unsafe("update computers set last_used_at = now() where id = $1", [fresh.id]);
  await sql.unsafe("update computers set last_used_at = now() - interval '5 minutes', lock_owner = 'x', lock_expires_at = now() + interval '1 minute' where id = $1", [busy.id]);

  const manager = createStaticComputerManager("http://fake:11700");
  const all = [idle.id, fresh.id, busy.id, off.id, viewed.id, ghost];
  for (const id of all) await manager.ensure(id, {} as never);
  const sweeper = createComputerIdleSweeper({ sql, manager, isViewed: (id) => id === viewed.id });
  const stopped = await sweeper.sweep();
  // Andere Computer in der gemeinsamen Testdatenbank kommen nicht vor, denn der Manager kennt nur die obigen IDs
  assert.deepEqual(stopped.sort(), [idle.id, off.id, ghost].sort());
  const state = async (id: string) => (await manager.get(id)).state;
  assert.equal(await state(fresh.id), "running");
  assert.equal(await state(busy.id), "running");
  assert.equal(await state(viewed.id), "running");
  assert.equal(await state(idle.id), "stopped");
  // Der Leerlauf-Stopp belegt nur für die Dauer des Stopps und zählt nicht als Nutzung
  const [after] = await sql<{ lockOwner: string | null; recent: boolean }[]>`
    select lock_owner, last_used_at > now() - interval '1 minute' as recent from computers where id = ${idle.id}`;
  assert.deepEqual([after!.lockOwner, after!.recent], [null, false]);
  assert.equal((await sql<{ lockOwner: string }[]>`select lock_owner from computers where id = ${busy.id}`)[0]!.lockOwner, "x");
});
