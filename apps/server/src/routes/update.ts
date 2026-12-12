import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { UpdaterError, type UpdaterStatus } from "@zorma/core";
import type { AppDeps } from "../app.ts";
import type { AuthVars } from "../auth.ts";

/** Updates aus dem Dashboard: neue Version erkennen und den Dienst `updater` bitten, sie zu installieren. */
export function registerUpdateRoutes(api: Hono<AuthVars>, deps: AppDeps): void {
  const { updates } = deps;

  const updaterStatus = async (): Promise<{ reachable: boolean; error: string | null; status: UpdaterStatus | null }> => {
    if (!updates) return { reachable: false, error: "Updates sind nicht konfiguriert.", status: null };
    try {
      return { reachable: true, error: null, status: await updates.updater.status() };
    } catch (err) {
      return { reachable: false, error: err instanceof Error ? err.message : String(err), status: null };
    }
  };

  api.get("/update/status", async (c) => {
    if (!updates) throw new HTTPException(404, { message: "Updates sind nicht konfiguriert" });
    const [info, updater] = await Promise.all([updates.checker.get(), updaterStatus()]);
    return c.json({ ...info, updater });
  });

  api.post("/update/check", async (c) => {
    if (!updates) throw new HTTPException(404, { message: "Updates sind nicht konfiguriert" });
    const [info, updater] = await Promise.all([updates.checker.get(true), updaterStatus()]);
    return c.json({ ...info, updater });
  });

  api.post("/update/apply", async (c) => {
    if (!updates) throw new HTTPException(404, { message: "Updates sind nicht konfiguriert" });
    // Nur auf die tatsächlich neueste, frisch geprüfte Version – der Updater nimmt keine Version entgegen
    const info = await updates.checker.get(true);
    if (!info.available) throw new HTTPException(409, { message: info.error ?? "Es ist keine neuere Version verfügbar." });
    try {
      await updates.updater.apply();
    } catch (err) {
      if (err instanceof UpdaterError) throw new HTTPException(err.status === 409 ? 409 : 502, { message: err.message });
      throw err;
    }
    return c.json({ ok: true, target: info.latest }, 202);
  });
}
