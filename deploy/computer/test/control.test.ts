import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer as createTcpServer, connect, type AddressInfo, type Server as TcpServer, type Socket } from "node:net";
import type { Server } from "node:http";
import {
  actionCommands,
  keymapPool,
  typeCommands,
  createControlServer,
  imageSize,
  InputError,
  parseAction,
  parseScreenshotQuery,
  runProcess,
  screenshotCommand,
  type Command,
  type ControlServerOptions,
  type Keymap,
  type Run,
  type RunOptions,
  type RunResult,
} from "../src/control.ts";

const TOKEN = "t".repeat(40);
const SCREEN = { width: 1280, height: 800 };
const AUTH = { authorization: `Bearer ${TOKEN}` };

type Call = { file: string; args: string[]; opts?: RunOptions };

/** Run-Attrappe: merkt sich die Aufrufe; `answer` liefert das Ergebnis je Aufruf. */
function fakeRun(answer: (c: Call) => Partial<RunResult> = () => ({})) {
  const calls: Call[] = [];
  const run: Run = async (file, args, opts) => {
    const call = { file, args, opts };
    calls.push(call);
    if (file === "xdotool" && args[0] === "getdisplaygeometry") return result({ stdout: Buffer.from("1280 800\n") });
    return result(answer(call));
  };
  return { run, calls };
}
const result = (r: Partial<RunResult>): RunResult => ({ code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, truncated: false, ...r });

async function start(opts: Partial<ControlServerOptions> & { run: Run }) {
  const server = createControlServer({ token: TOKEN, allowExec: false, ...opts });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, base, port: (server.address() as AddressInfo).port };
}
const post = (base: string, path: string, body: unknown, headers: Record<string, string> = AUTH) =>
  fetch(base + path, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
const close = (s: Server | TcpServer) => new Promise<void>((r) => s.close(() => r()));

// ---- Prüfung der Eingaben ----

test("parseAction: Koordinaten müssen ganze Zahlen innerhalb des Bildschirms sein", () => {
  assert.deepEqual(parseAction({ type: "click", x: 0, y: 799 }, SCREEN), { type: "click", x: 0, y: 799, button: "left", count: 1 });
  assert.deepEqual(parseAction({ type: "move", x: 1279, y: 0 }, SCREEN), { type: "move", x: 1279, y: 0 });
  for (const bad of [
    { type: "click", x: 1280, y: 10 },
    { type: "click", x: -1, y: 10 },
    { type: "click", x: 10, y: 800 },
    { type: "click", x: 10.5, y: 10 },
    { type: "click", x: "10", y: 10 },
    { type: "move", x: 10 },
    { type: "drag", fromX: 0, fromY: 0, toX: 2000, toY: 0 },
    { type: "scroll", x: 1, y: 1, direction: "diagonal" },
    { type: "scroll", x: 1, y: 1, direction: "down", amount: 21 },
    { type: "click", x: 1, y: 1, button: "back" },
    { type: "click", x: 1, y: 1, count: 4 },
    { type: "explode" },
    null,
    [1, 2],
  ]) {
    assert.throws(() => parseAction(bad, SCREEN), InputError, JSON.stringify(bad));
  }
});

test("parseAction: keys nach Muster, eine bis zehn Kombinationen", () => {
  assert.deepEqual(parseAction({ type: "key", keys: " ctrl+l  Return " }, SCREEN), { type: "key", keys: "ctrl+l Return" });
  assert.deepEqual(parseAction({ type: "key", keys: "alt+Left Page_Down ctrl+shift+alt+super+t" }, SCREEN).type, "key");
  for (const keys of ["", "   ", "ctrl+", "+a", "a;b", "$(reboot)", "a+b+c+d+e+f", "x".repeat(33), Array(11).fill("a").join(" "), 5]) {
    assert.throws(() => parseAction({ type: "key", keys }, SCREEN), /keys|Tastenkombination/, String(keys));
  }
});

test("parseAction: text 1 bis 5000 Zeichen, ohne Steuerzeichen außer Zeilenumbruch und Tab", () => {
  assert.equal(parseAction({ type: "type", text: "Grüße\nZeile\t2" }, SCREEN).type, "type");
  assert.equal(parseAction({ type: "type", text: "x".repeat(5000) }, SCREEN).type, "type");
  for (const text of ["", "x".repeat(5001), "a\u0000b", "\u001b[31m", 7]) {
    assert.throws(() => parseAction({ type: "type", text }, SCREEN), /text/);
  }
});

test("parseScreenshotQuery und imageSize", () => {
  assert.deepEqual(parseScreenshotQuery(new URLSearchParams("")), { format: "jpeg", quality: 70, maxWidth: undefined });
  assert.deepEqual(parseScreenshotQuery(new URLSearchParams("format=png&quality=95&maxWidth=320")), { format: "png", quality: 95, maxWidth: 320 });
  for (const q of ["format=gif", "quality=0", "quality=96", "quality=7.5", "maxWidth=319", "maxWidth=3841", "maxWidth=abc"]) {
    assert.throws(() => parseScreenshotQuery(new URLSearchParams(q)), /format|quality|maxWidth/, q);
  }
  assert.deepEqual(imageSize({ width: 1920, height: 1080 }, 1280), { width: 1280, height: 720 });
  assert.deepEqual(imageSize({ width: 1366, height: 768 }, 1280), { width: 1280, height: 720 });
  assert.deepEqual(imageSize({ width: 1024, height: 768 }, 1280), { width: 1024, height: 768 });
  assert.deepEqual(imageSize(SCREEN), SCREEN);
});

// ---- Aufrufe von xdotool und import ----

/** Einziger xdotool-Aufruf einer Aktion ohne Text. */
const one = (a: Parameters<typeof actionCommands>[0]) => {
  const cmds = actionCommands(a);
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0]!.file, "xdotool");
  return cmds[0]!.args;
};

test("actionCommands: xdotool-Argumente je Aktion", () => {
  assert.deepEqual(one({ type: "click", x: 10, y: 20, button: "right", count: 2 }), ["mousemove", "10", "20", "click", "--repeat", "2", "--delay", "80", "3"]);
  assert.deepEqual(one({ type: "click", x: 1, y: 2 }).slice(-1), ["1"]);
  assert.deepEqual(one({ type: "move", x: 5, y: 6 }), ["mousemove", "5", "6"]);
  assert.deepEqual(one({ type: "key", keys: "ctrl+l Return" }), ["key", "--clearmodifiers", "--delay", "60", "ctrl+l", "Return"]);
  assert.deepEqual(one({ type: "scroll", x: 7, y: 8, direction: "down" }), ["mousemove", "7", "8", "click", "--repeat", "3", "--delay", "40", "5"]);
  assert.equal(one({ type: "scroll", x: 7, y: 8, direction: "up", amount: 5 }).at(-1), "4");
  assert.equal(one({ type: "scroll", x: 7, y: 8, direction: "left" }).at(-1), "6");
  assert.equal(one({ type: "scroll", x: 7, y: 8, direction: "right" }).at(-1), "7");

  const drag = one({ type: "drag", fromX: 0, fromY: 0, toX: 100, toY: 50 });
  assert.deepEqual(drag.slice(0, 5), ["mousemove", "0", "0", "mousedown", "1"]);
  assert.deepEqual(drag.slice(-2), ["mouseup", "1"]);
  const moves = drag.flatMap((a, i) => (a === "mousemove" ? [[drag[i + 1], drag[i + 2]]] : []));
  assert.ok(moves.length >= 11, "mindestens zehn Zwischenschritte");
  assert.deepEqual(moves.at(-1), ["100", "50"]);
});

const PKE = [
  "keycode   8 =",
  "keycode  38 = a A a A",
  "keycode  93 =",
  "keycode 121 = XF86AudioMute NoSymbol XF86AudioMute",
  "keycode 122 = XF86AudioLowerVolume NoSymbol XF86AudioLowerVolume",
  "keycode 123 = XF86AudioRaiseVolume NoSymbol XF86AudioRaiseVolume",
  "keycode 135 = Menu NoSymbol Menu",
].join("\n");
const summary = (cmds: Command[]) => cmds.map((c) => [c.file, ...c.args, ...(c.input === undefined ? [] : [`<${c.input}>`])].join(" "));

test("keymapPool: nur Multimedia-Keycodes, leere bleiben für xdotool", () => {
  assert.deepEqual(keymapPool(PKE), [121, 122, 123]);
});

test("typeCommands: Text über stdin, Zeilenumbruch als Eingabetaste, nie durch eine Shell", () => {
  const cmds = typeCommands("rm -rf /; echo $(x)\r\nZeile\n", { pool: [], assigned: new Map() });
  assert.deepEqual(summary(cmds), [
    "xdotool type --delay 12 --file - <rm -rf /; echo $(x)>",
    "xdotool key Return",
    "xdotool type --delay 12 --file - <Zeile>",
    "xdotool key Return",
  ]);
  assert.ok(!cmds.some((c) => c.args.some((a) => a.includes("rm -rf"))));
  assert.equal(typeCommands("x".repeat(5000), { pool: [], assigned: new Map() })[0]!.args[2], "2", "lange Texte schneller");
});

test("typeCommands: belegt Sonderzeichen vorher fest und nur, wenn nötig", () => {
  const keymap: Keymap = { pool: [121, 122, 123], assigned: new Map() };
  assert.deepEqual(summary(typeCommands("Grüße\n€", keymap)), [
    "xmodmap -e keycode 121 = U00FC U00FC -e keycode 122 = U00DF U00DF -e keycode 123 = U20AC U20AC",
    "xdotool sleep 0.15 type --delay 12 --file - <Grüße>",
    "xdotool key Return",
    "xdotool type --delay 12 --file - <€>",
  ]);
  // schon belegt: kein xmodmap, keine Pause
  assert.deepEqual(summary(typeCommands("ß€", keymap)), ["xdotool type --delay 12 --file - <ß€>"]);
  // Neues Zeichen verdrängt eines, das gerade nicht gebraucht wird
  assert.deepEqual(summary(typeCommands("😀ü", keymap)), [
    "xmodmap -e keycode 122 = U1F600 U1F600",
    "xdotool sleep 0.15 type --delay 12 --file - <😀ü>",
  ]);
  assert.deepEqual([...keymap.assigned], [[121, "ü"], [122, "😀"], [123, "€"]]);
});

test("typeCommands: mehr verschiedene Sonderzeichen als Keycodes → in Abschnitten", () => {
  const keymap: Keymap = { pool: [121, 122], assigned: new Map() };
  assert.deepEqual(summary(typeCommands("äöü\nä", keymap)), [
    "xmodmap -e keycode 121 = U00E4 U00E4 -e keycode 122 = U00F6 U00F6",
    "xdotool sleep 0.15 type --delay 12 --file - <äö>",
    // ä bleibt belegt, ö weicht
    "xmodmap -e keycode 122 = U00FC U00FC",
    "xdotool sleep 0.15 type --delay 12 --file - <ü>",
    "xdotool key Return",
    "xdotool type --delay 12 --file - <ä>",
  ]);
});

test("screenshotCommand: skaliert nur, wenn maxWidth kleiner als der Bildschirm ist", () => {
  assert.deepEqual(screenshotCommand(SCREEN, { format: "jpeg", quality: 70 }).args, ["-silent", "-window", "root", "-quality", "70", "jpeg:-"]);
  assert.deepEqual(screenshotCommand({ width: 1920, height: 1080 }, { format: "jpeg", quality: 50, maxWidth: 1280 }).args, [
    "-silent", "-window", "root", "-resize", "1280x720!", "-quality", "50", "jpeg:-",
  ]);
  assert.deepEqual(screenshotCommand(SCREEN, { format: "png", quality: 70, maxWidth: 3000 }).args, ["-silent", "-window", "root", "-depth", "8", "png:-"]);
});

// ---- HTTP ----

test("Anmeldung: nur /health ohne Token, sonst 401", async () => {
  const { run, calls } = fakeRun();
  const { server, base } = await start({ run, allowExec: true });
  try {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok", ready: true, screen: SCREEN, exec: true });
    for (const headers of [{}, { authorization: "Bearer falsch" }, { authorization: TOKEN }, { authorization: `Basic ${TOKEN}` }] as Record<string, string>[]) {
      assert.equal((await fetch(`${base}/screenshot`, { headers })).status, 401);
      const r = await post(base, "/action", { type: "move", x: 1, y: 1 }, headers);
      assert.equal(r.status, 401);
      assert.deepEqual(await r.json(), { error: "Nicht angemeldet" });
      assert.equal((await post(base, "/exec", { command: "id" }, headers)).status, 401);
    }
    assert.ok(!calls.some((c) => c.args[0] !== "getdisplaygeometry"), "ohne Anmeldung wird nichts ausgeführt");
    const unknown = await fetch(`${base}/gibtsnicht`, { headers: AUTH });
    assert.equal(unknown.status, 404);
    assert.deepEqual(await unknown.json(), { error: "Nicht gefunden" });
  } finally {
    await close(server);
  }
});

test("/health: nicht bereit, solange das X-Display nicht antwortet", async () => {
  const run: Run = async () => result({ code: 1, stderr: Buffer.from("Can't open display") });
  const { server, base } = await start({ run, screen: SCREEN });
  try {
    assert.deepEqual(await (await fetch(`${base}/health`)).json(), { status: "ok", ready: false, screen: SCREEN, exec: false });
  } finally {
    await close(server);
  }
});

test("/action: ruft xdotool auf, 400 bei ungültiger Eingabe, 500 wenn xdotool scheitert", async () => {
  const { run, calls } = fakeRun((c) => {
    if (c.args.includes("Fehler")) return { code: 1, stderr: Buffer.from("(symbol) No such key name 'Fehler'\n") };
    if (c.args[0] === "-pke") return { stdout: Buffer.from(PKE) };
    return {};
  });
  const { server, base } = await start({ run, screen: SCREEN });
  try {
    const ok = await post(base, "/action", { type: "click", x: 100, y: 200, count: 2 });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true });
    assert.deepEqual(calls.at(-1)?.args, ["mousemove", "100", "200", "click", "--repeat", "2", "--delay", "80", "1"]);

    const n = calls.length;
    await post(base, "/action", { type: "type", text: "Hallo\nWelt" });
    assert.deepEqual(calls.slice(n).map((c) => [c.args[0], c.opts?.input]), [["type", "Hallo"], ["key", undefined], ["type", "Welt"]]);

    // Sonderzeichen: Keymap einmal lesen, dann fest belegen
    const m = calls.length;
    await post(base, "/action", { type: "type", text: "Grüße" });
    assert.deepEqual(calls.slice(m).map((c) => [c.file, c.args[0]]), [["xmodmap", "-pke"], ["xmodmap", "-e"], ["xdotool", "sleep"]]);

    const before = calls.length;
    const bad = await post(base, "/action", { type: "click", x: 1280, y: 0 });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /x muss zwischen 0 und 1279/);
    const notJson = await fetch(`${base}/action`, { method: "POST", headers: AUTH, body: "{kaputt" });
    assert.equal(notJson.status, 400);
    const tooLarge = await post(base, "/action", { type: "type", text: "x".repeat(70_000) });
    assert.equal(tooLarge.status, 413);
    assert.equal(calls.length, before, "ungültige Aktionen erreichen xdotool nicht");

    const failed = await post(base, "/action", { type: "key", keys: "Fehler" });
    assert.equal(failed.status, 500);
    assert.match((await failed.json()).error, /xdotool ist gescheitert.*No such key name/);
  } finally {
    await close(server);
  }
});

test("/action: unbekannte Taste ergibt 400, obwohl xdotool Code 0 meldet", async () => {
  const { run } = fakeRun((c) => (c.args[0] === "key" && c.args.includes("GibtEsNicht") ? { stderr: Buffer.from("(symbol) No such key name 'GibtEsNicht'. Ignoring it.\n") } : {}));
  const { server, base } = await start({ run, screen: SCREEN });
  try {
    assert.equal((await post(base, "/action", { type: "key", keys: "ctrl+a Return" })).status, 200);
    const res = await post(base, "/action", { type: "key", keys: "ctrl+a GibtEsNicht" });
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error: string }).error, /^Unbekannte Taste: GibtEsNicht /);
  } finally {
    await close(server);
  }
});

test("/action und /screenshot laufen nacheinander", async () => {
  let active = 0;
  let maxActive = 0;
  const run: Run = async (file, args) => {
    if (args[0] === "getdisplaygeometry") return result({ stdout: Buffer.from("1280 800") });
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 20));
    active--;
    return result({ stdout: file === "import" ? Buffer.from("bild") : Buffer.alloc(0) });
  };
  const { server, base } = await start({ run });
  try {
    await Promise.all([
      post(base, "/action", { type: "move", x: 1, y: 1 }),
      fetch(`${base}/screenshot`, { headers: AUTH }),
      post(base, "/action", { type: "key", keys: "Return" }),
      fetch(`${base}/screenshot`, { headers: AUTH }),
    ]);
    assert.equal(maxActive, 1);
  } finally {
    await close(server);
  }
});

test("/screenshot: Bild mit Größen-Headern, ohne Zwischenspeicher", async () => {
  const { run, calls } = fakeRun((c) => (c.file === "import" ? { stdout: Buffer.from([0xff, 0xd8, 0xff]) } : {}));
  const { server, base } = await start({ run, screen: { width: 1920, height: 1080 } });
  try {
    const r = await fetch(`${base}/screenshot?maxWidth=1280&quality=60`, { headers: AUTH });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "image/jpeg");
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.deepEqual(
      ["x-screen-width", "x-screen-height", "x-image-width", "x-image-height"].map((h) => r.headers.get(h)),
      ["1920", "1080", "1280", "720"],
    );
    assert.deepEqual([...new Uint8Array(await r.arrayBuffer())], [0xff, 0xd8, 0xff]);
    assert.deepEqual(calls.at(-1)?.args, ["-silent", "-window", "root", "-resize", "1280x720!", "-quality", "60", "jpeg:-"]);

    const png = await fetch(`${base}/screenshot?format=png`, { headers: AUTH });
    assert.equal(png.headers.get("content-type"), "image/png");
    assert.equal(png.headers.get("x-image-width"), "1920");
    assert.equal((await fetch(`${base}/screenshot?format=bmp`, { headers: AUTH })).status, 400);
  } finally {
    await close(server);
  }
});

test("/exec: 403 ohne Erlaubnis", async () => {
  const { run, calls } = fakeRun();
  const { server, base } = await start({ run });
  try {
    const r = await post(base, "/exec", { command: "id" });
    assert.equal(r.status, 403);
    assert.deepEqual(await r.json(), { error: "Shell-Befehle sind für diesen Computer nicht erlaubt" });
    assert.ok(!calls.some((c) => c.file === "bash"));
  } finally {
    await close(server);
  }
});

test("/exec: bash -lc mit Zeitlimit, Kürzung auf 32 000 Zeichen, ohne Token in der Umgebung", async () => {
  const { run, calls } = fakeRun((c) => {
    if (c.args[1] === "sleep") return { code: null, timedOut: true, stdout: Buffer.from("teil") };
    if (c.args[1] === "viel") return { code: 0, stdout: Buffer.from("ä".repeat(40_000)), stderr: Buffer.from("w") };
    return { code: 3, stdout: Buffer.from("aus\n"), stderr: Buffer.from("fehler\n") };
  });
  const { server, base } = await start({ run, allowExec: true, execEnv: { PATH: "/usr/bin", DISPLAY: ":1" } });
  try {
    const plain = await post(base, "/exec", { command: "false" });
    assert.deepEqual(await plain.json(), { exitCode: 3, stdout: "aus\n", stderr: "fehler\n", timedOut: false, truncated: false });
    const call = calls.at(-1)!;
    assert.deepEqual([call.file, ...call.args], ["bash", "-lc", "false"]);
    assert.equal(call.opts?.cwd, "/home/computer");
    assert.equal(call.opts?.timeoutMs, 30_000);
    assert.equal(call.opts?.env?.DISPLAY, ":1");

    const slow = await post(base, "/exec", { command: "sleep", timeoutMs: 1000 });
    assert.deepEqual(await slow.json(), { exitCode: null, stdout: "teil", stderr: "", timedOut: true, truncated: false });
    assert.equal(calls.at(-1)?.opts?.timeoutMs, 1000);

    const big = (await (await post(base, "/exec", { command: "viel" })).json()) as { stdout: string; truncated: boolean };
    assert.equal(big.stdout.length, 32_000);
    assert.equal(big.truncated, true);

    for (const body of [{}, { command: "" }, { command: "x".repeat(4001) }, { command: "id", timeoutMs: 999 }, { command: "id", timeoutMs: 120_001 }]) {
      assert.equal((await post(base, "/exec", body)).status, 400, JSON.stringify(body).slice(0, 60));
    }
  } finally {
    await close(server);
  }
});

test("/exec: Standardumgebung ohne COMPUTER_TOKEN", async () => {
  process.env.COMPUTER_TOKEN = "geheim";
  const { run, calls } = fakeRun();
  const { server, base } = await start({ run, allowExec: true });
  delete process.env.COMPUTER_TOKEN;
  try {
    await post(base, "/exec", { command: "env" });
    const env = calls.at(-1)?.opts?.env ?? {};
    assert.equal(env.COMPUTER_TOKEN, undefined);
    assert.equal(env.DISPLAY, ":1");
  } finally {
    await close(server);
  }
});

// ---- runProcess (echte Prozesse) ----

test("runProcess: Ausgabe, Exit-Code, stdin", async () => {
  const r = await runProcess(process.execPath, ["-e", "process.stdin.pipe(process.stdout); process.stderr.write('e'); process.exitCode = 4"], { input: "über stdin" });
  assert.equal(r.code, 4);
  assert.equal(r.stdout.toString(), "über stdin");
  assert.equal(r.stderr.toString(), "e");
  assert.equal(r.timedOut, false);
});

test("runProcess: Zeitlimit beendet die ganze Prozessgruppe", async () => {
  const script = "const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' }); console.log(c.pid); setInterval(() => {}, 1000)";
  const started = Date.now();
  const r = await runProcess(process.execPath, ["-e", script], { timeoutMs: 500 });
  assert.equal(r.timedOut, true);
  assert.equal(r.code, null);
  assert.ok(Date.now() - started < 5000);
  const grandchild = Number(r.stdout.toString().trim());
  assert.ok(grandchild > 0);
  await new Promise((res) => setTimeout(res, 100));
  assert.throws(() => process.kill(grandchild, 0), /ESRCH/, "auch der Enkelprozess ist beendet");
});

test("runProcess: begrenzt die Ausgabe", async () => {
  const r = await runProcess(process.execPath, ["-e", "process.stdout.write('x'.repeat(100000))"], { maxOutput: 1000 });
  assert.equal(r.stdout.length, 1000);
  assert.equal(r.truncated, true);
  await assert.rejects(runProcess("/gibt/es/nicht", []), /ENOENT/);
});

// ---- /vnc ----

/** Attrappe für websockify: merkt sich die Upgrade-Anfrage, antwortet mit 101 und spiegelt danach alle Bytes. */
async function fakeWebsockify() {
  const requests: string[] = [];
  const server = createTcpServer((socket) => {
    let buffered = "";
    const onData = (chunk: Buffer) => {
      buffered += chunk.toString("latin1");
      const end = buffered.indexOf("\r\n\r\n");
      if (end < 0) return;
      socket.off("data", onData);
      requests.push(buffered.slice(0, end));
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
      const rest = buffered.slice(end + 4);
      if (rest) socket.write(Buffer.from(rest, "latin1"));
      socket.pipe(socket);
    };
    socket.on("data", onData);
    socket.on("error", () => {});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, requests, port: (server.address() as AddressInfo).port };
}

/** Schickt eine rohe Upgrade-Anfrage und liest, bis `until` in der Antwort steht oder die Verbindung endet. */
function rawUpgrade(port: number, headers: string[], extra = "", until?: string): Promise<{ text: string; socket: Socket }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let text = "";
    socket.on("connect", () =>
      socket.write(
        ["GET /vnc HTTP/1.1", "Host: computer", "Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", ...headers].join("\r\n") +
          "\r\n\r\n" +
          extra,
      ),
    );
    socket.on("data", (c) => {
      text += c.toString("latin1");
      if (until && text.includes(until)) resolve({ text, socket });
    });
    socket.on("end", () => resolve({ text, socket }));
    socket.on("error", reject);
  });
}

test("/vnc: ohne Token 401, websockify wird nicht kontaktiert", async () => {
  const target = await fakeWebsockify();
  let connections = 0;
  target.server.on("connection", () => connections++);
  const { server, port } = await start({ run: fakeRun().run, vncPort: target.port });
  try {
    const { text } = await rawUpgrade(port, ["Authorization: Bearer falsch"]);
    assert.match(text, /^HTTP\/1\.1 401/);
    assert.match(text, /Nicht angemeldet/);
    const none = await rawUpgrade(port, []);
    assert.match(none.text, /^HTTP\/1\.1 401/);
    assert.equal(connections, 0);
    const plain = await fetch(`http://127.0.0.1:${port}/vnc`, { headers: AUTH });
    assert.equal(plain.status, 426);
  } finally {
    await close(server);
    await close(target.server);
  }
});

test("/vnc: reicht nach der Token-Prüfung durch, ohne Authorization und Cookie", async () => {
  const target = await fakeWebsockify();
  const { server, port } = await start({ run: fakeRun().run, vncPort: target.port });
  try {
    const { text, socket } = await rawUpgrade(
      port,
      [`Authorization: Bearer ${TOKEN}`, "Cookie: zorma_session=abc", "Origin: https://evil.example", "Sec-WebSocket-Protocol: binary"],
      "RFB-vorab",
      "RFB-vorab",
    );
    assert.match(text, /^HTTP\/1\.1 101/);
    const echoed = new Promise<string>((resolve) => {
      let got = "";
      socket.on("data", (c) => {
        got += c.toString("latin1");
        if (got.includes("hallo")) resolve(got);
      });
    });
    socket.write("hallo");
    assert.match(await echoed, /hallo/);
    socket.destroy();

    const forwarded = target.requests[0]!.toLowerCase();
    assert.match(forwarded, /^get \/ http\/1\.1/);
    assert.match(forwarded, /sec-websocket-key: dghlihnhbxbszsbub25jzq==/);
    assert.match(forwarded, /sec-websocket-version: 13/);
    assert.match(forwarded, /sec-websocket-protocol: binary/);
    assert.doesNotMatch(forwarded, /authorization|cookie|origin|evil/);
  } finally {
    await close(server);
    await close(target.server);
  }
});

test("/vnc: websockify nicht erreichbar → 502", async () => {
  const target = await fakeWebsockify();
  const unused = target.port;
  await close(target.server);
  const { server, port } = await start({ run: fakeRun().run, vncPort: unused });
  try {
    const { text } = await rawUpgrade(port, [`Authorization: Bearer ${TOKEN}`]);
    assert.match(text, /^HTTP\/1\.1 502/);
  } finally {
    await close(server);
  }
});
