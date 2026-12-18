/**
 * Fake-Computer für Entwicklung und Tests: die Steuer-API aus docs/computer-use.md §6.2 ohne X11 und ohne Abhängigkeiten.
 *  - /health: bereit, Bildschirm 1280×800 (einstellbar)
 *  - /screenshot: immer ein gültiges PNG (einfarbige Fläche, am letzten Klick ein Quadrat); maxWidth wird beachtet
 *  - /action: prüft die Eingabe wie die echte Steuer-API (400) und merkt sich die Aktion in `actions`
 *  - /exec: führt nichts aus, antwortet „fake: <Befehl>“; ohne Erlaubnis 403
 *  - /vnc: 501 – keine Live-Ansicht
 * Start: node tools/fake-computer.ts  (PORT = 11700, FAKE_COMPUTER_TOKEN – leer: jedes Bearer-Token gilt, FAKE_COMPUTER_ALLOW_EXEC = 1)
 * Als Modul importierbar (createFakeComputer), ohne dass ein Port geöffnet wird.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { crc32, deflateSync } from "node:zlib";
import { createHash, timingSafeEqual } from "node:crypto";
import type { ComputerAction } from "../packages/core/src/computer-control.ts";

export type FakeComputer = {
  server: Server;
  /** Alle angenommenen Aktionen und Befehle in Reihenfolge. */
  actions: (ComputerAction | { type: "exec"; command: string })[];
  /** Anzahl der gelieferten Screenshots. */
  screenshots: number;
  /** Zeitlimit (timeoutMs) jedes angenommenen /exec-Aufrufs, in derselben Reihenfolge wie die exec-Einträge in `actions`. */
  execTimeouts: (number | undefined)[];
};

const MAX_BODY = 64 * 1024;
const KEYS = /^[A-Za-z0-9_]{1,32}(\+[A-Za-z0-9_]{1,32}){0,4}$/;
const BUTTONS = ["left", "middle", "right"];
const DIRECTIONS = ["up", "down", "left", "right"];

/** Eingabefehler: wird zu 400 mit dem Text als Fehlermeldung. */
class BadRequest extends Error {}

// ---- PNG ----------------------------------------------------------------------------

const BACKGROUND = [0xdd, 0xe3, 0xea] as const;
const MARKER = [0xd6, 0x2f, 0x2f] as const;

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** Gültiges RGB-PNG: einfarbige Fläche, optional ein Quadrat um (mx, my) mit Kantenlänge `size` (alles in Bildpixeln). */
function makePng(width: number, height: number, marker?: { x: number; y: number; size: number }): Buffer {
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const row = y * stride; // Filterbyte 0 (keiner) steht schon durch alloc
    const inRow = marker && Math.abs(y - marker.y) <= marker.size / 2;
    for (let x = 0; x < width; x++) {
      const c = inRow && Math.abs(x - marker!.x) <= marker!.size / 2 ? MARKER : BACKGROUND;
      raw.set(c, row + 1 + x * 3);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8); // 8 Bit, RGB, Standardverfahren
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// ---- Eingabeprüfung (wie §6.2) -------------------------------------------------------

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function intIn(v: unknown, name: string, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new BadRequest(`${name}: ganze Zahl von ${min} bis ${max} erwartet`);
  return v;
}

/** Prüft eine Aktion und liefert sie ohne ergänzte Standardwerte zurück. */
function parseAction(body: unknown, screen: { width: number; height: number }): ComputerAction {
  if (!isObject(body)) throw new BadRequest("Aktion muss ein JSON-Objekt sein");
  const x = (v: unknown, name = "x") => intIn(v, name, 0, screen.width - 1);
  const y = (v: unknown, name = "y") => intIn(v, name, 0, screen.height - 1);
  switch (body.type) {
    case "click": {
      const a: ComputerAction = { type: "click", x: x(body.x), y: y(body.y) };
      if (body.button !== undefined) {
        if (typeof body.button !== "string" || !BUTTONS.includes(body.button)) throw new BadRequest("button: left, middle oder right erwartet");
        a.button = body.button as "left" | "middle" | "right";
      }
      if (body.count !== undefined) a.count = intIn(body.count, "count", 1, 3) as 1 | 2 | 3;
      return a;
    }
    case "move":
      return { type: "move", x: x(body.x), y: y(body.y) };
    case "drag":
      return { type: "drag", fromX: x(body.fromX, "fromX"), fromY: y(body.fromY, "fromY"), toX: x(body.toX, "toX"), toY: y(body.toY, "toY") };
    case "type":
      if (typeof body.text !== "string" || body.text.length < 1 || body.text.length > 5000) throw new BadRequest("text: 1 bis 5000 Zeichen erwartet");
      return { type: "type", text: body.text };
    case "key": {
      const keys = typeof body.keys === "string" ? body.keys.split(" ") : [];
      if (keys.length < 1 || keys.length > 10 || !keys.every((k) => KEYS.test(k))) throw new BadRequest("keys: eine bis zehn Tastenkombinationen erwartet, z. B. ctrl+l");
      return { type: "key", keys: body.keys as string };
    }
    case "scroll": {
      if (typeof body.direction !== "string" || !DIRECTIONS.includes(body.direction)) throw new BadRequest("direction: up, down, left oder right erwartet");
      const a: ComputerAction = { type: "scroll", x: x(body.x), y: y(body.y), direction: body.direction as "up" | "down" | "left" | "right" };
      if (body.amount !== undefined) a.amount = intIn(body.amount, "amount", 1, 20);
      return a;
    }
    default:
      throw new BadRequest("type: unbekannte Aktion");
  }
}

// ---- Server --------------------------------------------------------------------------

const sha = (s: string) => createHash("sha256").update(s).digest();

export function createFakeComputer(opts: { token?: string; width?: number; height?: number; allowExec?: boolean } = {}): FakeComputer {
  const width = opts.width ?? 1280;
  const height = opts.height ?? 800;
  const token = opts.token ?? "";
  const allowExec = opts.allowExec ?? false;
  const screen = { width, height };
  const state: FakeComputer = { server: undefined as unknown as Server, actions: [], screenshots: 0, execTimeouts: [] };
  let lastClick: { x: number; y: number } | undefined;
  const cache = new Map<string, Buffer>();
  // Aktionen und Screenshots laufen nacheinander wie in der echten Steuer-API
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => T | Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => undefined);
    return next;
  };

  const authorized = (req: IncomingMessage): boolean => {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? "");
    if (!m) return false;
    return !token || timingSafeEqual(sha(m[1]!), sha(token));
  };

  const send = (res: ServerResponse, status: number, data: unknown) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(data));
  };

  async function readJson(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > MAX_BODY) throw new BadRequest("Anfrage zu groß");
      chunks.push(c as Buffer);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new BadRequest("Ungültiges JSON");
    }
  }

  function screenshot(url: URL, res: ServerResponse) {
    const format = url.searchParams.get("format") ?? "jpeg";
    if (format !== "jpeg" && format !== "png") throw new BadRequest("format: jpeg oder png erwartet");
    const quality = url.searchParams.get("quality");
    if (quality !== null && !(/^\d+$/.test(quality) && Number(quality) >= 1 && Number(quality) <= 95)) throw new BadRequest("quality: 1 bis 95 erwartet");
    const mw = url.searchParams.get("maxWidth");
    if (mw !== null && !(/^\d+$/.test(mw) && Number(mw) >= 320 && Number(mw) <= 3840)) throw new BadRequest("maxWidth: 320 bis 3840 erwartet");
    const imgW = mw !== null && Number(mw) < width ? Number(mw) : width;
    const imgH = imgW === width ? height : Math.max(1, Math.round((height * imgW) / width));
    const scale = imgW / width;
    const marker = lastClick ? { x: Math.round(lastClick.x * scale), y: Math.round(lastClick.y * scale), size: Math.max(4, Math.round(24 * scale)) } : undefined;
    // Gleiche Bilder wiederverwenden (Erzeugen kostet bei großen Bildschirmen einige Millisekunden)
    const key = `${imgW}x${imgH}@${marker ? `${marker.x},${marker.y},${marker.size}` : "-"}`;
    let png = cache.get(key);
    if (!png) {
      if (cache.size >= 8) cache.clear();
      cache.set(key, (png = makePng(imgW, imgH, marker)));
    }
    state.screenshots++;
    res.writeHead(200, {
      "content-type": "image/png", // der Fake liefert immer PNG
      "content-length": png.length,
      "cache-control": "no-store",
      "x-screen-width": String(width),
      "x-screen-height": String(height),
      "x-image-width": String(imgW),
      "x-image-height": String(imgH),
    });
    res.end(png);
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://fake");
      const route = `${req.method} ${url.pathname}`;
      if (route === "GET /health") return send(res, 200, { status: "ok", ready: true, screen, exec: allowExec });
      if (!authorized(req)) return send(res, 401, { error: "Nicht angemeldet" });
      switch (route) {
        case "GET /screenshot":
          return await serial(() => screenshot(url, res));
        case "POST /action": {
          const action = parseAction(await readJson(req), screen);
          await serial(() => {
            state.actions.push(action);
            if (action.type === "click") lastClick = { x: action.x, y: action.y };
          });
          return send(res, 200, { ok: true });
        }
        case "POST /exec": {
          if (!allowExec) return send(res, 403, { error: "Shell-Befehle sind für diesen Computer nicht erlaubt" });
          const body = await readJson(req);
          if (!isObject(body) || typeof body.command !== "string" || body.command.length < 1 || body.command.length > 4000) throw new BadRequest("command: 1 bis 4000 Zeichen erwartet");
          if (body.timeoutMs !== undefined) intIn(body.timeoutMs, "timeoutMs", 1000, 120_000);
          state.actions.push({ type: "exec", command: body.command });
          state.execTimeouts.push(typeof body.timeoutMs === "number" ? body.timeoutMs : undefined);
          return send(res, 200, { exitCode: 0, stdout: `fake: ${body.command}`, stderr: "", timedOut: false, truncated: false });
        }
        case "GET /vnc":
          return send(res, 501, { error: "Der Fake-Computer hat keine Live-Ansicht" });
        default:
          return send(res, 404, { error: "Nicht gefunden" });
      }
    } catch (err) {
      if (err instanceof BadRequest) return send(res, 400, { error: err.message });
      send(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  // WebSocket-Upgrade auf /vnc: Anmeldung prüfen, dann 501 statt Verbindung
  server.on("upgrade", (req, socket) => {
    const ok = new URL(req.url ?? "/", "http://fake").pathname === "/vnc";
    const [status, text, error] = !ok ? [404, "Not Found", "Nicht gefunden"] : !authorized(req) ? [401, "Unauthorized", "Nicht angemeldet"] : [501, "Not Implemented", "Der Fake-Computer hat keine Live-Ansicht"];
    const body = JSON.stringify({ error });
    socket.end(`HTTP/1.1 ${status} ${text}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
  });

  state.server = server;
  return state;
}

if (import.meta.main) {
  const PORT = Number(process.env.PORT ?? 11700);
  const token = process.env.FAKE_COMPUTER_TOKEN ?? "";
  const allowExec = /^(1|true)$/i.test(process.env.FAKE_COMPUTER_ALLOW_EXEC ?? "");
  const fake = createFakeComputer({ token, allowExec });
  fake.server.listen(PORT, () =>
    console.log(`Fake-Computer auf http://0.0.0.0:${PORT} (${token ? "mit Bearer-Token" : "jedes Bearer-Token gilt"}, Shell ${allowExec ? "erlaubt" : "aus"})`),
  );
}
