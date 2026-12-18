/**
 * Einstellungen › Internet (docs/internet-zugriff.md §4) gegen den echten Fake-Web-Server aus tools/fake-web.ts:
 * `createApp` mit einem SettingsStore im Arbeitsspeicher (wie settings-web.test.ts), Anbieter SearXNG → fake-web.
 * Geprüft: PUT /settings/web, GET /settings (Schlüssel maskiert), POST /settings/web/test, POST /settings/web/fetch-test.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { keepSecret, maskSecret, webSettingsSchema, type Llm, type WebSettings } from "@zorma/core";
import { createApp } from "../src/app.ts";
import { createFakeWeb, type FakeWeb } from "../../../tools/fake-web.ts";

const ADMIN = "admin-token-fake-web";
const admin = { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" };
const llm: Llm = { embed: async () => [], listModels: async () => [], chat: async () => Promise.reject(new Error("nicht benutzt")) };

let web: WebSettings = webSettingsSchema.parse({});
const saves: unknown[] = [];
const store = {
  get: () => ({
    web,
    llm: {}, knowledge: {}, chat: { defaultAgent: "x", timezone: "Europe/Berlin", historyMessages: 10, humanTyping: false }, mail: {}, assist: {}, speech: {},
    index: null,
  }),
  masked: (section: string) => (section === "web" ? { ...web, apiKey: maskSecret(web.apiKey) } : {}),
  save: async (section: string, input: unknown) => {
    assert.equal(section, "web");
    saves.push(input);
    const parsed = webSettingsSchema.parse(input);
    web = { ...parsed, apiKey: keepSecret(parsed.apiKey, web.apiKey) };
  },
} as never;

let fake: FakeWeb;
let base: string;
let app: ReturnType<typeof createApp>;

before(async () => {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  base = `http://127.0.0.1:${port}`;
  fake = createFakeWeb({ publicUrl: base, slowMs: 3_000, largeBytes: 200 * 1024 });
  await new Promise<void>((resolve) => fake.server.listen(port, "127.0.0.1", resolve));
  app = createApp({
    sql: (() => { throw new Error("keine Datenbank in diesem Test"); }) as never,
    llm, settings: store,
    env: { INTERNAL_API_TOKEN: "internal", ADMIN_API_TOKEN: ADMIN } as never,
    enqueue: async () => {},
    setupCode: { get: () => null, clear: () => {} },
  });
});

after(async () => {
  fake.server.closeAllConnections();
  await new Promise<void>((resolve) => fake.server.close(() => resolve()));
});

const call = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(`/api/v1${path}`, { method, headers: admin, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
};

test("fake-web: Testsuche mit ungespeicherten Formularwerten (SearXNG → fake-web), dann speichern, GET maskiert", async () => {
  // Noch nichts gespeichert: ohne Formularwerte → verständliche Meldung, kein Aufruf
  const none = await call("POST", "/settings/web/test", {});
  assert.deepEqual(none.json, { ok: false, error: "Es ist kein Suchanbieter gewählt" });

  const searches = fake.searches.length;
  const tested = await call("POST", "/settings/web/test", { settings: { provider: "searxng", baseUrl: base, apiKey: "proxy-geheim", maxResults: 3, language: "de" }, query: "Wärmepumpe" });
  assert.equal(tested.status, 200, JSON.stringify(tested.json));
  assert.equal(tested.json.ok, true, JSON.stringify(tested.json));
  assert.deepEqual(fake.searches.slice(searches), ["Wärmepumpe"]);
  assert.equal(tested.json.results.length, 3);
  assert.deepEqual(tested.json.results[0], { title: "Wärmepumpen im Vergleich – Fake-Web", url: `${base}/seiten/artikel`, snippet: "Testartikel mit Tabelle, Links und Umlauten – passend zu „Wärmepumpe“.", published: "2025-03-12" });
  assert.equal(saves.length, 0, "die Testsuche speichert nichts");
  assert.equal(web.provider, "");

  const saved = await call("PUT", "/settings/web", { provider: "searxng", baseUrl: base, apiKey: "proxy-geheim", maxResults: 4, allowPrivateNetworks: true, allowedPorts: [] });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.equal(saved.json.settings.webSearchConfigured, true);
  assert.equal(web.apiKey, "proxy-geheim");

  const view = await call("GET", "/settings");
  assert.equal(view.status, 200);
  assert.equal(view.json.web.provider, "searxng");
  assert.equal(view.json.web.baseUrl, base);
  assert.equal(view.json.web.maxResults, 4);
  assert.equal(view.json.webSearchConfigured, true);
  assert.notEqual(view.json.web.apiKey, "proxy-geheim");
  assert.ok(view.json.web.apiKey.length > 0, "maskiert, aber erkennbar gesetzt");
  assert.ok(!JSON.stringify(view.json).includes("proxy-geheim"), "Schlüssel nirgends im Klartext");

  // Gespeicherte Einstellungen, maskierter Schlüssel im Formular = gespeicherter Schlüssel; Treffer = maxResults
  const stored = await call("POST", "/settings/web/test", { settings: { apiKey: view.json.web.apiKey }, query: "Heizung" });
  assert.equal(stored.json.ok, true, JSON.stringify(stored.json));
  assert.equal(stored.json.results.length, 4);
});

test("fake-web: Testsuche – Anbieterfehler, keine Treffer, falsche Adresse, Domainfilter", async () => {
  const err = await call("POST", "/settings/web/test", { query: "fehler" });
  assert.equal(err.json.ok, false);
  assert.equal(typeof err.json.error, "string");
  assert.match(err.json.error, /SearXNG/);

  const empty = await call("POST", "/settings/web/test", { query: "leer" });
  assert.deepEqual(empty.json, { ok: true, results: [] });

  // Pfad statt Instanz: fake-web antwortet 404 auf /x/search → Fehlermeldung, kein Absturz
  const wrong = await call("POST", "/settings/web/test", { settings: { baseUrl: `${base}/x` }, query: "test" });
  assert.equal(wrong.json.ok, false);

  // Positivliste filtert die Treffer (Testsuche nutzt die Formularwerte)
  const filtered = await call("POST", "/settings/web/test", { settings: { allowedDomains: ["example.net"] }, query: "Solar" });
  assert.equal(filtered.json.ok, true, JSON.stringify(filtered.json));
  assert.ok(filtered.json.results.length >= 1);
  for (const r of filtered.json.results) assert.match(r.url, /^https:\/\/example\.net\//);

  // Ungültige Formularwerte → 400
  assert.equal((await call("POST", "/settings/web/test", { settings: { baseUrl: "fake-web:11800" } })).status, 400);
});

test("fake-web: Testabruf – Artikel, Weiterleitung, latin1, 404, Bild, Schleife, langsam", async () => {
  const article = await call("POST", "/settings/web/fetch-test", { url: `${base}/seiten/weiterleitung` });
  assert.equal(article.status, 200);
  assert.equal(article.json.ok, true, JSON.stringify(article.json));
  assert.equal(article.json.status, 200);
  assert.equal(article.json.title, "Wärmepumpen im Vergleich – Fake-Web");
  assert.equal(article.json.finalUrl, `${base}/seiten/artikel`);
  assert.ok(article.json.excerpt.length <= 500);
  assert.match(article.json.excerpt, /Wärmepumpe/);
  assert.ok(article.json.chars > article.json.excerpt.length);

  const latin1 = await call("POST", "/settings/web/fetch-test", { url: `${base}/seiten/latin1` });
  assert.equal(latin1.json.title, "Prüfung der Zeichensätze");
  assert.match(latin1.json.excerpt, /Äpfel, Öl, Übermut, ß/);

  const missing = await call("POST", "/settings/web/fetch-test", { url: `${base}/seiten/404` });
  assert.deepEqual(missing.json, { ok: false, status: 404, finalUrl: `${base}/seiten/404`, error: "Die Seite antwortet mit HTTP 404" });

  const image = await call("POST", "/settings/web/fetch-test", { url: `${base}/seiten/bild` });
  assert.equal(image.json.ok, false);
  assert.match(image.json.error, /image\/png|nicht unterstützt|Dateityp/i);

  const loop = await call("POST", "/settings/web/fetch-test", { url: `${base}/seiten/schleife` });
  assert.equal(loop.json.ok, false);
  assert.match(loop.json.error, /Zu viele Weiterleitungen/);

  await call("PUT", "/settings/web", { ...web, apiKey: maskSecret(web.apiKey), fetchTimeoutSeconds: 1 });
  const slow = await call("POST", "/settings/web/fetch-test", { url: `${base}/seiten/langsam` });
  assert.equal(slow.json.ok, false);
  assert.match(slow.json.error, /Zeitlimit von 1 s überschritten/);
});

test("fake-web: Testabruf – private Netze aus → blockiert; Abruf global aus → Meldung; ungültige Eingabe → 400", async () => {
  await call("PUT", "/settings/web", { ...web, apiKey: maskSecret(web.apiKey), allowPrivateNetworks: false });
  const pages = fake.pages.length;
  const blocked = await call("POST", "/settings/web/fetch-test", { url: `${base}/seiten/artikel` });
  assert.deepEqual(blocked.json, { ok: false, error: "Die Adresse 127.0.0.1 ist intern und darf nicht abgerufen werden." });
  assert.equal(fake.pages.length, pages, "fake-web wurde nicht erreicht");

  // Die Testsuche (SearXNG intern) funktioniert trotzdem
  assert.equal((await call("POST", "/settings/web/test", { query: "x" })).json.ok, true);

  await call("PUT", "/settings/web", { ...web, apiKey: maskSecret(web.apiKey), fetchEnabled: false });
  assert.deepEqual((await call("POST", "/settings/web/fetch-test", { url: `${base}/seiten/artikel` })).json, { ok: false, error: "Der Abruf von Webseiten ist abgeschaltet" });
  assert.equal((await call("POST", "/settings/web/fetch-test", {})).status, 400);
  assert.equal((await call("POST", "/settings/web/fetch-test", { url: "" })).status, 400);
});
