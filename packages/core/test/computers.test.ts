import { test } from "node:test";
import assert from "node:assert/strict";
import {
  COMPUTER_RESOLUTIONS,
  ComputerManagerError,
  computerInputSchema,
  computerSpec,
  createComputerIdleSweeper,
  createComputerManagerClient,
  createStaticComputerManager,
  type Computer,
  type ComputerManagerClient,
  type ManagedComputer,
} from "../src/computers.ts";
import type { Sql } from "../src/db.ts";

const ID = "0f9d6c1e-3b2a-4c55-9a7e-1d2c3b4a5f60";

// ---- Eingabeschema ----

test("computerInputSchema: Standardwerte", () => {
  const input = computerInputSchema.parse({ slug: "buero-pc", name: "  Büro-PC " });
  assert.deepEqual(input, {
    slug: "buero-pc",
    name: "Büro-PC",
    description: "",
    enabled: true,
    resolution: "1280x800",
    cpuLimit: 2,
    memoryMb: 2048,
    allowShell: false,
    requireConfirmation: true,
    maxSteps: 30,
    idleTimeoutMinutes: 15,
  });
});

test("computerInputSchema: weist ungültige Werte ab", () => {
  const ok = { slug: "pc", name: "PC" };
  const bad: Record<string, unknown>[] = [
    { slug: "PC" },
    { slug: "-pc" },
    { slug: "a".repeat(41) },
    { name: "   " },
    { resolution: "800x600" },
    { cpuLimit: 0.4 },
    { cpuLimit: 17 },
    { memoryMb: 512 },
    { memoryMb: 2048.5 },
    { maxSteps: 4 },
    { maxSteps: 101 },
    { idleTimeoutMinutes: 0 },
    { idleTimeoutMinutes: 1441 },
  ];
  for (const patch of bad) assert.equal(computerInputSchema.safeParse({ ...ok, ...patch }).success, false, JSON.stringify(patch));
  for (const resolution of COMPUTER_RESOLUTIONS) assert.equal(computerInputSchema.safeParse({ ...ok, resolution }).success, true, resolution);
  assert.equal(computerInputSchema.safeParse({ ...ok, slug: "a".repeat(40) }).success, true);
});

test("computerSpec übernimmt Grenzen und Token", () => {
  const c = { resolution: "1920x1080", cpuLimit: 4, memoryMb: 4096, allowShell: true } as Computer;
  assert.deepEqual(computerSpec(c, "tok", "Europe/Berlin"), {
    token: "tok", resolution: "1920x1080", cpus: 4, memoryMb: 4096, allowShell: true, timezone: "Europe/Berlin",
  });
});

// ---- Manager-Client ----

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };
function fakeFetch(handler: (call: Call) => { status?: number; body?: unknown } | Error) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const call: Call = {
      url,
      method: init.method ?? "GET",
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(init.body as string) : undefined,
    };
    calls.push(call);
    const out = handler(call);
    if (out instanceof Error) throw out;
    const status = out.status ?? 200;
    return new Response(status === 204 || out.body === undefined ? null : JSON.stringify(out.body), { status });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}
const client = (handler: Parameters<typeof fakeFetch>[0]) => {
  const f = fakeFetch(handler);
  return { ...f, manager: createComputerManagerClient({ url: "http://computers:8091/", token: "geheim", fetch: f.fetchImpl }) };
};

test("Manager-Client: get bildet controlUrl nur bei laufendem Container ab", async () => {
  const { manager, calls } = client(({ url }) =>
    url.endsWith(ID)
      ? { body: { id: ID, state: "running", host: `zorma-computer-${ID}`, startedAt: "2026-12-16T10:00:00Z", error: null } }
      : { body: { id: "x", state: "stopped", host: `zorma-computer-x`, startedAt: null, error: "Wegen Speichermangel beendet" } },
  );
  const running = await manager.get(ID);
  assert.deepEqual(running, { id: ID, state: "running", controlUrl: `http://zorma-computer-${ID}:8700`, startedAt: "2026-12-16T10:00:00Z", error: null });
  assert.equal(calls[0]!.url, `http://computers:8091/v1/computers/${ID}`);
  assert.equal(calls[0]!.headers.authorization, "Bearer geheim");
  const stopped = await manager.get("x");
  assert.equal(stopped.controlUrl, null);
  assert.equal(stopped.error, "Wegen Speichermangel beendet");
});

test("Manager-Client: absent ohne Host", async () => {
  const { manager } = client(() => ({ body: { id: ID, state: "absent", host: null, startedAt: null, error: null } }));
  assert.deepEqual(await manager.get(ID), { id: ID, state: "absent", controlUrl: null, startedAt: null, error: null });
});

test("Manager-Client: ensure schickt die Spezifikation per PUT", async () => {
  const { manager, calls } = client(() => ({ body: { id: ID, state: "running", host: "h", startedAt: null, error: null } }));
  const spec = { token: "t".repeat(40), resolution: "1280x800", cpus: 2, memoryMb: 2048, allowShell: false, timezone: "Europe/Berlin" } as const;
  const res = await manager.ensure(ID, spec);
  assert.equal(res.controlUrl, "http://h:8700");
  assert.equal(calls[0]!.method, "PUT");
  assert.deepEqual(calls[0]!.body, spec);
  assert.equal(calls[0]!.headers["content-type"], "application/json");
});

test("Manager-Client: list, info, stop und remove", async () => {
  const { manager, calls } = client(({ url, method }) => {
    if (url.endsWith("/v1/computers")) return { body: { computers: [{ id: ID, state: "running", host: "h", startedAt: null, error: null }] } };
    if (url.endsWith("/v1/info")) return { body: { image: "zorma:computer", limits: { max: 5, maxCpus: 4, maxMemoryMb: 8192 } } };
    if (method === "DELETE") return { status: 204 };
    return { body: { id: ID, state: "stopped", host: "h", startedAt: null, error: null } };
  });
  assert.equal((await manager.list())[0]!.controlUrl, "http://h:8700");
  assert.deepEqual(await manager.info(), { image: "zorma:computer", limits: { max: 5, maxCpus: 4, maxMemoryMb: 8192 } });
  assert.equal((await manager.stop(ID)).state, "stopped");
  await manager.remove(ID);
  assert.deepEqual(calls.map((c) => c.method), ["GET", "GET", "POST", "DELETE"]);
  assert.ok(calls[2]!.url.endsWith(`/${ID}/stop`));
});

test("Manager-Client: Fehler des Managers mit Status und Kennung", async () => {
  const { manager } = client(() => ({ status: 409, body: { error: "Es sind höchstens 5 Computer erlaubt (COMPUTERS_MAX).", code: "limit" } }));
  await assert.rejects(manager.ensure(ID, {} as never), (err: unknown) => {
    assert.ok(err instanceof ComputerManagerError);
    assert.equal(err.status, 409);
    assert.equal(err.code, "limit");
    assert.match(err.message, /höchstens 5/);
    return true;
  });
});

test("Manager-Client: Antwort ohne JSON ergibt Standardtext", async () => {
  const { manager } = client(() => ({ status: 502 }));
  await assert.rejects(manager.get(ID), (err: unknown) => err instanceof ComputerManagerError && err.status === 502 && err.code === null && /502/.test(err.message));
});

test("Manager-Client: nicht erreichbar und Zeitüberschreitung haben status null", async () => {
  const down = client(() => new TypeError("fetch failed"));
  await assert.rejects(down.manager.list(), (err: unknown) => err instanceof ComputerManagerError && err.status === null && /nicht erreichbar/.test(err.message));
  const slow = client(() => Object.assign(new Error("timeout"), { name: "TimeoutError" }));
  await assert.rejects(slow.manager.get(ID), (err: unknown) => err instanceof ComputerManagerError && err.status === null && /rechtzeitig/.test(err.message));
});

// ---- Statischer Manager ----

test("createStaticComputerManager: merkt sich den Zustand im Speicher", async () => {
  const m = createStaticComputerManager("http://fake-computer:11700");
  assert.deepEqual(await m.info(), { image: "fake", limits: { max: 99, maxCpus: 16, maxMemoryMb: 32768 } });
  assert.equal((await m.get(ID)).state, "absent");
  const spec = {} as never;
  const running = await m.ensure(ID, spec);
  assert.equal(running.state, "running");
  assert.equal(running.controlUrl, "http://fake-computer:11700");
  assert.ok(running.startedAt);
  assert.deepEqual((await m.list()).map((c) => [c.id, c.state]), [[ID, "running"]]);
  const stopped = await m.stop(ID);
  assert.deepEqual([stopped.state, stopped.controlUrl], ["stopped", null]);
  assert.equal((await m.stop("unbekannt")).state, "absent");
  await m.ensure(ID, spec);
  await m.remove(ID);
  assert.equal((await m.get(ID)).state, "absent");
  assert.deepEqual(await m.list(), []);
});

// ---- Leerlauf-Stopp ----

type Row = { id: string; enabled: boolean; busy: boolean; idle: boolean };
function sweeperSetup(running: string[], rows: Row[], opts: { isViewed?: (id: string) => boolean; failStop?: string; taken?: string } = {}) {
  const stopped: string[] = [];
  const errors: unknown[] = [];
  /** Belegungen des Leerlauf-Stopps: [id, "claim" | "release"] in Reihenfolge. */
  const locks: [string, string][] = [];
  const sql = {
    unsafe: async (q: string, params: unknown[]) => {
      if (/^select id from computers limit 1/.test(q)) return rows.slice(0, 1);
      if (/^\s*select/.test(q)) return rows.filter((r) => (params[0] as string[]).includes(r.id));
      const id = params[0] as string;
      if (/lock_owner = \$2, lock_expires_at = now\(\) \+/.test(q)) {
        // `taken`: Ein Lauf hat den Computer zwischen Prüfung und Stopp belegt
        if (id === opts.taken) return [];
        locks.push([id, "claim"]);
        return [{ id }];
      }
      locks.push([id, "release"]);
      return [];
    },
  } as unknown as Sql;
  const manager = {
    list: async (): Promise<ManagedComputer[]> => [
      ...running.map((id) => ({ id, state: "running" as const, controlUrl: "http://x:8700", startedAt: null, error: null })),
      { id: "gestoppt", state: "stopped", controlUrl: null, startedAt: null, error: null },
    ],
    stop: async (id: string) => {
      if (id === opts.failStop) throw new ComputerManagerError("Docker: kaputt", 502, "docker");
      stopped.push(id);
      return { id, state: "stopped" as const, controlUrl: null, startedAt: null, error: null };
    },
  } as unknown as ComputerManagerClient;
  const sweeper = createComputerIdleSweeper({ sql, manager, isViewed: opts.isViewed, onError: (e) => errors.push(e) });
  return { sweeper, stopped, errors, locks };
}
const row = (id: string, o: Partial<Row> = {}): Row => ({ id, enabled: true, busy: false, idle: false, ...o });

test("Sweeper: unbekannte, abgeschaltete und ungenutzte Computer stoppen, belegte und angesehene bleiben", async () => {
  const u = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const [unknown, busy, off, viewed, idle, active, busyOff] = [1, 2, 3, 4, 5, 6, 7].map(u) as [string, string, string, string, string, string, string];
  const { sweeper, stopped } = sweeperSetup(
    [unknown, busy, off, viewed, idle, active, busyOff],
    [
      row(busy, { busy: true, idle: true }),
      row(off, { enabled: false }),
      row(viewed, { idle: true }),
      row(idle, { idle: true }),
      row(active),
      row(busyOff, { busy: true, enabled: false }),
    ],
    { isViewed: (id) => id === viewed },
  );
  assert.deepEqual((await sweeper.sweep()).sort(), [unknown, off, idle].sort());
  assert.deepEqual(stopped.sort(), [unknown, off, idle].sort());
});

test("Sweeper: Fehler des Managers gehen an onError, der Durchlauf geht weiter", async () => {
  const u = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const { sweeper, stopped, errors } = sweeperSetup([u(1), u(2)], [row(u(1), { idle: true }), row(u(2), { idle: true })], { failStop: u(1) });
  assert.deepEqual(await sweeper.sweep(), [u(2)]);
  assert.deepEqual(stopped, [u(2)]);
  assert.equal(errors.length, 1);
  assert.ok(errors[0] instanceof ComputerManagerError);
});

test("Sweeper: belegt den Computer während des Stopps und gibt ihn danach frei, auch nach einem Fehler", async () => {
  const u = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const { sweeper, locks } = sweeperSetup([u(1), u(2), u(3)], [row(u(1), { idle: true }), row(u(2), { idle: true })], { failStop: u(2) });
  assert.deepEqual((await sweeper.sweep()).sort(), [u(1), u(3)]);
  // u(3) hat keinen Datensatz: nichts zu belegen
  assert.deepEqual(locks, [[u(1), "claim"], [u(1), "release"], [u(2), "claim"], [u(2), "release"]]);
});

test("Sweeper: beginnt zwischen Prüfung und Stopp ein Lauf, bleibt der Computer an", async () => {
  const u = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const { sweeper, stopped, locks } = sweeperSetup([u(1), u(2)], [row(u(1), { idle: true }), row(u(2), { idle: true })], { taken: u(1) });
  assert.deepEqual(await sweeper.sweep(), [u(2)]);
  assert.deepEqual(stopped, [u(2)]);
  assert.deepEqual(locks, [[u(2), "claim"], [u(2), "release"]]);
});

/** Datenbank-Attrappe, die nur die Frage „gibt es Computer?“ beantwortet. */
const someComputers = (n = 1) => ({ unsafe: async () => (n ? [{ id: "x" }] : []) }) as unknown as Sql;

test("Sweeper: nicht erreichbarer Manager ergibt keinen Abbruch und wird nur einmal gemeldet", async () => {
  const errors: unknown[] = [];
  let down = true;
  const manager = { list: async () => { if (down) throw new ComputerManagerError("weg"); return []; } } as unknown as ComputerManagerClient;
  const sweeper = createComputerIdleSweeper({ sql: someComputers(), manager, onError: (e) => errors.push(e) });
  assert.deepEqual(await sweeper.sweep(), []);
  assert.deepEqual(await sweeper.sweep(), []);
  assert.equal(errors.length, 1, "nicht bei jedem Durchlauf erneut");
  down = false;
  await sweeper.sweep();
  down = true;
  await sweeper.sweep();
  assert.equal(errors.length, 2, "nach einer Erholung wieder");
});

test("Sweeper: ohne angelegte Computer wird der Manager nicht gefragt", async () => {
  let lists = 0;
  const manager = { list: async () => { lists++; throw new ComputerManagerError("weg"); } } as unknown as ComputerManagerClient;
  const errors: unknown[] = [];
  const sweeper = createComputerIdleSweeper({ sql: someComputers(0), manager, onError: (e) => errors.push(e) });
  assert.deepEqual(await sweeper.sweep(), []);
  assert.deepEqual([lists, errors.length], [0, 0]);
});

test("Sweeper: Timer läuft regelmäßig und lässt sich beenden", async (t) => {
  // Mit gestellter Uhr, unabhängig von der Last auf dem Rechner
  t.mock.timers.enable({ apis: ["setInterval"] });
  let lists = 0;
  const manager = { list: async () => { lists++; return []; } } as unknown as ComputerManagerClient;
  const sweeper = createComputerIdleSweeper({ sql: someComputers(), manager, intervalMs: 1000 });
  /** Laufenden Durchlauf abschließen lassen (list → finally), bevor die Uhr weiterläuft. */
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  sweeper.start();
  sweeper.start(); // zweiter Aufruf startet keinen zweiten Timer
  assert.equal(lists, 0);
  for (let i = 1; i <= 3; i++) {
    t.mock.timers.tick(1000);
    await settle();
    assert.equal(lists, i);
  }
  sweeper.stop();
  t.mock.timers.tick(5000);
  await settle();
  assert.equal(lists, 3);
});
