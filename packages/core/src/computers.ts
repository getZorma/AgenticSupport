/**
 * Computer für Computer-Use (docs/computer-use.md): Linux-Desktops in eigenen Containern, die ein Agent bedient.
 *
 * Dieses Modul enthält Datenzugriff (Tabelle `computers`, Belegung), den Client für den Dienst `computers` (Manager),
 * einen Ersatz für Entwicklung und Tests sowie den Leerlauf-Stopp des Servers. Es importiert nichts aus
 * `computer-control.ts` oder `computer-use.ts`.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Sql } from "./db.ts";
import type { SecretBox } from "./secrets.ts";

export const COMPUTER_RESOLUTIONS = ["1024x768", "1280x720", "1280x800", "1366x768", "1440x900", "1920x1080"] as const;
export type ComputerResolution = (typeof COMPUTER_RESOLUTIONS)[number];
/** Port der Steuer-API im Computer-Container. */
export const COMPUTER_CONTROL_PORT = 8700;
/** So lange gilt eine Belegung ohne Verlängerung. */
export const COMPUTER_LOCK_TTL_MS = 90_000;

export type Computer = {
  id: string;
  slug: string;
  name: string;
  description: string;
  enabled: boolean;
  resolution: ComputerResolution;
  cpuLimit: number;
  memoryMb: number;
  allowShell: boolean;
  requireConfirmation: boolean;
  maxSteps: number;
  idleTimeoutMinutes: number;
  lastError: string | null;
  lastStartedAt: Date | null;
  lastUsedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};
/** Für Listen im Dashboard: mit zugewiesenem Agenten und Belegung. */
export type ComputerOverview = Computer & { agentId: string | null; agentName: string | null; busy: boolean };

export const computerInputSchema = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "nur Kleinbuchstaben, Ziffern und Bindestriche").max(40, "höchstens 40 Zeichen"),
  name: z.string().trim().min(1, "Name fehlt").max(100),
  description: z.string().max(1000).default(""),
  enabled: z.boolean().default(true),
  resolution: z.enum(COMPUTER_RESOLUTIONS).default("1280x800"),
  cpuLimit: z.number().min(0.5).max(16).default(2),
  memoryMb: z.number().int().min(1024).max(32768).default(2048),
  allowShell: z.boolean().default(false),
  requireConfirmation: z.boolean().default(true),
  maxSteps: z.number().int().min(5).max(100).default(30),
  idleTimeoutMinutes: z.number().int().min(1).max(1440).default(15),
});
export type ComputerInput = z.infer<typeof computerInputSchema>;

// ---- Datenzugriff. Token und Lock-Spalten verlassen dieses Modul nie als Teil von `Computer`. ----

const computerColumns =
  "c.id, c.slug, c.name, c.description, c.enabled, c.resolution, c.cpu_limit, c.memory_mb, c.allow_shell, c.require_confirmation, c.max_steps, c.idle_timeout_minutes, c.last_error, c.last_started_at, c.last_used_at, c.created_at, c.updated_at";

const overviewSelect = `select ${computerColumns}, a.id as agent_id, a.name as agent_name,
  (c.lock_expires_at is not null and c.lock_expires_at > now()) as busy
  from computers c left join agents a on a.computer_id = c.id`;

/** Sortiert nach Name. */
export function listComputers(sql: Sql): Promise<ComputerOverview[]> {
  return sql.unsafe<ComputerOverview[]>(`${overviewSelect} order by c.name, c.slug`);
}

export async function getComputer(sql: Sql, id: string): Promise<Computer | undefined> {
  const [computer] = await sql.unsafe<Computer[]>(`select ${computerColumns} from computers c where c.id = $1`, [id]);
  return computer;
}

export async function getComputerOverview(sql: Sql, id: string): Promise<ComputerOverview | undefined> {
  const [computer] = await sql.unsafe<ComputerOverview[]>(`${overviewSelect} where c.id = $1`, [id]);
  return computer;
}

/** Legt den Computer an und erzeugt sein Token: randomBytes(32) als Hex, verschlüsselt gespeichert. */
export async function createComputer(sql: Sql, secrets: SecretBox, input: ComputerInput): Promise<Computer> {
  const token = secrets.encrypt(randomBytes(32).toString("hex"));
  const [row] = await sql.unsafe<{ id: string }[]>(
    `insert into computers (slug, name, description, enabled, resolution, cpu_limit, memory_mb, allow_shell, require_confirmation, max_steps, idle_timeout_minutes, token)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning id`,
    [
      input.slug,
      input.name,
      input.description,
      input.enabled,
      input.resolution,
      input.cpuLimit,
      input.memoryMb,
      input.allowShell,
      input.requireConfirmation,
      input.maxSteps,
      input.idleTimeoutMinutes,
      token,
    ],
  );
  return (await getComputer(sql, row!.id))!;
}

const patchColumns: Record<Exclude<keyof ComputerInput, "slug">, string> = {
  name: "name",
  description: "description",
  enabled: "enabled",
  resolution: "resolution",
  cpuLimit: "cpu_limit",
  memoryMb: "memory_mb",
  allowShell: "allow_shell",
  requireConfirmation: "require_confirmation",
  maxSteps: "max_steps",
  idleTimeoutMinutes: "idle_timeout_minutes",
};

/** Ändert nur die übergebenen Felder und setzt updated_at. undefined: Computer unbekannt. */
export async function updateComputer(sql: Sql, id: string, patch: Partial<Omit<ComputerInput, "slug">>): Promise<Computer | undefined> {
  const sets: string[] = [];
  const values: unknown[] = [id];
  for (const [key, column] of Object.entries(patchColumns)) {
    const value = (patch as Record<string, unknown>)[key];
    if (value === undefined) continue;
    values.push(value);
    sets.push(`${column} = $${values.length}`);
  }
  sets.push("updated_at = now()");
  const rows = await sql.unsafe<{ id: string }[]>(`update computers set ${sets.join(", ")} where id = $1 returning id`, values as never[]);
  return rows.length ? getComputer(sql, id) : undefined;
}

export async function deleteComputer(sql: Sql, id: string): Promise<boolean> {
  const rows = await sql.unsafe<{ id: string }[]>("delete from computers where id = $1 returning id", [id]);
  return rows.length > 0;
}

/** Was die Runtime von der Datenbank braucht. Austauschbar für Tests (wie ConfirmationStore). */
export type ComputerStore = {
  get(id: string): Promise<Computer | undefined>;
  /** Token der Steuer-API im Klartext. Wirft, wenn es den Computer nicht gibt. */
  token(id: string): Promise<string>;
  /** Belegt den Computer für `owner`. false: Ein anderer Lauf belegt ihn. Setzt last_used_at. */
  acquireLock(id: string, owner: string, ttlMs?: number): Promise<boolean>;
  /** Verlängert die Belegung. false: Sie ging verloren. Setzt last_used_at. */
  renewLock(id: string, owner: string, ttlMs?: number): Promise<boolean>;
  releaseLock(id: string, owner: string): Promise<void>;
  /** Vermerkt Nutzung ohne Belegung (Live-Ansicht, Screenshot im Dashboard). */
  touch(id: string): Promise<void>;
  /** Start gelungen: last_started_at = now(), last_error = null. */
  markStarted(id: string): Promise<void>;
  setError(id: string, error: string | null): Promise<void>;
};

export function sqlComputerStore(sql: Sql, secrets: SecretBox): ComputerStore {
  return {
    get: (id) => getComputer(sql, id),
    async token(id) {
      const [row] = await sql.unsafe<{ token: string }[]>("select token from computers where id = $1", [id]);
      if (!row) throw new Error("Computer nicht gefunden");
      return secrets.decrypt(row.token);
    },
    async acquireLock(id, owner, ttlMs = COMPUTER_LOCK_TTL_MS) {
      const rows = await sql.unsafe<{ id: string }[]>(
        `update computers set lock_owner = $2, lock_expires_at = now() + make_interval(secs => $3::float8 / 1000), last_used_at = now()
         where id = $1 and (lock_owner is null or lock_owner = $2 or lock_expires_at < now()) returning id`,
        [id, owner, ttlMs],
      );
      return rows.length > 0;
    },
    async renewLock(id, owner, ttlMs = COMPUTER_LOCK_TTL_MS) {
      const rows = await sql.unsafe<{ id: string }[]>(
        `update computers set lock_expires_at = now() + make_interval(secs => $3::float8 / 1000), last_used_at = now()
         where id = $1 and lock_owner = $2 returning id`,
        [id, owner, ttlMs],
      );
      return rows.length > 0;
    },
    async releaseLock(id, owner) {
      await sql.unsafe("update computers set lock_owner = null, lock_expires_at = null, last_used_at = now() where id = $1 and lock_owner = $2", [id, owner]);
    },
    async touch(id) {
      await sql.unsafe("update computers set last_used_at = now() where id = $1", [id]);
    },
    async markStarted(id) {
      await sql.unsafe("update computers set last_started_at = now(), last_error = null where id = $1", [id]);
    },
    async setError(id, error) {
      await sql.unsafe("update computers set last_error = $2 where id = $1", [id, error]);
    },
  };
}

// ---- Dienst `computers` (Manager) ----

export type ComputerSpec = { token: string; resolution: ComputerResolution; cpus: number; memoryMb: number; allowShell: boolean; timezone: string };
export const computerSpec = (c: Computer, token: string, timezone: string): ComputerSpec =>
  ({ token, resolution: c.resolution, cpus: c.cpuLimit, memoryMb: c.memoryMb, allowShell: c.allowShell, timezone });

export type ManagedState = "absent" | "stopped" | "running";
export type ManagedComputer = {
  id: string;
  state: ManagedState;
  /** Adresse der Steuer-API. Nur gesetzt, solange der Container läuft. */
  controlUrl: string | null;
  startedAt: string | null;
  /** Warum der Container nicht (mehr) läuft, z. B. „Wegen Speichermangel beendet“. */
  error: string | null;
};
export type ComputerManagerInfo = { image: string; limits: { max: number; maxCpus: number; maxMemoryMb: number } };

export class ComputerManagerError extends Error {
  /** HTTP-Status des Managers. null: nicht erreichbar. */
  readonly status: number | null;
  /** Fehlerkennung des Managers, siehe §5. */
  readonly code: string | null;
  constructor(message: string, status: number | null = null, code: string | null = null) {
    super(message);
    this.name = "ComputerManagerError";
    this.status = status;
    this.code = code;
  }
}

export type ComputerManagerClient = {
  info(): Promise<ComputerManagerInfo>;
  list(): Promise<ManagedComputer[]>;
  get(id: string): Promise<ManagedComputer>;
  /** Erstellt bzw. startet den Container. Kehrt zurück, sobald er läuft, nicht erst, wenn die Steuer-API bereit ist. */
  ensure(id: string, spec: ComputerSpec): Promise<ManagedComputer>;
  stop(id: string): Promise<ManagedComputer>;
  /** Entfernt Container und Volume. */
  remove(id: string): Promise<void>;
};

/** Antwort des Managers (§5). */
type ManagerComputer = { id: string; state: ManagedState; host: string | null; startedAt: string | null; error: string | null };

const toManaged = (m: ManagerComputer): ManagedComputer => ({
  id: m.id,
  state: m.state,
  controlUrl: m.state === "running" && m.host ? `http://${m.host}:${COMPUTER_CONTROL_PORT}` : null,
  startedAt: m.startedAt ?? null,
  error: m.error ?? null,
});

/** HTTP-Client nach §5. Zeitlimit: ensure 60 s, sonst 15 s. Nicht erreichbar → ComputerManagerError mit status null. */
export function createComputerManagerClient(opts: { url: string; token: string; fetch?: typeof fetch }): ComputerManagerClient {
  const base = opts.url.replace(/\/+$/, "");
  const doFetch = opts.fetch ?? fetch;

  async function request(method: string, path: string, body?: unknown, timeoutMs = 15_000): Promise<unknown> {
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${opts.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      throw new ComputerManagerError(
        timedOut
          ? "Der Computer-Dienst antwortet nicht rechtzeitig."
          : "Der Computer-Dienst ist nicht erreichbar. Läuft das Compose-Profil „computers“ (./setup.sh --computers)?",
      );
    }
    const text = await res.text().catch(() => "");
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    if (!res.ok) {
      const data = (json ?? {}) as { error?: unknown; code?: unknown };
      const message = typeof data.error === "string" && data.error ? data.error : `Der Computer-Dienst antwortete mit Status ${res.status}.`;
      throw new ComputerManagerError(message, res.status, typeof data.code === "string" ? data.code : null);
    }
    return json;
  }

  const one = (json: unknown): ManagedComputer => {
    if (!json || typeof json !== "object") throw new ComputerManagerError("Unerwartete Antwort des Computer-Dienstes.", 502);
    return toManaged(json as ManagerComputer);
  };
  const path = (id: string) => `/v1/computers/${encodeURIComponent(id)}`;

  return {
    async info() {
      const json = (await request("GET", "/v1/info")) as ComputerManagerInfo | undefined;
      if (!json?.limits) throw new ComputerManagerError("Unerwartete Antwort des Computer-Dienstes.", 502);
      return { image: json.image, limits: json.limits };
    },
    async list() {
      const json = (await request("GET", "/v1/computers")) as { computers?: ManagerComputer[] } | undefined;
      return (json?.computers ?? []).map(toManaged);
    },
    async get(id) {
      return one(await request("GET", path(id)));
    },
    async ensure(id, spec) {
      return one(await request("PUT", path(id), spec, 60_000));
    },
    async stop(id) {
      return one(await request("POST", `${path(id)}/stop`));
    },
    async remove(id) {
      await request("DELETE", path(id));
    },
  };
}

/**
 * Entwicklung und Tests: Alle Computer zeigen auf dieselbe Steuer-API (Fake-Computer), ohne Docker. Merkt sich im Speicher,
 * welche IDs „laufen“ (ensure → running, stop → stopped, remove → absent). info(): image "fake", Grenzen 99 / 16 / 32768.
 */
export function createStaticComputerManager(controlUrl: string): ComputerManagerClient {
  const known = new Map<string, { state: "running" | "stopped"; startedAt: string | null }>();
  const view = (id: string): ManagedComputer => {
    const entry = known.get(id);
    if (!entry) return { id, state: "absent", controlUrl: null, startedAt: null, error: null };
    return { id, state: entry.state, controlUrl: entry.state === "running" ? controlUrl : null, startedAt: entry.state === "running" ? entry.startedAt : null, error: null };
  };
  return {
    async info() {
      return { image: "fake", limits: { max: 99, maxCpus: 16, maxMemoryMb: 32768 } };
    },
    async list() {
      return [...known.keys()].map(view);
    },
    async get(id) {
      return view(id);
    },
    async ensure(id) {
      const entry = known.get(id);
      known.set(id, { state: "running", startedAt: entry?.state === "running" ? entry.startedAt : new Date().toISOString() });
      return view(id);
    },
    async stop(id) {
      const entry = known.get(id);
      if (entry) known.set(id, { state: "stopped", startedAt: null });
      return view(id);
    },
    async remove(id) {
      known.delete(id);
    },
  };
}

// ---- Leerlauf-Stopp (läuft im Server) ----
export type ComputerIdleSweeper = { start(): void; stop(): void; /** Ein Durchlauf; liefert die gestoppten IDs. */ sweep(): Promise<string[]> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** So lange belegt der Leerlauf-Stopp einen Computer höchstens (der Manager hat 15 s Zeit für den Stopp). */
const SWEEP_LOCK_TTL_MS = 30_000;

export function createComputerIdleSweeper(opts: {
  sql: Sql;
  manager: ComputerManagerClient;
  /** Computer mit offener Live-Ansicht werden nicht gestoppt. */
  isViewed?: (id: string) => boolean;
  intervalMs?: number; // Standard 60_000
  onError?: (err: unknown) => void;
}): ComputerIdleSweeper {
  const onError = opts.onError ?? (() => {});
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<string[]> | undefined;

  /** Der Manager war beim letzten Durchlauf nicht erreichbar (dann nicht jede Minute erneut melden). */
  let unreachable = false;

  async function run(): Promise<string[]> {
    // Ohne angelegte Computer gibt es nichts zu stoppen. Der Manager läuft dann meist gar nicht (Profil „computers“ aus),
    // und der Server soll ihn nicht jede Minute vergeblich fragen.
    const any = await opts.sql.unsafe<{ id: string }[]>("select id from computers limit 1");
    if (!any.length) return [];
    let managed: ManagedComputer[];
    try {
      managed = (await opts.manager.list()).filter((m) => m.state === "running");
      unreachable = false;
    } catch (err) {
      const down = err instanceof ComputerManagerError && err.status === null;
      if (!(down && unreachable)) onError(err);
      unreachable = down;
      return [];
    }
    if (!managed.length) return [];
    const rows = await opts.sql.unsafe<{ id: string; enabled: boolean; busy: boolean; idle: boolean }[]>(
      `select id, enabled,
         coalesce(lock_expires_at > now(), false) as busy,
         coalesce(last_used_at, last_started_at, created_at) < now() - make_interval(mins => idle_timeout_minutes) as idle
       from computers where id = any($1::uuid[])`,
      [managed.map((m) => m.id).filter((id) => UUID.test(id))] as never[],
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    const stopped: string[] = [];
    for (const { id } of managed) {
      const row = byId.get(id);
      const stop = !row || (!row.busy && (!row.enabled || (!opts.isViewed?.(id) && row.idle)));
      if (!stop) continue;
      // Für die Dauer des Stopps selbst belegen: Beginnt genau jetzt ein Lauf, wartet er kurz und startet den Computer
      // danach wieder, statt mitten in der Arbeit den Container zu verlieren
      if (row && !(await claim(id))) continue;
      try {
        await opts.manager.stop(id);
        stopped.push(id);
      } catch (err) {
        onError(err);
      } finally {
        if (row) await release(id).catch(onError);
      }
    }
    return stopped;
  }

  const owner = `sweeper:${randomUUID()}`;
  /** Belegt den Computer, sofern er weiterhin frei und abgeschaltet bzw. ungenutzt ist. Ändert last_used_at nicht. */
  async function claim(id: string): Promise<boolean> {
    const claimed = await opts.sql.unsafe<{ id: string }[]>(
      `update computers set lock_owner = $2, lock_expires_at = now() + make_interval(secs => $3::float8 / 1000)
       where id = $1 and (lock_owner is null or lock_expires_at is null or lock_expires_at < now())
         and (not enabled or coalesce(last_used_at, last_started_at, created_at) < now() - make_interval(mins => idle_timeout_minutes))
       returning id`,
      [id, owner, SWEEP_LOCK_TTL_MS],
    );
    return claimed.length > 0;
  }
  async function release(id: string): Promise<void> {
    await opts.sql.unsafe("update computers set lock_owner = null, lock_expires_at = null where id = $1 and lock_owner = $2", [id, owner]);
  }

  const sweep = (): Promise<string[]> => {
    // Überlappende Durchläufe zusammenfassen
    running ??= run().finally(() => {
      running = undefined;
    });
    return running;
  };

  return {
    start() {
      if (timer) return;
      timer = setInterval(() => void sweep().catch(onError), opts.intervalMs ?? 60_000);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
    sweep,
  };
}
