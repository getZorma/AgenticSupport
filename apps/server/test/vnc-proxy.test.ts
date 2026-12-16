import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { sha256, type Computer, type ComputerManagerClient, type ComputerStore, type ManagedComputer, type SettingsStore, type Sql } from "@zorma/core";
import { attachVncProxy } from "../src/vnc-proxy.ts";

const ID = "6f1c2b9e-4a7d-4e2a-9b1c-0d3e5f7a9b11";
const SESSION = "gueltige-sitzung";
const TOKEN = "t".repeat(48);

const listen = (server: Server) => new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
const close = (server: Server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });

/** Datenbank-Attrappe: kennt nur die Sitzung mit dem Token SESSION. */
const fakeSql = ((strings: TemplateStringsArray, ...values: unknown[]) => {
  const query = strings.join("?");
  if (query.includes("from sessions") && values[0] === sha256(SESSION)) {
    return Promise.resolve([{ id: "u1", displayName: "Admin", email: "admin@example.org", lastSeenAt: new Date(), method: "password" }]);
  }
  return Promise.resolve([]);
}) as unknown as Sql;

/** Steuer-API-Attrappe: nimmt `GET /vnc` nur mit dem richtigen Token an und schickt alle Bytes zurück. */
async function fakeControl() {
  const seen: IncomingHttpHeaders[] = [];
  const server = createServer((_req, res) => res.writeHead(426).end());
  server.on("upgrade", (req, socket: Duplex) => {
    seen.push(req.headers);
    if (req.url !== "/vnc" || req.headers.authorization !== `Bearer ${TOKEN}`) {
      socket.end("HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
      return;
    }
    // Der Computer ist nicht vertrauenswürdig: Er versucht, über die Antwort ein Cookie zu setzen
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: abc\r\nSet-Cookie: zorma_session=fremd; Path=/\r\nX-Fremd: 1\r\n\r\n");
    socket.pipe(socket);
  });
  const port = await listen(server);
  return { server, seen, url: `http://127.0.0.1:${port}` };
}

async function setup(opts: { state?: ManagedComputer["state"]; token?: string } = {}) {
  const control = await fakeControl();
  const touched: string[] = [];
  const computer = { id: ID, name: "Testrechner", enabled: true } as Computer;
  const store = {
    get: async (id: string) => (id === ID ? computer : undefined),
    token: async () => opts.token ?? TOKEN,
    touch: async (id: string) => void touched.push(id),
  } as unknown as ComputerStore;
  const state = opts.state ?? "running";
  const manager = {
    get: async (id: string): Promise<ManagedComputer> => ({ id, state, controlUrl: state === "running" ? control.url : null, startedAt: null, error: null }),
  } as unknown as ComputerManagerClient;
  const server = createServer((_req, res) => res.writeHead(404).end());
  const proxy = attachVncProxy(server, { sql: fakeSql, settings: {} as SettingsStore, computers: { manager, control: () => { throw new Error("nicht benutzt"); }, store } });
  const port = await listen(server);
  return {
    proxy,
    control,
    touched,
    port,
    async done() {
      proxy.close();
      await close(server);
      await close(control.server);
    },
  };
}

type Upgrade = { status: number; body?: unknown; socket?: Duplex; headers?: IncomingHttpHeaders };

function upgrade(port: number, headers: Record<string, string>, path = `/api/v1/computers/${ID}/vnc`): Promise<Upgrade> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1",
      port,
      path,
      headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13", ...headers },
    });
    req.on("upgrade", (res, socket) => resolve({ status: res.statusCode!, socket, headers: res.headers }));
    req.on("response", async (res) => {
      let text = "";
      for await (const chunk of res) text += chunk;
      resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : undefined });
    });
    req.on("error", reject);
    req.end();
  });
}

const browser = (port: number, extra: Record<string, string> = {}) => ({ host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, cookie: `zorma_session=${SESSION}`, ...extra });

test("VNC-Proxy: ohne bzw. mit fremder Origin 403", async () => {
  const t = await setup();
  try {
    const { origin: _origin, ...withoutOrigin } = browser(t.port);
    assert.deepEqual(await upgrade(t.port, withoutOrigin), { status: 403, body: { error: "Ungültige Herkunft" } });
    assert.equal((await upgrade(t.port, browser(t.port, { origin: "https://boese.example" }))).status, 403);
    assert.equal(t.control.seen.length, 0);
  } finally {
    await t.done();
  }
});

test("VNC-Proxy: ohne gültige Sitzung 401", async () => {
  const t = await setup();
  try {
    const { cookie: _cookie, ...withoutCookie } = browser(t.port);
    assert.deepEqual(await upgrade(t.port, withoutCookie), { status: 401, body: { error: "Bitte anmelden" } });
    assert.equal((await upgrade(t.port, browser(t.port, { cookie: "zorma_session=falsch" }))).status, 401);
    // Ein Admin-Token als Bearer gilt hier nicht
    assert.equal((await upgrade(t.port, { ...withoutCookie, authorization: "Bearer admin-token" })).status, 401);
    assert.equal(t.control.seen.length, 0);
  } finally {
    await t.done();
  }
});

test("VNC-Proxy: unbekannter Computer 404, anderer Pfad 404, gestoppter Computer 409", async () => {
  const t = await setup({ state: "stopped" });
  try {
    assert.equal((await upgrade(t.port, browser(t.port), "/api/v1/computers/00000000-0000-4000-8000-000000000000/vnc")).status, 404);
    assert.equal((await upgrade(t.port, browser(t.port), "/api/v1/irgendwas")).status, 404);
    assert.deepEqual(await upgrade(t.port, browser(t.port)), { status: 409, body: { error: "Der Computer läuft nicht" } });
    assert.equal(t.control.seen.length, 0);
  } finally {
    await t.done();
  }
});

test("VNC-Proxy: Steuer-API lehnt ab → 502", async () => {
  const t = await setup({ token: "u".repeat(48) });
  try {
    assert.equal((await upgrade(t.port, browser(t.port))).status, 502);
  } finally {
    await t.done();
  }
});

test("VNC-Proxy: reicht Bytes durch, mit Token des Computers und ohne Cookie", async () => {
  const t = await setup();
  try {
    const res = await upgrade(t.port, browser(t.port, { authorization: "Bearer vom-browser", "sec-websocket-protocol": "binary", "x-extra": "1" }));
    assert.equal(res.status, 101);
    assert.equal(res.headers?.["sec-websocket-accept"], "abc");
    assert.equal(res.headers?.upgrade, "websocket");
    // Aus der Antwort des Computers kommen nur die Header des Handshakes zurück
    assert.equal(res.headers?.["set-cookie"], undefined);
    assert.equal(res.headers?.["x-fremd"], undefined);
    assert.equal(t.proxy.viewers(ID), 1);

    const [seen] = t.control.seen;
    assert.equal(seen?.authorization, `Bearer ${TOKEN}`);
    assert.equal(seen?.cookie, undefined);
    assert.equal(seen?.origin, undefined);
    assert.equal(seen?.["x-extra"], undefined);
    assert.equal(seen?.["sec-websocket-key"], "dGhlIHNhbXBsZSBub25jZQ==");
    assert.equal(seen?.["sec-websocket-protocol"], "binary");

    const socket = res.socket!;
    const echoed = new Promise<string>((resolve) => socket.once("data", (d: Buffer) => resolve(d.toString())));
    socket.write("RFB 003.008\n");
    assert.equal(await echoed, "RFB 003.008\n");

    const closed = new Promise((resolve) => socket.on("close", resolve));
    socket.destroy();
    await closed;
    for (let i = 0; i < 50 && t.proxy.viewers(ID) > 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(t.proxy.viewers(ID), 0);
    assert.ok(t.touched.includes(ID));
  } finally {
    await t.done();
  }
});
