/**
 * Client der Steuer-API im Computer-Container (docs/computer-use.md §6.2): Zustand, Screenshot, Maus- und Tastaturaktionen,
 * Shell-Befehle. Die Steuer-API ist zustandslos; Koordinaten sind hier immer Bildschirmpixel.
 */

export type ScreenSize = { width: number; height: number };
export type ComputerHealth = { ready: boolean; screen: ScreenSize; exec: boolean };
export type Screenshot = {
  data: Buffer;
  /** Laut Content-Type der Antwort, nicht laut Anfrage (der Fake liefert immer PNG). */
  mimeType: "image/jpeg" | "image/png";
  /** Echte Bildschirmgröße. */
  screen: ScreenSize;
  /** Größe des gelieferten Bildes (kleiner, wenn skaliert). */
  image: ScreenSize;
};
/** Koordinaten immer in Bildschirmpixeln, Ursprung oben links. */
export type ComputerAction =
  | { type: "click"; x: number; y: number; button?: "left" | "middle" | "right"; count?: 1 | 2 | 3 }
  | { type: "move"; x: number; y: number }
  | { type: "drag"; fromX: number; fromY: number; toX: number; toY: number }
  | { type: "type"; text: string }
  | { type: "key"; keys: string }
  | { type: "scroll"; x: number; y: number; direction: "up" | "down" | "left" | "right"; amount?: number };
export type ExecResult = { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; truncated: boolean };

export class ComputerControlError extends Error {
  /** HTTP-Status der Steuer-API. null: nicht erreichbar oder Zeitlimit. */
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "ComputerControlError";
    this.status = status;
  }
}

/** Client der Steuer-API eines laufenden Computers (§6.2). Austauschbar für Tests. */
export interface ComputerControlClient {
  health(): Promise<ComputerHealth>;
  screenshot(opts?: { format?: "jpeg" | "png"; maxWidth?: number; quality?: number }): Promise<Screenshot>;
  action(action: ComputerAction): Promise<void>;
  exec(command: string, timeoutMs?: number): Promise<ExecResult>;
}

const HEALTH_TIMEOUT_MS = 3_000;
const SCREENSHOT_TIMEOUT_MS = 15_000;
const ACTION_TIMEOUT_MS = 20_000;
/** Standard der Steuer-API für /exec. */
const EXEC_DEFAULT_TIMEOUT_MS = 30_000;
const EXEC_GRACE_MS = 5_000;

const positiveInt = (v: unknown): number | undefined => {
  const n = typeof v === "string" && v.trim() ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isInteger(n) && n > 0 ? n : undefined;
};

const size = (v: unknown): ScreenSize | undefined => {
  const o = v as { width?: unknown; height?: unknown } | null | undefined;
  const width = positiveInt(o?.width);
  const height = positiveInt(o?.height);
  return width && height ? { width, height } : undefined;
};

/** Zeitlimit: health 3 s, screenshot 15 s, action 20 s, exec = timeoutMs + 5 s. */
export function createComputerControlClient(opts: { url: string; token: string; fetch?: typeof fetch }): ComputerControlClient {
  const base = opts.url.replace(/\/+$/, "");
  const doFetch = opts.fetch ?? fetch;

  async function request(path: string, timeoutMs: number, init: { method?: string; body?: unknown } = {}): Promise<Response> {
    const headers: Record<string, string> = { authorization: `Bearer ${opts.token}` };
    if (init.body !== undefined) headers["content-type"] = "application/json";
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method: init.method ?? "GET",
        headers,
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      throw new ComputerControlError(
        timedOut ? `Die Steuer-API hat nicht innerhalb von ${Math.round(timeoutMs / 1000)} s geantwortet` : `Die Steuer-API ist nicht erreichbar (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    if (!res.ok) {
      let message = `Die Steuer-API meldet HTTP ${res.status}`;
      try {
        const body = (await res.json()) as { error?: unknown };
        if (typeof body?.error === "string" && body.error.trim()) message = body.error.trim();
      } catch {
        // kein JSON: allgemeiner Text
      }
      throw new ComputerControlError(message, res.status);
    }
    return res;
  }

  async function json(res: Response): Promise<Record<string, unknown>> {
    try {
      const body: unknown = await res.json();
      if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
    } catch {
      // fällt unten auf den Fehler
    }
    throw new ComputerControlError("Die Steuer-API hat eine ungültige Antwort geliefert", res.status);
  }

  return {
    async health() {
      const body = await json(await request("/health", HEALTH_TIMEOUT_MS));
      const screen = size(body.screen);
      if (!screen) throw new ComputerControlError("Die Steuer-API hat keine Bildschirmgröße gemeldet", 200);
      return { ready: body.ready === true, screen, exec: body.exec === true };
    },

    async screenshot(o = {}) {
      const query = new URLSearchParams();
      if (o.format) query.set("format", o.format);
      if (o.maxWidth !== undefined) query.set("maxWidth", String(Math.round(o.maxWidth)));
      if (o.quality !== undefined) query.set("quality", String(Math.round(o.quality)));
      const qs = query.toString();
      const res = await request(`/screenshot${qs ? `?${qs}` : ""}`, SCREENSHOT_TIMEOUT_MS);
      const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (type !== "image/jpeg" && type !== "image/png") throw new ComputerControlError(`Die Steuer-API hat kein Bild geliefert (${type || "ohne Content-Type"})`, res.status);
      const screen = size({ width: res.headers.get("x-screen-width"), height: res.headers.get("x-screen-height") });
      if (!screen) throw new ComputerControlError("Die Steuer-API hat keine Bildschirmgröße gemeldet", res.status);
      const image = size({ width: res.headers.get("x-image-width"), height: res.headers.get("x-image-height") }) ?? screen;
      let data: Buffer;
      try {
        data = Buffer.from(await res.arrayBuffer());
      } catch (err) {
        throw new ComputerControlError(`Der Screenshot konnte nicht gelesen werden (${err instanceof Error ? err.message : String(err)})`);
      }
      if (data.length === 0) throw new ComputerControlError("Die Steuer-API hat ein leeres Bild geliefert", res.status);
      return { data, mimeType: type, screen, image };
    },

    async action(action) {
      await request("/action", ACTION_TIMEOUT_MS, { method: "POST", body: action });
    },

    async exec(command, timeoutMs) {
      const res = await request("/exec", (timeoutMs ?? EXEC_DEFAULT_TIMEOUT_MS) + EXEC_GRACE_MS, {
        method: "POST",
        body: timeoutMs === undefined ? { command } : { command, timeoutMs },
      });
      const body = await json(res);
      return {
        exitCode: typeof body.exitCode === "number" ? body.exitCode : null,
        stdout: typeof body.stdout === "string" ? body.stdout : "",
        stderr: typeof body.stderr === "string" ? body.stderr : "",
        timedOut: body.timedOut === true,
        truncated: body.truncated === true,
      };
    },
  };
}
