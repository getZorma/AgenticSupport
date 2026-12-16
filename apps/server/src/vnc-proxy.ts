import { request, STATUS_CODES, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { ComputerManagerError, sqlComputerStore } from "@zorma/core";
import type { AppDeps } from "./app.ts";
import { SESSION_COOKIE, sessionUserByToken } from "./auth.ts";

/**
 * Live-Ansicht eines Computers (docs/computer-use.md §8.1): reicht den WebSocket des Dashboards an die Steuer-API im
 * Container durch. Nur für Admin-Sitzungen gleicher Herkunft; Cookies und Authorization des Browsers gehen nicht weiter,
 * das Token des Computers bleibt auf dem Server, und aus der Antwort des Computers kommen nur die Header des Handshakes
 * zurück. WebSocket-Rahmen werden nicht ausgewertet.
 */
export type VncProxy = { /** Anzahl offener Live-Ansichten dieses Computers. */ viewers(computerId: string): number; close(): void };

const PATH = /^\/api\/v1\/computers\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/vnc$/;
/** Diese Header des Browsers gehen an die Steuer-API, sonst keine. */
const FORWARDED = ["sec-websocket-key", "sec-websocket-version", "sec-websocket-protocol", "sec-websocket-extensions"] as const;
/**
 * Nur diese Header der 101-Antwort gehen an den Browser. Der Computer ist nicht vertrauenswürdig: Er soll über die Antwort
 * weder Cookies setzen noch sonst etwas an der Herkunft des Dashboards ändern können.
 */
const RETURNED = new Set(["upgrade", "connection", "sec-websocket-accept", "sec-websocket-protocol", "sec-websocket-extensions"]);
const TOUCH_MS = 30_000;
/** Danach wird getrennt; das Dashboard verbindet neu, die Sitzung wird dabei neu geprüft. */
const MAX_MS = 30 * 60_000;
const CONNECT_TIMEOUT_MS = 10_000;

class Reject extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Normale HTTP-Antwort mit JSON auf dem rohen Socket, danach schließen. */
function refuse(socket: Duplex, status: number, message: string): void {
  if (socket.destroyed) return;
  const json = JSON.stringify({ error: message });
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ""}\r\n` +
      "content-type: application/json; charset=utf-8\r\n" +
      `content-length: ${Buffer.byteLength(json)}\r\n` +
      "cache-control: no-store\r\nconnection: close\r\n\r\n" +
      json,
  );
}

function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim() || undefined;
  }
  return undefined;
}

/** Origin muss vorhanden sein und zum Host passen (hinter einem Reverse Proxy: X-Forwarded-Host). */
function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  const host = (req.headers["x-forwarded-host"] as string | undefined) ?? req.headers.host;
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export function attachVncProxy(server: Server, deps: Pick<AppDeps, "sql" | "settings" | "computers">): VncProxy {
  const store = deps.computers?.store ?? sqlComputerStore(deps.sql, deps.settings.secrets);
  /** Offene Verbindungen je Computer, mit Aufräumfunktion. */
  const open = new Map<string, Set<() => void>>();

  /** Prüft die Anfrage und liefert Adresse der Steuer-API und Token. Wirft Reject. */
  const authorize = async (req: IncomingMessage, id: string) => {
    if (!sameOrigin(req)) throw new Reject(403, "Ungültige Herkunft");
    const me = await sessionUserByToken(deps.sql, deps.settings, readCookie(req.headers.cookie, SESSION_COOKIE));
    if (!me) throw new Reject(401, "Bitte anmelden");
    if (!deps.computers) throw new Reject(409, "Computer sind nicht konfiguriert.");
    if (!(await store.get(id))) throw new Reject(404, "Computer nicht gefunden");
    let controlUrl: string | null;
    try {
      const managed = await deps.computers.manager.get(id);
      controlUrl = managed.state === "running" ? managed.controlUrl : null;
    } catch (err) {
      if (err instanceof ComputerManagerError && err.status === null) throw new Reject(502, "Der Computer-Dienst ist nicht erreichbar.");
      throw new Reject(502, `Der Computer-Dienst meldet einen Fehler: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!controlUrl) throw new Reject(409, "Der Computer läuft nicht");
    return { controlUrl, token: await store.token(id) };
  };

  /** Baut die Verbindung zu `GET /vnc` der Steuer-API auf; liefert die rohe 101-Antwort und den Socket. */
  const connect = (req: IncomingMessage, controlUrl: string, token: string) =>
    new Promise<{ head: string; upstream: Duplex; upstreamHead: Buffer }>((resolve, reject) => {
      const target = new URL("/vnc", controlUrl);
      const headers: Record<string, string> = { connection: "Upgrade", upgrade: "websocket", authorization: `Bearer ${token}` };
      for (const name of FORWARDED) {
        const value = req.headers[name];
        if (typeof value === "string") headers[name] = value;
      }
      const upstreamReq = request({ hostname: target.hostname, port: target.port || 80, path: target.pathname, method: "GET", headers });
      // Eigenes Zeitlimit nur für den Aufbau: Die Option `timeout` bliebe am Socket und träfe später die ruhende Live-Ansicht
      const timer = setTimeout(() => upstreamReq.destroy(new Reject(502, "Die Live-Ansicht des Computers antwortet nicht (Zeitlimit).")), CONNECT_TIMEOUT_MS);
      upstreamReq.on("close", () => clearTimeout(timer));
      upstreamReq.on("upgrade", (res, upstream, upstreamHead) => {
        clearTimeout(timer);
        // 101 der Steuer-API an den Browser, aber nur mit den Headern des WebSocket-Handshakes
        const lines = [`HTTP/1.1 101 ${STATUS_CODES[101]}`];
        for (let i = 0; i < res.rawHeaders.length; i += 2) {
          if (RETURNED.has(res.rawHeaders[i]!.toLowerCase())) lines.push(`${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}`);
        }
        resolve({ head: `${lines.join("\r\n")}\r\n\r\n`, upstream, upstreamHead });
      });
      upstreamReq.on("response", (res) => {
        res.resume();
        reject(new Reject(502, `Die Live-Ansicht des Computers antwortet nicht (Status ${res.statusCode}).`));
      });
      upstreamReq.on("error", (err) => reject(err instanceof Reject ? err : new Reject(502, "Die Live-Ansicht des Computers ist nicht erreichbar.")));
      upstreamReq.end();
    });

  const handle = async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const id = PATH.exec(path)?.[1];
    if (!id) return refuse(socket, 404, "Nicht gefunden");
    if ((req.headers.upgrade ?? "").toLowerCase() !== "websocket") return refuse(socket, 400, "Nur WebSocket erlaubt");

    let link: Awaited<ReturnType<typeof connect>>;
    try {
      const { controlUrl, token } = await authorize(req, id);
      if (socket.destroyed) return;
      link = await connect(req, controlUrl, token);
    } catch (err) {
      if (!(err instanceof Reject)) console.warn("[computer] Live-Ansicht fehlgeschlagen:", err instanceof Error ? err.message : err);
      return err instanceof Reject ? refuse(socket, err.status, err.message) : refuse(socket, 500, "Interner Fehler");
    }
    const { upstream } = link;
    if (socket.destroyed) return void upstream.destroy();

    const touch = () => void store.touch(id).catch(() => {});
    const timer = setInterval(touch, TOUCH_MS);
    const limit = setTimeout(() => cleanup(), MAX_MS);
    timer.unref();
    limit.unref();
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      clearTimeout(limit);
      socket.destroy();
      upstream.destroy();
      const set = open.get(id);
      set?.delete(cleanup);
      if (set && !set.size) open.delete(id);
      touch();
    };
    const set = open.get(id) ?? new Set();
    set.add(cleanup);
    open.set(id, set);

    upstream.on("error", cleanup);
    upstream.on("close", cleanup);
    socket.on("close", cleanup);
    socket.on("error", cleanup);

    socket.write(link.head);
    if (link.upstreamHead.length) socket.write(link.upstreamHead);
    if (head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
    touch();
  };

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    handle(req, socket, head).catch((err) => {
      console.warn("[computer] Live-Ansicht fehlgeschlagen:", err instanceof Error ? err.message : err);
      refuse(socket, 500, "Interner Fehler");
    });
  };
  server.on("upgrade", onUpgrade);

  return {
    viewers: (computerId) => open.get(computerId)?.size ?? 0,
    close: () => {
      server.off("upgrade", onUpgrade);
      for (const set of [...open.values()]) for (const cleanup of [...set]) cleanup();
    },
  };
}
