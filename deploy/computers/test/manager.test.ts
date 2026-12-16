import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createDockerClient } from "../src/docker.ts";
import {
  containerCreateBody,
  createManager,
  createManagerServer,
  loadConfig,
  parseSpec,
  specHash,
  type ComputerSpec,
  type ManagerConfig,
} from "../src/manager.ts";

const config: ManagerConfig = { image: "ghcr.io/x/zorma:1.0.0-computer", network: "zorma_computers", max: 2, maxCpus: 4, maxMemoryMb: 8192 };
const ID = "0b7c2a7e-4c1d-4f7a-9a51-3f1d2b8e9c01";
const ID2 = "5e0f1c2d-3b4a-4c5d-8e6f-7a8b9c0d1e2f";
const ID3 = "9d8c7b6a-5f4e-4d3c-ab2a-1f0e9d8c7b6a";
const TOKEN = "a".repeat(64);
const spec: ComputerSpec = { token: TOKEN, resolution: "1280x800", cpus: 2, memoryMb: 2048, allowShell: false, timezone: "Europe/Berlin" };
const AUTH = "m".repeat(32);

type FakeContainer = {
  Id: string;
  Name: string;
  Config: { Image: string; Labels: Record<string, string> };
  HostConfig: unknown;
  State: { Status: string; OOMKilled: boolean; ExitCode: number; StartedAt: string };
};

/**
 * Docker-Attrappe: beantwortet die benötigten Pfade der Engine API über einen Unix-Socket und hält Container, Volumes und
 * Images im Speicher. `calls` enthält „METHODE Pfad“ in Reihenfolge.
 */
async function fakeDocker(opts: { images?: string[]; crashOnStart?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "zorma-computers-"));
  const socket = join(dir, "docker.sock");
  const images = new Set(opts.images ?? [config.image]);
  const containers = new Map<string, FakeContainer>();
  const volumes = new Map<string, { Name: string; Labels: Record<string, string> }>();
  const calls: string[] = [];
  let seq = 0;
  const find = (ref: string) => containers.get(ref) ?? [...containers.values()].find((c) => c.Id === ref);

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://docker");
      const path = url.pathname;
      calls.push(`${req.method} ${req.url}`);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
      const send = (status: number, data?: unknown) => {
        res.writeHead(status, data === undefined ? {} : { "content-type": "application/json" });
        res.end(data === undefined ? undefined : JSON.stringify(data));
      };
      let m: RegExpExecArray | null;
      if (req.method === "GET" && path === "/containers/json") {
        const label = (JSON.parse(url.searchParams.get("filters") ?? "{}") as { label?: string[] }).label?.[0];
        const list = [...containers.values()].filter((c) => !label || label in c.Config.Labels);
        return send(200, list.map((c) => ({ Id: c.Id, Names: [`/${c.Name}`], Labels: c.Config.Labels, State: c.State.Status })));
      }
      if (req.method === "GET" && (m = /^\/containers\/([^/]+)\/json$/.exec(path))) {
        const c = find(m[1]!);
        return c ? send(200, { ...c, Name: `/${c.Name}` }) : send(404, { message: `No such container: ${m[1]}` });
      }
      if (req.method === "POST" && path === "/containers/create") {
        const name = url.searchParams.get("name")!;
        if (containers.has(name)) return send(409, { message: `Conflict. The container name "/${name}" is already in use` });
        if (!images.has(body.Image)) return send(404, { message: `No such image: ${body.Image}` });
        const Id = `c${++seq}`.padEnd(64, "0");
        containers.set(name, {
          Id,
          Name: name,
          Config: { Image: body.Image, Labels: body.Labels ?? {} },
          HostConfig: body.HostConfig,
          State: { Status: "created", OOMKilled: false, ExitCode: 0, StartedAt: "0001-01-01T00:00:00Z" },
        });
        return send(201, { Id, Warnings: [] });
      }
      if (req.method === "POST" && (m = /^\/containers\/([^/]+)\/(start|stop)$/.exec(path))) {
        const c = find(m[1]!);
        if (!c) return send(404, { message: "No such container" });
        if (m[2] === "start") {
          if (c.State.Status === "running") return send(304);
          c.State = opts.crashOnStart
            ? { Status: "exited", OOMKilled: false, ExitCode: 1, StartedAt: "2026-12-16T10:00:00Z" }
            : { Status: "running", OOMKilled: false, ExitCode: 0, StartedAt: "2026-12-16T10:00:00Z" };
          return send(204);
        }
        if (c.State.Status !== "running") return send(304);
        c.State = { ...c.State, Status: "exited", ExitCode: 0 };
        return send(204);
      }
      if (req.method === "DELETE" && (m = /^\/containers\/([^/]+)$/.exec(path))) {
        const c = find(m[1]!);
        if (!c) return send(404, { message: "No such container" });
        if (c.State.Status === "running" && url.searchParams.get("force") !== "true") return send(409, { message: "container is running" });
        containers.delete(c.Name);
        return send(204);
      }
      if (req.method === "POST" && path === "/volumes/create") {
        if (!volumes.has(body.Name)) volumes.set(body.Name, { Name: body.Name, Labels: body.Labels ?? {} });
        return send(201, volumes.get(body.Name));
      }
      if (req.method === "DELETE" && (m = /^\/volumes\/([^/]+)$/.exec(path))) {
        if (!volumes.has(m[1]!)) return send(404, { message: "no such volume" });
        const used = [...containers.values()].some((c) => JSON.stringify(c.HostConfig ?? {}).includes(`"${m![1]}"`));
        if (used) return send(409, { message: "volume is in use" });
        volumes.delete(m[1]!);
        return send(204);
      }
      if (req.method === "GET" && (m = /^\/images\/(.+)\/json$/.exec(path))) {
        return images.has(m[1]!) ? send(200, { Id: "sha256:abc" }) : send(404, { message: `No such image: ${m[1]}` });
      }
      send(404, { message: "page not found" });
    });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  return {
    socket,
    containers,
    volumes,
    calls,
    docker: createDockerClient(socket),
    /** Fügt einen Container hinzu, den der Test vorgibt (z. B. fremd oder gestoppt). */
    add(name: string, labels: Record<string, string>, state: Partial<FakeContainer["State"]> = {}) {
      containers.set(name, {
        Id: `x${++seq}`.padEnd(64, "0"),
        Name: name,
        Config: { Image: "fremd", Labels: labels },
        HostConfig: {},
        State: { Status: "exited", OOMKilled: false, ExitCode: 0, StartedAt: "2026-12-16T09:00:00Z", ...state },
      });
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

type Fake = Awaited<ReturnType<typeof fakeDocker>>;

/** Startet Docker-Attrappe und Manager-Server; `api` sendet angemeldete Anfragen. */
async function withManager(fn: (ctx: { fake: Fake; base: string; api: (method: string, path: string, body?: unknown) => Promise<Response> }) => Promise<void>, opts: Parameters<typeof fakeDocker>[0] = {}) {
  const fake = await fakeDocker(opts);
  const server = createManagerServer(createManager(fake.docker, config), AUTH);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const api = (method: string, path: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${AUTH}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
  try {
    await fn({ fake, base, api });
  } finally {
    server.close();
    await fake.close();
  }
}

const json = async (res: Response) => (await res.json()) as Record<string, any>;
const mutating = (calls: string[]) => calls.filter((c) => !c.startsWith("GET "));

test("containerCreateBody: genau die festgelegten Angaben", () => {
  const body = containerCreateBody(config, ID, spec);
  assert.deepEqual(body, {
    Image: config.image,
    Hostname: "computer",
    User: "1000:1000",
    Env: [`COMPUTER_TOKEN=${TOKEN}`, "COMPUTER_RESOLUTION=1280x800", "COMPUTER_ALLOW_EXEC=0", "TZ=Europe/Berlin"],
    Labels: { "zorma.computer": ID, "zorma.role": "computer", "zorma.computer.spec": specHash(config, spec) },
    HostConfig: {
      NetworkMode: "zorma_computers",
      RestartPolicy: { Name: "no" },
      Init: true,
      Privileged: false,
      ReadonlyRootfs: true,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      NanoCpus: 2000000000,
      Memory: 2147483648,
      MemorySwap: 2147483648,
      PidsLimit: 512,
      ShmSize: 536870912,
      Tmpfs: { "/tmp": "rw,nosuid,nodev,size=512m,mode=1777" },
      Mounts: [{ Type: "volume", Source: `zorma-computer-${ID}-home`, Target: "/home/computer" }],
      LogConfig: { Type: "json-file", Config: { "max-size": "5m", "max-file": "2" } },
    },
  });
  for (const key of ["Binds", "PortBindings", "Devices", "CapAdd", "ExtraHosts", "Dns", "PidMode", "IpcMode", "UsernsMode"]) {
    assert.ok(!(key in body.HostConfig), `${key} darf nicht gesetzt sein`);
  }
  assert.ok(!("ExposedPorts" in body) && !("Volumes" in body));
  const shell = containerCreateBody(config, ID, { ...spec, allowShell: true, cpus: 0.5, memoryMb: 1024 });
  assert.ok(shell.Env.includes("COMPUTER_ALLOW_EXEC=1"));
  assert.equal(shell.HostConfig.NanoCpus, 500000000);
  assert.equal(shell.HostConfig.MemorySwap, 1073741824);
});

test("specHash: ändert sich mit Image und jeder Angabe, enthält das Token nicht", () => {
  const base = specHash(config, spec);
  assert.equal(specHash(config, { ...spec }), base);
  assert.match(base, /^[0-9a-f]{64}$/);
  const variants: ComputerSpec[] = [
    { ...spec, token: "b".repeat(64) },
    { ...spec, resolution: "1920x1080" },
    { ...spec, cpus: 3 },
    { ...spec, memoryMb: 4096 },
    { ...spec, allowShell: true },
    { ...spec, timezone: "UTC" },
  ];
  for (const v of variants) assert.notEqual(specHash(config, v), base);
  assert.notEqual(specHash({ ...config, image: "ghcr.io/x/zorma:1.0.1-computer" }, spec), base);
  assert.ok(!JSON.stringify(containerCreateBody(config, ID, spec).Labels).includes(TOKEN));
});

test("parseSpec: Felder, Formate und Obergrenzen", () => {
  assert.deepEqual(parseSpec({ ...spec, extra: 1 }, config), spec);
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ token: "kurz" }, /^token:/],
    [{ token: "a".repeat(129) }, /^token:/],
    [{ token: `${"a".repeat(40)} ;` }, /^token:/],
    [{ resolution: "800x600" }, /^resolution:/],
    [{ cpus: 0.4 }, /^cpus: .*0\.5 bis 4/],
    [{ cpus: 4.5 }, /COMPUTERS_MAX_CPUS/],
    [{ cpus: "2" }, /^cpus:/],
    [{ memoryMb: 1000 }, /^memoryMb: .*1024 bis 8192/],
    [{ memoryMb: 2048.5 }, /^memoryMb:/],
    [{ memoryMb: 9000 }, /COMPUTERS_MAX_MEMORY_MB/],
    [{ allowShell: "ja" }, /^allowShell:/],
    [{ timezone: "Europe/Berlin; rm" }, /^timezone:/],
    [{ timezone: "" }, /^timezone:/],
  ];
  for (const [patch, message] of cases) {
    assert.throws(() => parseSpec({ ...spec, ...patch }, config), (err: any) => err.status === 400 && err.code === "invalid" && message.test(err.message), JSON.stringify(patch));
  }
  assert.throws(() => parseSpec([spec], config), /JSON-Objekt/);
  assert.throws(() => parseSpec(null, config), /JSON-Objekt/);
});

test("loadConfig: Pflichtangaben, Standardwerte und ungültige Zahlen", () => {
  const env = { COMPUTERS_TOKEN: "t".repeat(16), ZORMA_COMPUTER_IMAGE: "zorma-agents:dev-computer" };
  assert.deepEqual(loadConfig(env), {
    token: "t".repeat(16),
    socket: "/var/run/docker.sock",
    config: { image: "zorma-agents:dev-computer", network: "zorma_computers", max: 5, maxCpus: 4, maxMemoryMb: 8192 },
  });
  assert.throws(() => loadConfig({ ...env, COMPUTERS_TOKEN: "kurz" }), /COMPUTERS_TOKEN/);
  assert.throws(() => loadConfig({ ...env, ZORMA_COMPUTER_IMAGE: "" }), /ZORMA_COMPUTER_IMAGE/);
  assert.throws(() => loadConfig({ ...env, ZORMA_COMPUTER_IMAGE: "../x" }), /kein gültiger Image-Name/);
  assert.throws(() => loadConfig({ ...env, COMPUTERS_MAX: "0" }), /COMPUTERS_MAX/);
  assert.throws(() => loadConfig({ ...env, COMPUTERS_MAX_MEMORY_MB: "abc" }), /COMPUTERS_MAX_MEMORY_MB/);
  const custom = loadConfig({ ...env, COMPUTERS_MAX: "3", COMPUTERS_MAX_CPUS: "1.5", COMPUTERS_NETWORK: "netz", DOCKER_SOCKET: "/tmp/d.sock" });
  assert.deepEqual([custom.config.max, custom.config.maxCpus, custom.config.network, custom.socket], [3, 1.5, "netz", "/tmp/d.sock"]);
});

test("HTTP: Anmeldung, Health, Info, no-store, unbekannte Pfade", async () => {
  await withManager(async ({ fake, base, api }) => {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok" });
    for (const [method, path] of [["GET", "/v1/info"], ["GET", "/v1/computers"], ["PUT", `/v1/computers/${ID}`], ["DELETE", `/v1/computers/${ID}`]] as const) {
      const res = await fetch(`${base}${path}`, { method });
      assert.equal(res.status, 401);
      assert.deepEqual(await res.json(), { error: "Nicht angemeldet", code: "unauthorized" });
      assert.equal((await fetch(`${base}${path}`, { method, headers: { authorization: "Bearer falsch" } })).status, 401);
    }
    assert.equal(fake.calls.length, 0, "ohne Anmeldung keine Anfrage an Docker");

    const info = await api("GET", "/v1/info");
    assert.equal(info.headers.get("cache-control"), "no-store");
    assert.deepEqual(await info.json(), { image: config.image, limits: { max: 2, maxCpus: 4, maxMemoryMb: 8192 } });
    for (const [method, path] of [["GET", "/v1/unbekannt"], ["POST", "/v1/info"], ["POST", `/v1/computers/${ID}`], ["GET", `/v1/computers/${ID}/stop`], ["GET", `/v1/computers/${ID}/x`]] as const) {
      const res = await api(method, path);
      assert.equal(res.status, 404, `${method} ${path}`);
      assert.equal((await json(res)).code, "not_found");
    }
  });
});

test("HTTP: IDs nur als UUID in Kleinbuchstaben, Body höchstens 16 KB und gültiges JSON", async () => {
  await withManager(async ({ fake, api }) => {
    for (const id of [ID.toUpperCase(), "123", "..%2F..%2Fetc", `${ID}x`]) {
      const res = await api("GET", `/v1/computers/${id}`);
      assert.equal(res.status, 400, id);
      assert.equal((await json(res)).code, "invalid");
    }
    assert.equal((await api("PUT", `/v1/computers/${ID}`, "{kein json")).status, 400);
    const big = await api("PUT", `/v1/computers/${ID}`, { ...spec, pad: "x".repeat(17 * 1024) });
    assert.equal(big.status, 400);
    assert.match((await json(big)).error, /16 KB/);
    const over = await api("PUT", `/v1/computers/${ID}`, { ...spec, memoryMb: 16384 });
    assert.equal(over.status, 400);
    assert.match((await json(over)).error, /memoryMb.*8192/);
    assert.deepEqual(mutating(fake.calls), []);
  });
});

test("PUT: neuer Computer – Image, Anzahl, Volume mit Labels, Container, Start", async () => {
  await withManager(async ({ fake, api }) => {
    const res = await api("PUT", `/v1/computers/${ID}`, spec);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.deepEqual(await res.json(), { id: ID, state: "running", host: `zorma-computer-${ID}`, startedAt: "2026-12-16T10:00:00Z", error: null });
    assert.ok(fake.calls.includes(`GET /images/${config.image}/json`));
    assert.deepEqual(mutating(fake.calls), [
      "POST /volumes/create",
      `POST /containers/create?name=zorma-computer-${ID}`,
      `POST /containers/${fake.containers.get(`zorma-computer-${ID}`)!.Id}/start`,
    ]);
    assert.ok(fake.calls.every((c) => !/\/v1\.\d+\//.test(c)), "ohne Versionspräfix");
    assert.deepEqual(fake.volumes.get(`zorma-computer-${ID}-home`)!.Labels, { "zorma.computer": ID, "zorma.role": "computer" });
    const c = fake.containers.get(`zorma-computer-${ID}`)!;
    assert.deepEqual(c.HostConfig, containerCreateBody(config, ID, spec).HostConfig);
  });
});

test("PUT: läuft schon – nichts passiert; gestoppt – nur Start", async () => {
  await withManager(async ({ fake, api }) => {
    await api("PUT", `/v1/computers/${ID}`, spec);
    fake.calls.length = 0;
    assert.equal((await json(await api("PUT", `/v1/computers/${ID}`, spec))).state, "running");
    assert.deepEqual(mutating(fake.calls), []);

    assert.equal((await json(await api("POST", `/v1/computers/${ID}/stop`))).state, "stopped");
    fake.calls.length = 0;
    assert.equal((await json(await api("PUT", `/v1/computers/${ID}`, spec))).state, "running");
    assert.deepEqual(mutating(fake.calls), [`POST /containers/${fake.containers.get(`zorma-computer-${ID}`)!.Id}/start`]);
  });
});

test("PUT: geänderter Hash – Container neu, Volume bleibt", async () => {
  await withManager(async ({ fake, api }) => {
    await api("PUT", `/v1/computers/${ID}`, spec);
    const old = fake.containers.get(`zorma-computer-${ID}`)!.Id;
    fake.calls.length = 0;
    const changed = { ...spec, resolution: "1920x1080", allowShell: true };
    assert.equal((await api("PUT", `/v1/computers/${ID}`, changed)).status, 200);
    const now = fake.containers.get(`zorma-computer-${ID}`)!;
    assert.notEqual(now.Id, old);
    assert.equal(now.Config.Labels["zorma.computer.spec"], specHash(config, changed as ComputerSpec));
    assert.deepEqual(mutating(fake.calls), [
      `DELETE /containers/${old}?force=true`,
      "POST /volumes/create",
      `POST /containers/create?name=zorma-computer-${ID}`,
      `POST /containers/${now.Id}/start`,
    ]);
    assert.ok(!fake.calls.some((c) => c.startsWith("DELETE /volumes/")));
    assert.ok(fake.volumes.has(`zorma-computer-${ID}-home`));
  });
});

test("PUT: parallele Anfragen für dieselbe ID erstellen nur einen Container", async () => {
  await withManager(async ({ fake, api }) => {
    const results = await Promise.all([1, 2, 3].map(() => api("PUT", `/v1/computers/${ID}`, spec)));
    assert.deepEqual(results.map((r) => r.status), [200, 200, 200]);
    assert.equal(fake.calls.filter((c) => c.startsWith("POST /containers/create")).length, 1);
    assert.equal(fake.calls.filter((c) => c.endsWith("/start")).length, 1);
  });
});

test("PUT: Obergrenze COMPUTERS_MAX zählt alle Computer-Container, auch parallel", async () => {
  await withManager(async ({ fake, api }) => {
    const results = await Promise.all([ID, ID2, ID3].map((id) => api("PUT", `/v1/computers/${id}`, spec)));
    const statuses = results.map((r) => r.status).sort();
    assert.deepEqual(statuses, [200, 200, 409]);
    const rejected = results.find((r) => r.status === 409)!;
    assert.deepEqual(await rejected.json(), { error: "Es sind höchstens 2 Computer erlaubt (COMPUTERS_MAX).", code: "limit" });
    assert.equal(fake.containers.size, 2);
    // Gestoppte zählen mit; nach DELETE ist wieder Platz
    const [first] = [...fake.containers.values()];
    await api("POST", `/v1/computers/${first!.Config.Labels["zorma.computer"]}/stop`);
    const third = [ID, ID2, ID3].find((id) => !fake.containers.has(`zorma-computer-${id}`))!;
    assert.equal((await api("PUT", `/v1/computers/${third}`, spec)).status, 409);
    assert.equal((await api("DELETE", `/v1/computers/${first!.Config.Labels["zorma.computer"]}`)).status, 204);
    assert.equal((await api("PUT", `/v1/computers/${third}`, spec)).status, 200);
  });
});

test("PUT: fehlendes Image – 409 image_missing, nichts angelegt", async () => {
  await withManager(
    async ({ fake, api }) => {
      const res = await api("PUT", `/v1/computers/${ID}`, spec);
      assert.equal(res.status, 409);
      assert.deepEqual(await res.json(), {
        error: `Das Computer-Image ${config.image} ist auf diesem Server nicht vorhanden. Bitte ./setup.sh --computers ausführen.`,
        code: "image_missing",
      });
      assert.deepEqual(mutating(fake.calls), []);
    },
    { images: [] },
  );
});

test("PUT: sofort beendeter Container – 502 docker mit Exit-Code", async () => {
  await withManager(
    async ({ api }) => {
      const res = await api("PUT", `/v1/computers/${ID}`, spec);
      assert.equal(res.status, 502);
      const body = await json(res);
      assert.equal(body.code, "docker");
      assert.match(body.error, /^Docker: .*Beendet mit Code 1/);
      assert.deepEqual(await json(await api("GET", `/v1/computers/${ID}`)), { id: ID, state: "stopped", host: `zorma-computer-${ID}`, startedAt: null, error: "Beendet mit Code 1" });
    },
    { crashOnStart: true },
  );
});

test("Fremde Container: 409 conflict, werden nicht angefasst und nicht gelistet", async () => {
  await withManager(async ({ fake, api }) => {
    fake.add(`zorma-computer-${ID}`, {}, { Status: "running" });
    fake.add(`zorma-computer-${ID2}`, { "zorma.computer": ID3 }, { Status: "running" });
    fake.add("anderer-dienst", { "zorma.computer": ID3 }, { Status: "running" });
    fake.add("postgres", { "com.docker.compose.service": "postgres" }, { Status: "running" });
    for (const id of [ID, ID2]) {
      for (const [method, path, body] of [["PUT", `/v1/computers/${id}`, spec], ["POST", `/v1/computers/${id}/stop`], ["DELETE", `/v1/computers/${id}`], ["GET", `/v1/computers/${id}`]] as const) {
        const res = await api(method, path, body);
        assert.equal(res.status, 409, `${method} ${path}`);
        assert.equal((await json(res)).code, "conflict");
      }
    }
    assert.deepEqual(mutating(fake.calls), []);
    assert.equal(fake.containers.size, 4);
    assert.deepEqual(await json(await api("GET", "/v1/computers")), { computers: [] });
  });
});

test("GET /v1/computers und /:id: Zustände, Fehlertexte, absent", async () => {
  await withManager(async ({ fake, api }) => {
    fake.add(`zorma-computer-${ID}`, { "zorma.computer": ID }, { Status: "exited", OOMKilled: true, ExitCode: 137 });
    fake.add(`zorma-computer-${ID2}`, { "zorma.computer": ID2 }, { Status: "exited", ExitCode: 2 });
    fake.add(`zorma-computer-${ID3}`, { "zorma.computer": ID3 }, { Status: "running", StartedAt: "2026-12-16T08:00:00Z" });
    const { computers } = await json(await api("GET", "/v1/computers"));
    assert.deepEqual(computers, [
      { id: ID, state: "stopped", host: `zorma-computer-${ID}`, startedAt: null, error: "Wegen Speichermangel beendet" },
      { id: ID2, state: "stopped", host: `zorma-computer-${ID2}`, startedAt: null, error: "Beendet mit Code 2" },
      { id: ID3, state: "running", host: `zorma-computer-${ID3}`, startedAt: "2026-12-16T08:00:00Z", error: null },
    ]);
    assert.ok(fake.calls[0]!.startsWith("GET /containers/json?all=true&filters="));
    fake.containers.clear();
    assert.deepEqual(await json(await api("GET", `/v1/computers/${ID}`)), { id: ID, state: "absent", host: null, startedAt: null, error: null });
  });
});

test("POST stop: stoppt mit 5 s Frist; ohne Container absent; bereits gestoppt ohne Aufruf", async () => {
  await withManager(async ({ fake, api }) => {
    assert.deepEqual(await json(await api("POST", `/v1/computers/${ID}/stop`)), { id: ID, state: "absent", host: null, startedAt: null, error: null });
    await api("PUT", `/v1/computers/${ID}`, spec);
    const cid = fake.containers.get(`zorma-computer-${ID}`)!.Id;
    fake.calls.length = 0;
    assert.deepEqual(await json(await api("POST", `/v1/computers/${ID}/stop`)), { id: ID, state: "stopped", host: `zorma-computer-${ID}`, startedAt: null, error: null });
    assert.deepEqual(mutating(fake.calls), [`POST /containers/${cid}/stop?t=5`]);
    fake.calls.length = 0;
    assert.equal((await json(await api("POST", `/v1/computers/${ID}/stop`))).state, "stopped");
    assert.deepEqual(mutating(fake.calls), []);
    assert.ok(fake.containers.has(`zorma-computer-${ID}`) && fake.volumes.has(`zorma-computer-${ID}-home`));
  });
});

test("DELETE: entfernt Container erzwungen und Volume; ohne beides ebenfalls 204", async () => {
  await withManager(async ({ fake, api }) => {
    await api("PUT", `/v1/computers/${ID}`, spec);
    const cid = fake.containers.get(`zorma-computer-${ID}`)!.Id;
    fake.calls.length = 0;
    const res = await api("DELETE", `/v1/computers/${ID}`);
    assert.equal(res.status, 204);
    assert.equal(await res.text(), "");
    assert.deepEqual(mutating(fake.calls), [`DELETE /containers/${cid}?force=true`, `DELETE /volumes/zorma-computer-${ID}-home`]);
    assert.equal(fake.containers.size + fake.volumes.size, 0);
    assert.equal((await api("DELETE", `/v1/computers/${ID}`)).status, 204);
  });
});

test("Docker nicht erreichbar: 502 docker", async () => {
  const fake = await fakeDocker();
  await fake.close(); // Socket ist weg
  const server = createManagerServer(createManager(fake.docker, config), AUTH);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const res = await fetch(`${base}/v1/computers/${ID}`, { headers: { authorization: `Bearer ${AUTH}` } });
    assert.equal(res.status, 502);
    const body = await json(res);
    assert.equal(body.code, "docker");
    assert.match(body.error, /^Docker: .*(ENOENT|ECONNREFUSED)/);
    assert.equal((await fetch(`${base}/health`)).status, 200);
  } finally {
    server.close();
  }
});
