import { test, after } from "node:test";
import assert from "node:assert/strict";
import { inflateSync, crc32 } from "node:zlib";
import type { AddressInfo } from "node:net";
import { createConnection } from "node:net";
import { createFakeComputer } from "../../../tools/fake-computer.ts";

const started: ReturnType<typeof createFakeComputer>[] = [];
after(() => {
  for (const f of started) f.server.close();
});

async function start(opts?: Parameters<typeof createFakeComputer>[0]) {
  const fake = createFakeComputer(opts);
  started.push(fake);
  await new Promise<void>((resolve) => fake.server.listen(0, "127.0.0.1", resolve));
  const port = (fake.server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}`;
  const call = (path: string, init: { method?: string; token?: string | null; body?: unknown } = {}) =>
    fetch(url + path, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers: { ...(init.token === null ? {} : { authorization: `Bearer ${init.token ?? "t"}` }), "content-type": "application/json" },
      body: init.body === undefined ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body),
    });
  return { fake, port, url, call };
}

/** Liest ein PNG und prüft Signatur, Chunk-Prüfsummen und Größe der Rohdaten; liefert Maße und Pixel (RGB). */
function decodePng(buf: Buffer) {
  assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let pos = 8;
  let width = 0;
  let height = 0;
  const idat: Buffer[] = [];
  let ended = false;
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("latin1", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    assert.equal(buf.readUInt32BE(pos + 8 + len), crc32(buf.subarray(pos + 4, pos + 8 + len)), `CRC von ${type}`);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      assert.deepEqual([...data.subarray(8, 13)], [8, 2, 0, 0, 0]);
    }
    if (type === "IDAT") idat.push(data);
    if (type === "IEND") ended = true;
    pos += 12 + len;
  }
  assert.ok(ended && pos === buf.length);
  const raw = inflateSync(Buffer.concat(idat));
  assert.equal(raw.length, (1 + width * 3) * height);
  const pixel = (x: number, y: number) => [...raw.subarray(y * (1 + width * 3) + 1 + x * 3, y * (1 + width * 3) + 4 + x * 3)];
  return { width, height, pixel };
}

test("Health ohne Anmeldung: bereit, Standardgröße 1280×800, exec aus", async () => {
  const { call } = await start({ token: "geheim" });
  const res = await call("/health", { token: null });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: "ok", ready: true, screen: { width: 1280, height: 800 }, exec: false });
});

test("Health meldet eigene Größe und erlaubtes exec", async () => {
  const { call } = await start({ width: 1024, height: 768, allowExec: true });
  assert.deepEqual(await (await call("/health")).json(), { status: "ok", ready: true, screen: { width: 1024, height: 768 }, exec: true });
});

test("Ohne oder mit falschem Token: 401, mit leerem Fake-Token genügt irgendein Bearer-Token", async () => {
  const strict = await start({ token: "geheim" });
  for (const token of [null, "falsch"]) {
    const res = await strict.call("/screenshot", { token });
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: "Nicht angemeldet" });
  }
  assert.equal((await strict.call("/screenshot", { token: "geheim" })).status, 200);
  const open = await start();
  assert.equal((await open.call("/screenshot", { token: "egal" })).status, 200);
  assert.equal((await open.call("/screenshot", { token: null })).status, 401);
});

test("Screenshot: gültiges PNG mit Größen-Headern und no-store", async () => {
  const { fake, call } = await start();
  const res = await call("/screenshot?format=jpeg&quality=70");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/png");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(
    ["x-screen-width", "x-screen-height", "x-image-width", "x-image-height"].map((h) => res.headers.get(h)),
    ["1280", "800", "1280", "800"],
  );
  const png = decodePng(Buffer.from(await res.arrayBuffer()));
  assert.equal(png.width, 1280);
  assert.equal(png.height, 800);
  assert.equal(fake.screenshots, 1);
});

test("Screenshot mit maxWidth: proportional verkleinert, auch in den Headern; größerer Wert ändert nichts", async () => {
  const { call } = await start();
  const res = await call("/screenshot?maxWidth=640");
  assert.deepEqual(
    ["x-screen-width", "x-screen-height", "x-image-width", "x-image-height"].map((h) => res.headers.get(h)),
    ["1280", "800", "640", "400"],
  );
  const png = decodePng(Buffer.from(await res.arrayBuffer()));
  assert.deepEqual([png.width, png.height], [640, 400]);

  const odd = await call("/screenshot?maxWidth=333");
  assert.equal(odd.headers.get("x-image-height"), String(Math.round((800 * 333) / 1280)));
  decodePng(Buffer.from(await odd.arrayBuffer()));

  const big = await call("/screenshot?maxWidth=3000");
  assert.deepEqual([big.headers.get("x-image-width"), big.headers.get("x-image-height")], ["1280", "800"]);
});

test("Screenshot: Quadrat an der Stelle des letzten Klicks, auch im skalierten Bild", async () => {
  const { call } = await start();
  const before = decodePng(Buffer.from(await (await call("/screenshot")).arrayBuffer()));
  const background = before.pixel(300, 200);
  assert.deepEqual(before.pixel(100, 100), background);

  assert.equal((await call("/action", { body: { type: "click", x: 100, y: 100 } })).status, 200);
  const full = decodePng(Buffer.from(await (await call("/screenshot")).arrayBuffer()));
  assert.notDeepEqual(full.pixel(100, 100), background);
  assert.deepEqual(full.pixel(300, 200), background);

  const half = decodePng(Buffer.from(await (await call("/screenshot?maxWidth=640")).arrayBuffer()));
  assert.notDeepEqual(half.pixel(50, 50), background);
  assert.deepEqual(half.pixel(300, 200), background);
});

test("Screenshot: ungültige Abfrage ergibt 400", async () => {
  const { fake, call } = await start();
  for (const q of ["format=gif", "quality=0", "quality=96", "quality=abc", "maxWidth=319", "maxWidth=3841", "maxWidth=x"]) {
    const res = await call(`/screenshot?${q}`);
    assert.equal(res.status, 400, q);
    assert.equal(typeof ((await res.json()) as { error: string }).error, "string");
  }
  assert.equal(fake.screenshots, 0);
});

test("Aktionen werden angenommen und in Reihenfolge protokolliert", async () => {
  const { fake, call } = await start();
  const actions = [
    { type: "click", x: 10, y: 20 },
    { type: "click", x: 0, y: 799, button: "right", count: 2 },
    { type: "move", x: 1279, y: 0 },
    { type: "drag", fromX: 1, fromY: 2, toX: 300, toY: 400 },
    { type: "type", text: "Hallo\nWelt" },
    { type: "key", keys: "ctrl+l Return alt+Left Page_Down" },
    { type: "scroll", x: 5, y: 6, direction: "down" },
    { type: "scroll", x: 5, y: 6, direction: "left", amount: 20 },
  ];
  for (const a of actions) {
    const res = await call("/action", { body: a });
    assert.equal(res.status, 200, JSON.stringify(a));
    assert.deepEqual(await res.json(), { ok: true });
  }
  assert.deepEqual(fake.actions, actions);
});

test("Ungültige Aktionen: 400 ohne Protokolleintrag", async () => {
  const { fake, call } = await start();
  const bad: unknown[] = [
    { type: "click", x: 1280, y: 0 },
    { type: "click", x: 0, y: 800 },
    { type: "click", x: -1, y: 0 },
    { type: "click", x: 1.5, y: 0 },
    { type: "click", x: "1", y: 0 },
    { type: "click", x: 1 },
    { type: "click", x: 1, y: 1, button: "side" },
    { type: "click", x: 1, y: 1, count: 4 },
    { type: "move", x: 0, y: 9999 },
    { type: "drag", fromX: 0, fromY: 0, toX: 1280, toY: 0 },
    { type: "type", text: "" },
    { type: "type", text: "a".repeat(5001) },
    { type: "type", text: 5 },
    { type: "key", keys: "" },
    { type: "key", keys: "ctrl+" },
    { type: "key", keys: "ctrl+l; rm -rf" },
    { type: "key", keys: "a b c d e f g h i j k" },
    { type: "key", keys: "a+b+c+d+e+f" },
    { type: "scroll", x: 1, y: 1, direction: "diagonal" },
    { type: "scroll", x: 1, y: 1, direction: "up", amount: 0 },
    { type: "scroll", x: 1, y: 1, direction: "up", amount: 21 },
    { type: "teleport" },
    {},
    [],
    "text",
  ];
  for (const a of bad) {
    const res = await call("/action", { body: a });
    assert.equal(res.status, 400, JSON.stringify(a));
    assert.equal(typeof ((await res.json()) as { error: string }).error, "string");
  }
  assert.equal((await call("/action", { body: "{kaputt" })).status, 400);
  assert.equal((await call("/action", { body: { type: "type", text: "x".repeat(70_000) } })).status, 400);
  assert.deepEqual(fake.actions, []);
});

test("Aktionen respektieren die eingestellte Bildschirmgröße", async () => {
  const { call } = await start({ width: 800, height: 600 });
  assert.equal((await call("/action", { body: { type: "click", x: 799, y: 599 } })).status, 200);
  assert.equal((await call("/action", { body: { type: "click", x: 800, y: 0 } })).status, 400);
});

test("/exec ohne Erlaubnis: 403, nichts wird protokolliert", async () => {
  const { fake, call } = await start();
  const res = await call("/exec", { body: { command: "ls" } });
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: "Shell-Befehle sind für diesen Computer nicht erlaubt" });
  assert.deepEqual(fake.actions, []);
});

test("/exec mit Erlaubnis: führt nichts aus, antwortet mit „fake: <Befehl>“ und protokolliert", async () => {
  const { fake, call } = await start({ allowExec: true });
  const res = await call("/exec", { body: { command: "rm -rf /", timeoutMs: 5000 } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { exitCode: 0, stdout: "fake: rm -rf /", stderr: "", timedOut: false, truncated: false });
  assert.deepEqual(fake.actions, [{ type: "exec", command: "rm -rf /" }]);
});

test("/exec: ungültige Eingaben ergeben 400", async () => {
  const { fake, call } = await start({ allowExec: true });
  for (const body of [{}, { command: "" }, { command: "x".repeat(4001) }, { command: 5 }, { command: "ls", timeoutMs: 999 }, { command: "ls", timeoutMs: 120_001 }, { command: "ls", timeoutMs: 1.5 }]) {
    assert.equal((await call("/exec", { body })).status, 400, JSON.stringify(body));
  }
  assert.deepEqual(fake.actions, []);
});

test("/vnc: 501 ohne Live-Ansicht, 401 ohne Anmeldung", async () => {
  const { call } = await start({ token: "geheim" });
  const res = await call("/vnc", { token: "geheim" });
  assert.equal(res.status, 501);
  assert.deepEqual(await res.json(), { error: "Der Fake-Computer hat keine Live-Ansicht" });
  assert.equal((await call("/vnc", { token: null })).status, 401);
});

test("/vnc als WebSocket-Upgrade: 501-Antwort statt abgebrochener Verbindung", async () => {
  const { port } = await start();
  const answer = await new Promise<string>((resolve, reject) => {
    const socket = createConnection(port, "127.0.0.1", () =>
      socket.write("GET /vnc HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nAuthorization: Bearer t\r\n\r\n"),
    );
    let data = "";
    socket.on("data", (c) => (data += c));
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
  });
  assert.match(answer, /^HTTP\/1\.1 501 /);
  assert.match(answer, /Der Fake-Computer hat keine Live-Ansicht/);
});

test("Unbekannter Pfad und falsche Methode: 404", async () => {
  const { call } = await start();
  const res = await call("/gibt-es-nicht");
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: "Nicht gefunden" });
  assert.equal((await call("/action")).status, 404);
});

test("Der Server öffnet beim Import keinen Port", () => {
  const fake = createFakeComputer();
  assert.equal(fake.server.listening, false);
  assert.deepEqual(fake.actions, []);
  assert.equal(fake.screenshots, 0);
});
