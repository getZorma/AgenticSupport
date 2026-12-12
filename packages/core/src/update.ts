/**
 * Updates aus dem Dashboard: Prüfung auf neue Releases (GitHub) und Client für den Dienst `updater`.
 *
 * Der Server selbst hat keinen Zugriff auf Docker. Das Aktualisieren übernimmt der separate Dienst `updater`
 * (deploy/updater); der Server kann ihn nur bitten, das Update auf die neueste Version zu starten.
 */

/** „v1.2.3“, „1.2.3“, „1.2.3-rc.1“ → [1, 2, 3]; alles andere (z. B. „dev“) → null. */
export function parseVersion(v: string): number[] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Negativ, wenn a älter als b ist; null, wenn eine der Versionen unbekannt ist. */
export function compareVersions(a: string, b: string): number | null {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i]! - pb[i]!;
  return 0;
}

/** https://github.com/o/r/releases/latest/download → https://api.github.com/repos/o/r/releases/latest */
export function releaseApiUrl(releaseUrl: string): string | null {
  const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/releases\/latest(?:\/download)?\/?$/.exec(releaseUrl.trim());
  return m ? `https://api.github.com/repos/${m[1]}/${m[2]}/releases/latest` : null;
}

export type UpdateInfo = {
  /** Version des laufenden Images („dev“ außerhalb eines Releases). */
  current: string;
  /** Neueste veröffentlichte Version; null, solange sie nicht ermittelt werden konnte. */
  latest: string | null;
  /** Eine neuere Version als die laufende ist verfügbar. */
  available: boolean;
  notes: string | null;
  releaseUrl: string | null;
  publishedAt: string | null;
  checkedAt: string | null;
  /** Warum die Prüfung nicht möglich war (die zuletzt bekannte Version bleibt dann erhalten). */
  error: string | null;
};

export type UpdateChecker = {
  get(force?: boolean): Promise<UpdateInfo>;
};

type FetchLike = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const CHECK_TTL_MS = 6 * 60 * 60 * 1000;
const RETRY_AFTER_ERROR_MS = 10 * 60 * 1000;
const NOTES_LIMIT = 4000;

export function createUpdateChecker(opts: { current: string; releaseUrl: string | undefined; fetch?: FetchLike; now?: () => number }): UpdateChecker {
  const doFetch: FetchLike = opts.fetch ?? ((url, init) => fetch(url, init));
  const now = opts.now ?? Date.now;
  const api = opts.releaseUrl ? releaseApiUrl(opts.releaseUrl) : null;
  let info: UpdateInfo = { current: opts.current, latest: null, available: false, notes: null, releaseUrl: null, publishedAt: null, checkedAt: null, error: null };
  let validUntil = 0;
  let inflight: Promise<UpdateInfo> | undefined;

  const refresh = async (): Promise<UpdateInfo> => {
    if (!api) {
      info = { ...info, error: opts.releaseUrl ? "Die Update-Adresse dieser Installation wird nicht unterstützt." : "Für diese Installation ist keine Update-Adresse hinterlegt (Entwicklungs- oder Selbstbau-Installation)." };
      validUntil = Number.POSITIVE_INFINITY;
      return info;
    }
    try {
      const res = await doFetch(api, { headers: { accept: "application/vnd.github+json", "user-agent": "agenthelper-update-check" }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(res.status === 404 ? "Es gibt noch kein veröffentlichtes Release." : `GitHub antwortete mit Status ${res.status}`);
      const data = (await res.json()) as { tag_name?: unknown; body?: unknown; html_url?: unknown; published_at?: unknown };
      const tag = typeof data.tag_name === "string" ? data.tag_name.trim() : "";
      const latest = parseVersion(tag) ? tag.replace(/^v/, "") : null;
      if (!latest) throw new Error(`Unerwartete Release-Bezeichnung: ${tag || "leer"}`);
      const cmp = compareVersions(opts.current, latest);
      info = {
        current: opts.current,
        latest,
        available: cmp !== null && cmp < 0,
        notes: typeof data.body === "string" && data.body.trim() ? data.body.trim().slice(0, NOTES_LIMIT) : null,
        // Nur Links auf GitHub übernehmen – der Wert wird im Dashboard als Link angezeigt
        releaseUrl: typeof data.html_url === "string" && data.html_url.startsWith("https://github.com/") ? data.html_url : null,
        publishedAt: typeof data.published_at === "string" ? data.published_at : null,
        checkedAt: new Date(now()).toISOString(),
        error: null,
      };
      validUntil = now() + CHECK_TTL_MS;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      info = { ...info, checkedAt: new Date(now()).toISOString(), error: `Prüfung nicht möglich: ${reason}` };
      validUntil = now() + RETRY_AFTER_ERROR_MS;
    }
    return info;
  };

  return {
    get(force = false) {
      if (!force && now() < validUntil) return Promise.resolve(info);
      inflight ??= refresh().finally(() => (inflight = undefined));
      return inflight;
    },
  };
}

// ---- Dienst `updater` ------------------------------------------------------------------

export type UpdaterState = "idle" | "running" | "succeeded" | "failed";

export type UpdaterStatus = {
  state: UpdaterState;
  startedAt: string | null;
  finishedAt: string | null;
  /** Ausgabe des Updates (letzte Zeilen). */
  log: string;
};

export class UpdaterError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.status = status;
  }
}

export type UpdaterClient = {
  status(): Promise<UpdaterStatus>;
  apply(): Promise<void>;
};

export function createUpdaterClient(opts: { url: string; token: string; fetch?: typeof fetch }): UpdaterClient {
  const doFetch = opts.fetch ?? fetch;
  const call = async (method: "GET" | "POST", path: string): Promise<unknown> => {
    let res: Response;
    try {
      res = await doFetch(new URL(path, opts.url), { method, headers: { authorization: `Bearer ${opts.token}` }, signal: AbortSignal.timeout(8_000) });
    } catch {
      throw new UpdaterError("Der Updater-Dienst ist nicht erreichbar.");
    }
    const data = (await res.json().catch(() => ({}))) as { error?: unknown };
    if (!res.ok) throw new UpdaterError(typeof data.error === "string" ? data.error : `Updater antwortete mit Status ${res.status}`, res.status);
    return data;
  };
  return {
    status: async () => (await call("GET", "/status")) as UpdaterStatus,
    apply: async () => void (await call("POST", "/apply")),
  };
}
