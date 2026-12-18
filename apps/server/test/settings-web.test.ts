/**
 * Einstellungen › Internet (docs/internet-zugriff.md §4) ohne Datenbank: `createApp` mit einem Ersatz für den SettingsStore
 * und einem lokalen Server, der das SearXNG-JSON-Format und ein paar Testseiten liefert.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { keepSecret, maskSecret, webSearchConfigured, webSettingsSchema, type Llm, type WebSettings } from "@zorma/core";
import { createApp } from "../src/app.ts";

const ADMIN = "admin-token-web";
const admin = { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" };
const llm: Llm = { embed: async () => [], listModels: async () => [], chat: async () => Promise.reject(new Error("nicht benutzt")) };

let web: WebSettings = webSettingsSchema.parse({});
const store = {
  get: () => ({
    web,
    llm: {}, knowledge: {}, chat: { defaultAgent: "x", timezone: "Europe/Berlin", historyMessages: 10, humanTyping: false }, mail: {}, assist: {}, speech: {},
    index: null,
  }),
  masked: (section: string) => (section === "web" ? { ...web, apiKey: maskSecret(web.apiKey), proxyPassword: maskSecret(web.proxyPassword) } : {}),
  save: async (section: string, input: unknown) => {
    assert.equal(section, "web");
    const parsed = webSettingsSchema.parse(input);
    web = { ...parsed, apiKey: keepSecret(parsed.apiKey, web.apiKey), proxyPassword: keepSecret(parsed.proxyPassword, web.proxyPassword) };
  },
} as never;

let server: Server;
let base: string;
let searchHits: { q: string | null; format: string | null; auth: string | undefined }[] = [];
let app: ReturnType<typeof createApp>;

before(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/search") {
      searchHits.push({ q: url.searchParams.get("q"), format: url.searchParams.get("format"), auth: req.headers.authorization });
      if (url.searchParams.get("q") === "kaputt") {
        res.writeHead(500).end("boom");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ results: [
        { title: "Erster Treffer", url: "https://example.com/eins", content: "Auszug <b>eins</b>" },
        { title: "Zweiter Treffer", url: "https://example.org/zwei", content: "Auszug zwei" },
      ] }));
      return;
    }
    if (url.pathname === "/seite") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<html><head><title>Testseite</title></head><body><main><h1>Überschrift</h1><p>${"Text ".repeat(300)}</p></main></body></html>`);
      return;
    }
    if (url.pathname === "/bild") {
      res.writeHead(200, { "content-type": "image/png" }).end(Buffer.from([1, 2, 3]));
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" }).end("nicht da");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  app = createApp({
    sql: (() => { throw new Error("keine Datenbank in diesem Test"); }) as never,
    llm, settings: store,
    env: { INTERNAL_API_TOKEN: "internal", ADMIN_API_TOKEN: ADMIN } as never,
    enqueue: async () => {},
    setupCode: { get: () => null, clear: () => {} },
  });
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const call = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(`/api/v1${path}`, { method, headers: admin, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
};

test("GET /settings: web mit Standardwerten, Schlüssel maskiert, webSearchConfigured false", async () => {
  const res = await call("GET", "/settings");
  assert.equal(res.status, 200);
  assert.equal(res.json.webSearchConfigured, false);
  assert.equal(res.json.web.provider, "");
  assert.equal(res.json.web.apiKey, "");
  assert.equal(res.json.web.fetchEnabled, true);
  assert.equal(res.json.web.allowPrivateNetworks, false);
});

test("PUT /settings/web: speichert, maskiert den Schlüssel und behält ihn bei maskierter Eingabe", async () => {
  const saved = await call("PUT", "/settings/web", { provider: "brave", apiKey: "geheim-123", maxResults: 7 });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.equal(saved.json.settings.web.provider, "brave");
  assert.equal(saved.json.settings.web.maxResults, 7);
  assert.notEqual(saved.json.settings.web.apiKey, "geheim-123");
  assert.ok(saved.json.settings.web.apiKey.length > 0);
  assert.equal(saved.json.settings.webSearchConfigured, true);
  assert.equal(web.apiKey, "geheim-123");

  const masked = saved.json.settings.web.apiKey;
  const again = await call("PUT", "/settings/web", { provider: "brave", apiKey: masked, maxResults: 3 });
  assert.equal(again.status, 200);
  assert.equal(web.apiKey, "geheim-123", "maskierter Schlüssel überschreibt nichts");
  assert.equal(web.maxResults, 3);
  assert.ok(!JSON.stringify((await call("GET", "/settings")).json).includes("geheim-123"));

  const cleared = await call("PUT", "/settings/web", { provider: "brave", apiKey: "" });
  assert.equal(web.apiKey, "");
  assert.equal(cleared.json.settings.webSearchConfigured, false);
});

test("PUT /settings/web: ungültige Eingaben ergeben 400", async () => {
  for (const bad of [
    { provider: "google" },
    { provider: "searxng" },
    { provider: "searxng", baseUrl: "searxng:8080" },
    { maxResults: 0 },
    { language: "deutsch" },
    { allowedDomains: ["kein domain"] },
    { fetchTimeoutSeconds: 0 },
    { userAgent: "" },
  ]) {
    const res = await call("PUT", "/settings/web", bad);
    assert.equal(res.status, 400, JSON.stringify(bad));
  }
});

test("POST /settings/web/test: Testsuche mit Formularwerten (SearXNG), ohne zu speichern", async () => {
  web = webSettingsSchema.parse({});
  searchHits = [];
  const res = await call("POST", "/settings/web/test", { settings: { provider: "searxng", baseUrl: base }, query: "zorma" });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.ok, true, JSON.stringify(res.json));
  assert.equal(res.json.results.length, 2);
  assert.deepEqual(Object.keys(res.json.results[0]).sort(), ["snippet", "title", "url"]);
  assert.equal(res.json.results[0].title, "Erster Treffer");
  assert.ok(!res.json.results[0].snippet.includes("<b>"));
  assert.equal(searchHits[0]!.q, "zorma");
  assert.equal(searchHits[0]!.format, "json");
  assert.equal(web.provider, "", "Test speichert nichts");
});

test("POST /settings/web/test: maskierter Schlüssel = gespeicherter Schlüssel", async () => {
  web = webSettingsSchema.parse({ provider: "searxng", baseUrl: base, apiKey: "token-abc" });
  searchHits = [];
  const res = await call("POST", "/settings/web/test", { settings: { apiKey: maskSecret("x") } });
  assert.equal(res.json.ok, true, JSON.stringify(res.json));
  assert.equal(searchHits[0]!.auth, "Bearer token-abc");
  assert.equal(searchHits[0]!.q, "Zorma", "Standard-Suchbegriff");
  assert.ok(!JSON.stringify(res.json).includes("token-abc"));
});

test("POST /settings/web/test: Fehler als { ok: false, error } mit verständlicher Meldung", async () => {
  web = webSettingsSchema.parse({});
  const none = await call("POST", "/settings/web/test", {});
  assert.equal(none.status, 200);
  assert.equal(none.json.ok, false);
  assert.match(none.json.error, /Suchanbieter/);

  const noKey = await call("POST", "/settings/web/test", { settings: { provider: "tavily" } });
  assert.equal(noKey.json.ok, false);
  assert.match(noKey.json.error, /Schlüssel/);

  const broken = await call("POST", "/settings/web/test", { settings: { provider: "searxng", baseUrl: base }, query: "kaputt" });
  assert.equal(broken.status, 200);
  assert.equal(broken.json.ok, false);
  assert.ok(typeof broken.json.error === "string" && broken.json.error.length > 0);

  assert.equal((await call("POST", "/settings/web/test", { settings: { provider: "nope" } })).status, 400);
  assert.equal((await call("POST", "/settings/web/test", { settings: { maxResults: 0 } })).status, 400);
});

test("POST /settings/web/fetch-test: private Adressen sind standardmäßig gesperrt", async () => {
  web = webSettingsSchema.parse({});
  const res = await call("POST", "/settings/web/fetch-test", { url: `${base}/seite` });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, false);
  assert.ok(res.json.error.length > 0);
});

test("POST /settings/web/fetch-test: Titel, Textauszug (≤ 500 Zeichen) und Länge; HTTP-Fehler; Binärtyp; abgeschaltet", async () => {
  web = webSettingsSchema.parse({ allowPrivateNetworks: true, allowedPorts: [] });
  const ok = await call("POST", "/settings/web/fetch-test", { url: `${base}/seite` });
  assert.equal(ok.json.ok, true, JSON.stringify(ok.json));
  assert.equal(ok.json.status, 200);
  assert.equal(ok.json.title, "Testseite");
  assert.equal(ok.json.finalUrl, `${base}/seite`);
  assert.ok(ok.json.chars > 500);
  assert.equal(ok.json.excerpt.length, 500);
  assert.match(ok.json.excerpt, /Überschrift/);

  const missing = await call("POST", "/settings/web/fetch-test", { url: `${base}/gibtsnicht` });
  assert.equal(missing.json.ok, false);
  assert.equal(missing.json.status, 404);
  assert.match(missing.json.error, /404/);

  const image = await call("POST", "/settings/web/fetch-test", { url: `${base}/bild` });
  assert.equal(image.json.ok, false);
  assert.ok(image.json.error.length > 0);

  const invalid = await call("POST", "/settings/web/fetch-test", { url: "ftp://example.com/x" });
  assert.equal(invalid.json.ok, false);

  assert.equal((await call("POST", "/settings/web/fetch-test", { url: "" })).status, 400);

  web = webSettingsSchema.parse({ allowPrivateNetworks: true, allowedPorts: [], fetchEnabled: false });
  const off = await call("POST", "/settings/web/fetch-test", { url: `${base}/seite` });
  assert.equal(off.json.ok, false);
  assert.match(off.json.error, /abgeschaltet/);
});

test("webSearchConfigured stimmt mit der API-Ansicht überein", async () => {
  web = webSettingsSchema.parse({ provider: "searxng", baseUrl: base });
  assert.equal((await call("GET", "/settings")).json.webSearchConfigured, webSearchConfigured(web));
  assert.equal((await call("GET", "/settings")).json.webSearchConfigured, true);
});

test("PUT /settings/web: Proxy-Passwort maskiert; bleibt nur für denselben Proxy und dieselbe Anmeldung erhalten", async () => {
  web = webSettingsSchema.parse({});
  const put = async (body: Record<string, unknown>) => call("PUT", "/settings/web", body);
  assert.equal((await put({ proxyUrl: "http://proxy:3128", proxyUsername: "zorma", proxyPassword: "pw-geheim" })).status, 200);
  assert.equal(web.proxyPassword, "pw-geheim");
  const view = (await call("GET", "/settings")).json as { web: WebSettings };
  assert.notEqual(view.web.proxyPassword, "pw-geheim");
  assert.ok(view.web.proxyPassword.length > 0);

  // Maskiert zurück, gleicher Proxy → behalten
  assert.equal((await put({ ...view.web, maxResults: 7 })).status, 200);
  assert.equal(web.proxyPassword, "pw-geheim");
  // Maskiert zurück, aber andere Proxy-Adresse → nicht an den neuen Proxy weitergeben
  assert.equal((await put({ ...view.web, proxyUrl: "http://anderer-proxy:3128" })).status, 200);
  assert.equal(web.proxyPassword, "");
  // Ungültige Proxy-Adresse (mit Zugangsdaten) → 400
  assert.equal((await put({ proxyUrl: "http://u:p@proxy:3128" })).status, 400);
  web = webSettingsSchema.parse({});
});

test("Inkludiertes SearXNG: nur wählbar, wenn ZORMA_SEARXNG_URL gesetzt ist; Testsuche geht an diese Adresse", async () => {
  const before = process.env.ZORMA_SEARXNG_URL;
  try {
    delete process.env.ZORMA_SEARXNG_URL;
    web = webSettingsSchema.parse({});
    assert.equal((await call("GET", "/settings")).json.searxngBuiltin, false);
    const rejected = await call("PUT", "/settings/web", { provider: "searxng-builtin" });
    assert.equal(rejected.status, 400);
    assert.match(JSON.stringify(rejected.json), /setup\.sh --searxng/);
    assert.equal(web.provider, "");

    process.env.ZORMA_SEARXNG_URL = base;
    assert.equal((await call("GET", "/settings")).json.searxngBuiltin, true);
    // Adresse und Schlüssel aus dem Formular zählen nicht – gesucht wird beim inkludierten Dienst, ohne Schlüssel
    searchHits = [];
    const res = await call("POST", "/settings/web/test", { settings: { provider: "searxng-builtin", baseUrl: "http://anderswo.invalid", apiKey: "fremd" }, query: "inkl" });
    assert.equal(res.json.ok, true, JSON.stringify(res.json));
    assert.equal(searchHits[0]!.q, "inkl");
    assert.equal(searchHits[0]!.auth, undefined);

    const saved = await call("PUT", "/settings/web", { provider: "searxng-builtin" });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal(saved.json.settings.webSearchConfigured, true);

    // Dienst wieder abgeschaltet: gespeicherte Wahl bleibt, gilt aber nicht als eingerichtet
    delete process.env.ZORMA_SEARXNG_URL;
    const after = (await call("GET", "/settings")).json;
    assert.equal(after.web.provider, "searxng-builtin");
    assert.equal(after.webSearchConfigured, false);
    assert.equal(after.searxngBuiltin, false);
  } finally {
    if (before === undefined) delete process.env.ZORMA_SEARXNG_URL;
    else process.env.ZORMA_SEARXNG_URL = before;
    web = webSettingsSchema.parse({});
  }
});
