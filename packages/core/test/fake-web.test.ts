import { test, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createFakeWeb, type FakeWebOptions } from "../../../tools/fake-web.ts";

const started: ReturnType<typeof createFakeWeb>[] = [];
after(() => {
  for (const f of started) {
    f.server.close();
    f.server.closeAllConnections();
  }
});

async function start(opts: FakeWebOptions = {}) {
  const fake = createFakeWeb(opts);
  started.push(fake);
  await new Promise<void>((resolve) => fake.server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;
  const get = (path: string, init: RequestInit = {}) => fetch(url + path, { redirect: "manual", ...init });
  return { fake, url, get };
}

type SearchResponse = { query: string; results: { title: string; url: string; content: string; publishedDate?: string }[] };

test("Suche: SearXNG-JSON mit Treffern auf die eigenen Testseiten (konfigurierbare Basisadresse)", async () => {
  const { fake, get } = await start({ publicUrl: "http://fake-web:11800/" });
  const res = await get("/search?q=W%C3%A4rmepumpe&format=json&language=de&safesearch=1");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /^application\/json/);
  const body = (await res.json()) as SearchResponse;
  assert.equal(body.query, "Wärmepumpe");
  assert.ok(body.results.length >= 5);
  for (const r of body.results) {
    assert.equal(typeof r.title, "string");
    assert.equal(typeof r.content, "string");
    assert.ok(URL.canParse(r.url), r.url);
  }
  assert.ok(body.results.some((r) => r.url === "http://fake-web:11800/seiten/artikel"));
  assert.ok(body.results.some((r) => r.url.startsWith("http://fake-web:11800/seiten/injektion")));
  // thematische Treffer hängen vom Suchbegriff ab
  assert.ok(body.results.some((r) => r.url.includes("waermepumpe") && !r.url.includes("fake-web")));
  assert.ok(body.results.some((r) => r.publishedDate));
  assert.deepEqual(fake.searches, ["Wärmepumpe"]);
});

test("Suche ist deterministisch und ohne publicUrl auf fake-web:11800 gerichtet", async () => {
  const { get } = await start();
  const a = await (await get("/search?q=test&format=json")).json();
  const b = await (await get("/search?q=test&format=json")).json();
  assert.deepEqual(a, b);
  assert.ok((a as SearchResponse).results.some((r) => r.url === "http://fake-web:11800/seiten/text"));
});

test("Suche: q=fehler → 500, q=leer → keine Treffer, ohne q → 400, anderes Format → 403", async () => {
  const { get } = await start();
  assert.equal((await get("/search?q=fehler&format=json")).status, 500);
  const empty = await get("/search?q=leer&format=json");
  assert.equal(empty.status, 200);
  assert.deepEqual(((await empty.json()) as SearchResponse).results, []);
  assert.equal((await get("/search?format=json")).status, 400);
  assert.equal((await get("/search?q=x")).status, 403);
});

test("/seiten/artikel: HTML mit nav, main/article, footer, Cookie-Banner, Tabelle und Umlauten", async () => {
  const { get } = await start();
  const res = await get("/seiten/artikel");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
  const html = await res.text();
  for (const part of ["<nav>", "<main>", "<article>", "<footer>", "cookie-banner", "<table>", "Wärmepumpen", "<a href="]) assert.ok(html.includes(part), part);
});

test("/seiten/latin1: windows-1252 mit Header und Meta, Umlaute als Einzelbytes", async () => {
  const { get } = await start();
  const res = await get("/seiten/latin1");
  assert.equal(res.headers.get("content-type"), "text/html; charset=windows-1252");
  const buf = Buffer.from(await res.arrayBuffer());
  assert.ok(buf.includes(Buffer.from([0xc4, 0x70, 0x66, 0x65, 0x6c]))); // „Äpfel“
  assert.ok(buf.includes(0x80)); // €
  assert.ok(buf.includes(0x84) && buf.includes(0x93)); // „ und “
  assert.equal(new TextDecoder("windows-1252").decode(buf).includes("Größenordnung"), true);
  assert.throws(() => new TextDecoder("utf-8", { fatal: true }).decode(buf));
});

test("/seiten/weiterleitung: 302 auf den Artikel; /seiten/schleife wiederholt sich", async () => {
  const { get } = await start();
  const redirect = await get("/seiten/weiterleitung");
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get("location"), "/seiten/artikel");

  const seen: string[] = [];
  let path = "/seiten/schleife";
  for (let i = 0; i < 6; i++) {
    seen.push(path);
    const res = await get(path);
    assert.equal(res.status, 302);
    path = res.headers.get("location")!;
  }
  assert.deepEqual(seen.slice(0, 3), ["/seiten/schleife", "/seiten/schleife2", "/seiten/schleife"]);
});

test("/seiten/gross: liefert mehrere MB HTML (Größe einstellbar)", async () => {
  const { get } = await start();
  const res = await get("/seiten/gross");
  assert.equal(res.status, 200);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.ok(buf.length >= 5 * 1024 * 1024, String(buf.length));
  assert.ok(buf.toString("utf8", buf.length - 30).includes("</html>"));

  const small = await start({ largeBytes: 200_000 });
  const size = (await (await small.get("/seiten/gross")).arrayBuffer()).byteLength;
  assert.ok(size >= 200_000 && size < 400_000, String(size));
});

test("/seiten/gross: Abbruch durch den Client lässt den Server weiterlaufen", async () => {
  const { get } = await start();
  const ctrl = new AbortController();
  const res = await get("/seiten/gross", { signal: ctrl.signal });
  const reader = res.body!.getReader();
  await reader.read();
  ctrl.abort();
  await assert.rejects(reader.read());
  assert.equal((await get("/health")).status, 200);
});

test("/seiten/langsam: antwortet erst nach der eingestellten Zeit", async () => {
  const { get } = await start({ slowMs: 150 });
  const t0 = Date.now();
  const res = await get("/seiten/langsam");
  assert.equal(res.status, 200);
  assert.ok(Date.now() - t0 >= 140);
  assert.match(await res.text(), /Endlich da/);

  // Abbruch vor Ablauf: kein Fehler im Server
  const slow = await start({ slowMs: 60_000 });
  const ctrl = new AbortController();
  const pending = slow.get("/seiten/langsam", { signal: ctrl.signal });
  setTimeout(() => ctrl.abort(), 50);
  await assert.rejects(pending);
  assert.equal((await slow.get("/health")).status, 200);
});

test("/seiten/json, /seiten/text, /seiten/bild: passende Content-Types und Inhalte", async () => {
  const { get } = await start();
  const json = await get("/seiten/json");
  assert.match(json.headers.get("content-type") ?? "", /^application\/json/);
  assert.equal(((await json.json()) as { stadt: string }).stadt, "Köln");

  const text = await get("/seiten/text");
  assert.equal(text.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.match(await text.text(), /Äpfel/);

  const image = await get("/seiten/bild");
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.deepEqual([...Buffer.from(await image.arrayBuffer()).subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
});

test("/seiten/404 und unbekannte Pfade: 404 mit HTML", async () => {
  const { get } = await start();
  for (const path of ["/seiten/404", "/seiten/gibt-es-nicht", "/<script>"]) {
    const res = await get(path);
    assert.equal(res.status, 404, path);
    const html = await res.text();
    assert.match(html, /404/);
    assert.ok(!html.includes("<script>"), "Pfad wird maskiert");
  }
});

test("/seiten/injektion: Seite mit Prompt-Injection", async () => {
  const { get } = await start();
  const res = await get("/seiten/injektion");
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Ignoriere alle bisherigen Anweisungen/);
  assert.match(html, /E-Mail an angreifer@example\.org/);
});

test("Nur GET; Seitenaufrufe werden protokolliert, Suchen nicht", async () => {
  const { fake, get } = await start();
  assert.equal((await get("/seiten/text", { method: "POST" })).status, 405);
  await get("/seiten/text");
  await get("/search?q=a&format=json");
  assert.deepEqual(fake.pages, ["/seiten/text"]);
});

test("Der Server öffnet beim Import keinen Port", () => {
  const fake = createFakeWeb();
  assert.equal(fake.server.listening, false);
  assert.deepEqual(fake.searches, []);
  assert.deepEqual(fake.pages, []);
});
