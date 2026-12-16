import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { DockerUnreachableError, type DockerRequest, type DockerResponse } from "./docker.ts";

// Manager der Computer-Container (docs/computer-use.md §5). Hält als einziger Dienst dafür den Docker-Socket und nimmt nur
// wenige, eng geprüfte Anfragen an: feste Aktionen, festes Image, IDs nur als UUID, Obergrenzen für Anzahl, CPU und RAM.
// Er fasst nur Container an, die sein Label tragen.

/** Bildschirmgrößen wie in der Datenbank (Migration 017) und in COMPUTER_RESOLUTIONS (packages/core/src/computers.ts). */
export const COMPUTER_RESOLUTIONS = ["1024x768", "1280x720", "1280x800", "1366x768", "1440x900", "1920x1080"] as const;
export type ComputerResolution = (typeof COMPUTER_RESOLUTIONS)[number];

export type ManagerConfig = {
  /** Image der Computer (ZORMA_COMPUTER_IMAGE). Andere Images startet der Manager nie. */
  image: string;
  /** Docker-Netz der Computer (COMPUTERS_NETWORK). */
  network: string;
  /** Höchstzahl der Computer-Container, gestoppte eingeschlossen (COMPUTERS_MAX). */
  max: number;
  maxCpus: number;
  maxMemoryMb: number;
};

export type ComputerSpec = {
  token: string;
  resolution: ComputerResolution;
  cpus: number;
  memoryMb: number;
  allowShell: boolean;
  timezone: string;
};

export type ManagerComputer = {
  id: string;
  state: "absent" | "stopped" | "running";
  /** Containername = DNS-Name im Netz der Computer; null bei "absent". */
  host: string | null;
  /** ISO, nur bei "running". */
  startedAt: string | null;
  /** Nur bei "stopped": Speichermangel bzw. Exit-Code ≠ 0. */
  error: string | null;
};

export type ManagerInfo = { image: string; limits: { max: number; maxCpus: number; maxMemoryMb: number } };

/** Fehler mit HTTP-Status und Kennung nach §5. */
export class ManagerError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TOKEN = /^[A-Za-z0-9_-]{32,128}$/;
const TIMEZONE = /^[A-Za-z0-9_+/-]{1,64}$/;
/** Docker-Referenz eines Images (Registry, Pfad, Tag bzw. Digest) – landet ungeprüft in einem API-Pfad. */
const IMAGE = /^[a-z0-9][a-z0-9._\-/:@]*$/;
const NETWORK = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export const LABEL_ID = "zorma.computer";
export const LABEL_ROLE = "zorma.role";
export const LABEL_SPEC = "zorma.computer.spec";

export const containerName = (id: string) => `zorma-computer-${id}`;
export const volumeName = (id: string) => `zorma-computer-${id}-home`;
export const isComputerId = (id: string) => UUID.test(id);

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** Liest die Umgebung des Managers. Wirft mit einer Meldung für das Log, wenn eine Angabe fehlt oder ungültig ist. */
export function loadConfig(env: Record<string, string | undefined>): { config: ManagerConfig; token: string; socket: string } {
  const token = env.COMPUTERS_TOKEN ?? "";
  const image = env.ZORMA_COMPUTER_IMAGE ?? "";
  if (token.length < 16 || !image) {
    throw new Error("COMPUTERS_TOKEN (mindestens 16 Zeichen) und ZORMA_COMPUTER_IMAGE müssen gesetzt sein (setup.sh schreibt sie in die .env).");
  }
  if (!IMAGE.test(image)) throw new Error(`ZORMA_COMPUTER_IMAGE ist kein gültiger Image-Name: ${image}`);
  const network = env.COMPUTERS_NETWORK || "zorma_computers";
  if (!NETWORK.test(network)) throw new Error(`COMPUTERS_NETWORK ist kein gültiger Netzname: ${network}`);
  const num = (name: string, fallback: number, min: number, integer: boolean) => {
    const raw = env[name];
    if (raw === undefined || raw === "") return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < min || (integer && !Number.isInteger(n))) {
      throw new Error(`${name} muss eine ${integer ? "ganze " : ""}Zahl ab ${min} sein, ist aber „${raw}“.`);
    }
    return n;
  };
  return {
    token,
    socket: env.DOCKER_SOCKET || "/var/run/docker.sock",
    config: {
      image,
      network,
      max: num("COMPUTERS_MAX", 5, 1, true),
      maxCpus: num("COMPUTERS_MAX_CPUS", 4, 0.5, false),
      maxMemoryMb: num("COMPUTERS_MAX_MEMORY_MB", 8192, 1024, true),
    },
  };
}

const invalid = (message: string) => new ManagerError(400, "invalid", message);

/** Prüft den Body von PUT /v1/computers/:id. Unbekannte Felder werden ignoriert. */
export function parseSpec(body: unknown, config: ManagerConfig): ComputerSpec {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw invalid("Der Anfragekörper muss ein JSON-Objekt sein.");
  const b = body as Record<string, unknown>;
  if (typeof b.token !== "string" || !TOKEN.test(b.token)) throw invalid("token: 32 bis 128 Zeichen aus A–Z, a–z, 0–9, _ und - erwartet.");
  if (typeof b.resolution !== "string" || !(COMPUTER_RESOLUTIONS as readonly string[]).includes(b.resolution)) {
    throw invalid(`resolution: erlaubt sind ${COMPUTER_RESOLUTIONS.join(", ")}.`);
  }
  if (typeof b.cpus !== "number" || !Number.isFinite(b.cpus) || b.cpus < 0.5 || b.cpus > config.maxCpus) {
    throw invalid(`cpus: Zahl von 0.5 bis ${config.maxCpus} (COMPUTERS_MAX_CPUS) erwartet.`);
  }
  if (typeof b.memoryMb !== "number" || !Number.isInteger(b.memoryMb) || b.memoryMb < 1024 || b.memoryMb > config.maxMemoryMb) {
    throw invalid(`memoryMb: ganze Zahl von 1024 bis ${config.maxMemoryMb} (COMPUTERS_MAX_MEMORY_MB) erwartet.`);
  }
  if (typeof b.allowShell !== "boolean") throw invalid("allowShell: true oder false erwartet.");
  if (typeof b.timezone !== "string" || !TIMEZONE.test(b.timezone)) throw invalid("timezone: 1 bis 64 Zeichen aus A–Z, a–z, 0–9, _, +, / und - erwartet.");
  return {
    token: b.token,
    resolution: b.resolution as ComputerResolution,
    cpus: b.cpus,
    memoryMb: b.memoryMb,
    allowShell: b.allowShell,
    timezone: b.timezone,
  };
}

/** Kennzeichnet Image und Spezifikation eines Containers. Ändert sich der Wert, wird der Container neu erstellt. */
export function specHash(config: ManagerConfig, spec: ComputerSpec): string {
  return sha256(JSON.stringify([config.image, spec.resolution, spec.cpus, spec.memoryMb, spec.allowShell, spec.timezone, sha256(spec.token)]));
}

/** Body für POST /containers/create (§5). Nie gesetzt: Binds, PortBindings, Devices, CapAdd, ExtraHosts, Dns, PidMode, IpcMode, UsernsMode. */
export function containerCreateBody(config: ManagerConfig, id: string, spec: ComputerSpec) {
  const memory = spec.memoryMb * 1024 * 1024;
  return {
    Image: config.image,
    Hostname: "computer",
    User: "1000:1000",
    Env: [
      `COMPUTER_TOKEN=${spec.token}`,
      `COMPUTER_RESOLUTION=${spec.resolution}`,
      `COMPUTER_ALLOW_EXEC=${spec.allowShell ? "1" : "0"}`,
      `TZ=${spec.timezone}`,
    ],
    Labels: { [LABEL_ID]: id, [LABEL_ROLE]: "computer", [LABEL_SPEC]: specHash(config, spec) },
    HostConfig: {
      NetworkMode: config.network,
      // Nach einem Neustart des Hosts bleiben Computer aus, bis sie gebraucht werden
      RestartPolicy: { Name: "no" },
      Init: true,
      Privileged: false,
      ReadonlyRootfs: true,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      NanoCpus: Math.round(spec.cpus * 1e9),
      Memory: memory,
      MemorySwap: memory,
      PidsLimit: 512,
      ShmSize: 512 * 1024 * 1024,
      Tmpfs: { "/tmp": "rw,nosuid,nodev,size=512m,mode=1777" },
      Mounts: [{ Type: "volume", Source: volumeName(id), Target: "/home/computer" }],
      LogConfig: { Type: "json-file", Config: { "max-size": "5m", "max-file": "2" } },
    },
  };
}

/** Ausschnitt aus GET /containers/{name}/json. */
type ContainerInspect = {
  Id: string;
  Config?: { Labels?: Record<string, string> | null };
  State: { Status: string; OOMKilled?: boolean; ExitCode?: number; StartedAt?: string };
};
type ContainerSummary = { Id: string; Names?: string[]; Labels?: Record<string, string> | null };

function describe(id: string, c: ContainerInspect | undefined): ManagerComputer {
  if (!c) return { id, state: "absent", host: null, startedAt: null, error: null };
  if (c.State.Status === "running") return { id, state: "running", host: containerName(id), startedAt: c.State.StartedAt ?? null, error: null };
  const error = c.State.OOMKilled ? "Wegen Speichermangel beendet" : c.State.ExitCode ? `Beendet mit Code ${c.State.ExitCode}` : null;
  return { id, state: "stopped", host: containerName(id), startedAt: null, error };
}

function dockerMessage(res: DockerResponse): string {
  const b = res.body;
  if (typeof b === "object" && b !== null && typeof (b as { message?: unknown }).message === "string") return (b as { message: string }).message;
  if (typeof b === "string" && b.trim()) return b.trim().slice(0, 500);
  return `Status ${res.status}`;
}

const dockerError = (message: string) => new ManagerError(502, "docker", `Docker: ${message}`);

/** Wirft 502 `docker`, wenn der Status weder 2xx noch erlaubt ist. */
function expect(res: DockerResponse, ...allowed: number[]): DockerResponse {
  if ((res.status >= 200 && res.status < 300) || allowed.includes(res.status)) return res;
  throw dockerError(dockerMessage(res));
}

export type Manager = ReturnType<typeof createManager>;

export function createManager(docker: DockerRequest, config: ManagerConfig) {
  // Anfragen pro ID nacheinander; Zählen und Erstellen zusätzlich über alle IDs hinweg, damit COMPUTERS_MAX hält
  const tails = new Map<string, Promise<unknown>>();
  function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const next = (tails.get(key) ?? Promise.resolve()).then(fn);
    const tail = next.catch(() => {});
    tails.set(key, tail);
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return next;
  }

  const call = async (method: string, path: string, body?: unknown) => {
    try {
      return await docker(method, path, body);
    } catch (err) {
      if (err instanceof DockerUnreachableError) throw dockerError(err.message);
      throw err;
    }
  };

  async function inspect(id: string): Promise<ContainerInspect | undefined> {
    const res = expect(await call("GET", `/containers/${containerName(id)}/json`), 404);
    return res.status === 404 ? undefined : (res.body as ContainerInspect);
  }

  /** Container mit diesem Namen, aber ohne passendes Label, gehören nicht dem Manager. */
  function assertOwned(id: string, c: ContainerInspect) {
    if (c.Config?.Labels?.[LABEL_ID] !== id) {
      throw new ManagerError(409, "conflict", `Der Container ${containerName(id)} gehört nicht zu diesem Computer (Label ${LABEL_ID} fehlt oder weicht ab) und wird nicht verändert.`);
    }
  }

  async function labeledContainers(): Promise<ContainerSummary[]> {
    const filters = encodeURIComponent(JSON.stringify({ label: [LABEL_ID] }));
    const res = expect(await call("GET", `/containers/json?all=true&filters=${filters}`));
    return Array.isArray(res.body) ? (res.body as ContainerSummary[]) : [];
  }

  async function removeContainer(c: ContainerInspect) {
    expect(await call("DELETE", `/containers/${c.Id}?force=true`), 404);
  }

  async function create(id: string, spec: ComputerSpec): Promise<void> {
    const image = await call("GET", `/images/${config.image}/json`);
    if (image.status === 404) {
      throw new ManagerError(409, "image_missing", `Das Computer-Image ${config.image} ist auf diesem Server nicht vorhanden. Bitte ./setup.sh --computers ausführen.`);
    }
    expect(image);
    if ((await labeledContainers()).length >= config.max) {
      throw new ManagerError(409, "limit", `Es sind höchstens ${config.max} Computer erlaubt (COMPUTERS_MAX).`);
    }
    // Idempotent: ein vorhandenes Volume liefert Docker unverändert zurück
    expect(await call("POST", "/volumes/create", { Name: volumeName(id), Labels: { [LABEL_ID]: id, [LABEL_ROLE]: "computer" } }));
    expect(await call("POST", `/containers/create?name=${containerName(id)}`, containerCreateBody(config, id, spec)));
  }

  return {
    config,

    info(): ManagerInfo {
      return { image: config.image, limits: { max: config.max, maxCpus: config.maxCpus, maxMemoryMb: config.maxMemoryMb } };
    },

    /** Alle Container mit Label `zorma.computer`, deren Name zur ID passt. */
    async list(): Promise<ManagerComputer[]> {
      const result: ManagerComputer[] = [];
      for (const s of await labeledContainers()) {
        const id = s.Labels?.[LABEL_ID] ?? "";
        if (!isComputerId(id) || !(s.Names ?? []).includes(`/${containerName(id)}`)) continue;
        const c = await inspect(id);
        if (c) result.push(describe(id, c)); // inzwischen entfernte Container fehlen einfach
      }
      return result.sort((a, b) => a.id.localeCompare(b.id));
    },

    async get(id: string): Promise<ManagerComputer> {
      const c = await inspect(id);
      if (c) assertOwned(id, c);
      return describe(id, c);
    },

    /** Erstellt, erneuert bzw. startet den Container (Ablauf von PUT, §5). */
    ensure(id: string, spec: ComputerSpec): Promise<ManagerComputer> {
      return serial(id, async () => {
        const hash = specHash(config, spec);
        let c = await inspect(id);
        if (c) assertOwned(id, c);
        if (c && c.Config?.Labels?.[LABEL_SPEC] !== hash) {
          await removeContainer(c); // Volume bleibt
          c = undefined;
        }
        if (!c) {
          await serial("create", () => create(id, spec));
          c = await inspect(id);
          if (!c) throw dockerError(`Container ${containerName(id)} fehlt nach dem Erstellen.`);
        }
        if (c.State.Status !== "running") {
          expect(await call("POST", `/containers/${c.Id}/start`), 304);
          c = await inspect(id);
        }
        const result = describe(id, c);
        if (result.state !== "running") {
          throw dockerError(`Der Computer hat sich gleich nach dem Start wieder beendet${result.error ? ` (${result.error})` : ""}.`);
        }
        return result;
      });
    },

    /** Stoppt mit 5 s Frist. Container und Volume bleiben. */
    stop(id: string): Promise<ManagerComputer> {
      return serial(id, async () => {
        const c = await inspect(id);
        if (!c) return describe(id, c);
        assertOwned(id, c);
        if (c.State.Status !== "running") return describe(id, c);
        expect(await call("POST", `/containers/${c.Id}/stop?t=5`), 304);
        return describe(id, await inspect(id));
      });
    },

    /** Entfernt Container (erzwungen) und Volume. Fehlt beides, passiert nichts. */
    remove(id: string): Promise<void> {
      return serial(id, async () => {
        const c = await inspect(id);
        if (c) {
          assertOwned(id, c);
          await removeContainer(c);
        }
        expect(await call("DELETE", `/volumes/${volumeName(id)}`), 404);
      });
    },
  };
}

const BODY_LIMIT = 16 * 1024;

async function readJson(req: IncomingMessage): Promise<unknown> {
  if (Number(req.headers["content-length"] ?? 0) > BODY_LIMIT) throw invalid("Der Anfragekörper darf höchstens 16 KB groß sein.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > BODY_LIMIT) throw invalid("Der Anfragekörper darf höchstens 16 KB groß sein.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw invalid("Der Anfragekörper ist kein gültiges JSON.");
  }
}

const digest = (s: string) => createHash("sha256").update(s).digest();

/** HTTP-Schnittstelle nach §5. Nur GET /health geht ohne Anmeldung. */
export function createManagerServer(manager: Manager, token: string): Server {
  const expected = digest(token);
  return createServer((req, res) => {
    const reply = (status: number, body?: unknown) => {
      if (res.headersSent) return;
      if (body === undefined) {
        res.writeHead(status, { "cache-control": "no-store" });
        res.end();
        return;
      }
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    const notFound = () => reply(404, { error: "Nicht gefunden", code: "not_found" });
    void (async () => {
      const path = new URL(req.url ?? "/", "http://computers").pathname;
      if (req.method === "GET" && path === "/health") return reply(200, { status: "ok" });
      const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
      if (!timingSafeEqual(digest(auth), expected)) return reply(401, { error: "Nicht angemeldet", code: "unauthorized" });

      if (path === "/v1/info") return req.method === "GET" ? reply(200, manager.info()) : notFound();
      if (path === "/v1/computers") return req.method === "GET" ? reply(200, { computers: await manager.list() }) : notFound();
      const m = /^\/v1\/computers\/([^/]+)(\/stop)?$/.exec(path);
      if (!m) return notFound();
      const id = m[1]!;
      const route = m[2] ? (req.method === "POST" ? "stop" : null) : req.method === "GET" || req.method === "PUT" || req.method === "DELETE" ? req.method : null;
      if (!route) return notFound();
      if (!isComputerId(id)) throw invalid("id: UUID in Kleinbuchstaben erwartet.");

      switch (route) {
        case "GET":
          return reply(200, await manager.get(id));
        case "PUT":
          return reply(200, await manager.ensure(id, parseSpec(await readJson(req), manager.config)));
        case "stop":
          return reply(200, await manager.stop(id));
        case "DELETE":
          await manager.remove(id);
          return reply(204);
      }
    })().catch((err: unknown) => {
      if (err instanceof ManagerError) {
        // Nicht gelesener Rest des Bodys (z. B. über 16 KB): Verbindung danach schließen
        if (!req.complete) res.setHeader("connection", "close");
        return reply(err.status, { error: err.message, code: err.code });
      }
      console.error(err);
      reply(500, { error: "Interner Fehler", code: "internal" });
    });
  });
}
