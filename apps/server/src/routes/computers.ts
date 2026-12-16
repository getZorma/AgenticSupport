import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import {
  COMPUTER_IMAGE_MAX_WIDTH,
  COMPUTER_IMAGE_QUALITY,
  ComputerManagerError,
  ComputerStartError,
  computerInputSchema,
  createComputer,
  deleteComputer,
  ensureComputerRunning,
  getComputerOverview,
  listComputers,
  sqlComputerStore,
  updateComputer,
  type ComputerDeps,
  type ComputerOverview,
  type ManagedComputer,
  type ManagedState,
} from "@zorma/core";
import { body, patchSchema, type AppDeps } from "../app.ts";
import type { AuthVars } from "../auth.ts";

/** Antwort der Admin-API für einen Computer (docs/computer-use.md §8). Das Token ist nie enthalten. */
export type ComputerView = Omit<ComputerOverview, "lastStartedAt" | "lastUsedAt" | "createdAt" | "updatedAt"> & {
  lastStartedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Laut Manager. "unknown": Manager nicht erreichbar oder nicht konfiguriert. */
  state: ManagedState | "unknown";
  /** Zuletzt gemeldeter Grund, warum der Container nicht läuft. */
  stateError: string | null;
};

export type ComputerManagerStatus = {
  reachable: boolean;
  error: string | null;
  image: string | null;
  limits: { max: number; maxCpus: number; maxMemoryMb: number } | null;
};

const NOT_CONFIGURED = "Computer sind nicht konfiguriert.";
const UNREACHABLE = "Der Computer-Dienst ist nicht erreichbar.";
const BUSY = "Der Computer wird gerade von einer Anfrage verwendet";

const forceSchema = z.object({ force: z.boolean().optional() }).optional();

export function registerComputerRoutes(api: Hono<AuthVars>, deps: AppDeps): void {
  const { sql } = deps;
  const secrets = deps.settings.secrets;
  const store = deps.computers?.store ?? sqlComputerStore(sql, secrets);

  const view = (c: ComputerOverview, managed: ManagedComputer | null): ComputerView => ({
    ...c,
    lastStartedAt: c.lastStartedAt?.toISOString() ?? null,
    lastUsedAt: c.lastUsedAt?.toISOString() ?? null,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
    state: managed?.state ?? "unknown",
    stateError: managed?.error ?? null,
  });

  /** Zustand laut Manager; null, wenn er nicht konfiguriert oder nicht erreichbar ist. */
  const managedState = async (id: string): Promise<ManagedComputer | null> => {
    if (!deps.computers) return null;
    try {
      return await deps.computers.manager.get(id);
    } catch {
      return null;
    }
  };

  /** IDs sind UUIDs in Kleinbuchstaben (der Manager lehnt alles andere ab). Alles andere ist ein unbekannter Computer. */
  const idParam = (raw: string): string => {
    const id = z.uuid().safeParse(raw.toLowerCase());
    if (!id.success) throw new HTTPException(404, { message: "Computer nicht gefunden" });
    return id.data;
  };
  const overview = async (id: string): Promise<ComputerOverview> => {
    const c = await getComputerOverview(sql, id);
    if (!c) throw new HTTPException(404, { message: "Computer nicht gefunden" });
    return c;
  };
  const one = async (id: string, managed?: ManagedComputer | null): Promise<ComputerView> =>
    view(await overview(id), managed === undefined ? await managedState(id) : managed);

  const configured = (): ComputerDeps => {
    if (!deps.computers) throw new HTTPException(409, { message: NOT_CONFIGURED });
    return deps.computers;
  };
  /** Fehler des Managers als HTTP-Antwort: 409 mit dessen Text, nicht erreichbar bzw. sonst 502. */
  const managerFailure = (err: unknown, unreachable = UNREACHABLE): never => {
    if (err instanceof ComputerManagerError) {
      if (err.status === null) throw new HTTPException(502, { message: unreachable });
      throw new HTTPException(err.status === 409 ? 409 : 502, { message: err.message });
    }
    throw err;
  };

  api.get("/computers", async (c) => {
    const computers = await listComputers(sql);
    let managed: Map<string, ManagedComputer> | null = null;
    if (deps.computers) {
      try {
        managed = new Map((await deps.computers.manager.list()).map((m) => [m.id, m]));
      } catch {
        managed = null;
      }
    }
    const absent = (id: string): ManagedComputer => ({ id, state: "absent", controlUrl: null, startedAt: null, error: null });
    return c.json(computers.map((x) => view(x, managed ? (managed.get(x.id) ?? absent(x.id)) : null)));
  });

  api.get("/computers/manager", async (c) => {
    const status = (error: string): ComputerManagerStatus => ({ reachable: false, error, image: null, limits: null });
    if (!deps.computers) return c.json(status(NOT_CONFIGURED));
    try {
      const info = await deps.computers.manager.info();
      return c.json({ reachable: true, error: null, image: info.image, limits: info.limits } satisfies ComputerManagerStatus);
    } catch (err) {
      if (err instanceof ComputerManagerError && err.status !== null) return c.json(status(`Der Computer-Dienst meldet einen Fehler: ${err.message}`));
      return c.json(status(`${UNREACHABLE} Er wird mit ./setup.sh --computers eingeschaltet.`));
    }
  });

  api.post("/computers", async (c) => {
    const input = await body(c, computerInputSchema);
    const [taken] = await sql`select 1 from computers where slug = ${input.slug}`;
    if (taken) throw new HTTPException(409, { message: "Dieser Kurzname ist schon vergeben" });
    const created = await createComputer(sql, secrets, input);
    return c.json(await one(created.id), 201);
  });

  api.patch("/computers/:id", async (c) => {
    const id = idParam(c.req.param("id"));
    const patch = await body(c, patchSchema(computerInputSchema).omit({ slug: true }));
    if (!(await updateComputer(sql, id, patch))) throw new HTTPException(404, { message: "Computer nicht gefunden" });
    return c.json(await one(id));
  });

  /** Erst Container und Volume entfernen, dann die Zeile. Mit `force=true` auch bei Belegung bzw. ohne erreichbaren Manager. */
  api.delete("/computers/:id", async (c) => {
    const id = idParam(c.req.param("id"));
    const force = c.req.query("force") === "true";
    const computer = await overview(id);
    if (computer.busy && !force) throw new HTTPException(409, { message: BUSY });
    if (deps.computers) {
      try {
        await deps.computers.manager.remove(id);
      } catch (err) {
        if (!force) managerFailure(err, `${UNREACHABLE} Container und Daten konnten nicht entfernt werden.`);
      }
    }
    await deleteComputer(sql, id);
    return c.body(null, 204);
  });

  api.post("/computers/:id/start", async (c) => {
    const id = idParam(c.req.param("id"));
    const computers = configured();
    const computer = await overview(id);
    if (!computer.enabled) throw new HTTPException(409, { message: "Der Computer ist deaktiviert" });
    if (computer.busy) {
      // Ein Agentenlauf hat ihn – läuft er schon, bleibt alles, wie es ist
      const managed = await computers.manager.get(id).catch(managerFailure);
      if (managed.state === "running") return c.json(view(computer, managed));
    }
    try {
      await ensureComputerRunning({ computers, store, timeZone: deps.settings.get().chat.timezone }, computer);
    } catch (err) {
      if (!(err instanceof ComputerStartError)) throw err;
      if (err.reason === "not_ready") throw new HTTPException(504, { message: err.message });
      if (err.reason === "unavailable") throw new HTTPException(502, { message: UNREACHABLE });
      // Fehler des Managers: 409 (Grenze, fehlendes Image, Namenskonflikt) mit dessen Text, sonst 502
      const status = err.cause instanceof ComputerManagerError ? err.cause.status : null;
      throw new HTTPException(status === 409 ? 409 : 502, { message: status === 409 ? (err.cause as Error).message : err.message });
    }
    // Manueller Start zählt als Nutzung, sonst stoppt die Leerlauf-Prüfung ihn gleich wieder
    await store.touch(id);
    return c.json(await one(id));
  });

  api.post("/computers/:id/stop", async (c) => {
    const id = idParam(c.req.param("id"));
    const { force } = (await body(c, forceSchema)) ?? {};
    const computers = configured();
    const computer = await overview(id);
    if (computer.busy && !force) throw new HTTPException(409, { message: BUSY });
    const managed = await computers.manager.stop(id).catch(managerFailure);
    return c.json(view(computer, managed));
  });

  /** Entfernt Container und Volume (Browser-Profil, Anmeldungen, Dateien). Es startet nichts neu. */
  api.post("/computers/:id/reset", async (c) => {
    const id = idParam(c.req.param("id"));
    const { force } = (await body(c, forceSchema)) ?? {};
    const computers = configured();
    const computer = await overview(id);
    if (computer.busy && !force) throw new HTTPException(409, { message: BUSY });
    await computers.manager.remove(id).catch(managerFailure);
    await store.setError(id, null);
    return c.json(await one(id, { id, state: "absent", controlUrl: null, startedAt: null, error: null }));
  });

  api.get("/computers/:id/screenshot", async (c) => {
    const id = idParam(c.req.param("id"));
    const computers = configured();
    await overview(id);
    const managed = await computers.manager.get(id).catch(managerFailure);
    if (managed.state !== "running" || !managed.controlUrl) throw new HTTPException(409, { message: "Der Computer läuft nicht" });
    const control = computers.control(managed.controlUrl, await store.token(id));
    let shot;
    try {
      shot = await control.screenshot({ format: "jpeg", maxWidth: COMPUTER_IMAGE_MAX_WIDTH, quality: COMPUTER_IMAGE_QUALITY });
    } catch (err) {
      throw new HTTPException(502, { message: `Kein Screenshot möglich: ${err instanceof Error ? err.message : String(err)}` });
    }
    await store.touch(id);
    return c.body(new Uint8Array(shot.data), 200, { "content-type": shot.mimeType, "cache-control": "no-store" });
  });

  // Die Live-Ansicht läuft über das WebSocket-Upgrade (vnc-proxy.ts); ein normales GET landet hier
  api.get("/computers/:id/vnc", (c) => c.json({ error: "Die Live-Ansicht braucht eine WebSocket-Verbindung" }, 426));
}
