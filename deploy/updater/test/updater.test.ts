import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createUpdater, createUpdaterServer, HELPER_SCRIPT, type Docker } from "../src/updater.ts";

const config = { dir: "/opt/zorma", image: "ghcr.io/x/zorma:1.0.0-updater", hasInstaller: () => true };

/** Docker-Attrappe: merkt sich die Aufrufe; `inspect` und `logs` antworten wie vorgegeben. */
function fakeDocker(state: object | null, log = "") {
  const calls: string[][] = [];
  const docker: Docker = async (args) => {
    calls.push(args);
    if (args[0] === "inspect") return state ? { code: 0, stdout: JSON.stringify(state), stderr: "" } : { code: 1, stdout: "", stderr: "No such object" };
    if (args[0] === "logs") return { code: 0, stdout: log, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  return { docker, calls };
}

const RUNNING = { Running: true, ExitCode: 0, StartedAt: "2026-12-11T10:00:00Z", FinishedAt: "0001-01-01T00:00:00Z" };
const DONE = { Running: false, ExitCode: 0, StartedAt: "2026-12-11T10:00:00Z", FinishedAt: "2026-12-11T10:02:00Z" };
const FAILED = { ...DONE, ExitCode: 1 };

test("status: ohne Hilfs-Container ist der Updater im Leerlauf", async () => {
  const s = await createUpdater(fakeDocker(null).docker, config).status();
  assert.deepEqual(s, { state: "idle", startedAt: null, finishedAt: null, log: "" });
});

test("status: laufend, erfolgreich, fehlgeschlagen", async () => {
  const running = await createUpdater(fakeDocker(RUNNING, "• Backup").docker, config).status();
  assert.equal(running.state, "running");
  assert.equal(running.finishedAt, null);
  assert.equal(running.log, "• Backup");
  assert.equal((await createUpdater(fakeDocker(DONE).docker, config).status()).state, "succeeded");
  const failed = await createUpdater(fakeDocker(FAILED, "✗ Fehler").docker, config).status();
  assert.equal(failed.state, "failed");
  assert.equal(failed.finishedAt, "2026-12-11T10:02:00Z");
});

test("apply: startet setup.sh update in einem eigenen Container mit gleichem Pfad", async () => {
  const { docker, calls } = fakeDocker(DONE);
  await createUpdater(docker, config).apply();
  const run = calls.find((c) => c[0] === "run")!;
  assert.ok(run.includes("/opt/zorma:/opt/zorma"));
  assert.equal(run[run.indexOf("-w") + 1], "/opt/zorma");
  assert.equal(run.at(-1), HELPER_SCRIPT);
  assert.match(HELPER_SCRIPT, /^\.\/setup\.sh update;/);
  assert.ok(calls.findIndex((c) => c[0] === "rm") < calls.findIndex((c) => c[0] === "run"), "alter Container wird vorher entfernt");
});

test("apply: läuft schon ein Update, wird nichts gestartet", async () => {
  const { docker, calls } = fakeDocker(RUNNING);
  await assert.rejects(createUpdater(docker, config).apply(), /läuft bereits/);
  assert.ok(!calls.some((c) => c[0] === "run"));
});

test("apply: ohne setup.sh im Installations-Ordner", async () => {
  const { docker, calls } = fakeDocker(null);
  await assert.rejects(createUpdater(docker, { ...config, hasInstaller: () => false }).apply(), /keine ausführbare setup\.sh/);
  assert.ok(!calls.some((c) => c[0] === "run"));
});

test("HTTP: nur mit Token, /apply startet, /status liefert den Zustand", async () => {
  const { docker, calls } = fakeDocker(null);
  const token = "t".repeat(32);
  const server = createUpdaterServer(createUpdater(docker, config), token);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const auth = { authorization: `Bearer ${token}` };
  try {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal((await fetch(`${base}/status`)).status, 401);
    assert.equal((await fetch(`${base}/status`, { headers: { authorization: "Bearer falsch" } })).status, 401);
    assert.equal((await fetch(`${base}/apply`, { method: "POST" })).status, 401);
    assert.ok(!calls.some((c) => c[0] === "run"));
    assert.equal(((await (await fetch(`${base}/status`, { headers: auth })).json()) as { state: string }).state, "idle");
    assert.equal((await fetch(`${base}/apply`, { method: "POST", headers: auth })).status, 202);
    assert.ok(calls.some((c) => c[0] === "run"));
    assert.equal((await fetch(`${base}/apply`, { headers: auth })).status, 404);
  } finally {
    server.close();
  }
});
