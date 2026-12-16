import { spawn } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { connect, type Socket } from "node:net";

// Steuer-API des Computers (docs/computer-use.md §6.2). Ohne npm-Pakete, damit das Image nur Node braucht.

export type ScreenSize = { width: number; height: number };
/** Koordinaten immer in Bildschirmpixeln, Ursprung oben links (wie ComputerAction in packages/core). */
export type ComputerAction =
  | { type: "click"; x: number; y: number; button?: "left" | "middle" | "right"; count?: 1 | 2 | 3 }
  | { type: "move"; x: number; y: number }
  | { type: "drag"; fromX: number; fromY: number; toX: number; toY: number }
  | { type: "type"; text: string }
  | { type: "key"; keys: string }
  | { type: "scroll"; x: number; y: number; direction: "up" | "down" | "left" | "right"; amount?: number };
export type ExecResult = { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; truncated: boolean };

export type RunOptions = {
  /** Geht an stdin; ohne Angabe bleibt stdin leer. */
  input?: string;
  timeoutMs?: number;
  /** Höchstens so viele Bytes je Ausgabekanal, der Rest wird verworfen (`truncated`). */
  maxOutput?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
};
export type RunResult = { code: number | null; stdout: Buffer; stderr: Buffer; timedOut: boolean; truncated: boolean };
/** Startet ein Programm mit Argument-Array, nie über eine Shell. In Tests ersetzbar. */
export type Run = (file: string, args: string[], opts?: RunOptions) => Promise<RunResult>;

const BODY_LIMIT = 64 * 1024;
const ACTION_TIMEOUT_MS = 18_000;
const SCREENSHOT_TIMEOUT_MS = 12_000;
const SCREENSHOT_MAX_BYTES = 64 * 1024 * 1024;
const EXEC_OUTPUT_CHARS = 32_000;
const EXEC_CWD = "/home/computer";
const TEXT_MAX = 5000;
const KEY_COMBO = /^[A-Za-z0-9_]{1,32}(\+[A-Za-z0-9_]{1,32}){0,4}$/;
const BUTTONS = { left: "1", middle: "2", right: "3" } as const;
const WHEEL = { up: "4", down: "5", left: "6", right: "7" } as const;

/** Ungültige Eingabe des Aufrufers (400). */
export class InputError extends Error {}
/** Das X-Display antwortet noch nicht (503). */
class NotReady extends Error {
  constructor() {
    super("Der Bildschirm ist noch nicht bereit");
  }
}
/** xdotool oder import ist gescheitert (500). */
class CommandFailed extends Error {}

/**
 * Standard-`Run`: eigene Prozessgruppe, damit beim Zeitlimit auch Kindprozesse enden. Endet das Programm selbst, wird nach
 * kurzer Frist geantwortet, auch wenn im Hintergrund gestartete Prozesse die Ausgabe noch offen halten.
 */
export const runProcess: Run = (file, args, opts = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: opts.cwd,
      env: opts.env,
      detached: true,
      stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    const max = opts.maxOutput ?? Infinity;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const size = { out: 0, err: 0 };
    let truncated = false;
    let timedOut = false;
    let code: number | null = null;
    let done = false;
    const collect = (chunks: Buffer[], key: "out" | "err") => (chunk: Buffer) => {
      const room = max - size[key];
      if (room <= 0) return void (truncated = true);
      if (chunk.length > room) truncated = true;
      const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
      chunks.push(part);
      size[key] += part.length;
    };
    child.stdout!.on("data", collect(out, "out"));
    child.stderr!.on("data", collect(err, "err"));
    const killGroup = () => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        // Gruppe schon beendet
      }
    };
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killGroup();
        }, opts.timeoutMs)
      : undefined;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdout!.destroy();
      child.stderr!.destroy();
      resolve({ code: timedOut ? null : code, stdout: Buffer.concat(out), stderr: Buffer.concat(err), timedOut, truncated });
    };
    child.on("error", (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(e);
    });
    child.on("exit", (c) => {
      code = c;
      setTimeout(finish, 200).unref();
    });
    child.on("close", finish);
    if (opts.input !== undefined) {
      child.stdin!.on("error", () => {}); // Programm hat stdin nicht gelesen
      child.stdin!.end(opts.input);
    }
  });

// ---- Eingabeprüfung ----

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function coord(body: Record<string, unknown>, key: string, limit: number): number {
  const v = body[key];
  if (typeof v !== "number" || !Number.isInteger(v)) throw new InputError(`${key} muss eine ganze Zahl sein`);
  if (v < 0 || v >= limit) throw new InputError(`${key} muss zwischen 0 und ${limit - 1} liegen`);
  return v;
}

function oneOf<T extends string>(body: Record<string, unknown>, key: string, values: readonly T[], fallback?: T): T {
  const v = body[key];
  if (v === undefined && fallback !== undefined) return fallback;
  if (typeof v !== "string" || !values.includes(v as T)) throw new InputError(`${key} muss einer dieser Werte sein: ${values.join(", ")}`);
  return v as T;
}

function intIn(body: Record<string, unknown>, key: string, min: number, max: number, fallback: number): number {
  const v = body[key];
  if (v === undefined) return fallback;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new InputError(`${key} muss eine ganze Zahl von ${min} bis ${max} sein`);
  return v;
}

/** Prüft eine Aktion nach §6.2 gegen die Bildschirmgröße. Wirft InputError mit deutschem Text. */
export function parseAction(body: unknown, screen: ScreenSize): ComputerAction {
  if (!isObject(body)) throw new InputError("Aktion muss ein JSON-Objekt sein");
  const x = (k: string) => coord(body, k, screen.width);
  const y = (k: string) => coord(body, k, screen.height);
  switch (body.type) {
    case "click":
      return {
        type: "click",
        x: x("x"),
        y: y("y"),
        button: oneOf(body, "button", ["left", "middle", "right"] as const, "left"),
        count: intIn(body, "count", 1, 3, 1) as 1 | 2 | 3,
      };
    case "move":
      return { type: "move", x: x("x"), y: y("y") };
    case "drag":
      return { type: "drag", fromX: x("fromX"), fromY: y("fromY"), toX: x("toX"), toY: y("toY") };
    case "type": {
      const text = body.text;
      if (typeof text !== "string" || text.length < 1 || text.length > TEXT_MAX) throw new InputError(`text muss 1 bis ${TEXT_MAX} Zeichen lang sein`);
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) throw new InputError("text enthält Steuerzeichen");
      return { type: "type", text };
    }
    case "key":
      return { type: "key", keys: parseKeys(body.keys).join(" ") };
    case "scroll":
      return {
        type: "scroll",
        x: x("x"),
        y: y("y"),
        direction: oneOf(body, "direction", ["up", "down", "left", "right"] as const),
        amount: intIn(body, "amount", 1, 20, 3),
      };
    default:
      throw new InputError("type muss einer dieser Werte sein: click, move, drag, type, key, scroll");
  }
}

function parseKeys(v: unknown): string[] {
  if (typeof v !== "string") throw new InputError("keys muss ein Text sein");
  const combos = v.trim().split(/ +/).filter(Boolean);
  if (combos.length < 1 || combos.length > 10) throw new InputError("keys muss eine bis zehn Tastenkombinationen enthalten");
  const bad = combos.find((c) => !KEY_COMBO.test(c));
  if (bad) throw new InputError(`Ungültige Tastenkombination: ${bad.slice(0, 40)} (erwartet z. B. ctrl+l, Return, alt+Left)`);
  return combos;
}

// ---- Aufrufe von xdotool und import ----

export type Command = { file: string; args: string[]; input?: string };

/**
 * Zusätzliche Zeichen auf ungenutzten Keycodes (keycode → Zeichen). xdotool belegt Zeichen, die nicht im Keymap stehen,
 * nur für die Dauer eines Tastendrucks um; Firefox verliert oder vertauscht sie dabei. Deshalb belegt die Steuer-API vor
 * dem Tippen alle benötigten Nicht-ASCII-Zeichen per xmodmap fest und lässt sie belegt.
 */
export type Keymap = { pool: number[]; assigned: Map<number, string> };

/** Keycodes, die nur Multimedia-Tasten (XF86…) tragen: ohne echte Tastatur nutzlos. Leere Keycodes bleiben für xdotool. */
export function keymapPool(pke: string): number[] {
  const pool: number[] = [];
  for (const line of pke.split("\n")) {
    const m = /^keycode\s+(\d+) =(.*)$/.exec(line.trim());
    const syms = m?.[2]?.trim().split(/\s+/).filter((s) => s && s !== "NoSymbol") ?? [];
    if (m && syms.length > 0 && syms.every((s) => s.startsWith("XF86"))) pool.push(Number(m[1]));
  }
  return pool;
}

const keysym = (ch: string) => `U${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;
/** Im US-Keymap von Xvfb vorhanden: druckbares ASCII und Tab. */
const plain = (ch: string) => ch === "\t" || (ch >= " " && ch <= "~");

/** Befehle zum Tippen: Zeichen belegen (xmodmap), Text über stdin an xdotool, Zeilenumbrüche als Eingabetaste. */
export function typeCommands(text: string, keymap: Keymap): Command[] {
  const chars = [...text.replace(/\r\n?/g, "\n")];
  // Lange Texte schneller, damit das Zeitlimit reicht.
  const delay = String(Math.min(12, Math.max(2, Math.floor(10_000 / chars.length))));
  const capacity = keymap.pool.length;
  const commands: Command[] = [];
  let i = 0;
  while (i < chars.length) {
    // Abschnitt mit höchstens `capacity` verschiedenen Sonderzeichen
    const needed = new Set<string>();
    let end = i;
    for (; end < chars.length; end++) {
      const ch = chars[end]!;
      if (ch === "\n" || plain(ch) || needed.has(ch) || capacity === 0) continue;
      if (needed.size === capacity) break;
      needed.add(ch);
    }
    let remapped = false;
    if (needed.size > 0) {
      const present = new Set(keymap.assigned.values());
      const free = keymap.pool.filter((k) => !needed.has(keymap.assigned.get(k) ?? ""));
      const args: string[] = [];
      for (const ch of needed) {
        if (present.has(ch)) continue;
        const code = free.shift()!;
        keymap.assigned.set(code, ch);
        args.push("-e", `keycode ${code} = ${keysym(ch)} ${keysym(ch)}`);
      }
      if (args.length) {
        commands.push({ file: "xmodmap", args });
        remapped = true;
      }
    }
    // Nach dem Umbelegen kurz warten, bis Firefox den neuen Keymap kennt.
    let pause = remapped ? ["sleep", "0.15"] : [];
    const lines = chars.slice(i, end).join("").split("\n");
    lines.forEach((line, li) => {
      if (li > 0) commands.push({ file: "xdotool", args: [...pause.splice(0), "key", "Return"] });
      if (line) commands.push({ file: "xdotool", args: [...pause.splice(0), "type", "--delay", delay, "--file", "-"], input: line });
    });
    i = end;
  }
  return commands;
}

/** xdotool-Aufrufe für eine geprüfte Aktion. Text geht über stdin, nie durch eine Shell. */
export function actionCommands(action: ComputerAction, keymap: Keymap = { pool: [], assigned: new Map() }): Command[] {
  if (action.type === "type") return typeCommands(action.text, keymap);
  return [actionCommand(action)];
}

function actionCommand(action: Exclude<ComputerAction, { type: "type" }>): Command {
  const n = String;
  switch (action.type) {
    case "click":
      return { file: "xdotool", args: ["mousemove", n(action.x), n(action.y), "click", "--repeat", n(action.count ?? 1), "--delay", "80", BUTTONS[action.button ?? "left"]] };
    case "move":
      return { file: "xdotool", args: ["mousemove", n(action.x), n(action.y)] };
    case "drag": {
      const dist = Math.hypot(action.toX - action.fromX, action.toY - action.fromY);
      const steps = Math.min(40, Math.max(10, Math.ceil(dist / 40)));
      const args = ["mousemove", n(action.fromX), n(action.fromY), "mousedown", "1"];
      for (let i = 1; i <= steps; i++) {
        const px = Math.round(action.fromX + ((action.toX - action.fromX) * i) / steps);
        const py = Math.round(action.fromY + ((action.toY - action.fromY) * i) / steps);
        args.push("sleep", "0.02", "mousemove", n(px), n(py));
      }
      args.push("sleep", "0.05", "mouseup", "1");
      return { file: "xdotool", args };
    }
    case "key":
      return { file: "xdotool", args: ["key", "--clearmodifiers", "--delay", "60", ...action.keys.split(" ")] };
    case "scroll":
      return { file: "xdotool", args: ["mousemove", n(action.x), n(action.y), "click", "--repeat", n(action.amount ?? 3), "--delay", "40", WHEEL[action.direction]] };
  }
}

export type ScreenshotOptions = { format: "jpeg" | "png"; quality: number; maxWidth?: number };

/** Liest die Query von GET /screenshot. Wirft InputError. */
export function parseScreenshotQuery(params: URLSearchParams): ScreenshotOptions {
  const format = params.get("format") ?? "jpeg";
  if (format !== "jpeg" && format !== "png") throw new InputError("format muss jpeg oder png sein");
  const int = (key: string, min: number, max: number): number | undefined => {
    const raw = params.get(key);
    if (raw === null) return undefined;
    const v = Number(raw);
    if (!/^\d+$/.test(raw) || v < min || v > max) throw new InputError(`${key} muss eine ganze Zahl von ${min} bis ${max} sein`);
    return v;
  };
  return { format, quality: int("quality", 1, 95) ?? 70, maxWidth: int("maxWidth", 320, 3840) };
}

/** Größe des gelieferten Bildes: proportional auf maxWidth verkleinert, wenn der Bildschirm breiter ist. */
export function imageSize(screen: ScreenSize, maxWidth?: number): ScreenSize {
  if (!maxWidth || maxWidth >= screen.width) return screen;
  return { width: maxWidth, height: Math.max(1, Math.round((screen.height * maxWidth) / screen.width)) };
}

export function screenshotCommand(screen: ScreenSize, opts: ScreenshotOptions): Command {
  const image = imageSize(screen, opts.maxWidth);
  const args = ["-silent", "-window", "root"];
  if (image.width !== screen.width) args.push("-resize", `${image.width}x${image.height}!`);
  if (opts.format === "jpeg") args.push("-quality", String(opts.quality));
  else args.push("-depth", "8");
  args.push(`${opts.format}:-`);
  return { file: "import", args };
}

/** Kürzt auf EXEC_OUTPUT_CHARS Zeichen. */
function clip(buf: Buffer): { text: string; cut: boolean } {
  const text = buf.toString("utf8");
  return text.length > EXEC_OUTPUT_CHARS ? { text: text.slice(0, EXEC_OUTPUT_CHARS), cut: true } : { text, cut: false };
}

// ---- HTTP ----

const digest = (s: string) => createHash("sha256").update(s).digest();

/** Header, die an websockify gehen. Insbesondere nicht Authorization und Cookie. */
const VNC_HEADERS = ["sec-websocket-key", "sec-websocket-version", "sec-websocket-protocol", "sec-websocket-extensions"];

const STATUS_TEXT: Record<number, string> = { 401: "Unauthorized", 404: "Not Found", 426: "Upgrade Required", 502: "Bad Gateway" };

function rawReply(socket: Socket, status: number, body: object) {
  const json = JSON.stringify(body);
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? "Error"}\r\ncontent-type: application/json\r\ncache-control: no-store\r\n` +
      `content-length: ${Buffer.byteLength(json)}\r\nconnection: close\r\n\r\n${json}`,
  );
}

class BodyTooLarge extends Error {}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        req.removeAllListeners("data");
        req.resume();
        return reject(new BodyTooLarge());
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (size > BODY_LIMIT) return;
      const text = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(text.trim() ? JSON.parse(text) : undefined);
      } catch {
        reject(new InputError("Anfrage ist kein gültiges JSON"));
      }
    });
    req.on("error", reject);
  });
}

export type ControlServerOptions = {
  token: string;
  allowExec: boolean;
  run: Run;
  /** Port von websockify auf 127.0.0.1. */
  vncPort?: number;
  /** Bildschirmgröße laut COMPUTER_RESOLUTION. Ohne Angabe fragt die API das X-Display. */
  screen?: ScreenSize;
  /** Umgebung für /exec. Standard: process.env ohne COMPUTER_TOKEN, mit DISPLAY=:1. */
  execEnv?: NodeJS.ProcessEnv;
};

export function createControlServer(opts: ControlServerOptions): Server {
  const expected = digest(opts.token);
  const vncPort = opts.vncPort ?? 6080;
  const { COMPUTER_TOKEN: _, ...inherited } = process.env;
  const execEnv = opts.execEnv ?? { ...inherited, DISPLAY: ":1", HOME: EXEC_CWD };

  const authorized = (req: IncomingMessage) => {
    const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
    return timingSafeEqual(digest(auth), expected);
  };

  // Aktionen und Screenshots laufen nacheinander, damit sich xdotool-Aufrufe nicht vermischen.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  };

  // `ready` heißt: Das X-Display antwortet. Einmal bereit, bleibt es das (endet Xvfb, endet der Container).
  let display: ScreenSize | undefined;
  const probe = async (): Promise<ScreenSize | undefined> => {
    if (display) return display;
    try {
      const r = await opts.run("xdotool", ["getdisplaygeometry"], { timeoutMs: 2000 });
      const m = /^(\d+) (\d+)/.exec(r.stdout.toString("utf8").trim());
      if (r.code === 0 && m) display = { width: Number(m[1]), height: Number(m[2]) };
    } catch {
      // xdotool fehlt oder Display noch nicht da
    }
    return display;
  };
  const screen = async (): Promise<ScreenSize> => {
    const s = opts.screen ?? (await probe());
    if (!s) throw new NotReady();
    return s;
  };

  const keymap: Keymap = { pool: [], assigned: new Map() };
  let keymapLoaded = false;
  const loadKeymap = async () => {
    if (keymapLoaded) return;
    keymapLoaded = true;
    try {
      const r = await opts.run("xmodmap", ["-pke"], { timeoutMs: 5000 });
      if (r.code === 0) keymap.pool = keymapPool(r.stdout.toString("utf8"));
    } catch {
      // ohne xmodmap belegt xdotool selbst um (unzuverlässiger, aber besser als nichts)
    }
  };

  const runChecked = async (cmd: Command, timeoutMs: number, maxOutput?: number): Promise<Buffer> => {
    const r = await opts.run(cmd.file, cmd.args, { input: cmd.input, timeoutMs, maxOutput });
    if (r.timedOut) throw new CommandFailed(`${cmd.file}: Zeitlimit überschritten`);
    if (r.code !== 0) {
      const detail = r.stderr.toString("utf8").trim().split("\n")[0]?.slice(0, 300);
      throw new CommandFailed(`${cmd.file} ist gescheitert (Code ${r.code})${detail ? `: ${detail}` : ""}`);
    }
    // xdotool übergeht unbekannte Tastennamen mit Code 0: als Eingabefehler melden, sonst hält der Aufrufer sie für gedrückt
    const unknownKey = cmd.file === "xdotool" ? /No such key name '([^']{1,40})'/.exec(r.stderr.toString("utf8"))?.[1] : undefined;
    if (unknownKey) throw new InputError(`Unbekannte Taste: ${unknownKey} (erwartet z. B. Return, Escape, Tab, BackSpace, Page_Down, ctrl+l). Die übrigen Tasten wurden gedrückt.`);
    return r.stdout;
  };

  const server = createServer((req, res) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    void (async () => {
      const url = new URL(req.url ?? "/", "http://computer");
      const route = `${req.method} ${url.pathname}`;
      if (route === "GET /health") {
        const ready = (await probe()) !== undefined;
        return reply(200, { status: "ok", ready, screen: opts.screen ?? display ?? { width: 0, height: 0 }, exec: opts.allowExec });
      }
      if (!authorized(req)) return reply(401, { error: "Nicht angemeldet" });

      if (route === "GET /screenshot") {
        const shot = parseScreenshotQuery(url.searchParams);
        const size = await screen();
        const image = imageSize(size, shot.maxWidth);
        const data = await serial(() => runChecked(screenshotCommand(size, shot), SCREENSHOT_TIMEOUT_MS, SCREENSHOT_MAX_BYTES));
        res.writeHead(200, {
          "content-type": `image/${shot.format}`,
          "content-length": data.length,
          "x-screen-width": size.width,
          "x-screen-height": size.height,
          "x-image-width": image.width,
          "x-image-height": image.height,
          "cache-control": "no-store",
        });
        return void res.end(data);
      }
      if (route === "POST /action") {
        const body = await readBody(req);
        const action = parseAction(body, await screen());
        await serial(async () => {
          if (action.type === "type" && [...action.text].some((ch) => ch !== "\n" && ch !== "\r" && !plain(ch))) await loadKeymap();
          const started = Date.now();
          try {
            for (const cmd of actionCommands(action, keymap)) await runChecked(cmd, Math.max(1000, ACTION_TIMEOUT_MS - (Date.now() - started)));
          } catch (err) {
            keymap.assigned.clear(); // Stand unklar: beim nächsten Mal neu belegen
            throw err;
          }
        });
        return reply(200, { ok: true });
      }
      if (route === "POST /exec") {
        if (!opts.allowExec) return reply(403, { error: "Shell-Befehle sind für diesen Computer nicht erlaubt" });
        const body = await readBody(req);
        if (!isObject(body)) throw new InputError("Anfrage muss ein JSON-Objekt sein");
        const command = body.command;
        if (typeof command !== "string" || command.length < 1 || command.length > 4000) throw new InputError("command muss 1 bis 4000 Zeichen lang sein");
        const timeoutMs = intIn(body, "timeoutMs", 1000, 120_000, 30_000);
        const r = await opts.run("bash", ["-lc", command], { cwd: EXEC_CWD, env: execEnv, timeoutMs, maxOutput: EXEC_OUTPUT_CHARS * 4 });
        const stdout = clip(r.stdout);
        const stderr = clip(r.stderr);
        const result: ExecResult = {
          exitCode: r.timedOut ? null : r.code,
          stdout: stdout.text,
          stderr: stderr.text,
          timedOut: r.timedOut,
          truncated: r.truncated || stdout.cut || stderr.cut,
        };
        return reply(200, result);
      }
      if (url.pathname === "/vnc") return reply(426, { error: "Nur als WebSocket erreichbar" });
      return reply(404, { error: "Nicht gefunden" });
    })().catch((err: unknown) => {
      if (res.headersSent) return void res.destroy();
      if (err instanceof InputError) return reply(400, { error: err.message });
      if (err instanceof BodyTooLarge) return reply(413, { error: "Anfrage zu groß (höchstens 64 KB)" });
      if (err instanceof NotReady) return reply(503, { error: err.message });
      if (err instanceof CommandFailed) return reply(500, { error: err.message });
      console.error(err);
      reply(500, { error: "Interner Fehler" });
    });
  });

  // /vnc: nach der Token-Prüfung roh an websockify durchreichen. WebSocket-Rahmen werden nicht ausgewertet.
  server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
    socket.on("error", () => {});
    const path = new URL(req.url ?? "/", "http://computer").pathname;
    if (req.method !== "GET" || path !== "/vnc") return rawReply(socket, 404, { error: "Nicht gefunden" });
    if (!authorized(req)) return rawReply(socket, 401, { error: "Nicht angemeldet" });
    if ((req.headers.upgrade ?? "").toLowerCase() !== "websocket") return rawReply(socket, 426, { error: "Nur als WebSocket erreichbar" });

    const upstream = connect(vncPort, "127.0.0.1");
    let connected = false;
    upstream.on("connect", () => {
      connected = true;
      const lines = ["GET / HTTP/1.1", `Host: 127.0.0.1:${vncPort}`, "Upgrade: websocket", "Connection: Upgrade"];
      for (const name of VNC_HEADERS) {
        const value = req.headers[name];
        if (typeof value === "string") lines.push(`${name}: ${value}`);
      }
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => {
      if (!connected) return rawReply(socket, 502, { error: "Die Live-Ansicht ist nicht erreichbar" });
      socket.destroy();
    });
    upstream.on("close", () => socket.destroy());
    socket.on("close", () => upstream.destroy());
  });

  return server;
}
