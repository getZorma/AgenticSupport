import { test } from "node:test";
import assert from "node:assert/strict";
import { ComputerControlError, createComputerControlClient } from "../src/computer-control.ts";

type Seen = { url: string; method: string; headers: Record<string, string>; body: string | undefined; hasSignal: boolean };

/** fetch-Attrappe: merkt sich die Anfragen und liefert die vorgegebene Antwort. */
function fakeFetch(respond: (seen: Seen) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const s: Seen = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])),
      body: typeof init?.body === "string" ? init.body : undefined,
      hasSignal: init?.signal instanceof AbortSignal,
    };
    seen.push(s);
    return respond(s);
  }) as typeof fetch;
  return { fn, seen };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("health: Bearer-Token, Adresse ohne doppelten Schrägstrich, Zustand aus der Antwort", async () => {
  const f = fakeFetch(() => json({ status: "ok", ready: true, screen: { width: 1280, height: 800 }, exec: false }));
  const client = createComputerControlClient({ url: "http://zorma-computer-x:8700/", token: "geheim", fetch: f.fn });
  assert.deepEqual(await client.health(), { ready: true, screen: { width: 1280, height: 800 }, exec: false });
  assert.equal(f.seen[0]!.url, "http://zorma-computer-x:8700/health");
  assert.equal(f.seen[0]!.method, "GET");
  assert.equal(f.seen[0]!.headers.authorization, "Bearer geheim");
  assert.ok(f.seen[0]!.hasSignal, "mit Zeitlimit");
});

test("health: fehlende Bildschirmgröße ist ein Fehler, ready fehlt → false", async () => {
  const bad = createComputerControlClient({ url: "http://c:8700", token: "t", fetch: fakeFetch(() => json({ status: "ok", ready: true })).fn });
  await assert.rejects(bad.health(), ComputerControlError);
  const notReady = createComputerControlClient({ url: "http://c:8700", token: "t", fetch: fakeFetch(() => json({ screen: { width: 800, height: 600 } })).fn });
  assert.equal((await notReady.health()).ready, false);
});

test("screenshot: Query, Bildtyp laut Content-Type, Größen aus den Antwort-Headern", async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const f = fakeFetch(
    () =>
      new Response(png, {
        status: 200,
        headers: { "content-type": "image/png", "x-screen-width": "1920", "x-screen-height": "1080", "x-image-width": "1280", "x-image-height": "720" },
      }),
  );
  const client = createComputerControlClient({ url: "http://c:8700", token: "t", fetch: f.fn });
  const shot = await client.screenshot({ format: "jpeg", maxWidth: 1280, quality: 70 });
  const url = new URL(f.seen[0]!.url);
  assert.equal(url.pathname, "/screenshot");
  assert.deepEqual(Object.fromEntries(url.searchParams), { format: "jpeg", maxWidth: "1280", quality: "70" });
  assert.equal(f.seen[0]!.headers.authorization, "Bearer t");
  assert.equal(shot.mimeType, "image/png", "der Content-Type zählt, nicht die Anfrage");
  assert.deepEqual(shot.screen, { width: 1920, height: 1080 });
  assert.deepEqual(shot.image, { width: 1280, height: 720 });
  assert.deepEqual(shot.data, png);
});

test("screenshot: ohne Bildgröße gilt die Bildschirmgröße; kein Bild oder keine Größe ist ein Fehler", async () => {
  const jpeg = (headers: Record<string, string>) => fakeFetch(() => new Response(Buffer.from([0xff, 0xd8, 0xff]), { headers })).fn;
  const plain = createComputerControlClient({ url: "http://c:8700", token: "t", fetch: jpeg({ "content-type": "image/jpeg", "x-screen-width": "1024", "x-screen-height": "768" }) });
  const shot = await plain.screenshot();
  assert.equal(shot.mimeType, "image/jpeg");
  assert.deepEqual(shot.image, { width: 1024, height: 768 });

  const html = createComputerControlClient({ url: "http://c:8700", token: "t", fetch: jpeg({ "content-type": "text/html", "x-screen-width": "1024", "x-screen-height": "768" }) });
  await assert.rejects(html.screenshot(), /kein Bild/);
  const noSize = createComputerControlClient({ url: "http://c:8700", token: "t", fetch: jpeg({ "content-type": "image/jpeg" }) });
  await assert.rejects(noSize.screenshot(), /Bildschirmgröße/);
});

test("action: POST mit JSON; 400 liefert den Text der Steuer-API samt Status", async () => {
  const f = fakeFetch((s) => (JSON.parse(s.body!).x > 100 ? json({ error: "x liegt außerhalb des Bildschirms" }, 400) : json({ ok: true })));
  const client = createComputerControlClient({ url: "http://c:8700", token: "t", fetch: f.fn });
  await client.action({ type: "click", x: 10, y: 20, button: "right", count: 2 });
  assert.equal(f.seen[0]!.url, "http://c:8700/action");
  assert.equal(f.seen[0]!.method, "POST");
  assert.equal(f.seen[0]!.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(f.seen[0]!.body!), { type: "click", x: 10, y: 20, button: "right", count: 2 });

  const err = await client.action({ type: "move", x: 500, y: 1 }).catch((e: unknown) => e);
  assert.ok(err instanceof ComputerControlError);
  assert.equal(err.status, 400);
  assert.equal(err.message, "x liegt außerhalb des Bildschirms");
});

test("exec: Befehl und Zeitlimit im Body, Ergebnis abgebildet; 403 mit Status", async () => {
  const f = fakeFetch((s) =>
    JSON.parse(s.body!).command === "verboten"
      ? json({ error: "Shell-Befehle sind für diesen Computer nicht erlaubt" }, 403)
      : json({ exitCode: 0, stdout: "hallo\n", stderr: "", timedOut: false, truncated: false }),
  );
  const client = createComputerControlClient({ url: "http://c:8700", token: "t", fetch: f.fn });
  assert.deepEqual(await client.exec("echo hallo", 10_000), { exitCode: 0, stdout: "hallo\n", stderr: "", timedOut: false, truncated: false });
  assert.equal(f.seen[0]!.url, "http://c:8700/exec");
  assert.deepEqual(JSON.parse(f.seen[0]!.body!), { command: "echo hallo", timeoutMs: 10_000 });
  await client.exec("ls");
  assert.deepEqual(JSON.parse(f.seen[1]!.body!), { command: "ls" }, "ohne Angabe gilt der Standard der Steuer-API");

  const err = await client.exec("verboten").catch((e: unknown) => e);
  assert.ok(err instanceof ComputerControlError);
  assert.equal(err.status, 403);
});

test("Fehler: nicht erreichbar und Zeitlimit ergeben status null; HTTP-Fehler ohne JSON einen allgemeinen Text", async () => {
  const down = createComputerControlClient({ url: "http://c:8700", token: "t", fetch: fakeFetch(() => Promise.reject(new TypeError("fetch failed"))).fn });
  const e1 = await down.health().catch((e: unknown) => e);
  assert.ok(e1 instanceof ComputerControlError);
  assert.equal(e1.status, null);
  assert.match(e1.message, /nicht erreichbar.*fetch failed/);

  const slow = createComputerControlClient({ url: "http://c:8700", token: "t", fetch: fakeFetch(() => Promise.reject(new DOMException("timeout", "TimeoutError"))).fn });
  const e2 = await slow.health().catch((e: unknown) => e);
  assert.ok(e2 instanceof ComputerControlError);
  assert.equal(e2.status, null);
  assert.match(e2.message, /nicht innerhalb von 3 s/);

  const broken = createComputerControlClient({ url: "http://c:8700", token: "t", fetch: fakeFetch(() => new Response("kaputt", { status: 502 })).fn });
  const e3 = await broken.action({ type: "key", keys: "Return" }).catch((e: unknown) => e);
  assert.ok(e3 instanceof ComputerControlError);
  assert.equal(e3.status, 502);
  assert.match(e3.message, /HTTP 502/);
});
