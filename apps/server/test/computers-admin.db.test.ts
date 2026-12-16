/**
 * Admin-API der Computer (docs/computer-use.md §8) gegen eine echte Postgres-Datenbank: `createApp` mit
 * `createStaticComputerManager` und dem Fake-Computer aus tools/fake-computer.ts (im Prozess, ohne Docker).
 * Läuft nur mit ZORMA_TEST_DATABASE_URL (Wegwerf-Datenbank mit pgvector, siehe packages/core/test/confirmation-flow.db.test.ts).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import {
  ComputerManagerError,
  createComputerControlClient,
  createSql,
  createStaticComputerManager,
  mailSettingsSchema,
  migrate,
  SecretBox,
  sqlComputerStore,
  type ComputerDeps,
  type ComputerManagerClient,
  type Llm,
  type Sql,
} from "@zorma/core";
import { createApp } from "../src/app.ts";
import { createFakeComputer, type FakeComputer } from "../../../tools/fake-computer.ts";

const url = process.env.ZORMA_TEST_DATABASE_URL;
const skip = url ? false : "ZORMA_TEST_DATABASE_URL nicht gesetzt";

const tag = randomUUID().slice(0, 8);
const ADMIN = "admin-token-computers";
const admin = { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" };
const secrets = new SecretBox("test-key-test-key-test-key-0123456789");
const llm: Llm = { embed: async () => [], listModels: async () => [], chat: async () => Promise.reject(new Error("nicht benutzt")) };
const settings = { get: () => ({ llm: { chatModel: "m" }, mail: mailSettingsSchema.parse({}), chat: { historyMessages: 20, timezone: "Europe/Berlin", defaultAgent: `x-${tag}`, humanTyping: false } }), secrets } as never;

let sql: Sql;
let fake: FakeComputer;
let app: ReturnType<typeof createApp>;
let computers: ComputerDeps;
/** Alle Antworttexte der Tests – am Ende darf darin kein Token stehen. */
const seen: string[] = [];

const control: ComputerDeps["control"] = (u, t) => createComputerControlClient({ url: u, token: t });
const makeApp = (c: ComputerDeps | undefined) =>
  createApp({ sql, llm, settings, env: { INTERNAL_API_TOKEN: "internal", ADMIN_API_TOKEN: ADMIN } as never, enqueue: async () => {}, setupCode: { get: () => null, clear: () => {} }, ...(c ? { computers: c } : {}) });

before(async () => {
  if (!url) return;
  sql = createSql({ DATABASE_URL: url }, { max: 4 });
  await migrate(sql, () => {});
  fake = createFakeComputer({ allowExec: false });
  await new Promise<void>((resolve) => fake.server.listen(0, "127.0.0.1", resolve));
  computers = { manager: createStaticComputerManager(`http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`), control };
  app = makeApp(computers);
});

after(async () => {
  if (fake) await new Promise<void>((resolve) => (fake.server.closeAllConnections(), fake.server.close(() => resolve())));
  if (!sql) return;
  await sql`delete from agents where slug like ${`ag-${tag}%`}`;
  await sql`delete from computers where slug like ${`pc-${tag}%`}`;
  await sql.end({ timeout: 2 });
});

type Res = { status: number; json: any; headers: Headers; bytes: Buffer };
const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = admin, target = app): Promise<Res> => {
  const res = await target.request(path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const bytes = Buffer.from(await res.arrayBuffer());
  const text = bytes.toString("utf8");
  if ((res.headers.get("content-type") ?? "").includes("json")) seen.push(text);
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    // kein JSON (Bild, 204)
  }
  return { status: res.status, json, headers: res.headers, bytes };
};
const create = async (suffix: string, extra: Record<string, unknown> = {}) => {
  const res = await call("POST", "/api/v1/computers", { slug: `pc-${tag}-${suffix}`, name: `Test ${tag} ${suffix}`, ...extra });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json as { id: string; [k: string]: any };
};
const newAgent = (suffix: string, computerId: string | null, expectStatus = 201) =>
  call("POST", "/api/v1/agents", { slug: `ag-${tag}-${suffix}`, name: `Agent ${suffix}`, visibility: "global", retrievalMode: "off", computerId }).then((r) => {
    assert.equal(r.status, expectStatus, JSON.stringify(r.json));
    return r;
  });
const row = async (id: string) =>
  (await sql<{ token: string; lockOwner: string | null; lastUsedAt: Date | null; lastError: string | null }[]>`select token, lock_owner, last_used_at, last_error from computers where id = ${id}`)[0];
const unreachable: ComputerManagerClient = {
  info: async () => Promise.reject(new ComputerManagerError("fetch failed", null)),
  list: async () => Promise.reject(new ComputerManagerError("fetch failed", null)),
  get: async () => Promise.reject(new ComputerManagerError("fetch failed", null)),
  ensure: async () => Promise.reject(new ComputerManagerError("fetch failed", null)),
  stop: async () => Promise.reject(new ComputerManagerError("fetch failed", null)),
  remove: async () => Promise.reject(new ComputerManagerError("fetch failed", null)),
};

test("Anmeldung ist Pflicht", { skip }, async () => {
  assert.equal((await call("GET", "/api/v1/computers", undefined, { "content-type": "application/json" })).status, 401);
  assert.equal((await call("POST", "/api/v1/computers", { slug: "x", name: "x" }, { "content-type": "application/json" })).status, 401);
});

test("Anlegen: Standardwerte, kein Start, Token und Belegung nie in der Antwort, Token verschlüsselt gespeichert", { skip }, async () => {
  const res = await call("POST", "/api/v1/computers", { slug: `pc-${tag}-a`, name: `Büro ${tag}` });
  assert.equal(res.status, 201);
  const c = res.json;
  assert.match(c.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(
    [c.slug, c.description, c.enabled, c.resolution, c.cpuLimit, c.memoryMb, c.allowShell, c.requireConfirmation, c.maxSteps, c.idleTimeoutMinutes],
    [`pc-${tag}-a`, "", true, "1280x800", 2, 2048, false, true, 30, 15],
  );
  assert.deepEqual([c.agentId, c.agentName, c.busy, c.state, c.stateError, c.lastError, c.lastStartedAt, c.lastUsedAt], [null, null, false, "absent", null, null, null, null]);
  assert.equal(fake.screenshots, 0, "Anlegen startet nichts");
  for (const key of Object.keys(c)) assert.doesNotMatch(key, /token|lock/i, key);
  assert.ok(typeof c.createdAt === "string" && !Number.isNaN(Date.parse(c.createdAt)));

  const stored = (await row(c.id))!;
  assert.match(stored.token, /^enc:v1:/, "Token liegt verschlüsselt in der Datenbank");
  const plain = await sqlComputerStore(sql, secrets).token(c.id);
  assert.match(plain, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(res.json).includes(plain));

  // Kurzname vergeben, ungültige Eingaben
  assert.equal((await call("POST", "/api/v1/computers", { slug: `pc-${tag}-a`, name: "Doppelt" })).status, 409);
  for (const bad of [{ slug: "Ungültig!", name: "x" }, { slug: `pc-${tag}-b`, name: " " }, { slug: `pc-${tag}-b`, name: "x", maxSteps: 3 }, { slug: `pc-${tag}-b`, name: "x", resolution: "800x600" }, { slug: `pc-${tag}-b`, name: "x", memoryMb: 100 }]) {
    assert.equal((await call("POST", "/api/v1/computers", bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await row(c.id))!.lockOwner, null);
});

test("Liste nach Name sortiert; Ändern: nur gesendete Felder, Kurzname bleibt, unbekannte ID ist 404", { skip }, async () => {
  const b = await create("sort-b", { name: `ZZZ ${tag}` });
  const a = await create("sort-a", { name: `AAA ${tag}` });
  const names = ((await call("GET", "/api/v1/computers")).json as { name: string; slug: string }[]).filter((x) => x.slug.startsWith(`pc-${tag}-`)).map((x) => x.name);
  assert.deepEqual(names, [...names].sort((x, y) => x.localeCompare(y)));
  assert.ok(names.indexOf(`AAA ${tag}`) < names.indexOf(`ZZZ ${tag}`));

  const patched = await call("PATCH", `/api/v1/computers/${a.id}`, { name: `Neu ${tag}`, allowShell: true, maxSteps: 12, resolution: "1920x1080", slug: "wird-ignoriert" });
  assert.equal(patched.status, 200);
  assert.deepEqual([patched.json.name, patched.json.allowShell, patched.json.maxSteps, patched.json.resolution, patched.json.slug], [`Neu ${tag}`, true, 12, "1920x1080", `pc-${tag}-sort-a`]);
  // Felder, die fehlen, bleiben unverändert (keine Standardwerte)
  const again = await call("PATCH", `/api/v1/computers/${a.id}`, { description: "Notiz" });
  assert.deepEqual([again.json.description, again.json.allowShell, again.json.maxSteps, again.json.requireConfirmation], ["Notiz", true, 12, true]);
  assert.equal((await call("PATCH", `/api/v1/computers/${a.id}`, { cpuLimit: 64 })).status, 400);
  assert.equal((await call("PATCH", `/api/v1/computers/${randomUUID()}`, { name: "x" })).status, 404);
  assert.deepEqual((await call("PATCH", `/api/v1/computers/nicht-uuid`, { name: "x" })).json, { error: "Computer nicht gefunden" });
  assert.equal((await call("GET", `/api/v1/computers/${b.id}/screenshot`)).status, 409);
});

test("Agent zuweisen: ein Computer gehört höchstens einem Agenten (409), Zuordnung löst sich beim Löschen", { skip }, async () => {
  const pc = await create("zuw");
  const first = await newAgent("1", pc.id);
  assert.equal(first.json.computerId, pc.id);
  const listed = ((await call("GET", "/api/v1/computers")).json as any[]).find((x) => x.id === pc.id);
  assert.deepEqual([listed.agentId, listed.agentName], [first.json.id, "Agent 1"]);

  // zweite Zuweisung: beim Anlegen und beim Ändern
  const second = await newAgent("2", null);
  assert.equal(second.json.computerId, null);
  const conflict = await newAgent("3", pc.id, 409);
  assert.equal(conflict.json.error, "Dieser Computer ist schon dem Agenten Agent 1 zugewiesen");
  const patch = await call("PATCH", `/api/v1/agents/${second.json.id}`, { computerId: pc.id });
  assert.deepEqual([patch.status, patch.json.error], [409, "Dieser Computer ist schon dem Agenten Agent 1 zugewiesen"]);
  // derselbe Agent darf seine Zuordnung erneut senden; unbekannter Computer ist ein Fehler
  assert.equal((await call("PATCH", `/api/v1/agents/${first.json.id}`, { computerId: pc.id, description: "x" })).status, 200);
  assert.equal((await call("PATCH", `/api/v1/agents/${second.json.id}`, { computerId: randomUUID() })).status, 400);
  assert.equal((await call("PATCH", `/api/v1/agents/${first.json.id}`, { description: "ohne Feld" })).json.computerId, pc.id, "PATCH ohne computerId lässt die Zuordnung");

  // lösen und neu vergeben
  assert.equal((await call("PATCH", `/api/v1/agents/${first.json.id}`, { computerId: null })).json.computerId, null);
  assert.equal((await call("PATCH", `/api/v1/agents/${second.json.id}`, { computerId: pc.id })).json.computerId, pc.id);

  // Computer löschen: der Agent bleibt, verliert die Zuordnung
  assert.equal((await call("DELETE", `/api/v1/computers/${pc.id}`)).status, 204);
  assert.equal(((await call("GET", "/api/v1/agents")).json as any[]).find((a) => a.id === second.json.id).computerId, null);
  assert.equal((await call("DELETE", `/api/v1/computers/${pc.id}`)).status, 404);
});

test("Start, Screenshot, Stopp, Zurücksetzen gegen den Fake-Computer", { skip }, async () => {
  const pc = await create("lauf");
  assert.equal((await call("GET", `/api/v1/computers/${pc.id}/screenshot`)).status, 409);
  assert.equal((await call("GET", `/api/v1/computers/${pc.id}/screenshot`)).json.error, "Der Computer läuft nicht");

  const started = await call("POST", `/api/v1/computers/${pc.id}/start`);
  assert.equal(started.status, 200, JSON.stringify(started.json));
  assert.deepEqual([started.json.state, started.json.lastError, started.json.busy], ["running", null, false]);
  assert.ok(started.json.lastStartedAt);
  assert.equal((await row(pc.id))!.lastError, null);
  assert.equal(((await call("GET", "/api/v1/computers")).json as any[]).find((x) => x.id === pc.id).state, "running");

  const before = fake.screenshots;
  const shot = await call("GET", `/api/v1/computers/${pc.id}/screenshot`);
  assert.equal(shot.status, 200);
  assert.match(shot.headers.get("content-type") ?? "", /^image\/(jpeg|png)$/);
  assert.equal(shot.headers.get("cache-control"), "no-store");
  assert.ok(shot.bytes.length > 50);
  assert.ok(shot.bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) || shot.bytes.subarray(0, 2).equals(Buffer.from([0xff, 0xd8])), "gültiges PNG bzw. JPEG");
  assert.equal(fake.screenshots, before + 1);
  assert.ok((await row(pc.id))!.lastUsedAt, "Screenshot vermerkt Nutzung");

  const stopped = await call("POST", `/api/v1/computers/${pc.id}/stop`, {});
  assert.deepEqual([stopped.status, stopped.json.state], [200, "stopped"]);
  assert.equal((await call("GET", `/api/v1/computers/${pc.id}/screenshot`)).status, 409);
  // Stopp ohne Body ist ebenfalls gültig
  assert.equal((await call("POST", `/api/v1/computers/${pc.id}/stop`)).status, 200);

  await call("POST", `/api/v1/computers/${pc.id}/start`);
  const reset = await call("POST", `/api/v1/computers/${pc.id}/reset`, {});
  assert.deepEqual([reset.status, reset.json.state], [200, "absent"]);
  assert.equal(((await call("GET", "/api/v1/computers")).json as any[]).find((x) => x.id === pc.id).state, "absent");

  for (const action of ["start", "stop", "reset"]) assert.equal((await call("POST", `/api/v1/computers/${randomUUID()}/${action}`, {})).status, 404, action);
  assert.equal((await call("GET", `/api/v1/computers/${randomUUID()}/screenshot`)).status, 404);
});

test("Deaktivierter Computer lässt sich nicht starten", { skip }, async () => {
  const pc = await create("aus", { enabled: false });
  const res = await call("POST", `/api/v1/computers/${pc.id}/start`);
  assert.deepEqual([res.status, res.json.error], [409, "Der Computer ist deaktiviert"]);
  assert.equal(((await call("GET", "/api/v1/computers")).json as any[]).find((x) => x.id === pc.id).state, "absent");
});

test("Belegt: Stopp, Zurücksetzen und Löschen verlangen force; Start eines laufenden Computers bleibt unverändert", { skip }, async () => {
  const pc = await create("belegt");
  assert.equal((await call("POST", `/api/v1/computers/${pc.id}/start`)).status, 200);
  const store = sqlComputerStore(sql, secrets);
  assert.equal(await store.acquireLock(pc.id, "lauf-1"), true);
  const BUSY = "Der Computer wird gerade von einer Anfrage verwendet";
  try {
    assert.equal(((await call("GET", "/api/v1/computers")).json as any[]).find((x) => x.id === pc.id).busy, true);
    for (const [method, path, body] of [["POST", "stop", {}], ["POST", "reset", {}], ["DELETE", "", undefined]] as const) {
      const res = await call(method, `/api/v1/computers/${pc.id}${path && `/${path}`}`, body);
      assert.deepEqual([res.status, res.json.error], [409, BUSY], `${method} ${path}`);
    }
    const startAgain = await call("POST", `/api/v1/computers/${pc.id}/start`);
    assert.deepEqual([startAgain.status, startAgain.json.state, startAgain.json.busy], [200, "running", true]);
    assert.equal((await row(pc.id))!.lockOwner, "lauf-1", "die Belegung bleibt");

    const forced = await call("POST", `/api/v1/computers/${pc.id}/stop`, { force: true });
    assert.deepEqual([forced.status, forced.json.state], [200, "stopped"]);
    assert.equal((await call("POST", `/api/v1/computers/${pc.id}/reset`, { force: true })).json.state, "absent");
    assert.equal((await call("DELETE", `/api/v1/computers/${pc.id}?force=true`)).status, 204);
  } finally {
    await store.releaseLock(pc.id, "lauf-1");
  }
  assert.equal(await row(pc.id), undefined);
});

test("Manager: Status mit Image und Grenzen, nicht erreichbar, nicht konfiguriert", { skip }, async () => {
  assert.deepEqual((await call("GET", "/api/v1/computers/manager")).json, { reachable: true, error: null, image: "fake", limits: { max: 99, maxCpus: 16, maxMemoryMb: 32768 } });

  const down = makeApp({ manager: unreachable, control });
  assert.deepEqual((await call("GET", "/api/v1/computers/manager", undefined, admin, down)).json, {
    reachable: false,
    error: "Der Computer-Dienst ist nicht erreichbar. Er wird mit ./setup.sh --computers eingeschaltet.",
    image: null,
    limits: null,
  });
  const none = makeApp(undefined);
  const status = (await call("GET", "/api/v1/computers/manager", undefined, admin, none)).json;
  assert.deepEqual([status.reachable, status.error, status.image, status.limits], [false, "Computer sind nicht konfiguriert.", null, null]);
  // Anlegen und Bearbeiten gehen auch ohne Manager, Start nicht
  const pc = await create("manager");
  assert.equal(((await call("GET", "/api/v1/computers", undefined, admin, down)).json as any[]).find((x) => x.id === pc.id).state, "unknown");
  assert.equal(((await call("GET", "/api/v1/computers", undefined, admin, none)).json as any[]).find((x) => x.id === pc.id).state, "unknown");
  assert.equal((await call("PATCH", `/api/v1/computers/${pc.id}`, { name: `Manager ${tag}` }, admin, down)).status, 200);
  const start = await call("POST", `/api/v1/computers/${pc.id}/start`, undefined, admin, down);
  assert.equal(start.status, 502);
  assert.match(start.json.error, /nicht erreichbar/);
  assert.equal((await call("POST", `/api/v1/computers/${pc.id}/start`, undefined, admin, none)).status, 409);

  // Löschen: ohne erreichbaren Manager 502 und die Zeile bleibt; mit force wird sie entfernt
  const del = await call("DELETE", `/api/v1/computers/${pc.id}`, undefined, admin, down);
  assert.deepEqual([del.status, del.json.error], [502, "Der Computer-Dienst ist nicht erreichbar. Container und Daten konnten nicht entfernt werden."]);
  assert.ok(await row(pc.id));
  assert.equal((await call("DELETE", `/api/v1/computers/${pc.id}?force=true`, undefined, admin, down)).status, 204);
  assert.equal(await row(pc.id), undefined);
});

test("Fehler des Managers beim Start: 409 mit seinem Text (Grenze, Image fehlt), sonst 502", { skip }, async () => {
  const failing = (error: Error) => makeApp({ manager: { ...createStaticComputerManager("http://127.0.0.1:1"), ensure: async () => Promise.reject(error) }, control });
  const pc = await create("fehler");
  const limit = await call("POST", `/api/v1/computers/${pc.id}/start`, undefined, admin, failing(new ComputerManagerError("Es sind höchstens 5 Computer erlaubt (COMPUTERS_MAX).", 409, "limit")));
  assert.deepEqual([limit.status, limit.json.error], [409, "Es sind höchstens 5 Computer erlaubt (COMPUTERS_MAX)."]);
  const docker = await call("POST", `/api/v1/computers/${pc.id}/start`, undefined, admin, failing(new ComputerManagerError("Docker: Verbindung abgelehnt", 502, "docker")));
  assert.equal(docker.status, 502);
});

test("Kein Token in irgendeiner Antwort", { skip }, async () => {
  const all = await sql<{ id: string }[]>`select id from computers where slug like ${`pc-${tag}%`}`;
  const store = sqlComputerStore(sql, secrets);
  const tokens: string[] = [];
  for (const { id } of all) {
    const stored = (await row(id))!.token;
    tokens.push(stored, await store.token(id));
  }
  assert.ok(tokens.length >= 2);
  assert.ok(seen.length > 10);
  for (const token of tokens) for (const text of seen) assert.ok(!text.includes(token), "Token in einer Antwort");
});
