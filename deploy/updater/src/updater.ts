import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";

export type UpdaterState = "idle" | "running" | "succeeded" | "failed";
export type UpdaterStatus = { state: UpdaterState; startedAt: string | null; finishedAt: string | null; log: string };

/** Führt `docker <args>` aus. */
export type Docker = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

export type UpdaterConfig = {
  /** Installations-Ordner auf dem Host (im Container unter demselben Pfad eingebunden, damit Compose die Bind Mounts findet). */
  dir: string;
  /** Image dieses Dienstes – damit läuft auch der Hilfs-Container des Updates. */
  image: string;
  /** Prüft, ob im Installations-Ordner eine ausführbare setup.sh liegt. */
  hasInstaller: (dir: string) => boolean;
  container?: string;
  socket?: string;
};

export class UpdaterBusyError extends Error {}
export class UpdaterSetupError extends Error {}

const LOG_LINES = 80;
const LOG_LIMIT = 8000;

/**
 * Skript des Hilfs-Containers. Er läuft als root; damit das Backup-Verzeichnis dem Benutzer der Installation
 * gehört (wie bei einem Aufruf von Hand), wird es danach umbenannt – der Exit-Code von setup.sh bleibt erhalten.
 */
export const HELPER_SCRIPT = [
  "./setup.sh update",
  "rc=$?",
  'owner=$(stat -c %u:%g .env 2>/dev/null) && [ -d backups ] && chown -R "$owner" backups',
  "exit $rc",
].join("; ");

export function createUpdater(docker: Docker, config: UpdaterConfig) {
  const name = config.container ?? "zorma-update";
  const socket = config.socket ?? "/var/run/docker.sock";

  async function status(): Promise<UpdaterStatus> {
    const inspect = await docker(["inspect", "--format", "{{json .State}}", name]);
    if (inspect.code !== 0) return { state: "idle", startedAt: null, finishedAt: null, log: "" };
    const st = JSON.parse(inspect.stdout) as { Running: boolean; ExitCode: number; StartedAt: string; FinishedAt: string };
    const logs = await docker(["logs", "--tail", String(LOG_LINES), name]);
    const log = (logs.stdout + logs.stderr).slice(-LOG_LIMIT);
    const finished = !st.Running && !st.FinishedAt.startsWith("0001-");
    return {
      state: st.Running ? "running" : st.ExitCode === 0 ? "succeeded" : "failed",
      startedAt: st.StartedAt.startsWith("0001-") ? null : st.StartedAt,
      finishedAt: finished ? st.FinishedAt : null,
      log,
    };
  }

  async function apply(): Promise<void> {
    if ((await status()).state === "running") throw new UpdaterBusyError("Ein Update läuft bereits.");
    if (!config.hasInstaller(config.dir)) {
      throw new UpdaterSetupError(`Im Installations-Ordner ${config.dir} liegt keine ausführbare setup.sh. Update bitte mit „./setup.sh update“ auf dem Server ausführen.`);
    }
    await docker(["rm", "-f", name]); // Rest eines früheren Updates
    const run = await docker([
      "run", "-d", "--name", name,
      "--label", "zorma.role=update-helper",
      "-v", `${socket}:/var/run/docker.sock`,
      "-v", `${config.dir}:${config.dir}`,
      "-w", config.dir,
      "--entrypoint", "bash",
      config.image,
      "-c", HELPER_SCRIPT,
    ]);
    if (run.code !== 0) throw new UpdaterSetupError(`Das Update konnte nicht gestartet werden: ${run.stderr.trim().split("\n").pop() ?? "unbekannter Fehler"}`);
  }

  return { status, apply };
}

const digest = (s: string) => createHash("sha256").update(s).digest();

export function createUpdaterServer(updater: ReturnType<typeof createUpdater>, token: string): Server {
  const expected = digest(token);
  return createServer((req, res) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    void (async () => {
      const path = new URL(req.url ?? "/", "http://updater").pathname;
      if (req.method === "GET" && path === "/health") return reply(200, { status: "ok" });
      const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
      if (!timingSafeEqual(digest(auth), expected)) return reply(401, { error: "Nicht angemeldet" });
      if (req.method === "GET" && path === "/status") return reply(200, await updater.status());
      if (req.method === "POST" && path === "/apply") {
        await updater.apply();
        return reply(202, { ok: true });
      }
      return reply(404, { error: "Nicht gefunden" });
    })().catch((err: unknown) => {
      if (err instanceof UpdaterBusyError) return reply(409, { error: err.message });
      if (err instanceof UpdaterSetupError) return reply(500, { error: err.message });
      console.error(err);
      reply(500, { error: "Interner Fehler" });
    });
  });
}
