import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { inNetworks, parseCidr, safeFetch, WebFetchError, type SafeFetchOptions, type WebFetchErrorCode } from "../src/web-fetch.ts";
import { webFetchPolicy, webSettingsSchema } from "../src/web-settings.ts";

/** Ports, gesperrte Netze und Proxy (docs/internet-zugriff.md, Restrisiken). */

const base: SafeFetchOptions = { timeoutMs: 5000, maxBytes: 1024 * 1024, userAgent: "TestAgent/1.0", allowPrivateNetworks: false, allowedDomains: [], blockedDomains: [] };

function fakeLookup(map: Record<string, string>) {
  const calls: string[] = [];
  const lookup = async (hostname: string) => {
    calls.push(hostname);
    const address = map[hostname];
    if (!address) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" });
    return [{ address, family: address.includes(":") ? 6 : 4 }];
  };
  return { lookup, calls };
}

async function rejectsWith(promise: Promise<unknown>, code: WebFetchErrorCode, message?: RegExp): Promise<void> {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof WebFetchError, `WebFetchError erwartet, bekommen: ${String(err)}`);
    assert.equal(err.code, code, err.message);
    if (message) assert.match(err.message, message);
    return true;
  });
}

async function listen(server: { listen: (port: number, host: string, cb: () => void) => unknown; address: () => unknown }): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

// ---------------------------------------------------------------------------------------------------------------------
// CIDR

test("parseCidr: IPv4, IPv6, einzelne Adressen; Ungültiges → null", () => {
  assert.deepEqual(parseCidr("198.51.100.0/24"), { bytes: [198, 51, 100, 0], bits: 24 });
  assert.equal(parseCidr("203.0.113.7")?.bits, 32);
  assert.equal(parseCidr("2001:db8::/32")?.bits, 32);
  assert.equal(parseCidr("[2001:db8::1]")?.bits, 128);
  for (const bad of ["", "10.0.0.0/33", "2001:db8::/129", "10.0.0/8", "example.com", "10.0.0.1/8/1", "fe80::1%eth0", "10.0.0.0/-1", "01.2.3.4"]) {
    assert.equal(parseCidr(bad), null, bad);
  }
});

test("inNetworks: Präfixe, Grenzen, IPv4-mapped IPv6", () => {
  assert.equal(inNetworks("198.51.100.200", ["198.51.100.0/24"]), true);
  assert.equal(inNetworks("198.51.101.1", ["198.51.100.0/24"]), false);
  assert.equal(inNetworks("10.1.2.3", ["10.0.0.0/9"]), true);
  assert.equal(inNetworks("10.200.0.1", ["10.0.0.0/9"]), false);
  assert.equal(inNetworks("203.0.113.7", ["203.0.113.7"]), true);
  assert.equal(inNetworks("203.0.113.8", ["203.0.113.7"]), false);
  assert.equal(inNetworks("1.2.3.4", ["0.0.0.0/0"]), true);
  assert.equal(inNetworks("2001:db8:1::5", ["2001:db8::/32"]), true);
  assert.equal(inNetworks("2001:db9::5", ["2001:db8::/32"]), false);
  assert.equal(inNetworks("::ffff:203.0.113.7", ["203.0.113.0/24"]), true, "mapped");
  assert.equal(inNetworks("::ffff:cb00:7107", ["203.0.113.0/24"]), true, "mapped hex");
  assert.equal(inNetworks("203.0.113.7", ["2001:db8::/32"]), false);
  assert.equal(inNetworks("203.0.113.7", []), false);
});

test("Einstellungen: gesperrte Netze werden geprüft, Ports haben übliche Standardwerte", () => {
  const s = webSettingsSchema.parse({});
  assert.deepEqual(s.allowedPorts, [80, 443, 8080, 8443]);
  assert.deepEqual(s.blockedNetworks, []);
  assert.equal(webSettingsSchema.safeParse({ blockedNetworks: ["203.0.113.0/24", "2001:db8::/32"] }).success, true);
  assert.equal(webSettingsSchema.safeParse({ blockedNetworks: ["example.com"] }).success, false);
  assert.equal(webSettingsSchema.safeParse({ allowedPorts: [0] }).success, false);
  assert.equal(webSettingsSchema.safeParse({ proxyUrl: "http://proxy:3128" }).success, true);
  assert.equal(webSettingsSchema.safeParse({ proxyUrl: "http://user:pw@proxy:3128" }).success, false, "keine Zugangsdaten in der URL");
  assert.equal(webSettingsSchema.safeParse({ proxyUrl: "socks5://proxy:1080" }).success, false);
  const policy = webFetchPolicy(webSettingsSchema.parse({ proxyUrl: "http://proxy:3128", proxyUsername: "u", proxyPassword: "p" }));
  assert.deepEqual(policy.proxy, { url: "http://proxy:3128", username: "u", password: "p" });
  assert.equal(webFetchPolicy(webSettingsSchema.parse({})).proxy, undefined);
});

// ---------------------------------------------------------------------------------------------------------------------
// Ports und gesperrte Netze

test("safeFetch: nicht freigegebener Port wird vor jeder Auflösung blockiert", async () => {
  const { lookup, calls } = fakeLookup({ "news.example": "93.184.216.34" });
  const opts = { ...base, lookup, allowedPorts: [80, 443] };
  await rejectsWith(safeFetch("http://news.example:6379/", opts), "blocked", /Port 6379/);
  await rejectsWith(safeFetch("https://news.example:8443/", opts), "blocked", /Port 8443.*80, 443/);
  await rejectsWith(safeFetch("http://93.184.216.34:22/", opts), "blocked", /Port 22/);
  assert.deepEqual(calls, []);
});

test("safeFetch: freigegebener Port und leere Liste (= alle) funktionieren", async () => {
  const server = createHttpServer((_req, res) => res.end("ok"));
  const port = await listen(server);
  try {
    const res = await safeFetch(`http://127.0.0.1:${port}/`, { ...base, allowPrivateNetworks: true, allowedPorts: [port] });
    assert.equal(res.body.toString(), "ok");
    assert.equal((await safeFetch(`http://127.0.0.1:${port}/`, { ...base, allowPrivateNetworks: true, allowedPorts: [] })).status, 200);
    await rejectsWith(safeFetch(`http://127.0.0.1:${port}/`, { ...base, allowPrivateNetworks: true, allowedPorts: [80] }), "blocked", /Port/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("safeFetch: Weiterleitung auf einen gesperrten Port wird blockiert", async () => {
  const server = createHttpServer((_req, res) => {
    res.statusCode = 302;
    res.setHeader("location", "http://127.0.0.1:6379/");
    res.end();
  });
  const port = await listen(server);
  try {
    await rejectsWith(safeFetch(`http://127.0.0.1:${port}/`, { ...base, allowPrivateNetworks: true, allowedPorts: [port] }), "blocked", /Port 6379/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("safeFetch: gesperrte Netze gelten auch bei „Interne Netze erlauben“ – IP-Literal, DNS, IPv4-mapped", async () => {
  const { lookup } = fakeLookup({ "eigener-server.example": "203.0.113.7", "anders.example": "192.0.2.1" });
  const opts = { ...base, lookup, allowPrivateNetworks: true, blockedNetworks: ["203.0.113.0/24", "127.0.0.0/8"] };
  await rejectsWith(safeFetch("http://eigener-server.example/", opts), "blocked", /203\.0\.113\.7.*gesperrten Netz/);
  await rejectsWith(safeFetch("http://203.0.113.9/", opts), "blocked", /gesperrten Netz/);
  await rejectsWith(safeFetch("http://[::ffff:127.0.0.1]/", opts), "blocked", /gesperrten Netz/);
  await rejectsWith(safeFetch("http://127.0.0.1/", opts), "blocked", /gesperrten Netz/);
  // Ohne Sperre käme die Anfrage bis zur Verbindung (TEST-NET-1 ohne Route → Zeitüberschreitung, kein „blocked“)
  await assert.rejects(safeFetch("http://anders.example/", { ...opts, timeoutMs: 200 }), (err: unknown) => err instanceof WebFetchError && err.code !== "blocked");
});

// ---------------------------------------------------------------------------------------------------------------------
// Proxy

type ProxyLog = { connects: string[]; auth: (string | undefined)[] };

/** Minimaler CONNECT-Proxy: protokolliert das Ziel und leitet (egal wohin verlangt) an `originPort` weiter. */
async function withProxy(originPort: number, opts: { status?: number }, fn: (proxyPort: number, log: ProxyLog) => Promise<void>): Promise<void> {
  const log: ProxyLog = { connects: [], auth: [] };
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    sockets.add(client);
    let head = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end === -1) return;
      client.removeListener("data", onData);
      const lines = head.subarray(0, end).toString("latin1").split("\r\n");
      log.connects.push(lines[0]!);
      log.auth.push(lines.find((l) => /^proxy-authorization:/i.test(l))?.split(": ")[1]);
      if (opts.status && opts.status !== 200) {
        client.end(`HTTP/1.1 ${opts.status} Nope\r\nContent-Length: 0\r\n\r\n`);
        return;
      }
      const upstream = connect(originPort, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection established\r\n\r\n");
        const rest = head.subarray(end + 4);
        if (rest.length) upstream.write(rest);
        client.pipe(upstream).pipe(client);
      });
      sockets.add(upstream);
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
    };
    client.on("data", onData);
  });
  const port = await listen(server);
  try {
    await fn(port, log);
  } finally {
    for (const s of sockets) s.destroy();
    server.close();
  }
}

test("safeFetch über Proxy: Tunnel zur geprüften IP (nicht zum Namen), Host-Header und Anmeldung korrekt", async () => {
  const seen: { host?: string; url?: string }[] = [];
  const origin = createHttpServer((req, res) => {
    seen.push({ host: req.headers.host, url: req.url });
    res.setHeader("content-type", "text/plain");
    res.end("über den Proxy");
  });
  const originPort = await listen(origin);
  try {
    await withProxy(originPort, {}, async (proxyPort, log) => {
      const { lookup, calls } = fakeLookup({ "news.example": "93.184.216.34" });
      const res = await safeFetch("http://news.example/artikel?x=1", {
        ...base,
        lookup,
        allowedPorts: [80, 443],
        proxy: { url: `http://127.0.0.1:${proxyPort}`, username: "zorma", password: "geheim" },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.toString(), "über den Proxy");
      assert.deepEqual(calls, ["news.example"], "Zorma löst selbst auf und prüft");
      assert.deepEqual(log.connects, ["CONNECT 93.184.216.34:80 HTTP/1.1"], "der Proxy bekommt nur die geprüfte IP – kein DNS-Rebinding über den Proxy");
      assert.equal(log.auth[0], `Basic ${Buffer.from("zorma:geheim").toString("base64")}`);
      assert.deepEqual(seen, [{ host: "news.example", url: "/artikel?x=1" }]);
    });
  } finally {
    origin.closeAllConnections();
    origin.close();
  }
});

test("safeFetch über Proxy: interne Ziele bleiben blockiert, der Proxy wird gar nicht kontaktiert", async () => {
  await withProxy(1, {}, async (proxyPort, log) => {
    const { lookup } = fakeLookup({ "intern.example": "10.0.0.5" });
    const proxy = { url: `http://127.0.0.1:${proxyPort}` };
    await rejectsWith(safeFetch("http://intern.example/", { ...base, lookup, proxy }), "blocked", /intern/);
    await rejectsWith(safeFetch("http://169.254.169.254/latest/meta-data/", { ...base, proxy }), "blocked");
    await rejectsWith(safeFetch("http://news.example:25/", { ...base, lookup, proxy, allowedPorts: [80] }), "blocked", /Port 25/);
    assert.deepEqual(log.connects, []);
  });
});

test("safeFetch über Proxy: Anmeldung abgelehnt (407) und Proxy nicht erreichbar → verständliche Netzwerkfehler", async () => {
  await withProxy(1, { status: 407 }, async (proxyPort) => {
    const { lookup } = fakeLookup({ "news.example": "93.184.216.34" });
    await rejectsWith(safeFetch("http://news.example/", { ...base, lookup, proxy: { url: `http://127.0.0.1:${proxyPort}` } }), "network", /Anmeldung am Proxy/);
  });
  // Port 1 auf localhost: niemand hört zu
  const { lookup } = fakeLookup({ "news.example": "93.184.216.34" });
  await rejectsWith(safeFetch("http://news.example/", { ...base, lookup, proxy: { url: "http://127.0.0.1:1" } }), "network");
});

// ---------------------------------------------------------------------------------------------------------------------
// Websuche über Proxy

test("Websuche (Brave) über Proxy: CONNECT zum Anbieter mit Anmeldung", async () => {
  const { webSearch } = await import("../src/web-search.ts");
  const log: string[] = [];
  const server = createServer((c) => {
    c.once("data", (d) => {
      log.push(...d.toString("latin1").split("\r\n").filter((l) => l.startsWith("CONNECT ") || /^proxy-authorization:/i.test(l)));
      c.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    });
  });
  const port = await listen(server);
  try {
    const settings = webSettingsSchema.parse({ provider: "brave", apiKey: "k", proxyUrl: `http://127.0.0.1:${port}`, proxyUsername: "zorma", proxyPassword: "pw" });
    await assert.rejects(webSearch(settings, "test", { signal: AbortSignal.timeout(5000) }));
    assert.equal(log[0], "CONNECT api.search.brave.com:443 HTTP/1.1");
    assert.match(log[1] ?? "", new RegExp(`^proxy-authorization: Basic ${Buffer.from("zorma:pw").toString("base64")}$`, "i"));
  } finally {
    server.close();
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// PDF: Speicherwächter

/** PDF mit einem Inhaltsstrom, der auf `mb` MB entpackt (komprimiert nur wenige MB). */
async function pdfBomb(mb: number): Promise<Buffer> {
  const { createDeflate } = await import("node:zlib");
  // Leerzeichen: schnell zu komprimieren, der Parser liest sie trotzdem vollständig
  const chunk = Buffer.alloc(4 * 1024 * 1024, 0x20);
  const deflate = createDeflate({ level: 1 });
  const parts: Buffer[] = [];
  deflate.on("data", (d: Buffer) => parts.push(d));
  const done = new Promise((resolve) => deflate.on("end", resolve));
  for (let i = 0; i < mb / 4; i++) if (!deflate.write(chunk)) await new Promise((r) => deflate.once("drain", r));
  deflate.end();
  await done;
  const z = Buffer.concat(parts);
  const objs: (string | null)[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    null,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const out: Buffer[] = [Buffer.from("%PDF-1.4\n")];
  let length = out[0]!.length;
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(length);
    const body = o === null ? Buffer.concat([Buffer.from(`<< /Length ${z.length} /Filter /FlateDecode >>\nstream\n`), z, Buffer.from("\nendstream")]) : Buffer.from(o);
    const obj = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), body, Buffer.from("\nendobj\n")]);
    out.push(obj);
    length += obj.length;
  });
  const xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out.push(Buffer.from(`${xref}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`));
  return Buffer.concat(out);
}

test("PDF-Bombe: der Speicherwächter beendet den Worker, bevor der Prozess Hunderte MB zusätzlich belegt", async () => {
  const { extractContent } = await import("../src/web-extract.ts");
  const body = await pdfBomb(800);
  assert.ok(body.length < 10 * 1024 * 1024, "klein genug für das Abruflimit");
  global.gc?.();
  const before = process.memoryUsage.rss();
  let peak = before;
  const probe = setInterval(() => (peak = Math.max(peak, process.memoryUsage.rss())), 5);
  const started = Date.now();
  try {
    await assert.rejects(
      extractContent({ url: "https://example.org/bombe.pdf", contentType: "application/pdf", body }, { maxChars: 15_000 }),
      /zu viel Speicher/,
    );
  } finally {
    clearInterval(probe);
  }
  const grownMb = (peak - before) / 1024 / 1024;
  // Ohne Wächter: ~1,9 GB Spitze und Abbruch erst nach 20 s
  assert.ok(grownMb < 700, `Speicherspitze zu hoch: +${grownMb.toFixed(0)} MB`);
  assert.ok(Date.now() - started < 15_000, "Abbruch deutlich vor dem Zeitlimit");
});
