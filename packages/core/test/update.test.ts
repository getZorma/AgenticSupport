import { test } from "node:test";
import assert from "node:assert/strict";
import { compareVersions, createUpdateChecker, createUpdaterClient, parseVersion, releaseApiUrl, UpdaterError } from "../src/update.ts";

const RELEASE_URL = "https://github.com/getZorma/AgenticSupport/releases/latest/download";

test("Versionen: parsen und vergleichen", () => {
  assert.deepEqual(parseVersion("v1.2.3"), [1, 2, 3]);
  assert.deepEqual(parseVersion("1.2.3-rc.1"), [1, 2, 3]);
  assert.equal(parseVersion("dev"), null);
  assert.ok(compareVersions("0.9.0", "0.10.0")! < 0);
  assert.ok(compareVersions("1.0.0", "0.10.0")! > 0);
  assert.equal(compareVersions("1.2.3", "v1.2.3"), 0);
  assert.equal(compareVersions("dev", "1.0.0"), null);
});

test("releaseApiUrl: nur GitHub-Release-Adressen", () => {
  assert.equal(releaseApiUrl(RELEASE_URL), "https://api.github.com/repos/getZorma/AgenticSupport/releases/latest");
  assert.equal(releaseApiUrl("https://github.com/o/r/releases/latest"), "https://api.github.com/repos/o/r/releases/latest");
  assert.equal(releaseApiUrl("https://evil.example/o/r/releases/latest/download"), null);
  assert.equal(releaseApiUrl("https://github.com.evil.example/o/r/releases/latest/download"), null);
});

const release = (tag: string) => ({ ok: true, status: 200, json: async () => ({ tag_name: tag, body: "Neu: Updater", html_url: `https://github.com/getZorma/AgenticSupport/releases/tag/${tag}`, published_at: "2026-12-10T08:00:00Z" }) });

test("Update-Prüfung: neuere Version wird erkannt und zwischengespeichert", async () => {
  let calls = 0;
  let time = 1_000;
  const checker = createUpdateChecker({ current: "0.8.0", releaseUrl: RELEASE_URL, now: () => time, fetch: async () => (calls++, release("v0.9.0")) });
  const info = await checker.get();
  assert.equal(info.latest, "0.9.0");
  assert.equal(info.available, true);
  assert.equal(info.notes, "Neu: Updater");
  await checker.get();
  assert.equal(calls, 1, "innerhalb von 6 Stunden wird nicht neu gefragt");
  await checker.get(true);
  assert.equal(calls, 2, "force fragt erneut");
  time += 7 * 60 * 60 * 1000;
  await checker.get();
  assert.equal(calls, 3);
});

test("Update-Prüfung: gleiche Version und „dev“ bieten kein Update an", async () => {
  const same = createUpdateChecker({ current: "0.9.0", releaseUrl: RELEASE_URL, fetch: async () => release("v0.9.0") });
  assert.equal((await same.get()).available, false);
  const dev = createUpdateChecker({ current: "dev", releaseUrl: RELEASE_URL, fetch: async () => release("v0.9.0") });
  const info = await dev.get();
  assert.equal(info.latest, "0.9.0");
  assert.equal(info.available, false);
});

test("Update-Prüfung: Fehler behalten die letzte bekannte Version", async () => {
  let fail = false;
  const checker = createUpdateChecker({
    current: "0.8.0",
    releaseUrl: RELEASE_URL,
    fetch: async () => (fail ? { ok: false, status: 503, json: async () => ({}) } : release("v0.9.0")),
  });
  await checker.get();
  fail = true;
  const info = await checker.get(true);
  assert.equal(info.latest, "0.9.0");
  assert.match(info.error!, /503/);
});

test("Update-Prüfung: ohne Release-Adresse oder mit fremdem Link", async () => {
  const none = await createUpdateChecker({ current: "0.8.0", releaseUrl: undefined }).get();
  assert.equal(none.available, false);
  assert.match(none.error!, /keine Update-Adresse/);
  const fake = createUpdateChecker({
    current: "0.8.0",
    releaseUrl: RELEASE_URL,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ tag_name: "v0.9.0", html_url: "javascript:alert(1)" }) }),
  });
  assert.equal((await fake.get()).releaseUrl, null);
  const bad = createUpdateChecker({ current: "0.8.0", releaseUrl: RELEASE_URL, fetch: async () => release("nightly") });
  assert.match((await bad.get()).error!, /Release-Bezeichnung/);
});

test("Updater-Client: Token, Fehlermeldung des Dienstes, nicht erreichbar", async () => {
  const seen: { url: string; method?: string; auth?: string }[] = [];
  const client = createUpdaterClient({
    url: "http://updater:8090",
    token: "geheim",
    fetch: (async (url: URL, init: RequestInit) => {
      seen.push({ url: String(url), method: init.method, auth: (init.headers as Record<string, string>).authorization });
      return String(url).endsWith("/apply") ? Response.json({ error: "Ein Update läuft bereits." }, { status: 409 }) : Response.json({ state: "idle", startedAt: null, finishedAt: null, log: "" });
    }) as typeof fetch,
  });
  assert.equal((await client.status()).state, "idle");
  await assert.rejects(client.apply(), (err: unknown) => err instanceof UpdaterError && err.status === 409 && /läuft bereits/.test(err.message));
  assert.deepEqual(seen, [
    { url: "http://updater:8090/status", method: "GET", auth: "Bearer geheim" },
    { url: "http://updater:8090/apply", method: "POST", auth: "Bearer geheim" },
  ]);
  const down = createUpdaterClient({ url: "http://updater:8090", token: "x", fetch: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch });
  await assert.rejects(down.status(), /nicht erreichbar/);
});
