import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { UpdaterError, type UpdateChecker, type UpdateInfo, type UpdaterClient } from "@zorma/core";
import type { AppDeps } from "../src/app.ts";
import { registerUpdateRoutes } from "../src/routes/update.ts";

const info = (available: boolean): UpdateInfo => ({ current: "0.8.0", latest: "0.9.0", available, notes: null, releaseUrl: null, publishedAt: null, checkedAt: null, error: available ? null : "Prüfung nicht möglich" });
const idle = { state: "idle" as const, startedAt: null, finishedAt: null, log: "" };

function setup(opts: { available: boolean; apply?: () => Promise<void>; status?: () => Promise<typeof idle> }) {
  const applied: string[] = [];
  const checker: UpdateChecker = { get: async () => info(opts.available) };
  const updater: UpdaterClient = {
    status: opts.status ?? (async () => idle),
    apply: async () => {
      applied.push("apply");
      await opts.apply?.();
    },
  };
  const app = new Hono();
  app.onError((err, c) => (err instanceof HTTPException ? c.json({ error: err.message }, err.status) : c.json({ error: "intern" }, 500)));
  registerUpdateRoutes(app as never, { updates: { checker, updater } } as unknown as AppDeps);
  return { app, applied };
}

test("GET /update/status: Version und Updater-Zustand", async () => {
  const { app } = setup({ available: true });
  const body = (await (await app.request("/update/status")).json()) as { available: boolean; updater: { reachable: boolean; status: { state: string } } };
  assert.equal(body.available, true);
  assert.equal(body.updater.reachable, true);
  assert.equal(body.updater.status.state, "idle");
});

test("GET /update/status: nicht erreichbarer Updater ist kein Fehler", async () => {
  const { app } = setup({ available: true, status: async () => { throw new UpdaterError("Der Updater-Dienst ist nicht erreichbar."); } });
  const res = await app.request("/update/status");
  assert.equal(res.status, 200);
  const body = (await res.json()) as { updater: { reachable: boolean; error: string } };
  assert.equal(body.updater.reachable, false);
  assert.match(body.updater.error, /nicht erreichbar/);
});

test("POST /update/apply: ohne neuere Version wird nichts gestartet", async () => {
  const { app, applied } = setup({ available: false });
  assert.equal((await app.request("/update/apply", { method: "POST" })).status, 409);
  assert.deepEqual(applied, []);
});

test("POST /update/apply: startet den Updater", async () => {
  const { app, applied } = setup({ available: true });
  const res = await app.request("/update/apply", { method: "POST" });
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { ok: true, target: "0.9.0" });
  assert.deepEqual(applied, ["apply"]);
});

test("POST /update/apply: Laufendes Update → 409, Updater weg → 502", async () => {
  const busy = setup({ available: true, apply: async () => { throw new UpdaterError("Ein Update läuft bereits.", 409); } });
  assert.equal((await busy.app.request("/update/apply", { method: "POST" })).status, 409);
  const down = setup({ available: true, apply: async () => { throw new UpdaterError("Der Updater-Dienst ist nicht erreichbar."); } });
  assert.equal((await down.app.request("/update/apply", { method: "POST" })).status, 502);
});
