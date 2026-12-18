import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { hostAllowed, isPublicAddress, safeFetch, WebFetchError, type SafeFetchOptions, type WebFetchErrorCode } from "../src/web-fetch.ts";

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

async function withServer(handler: Handler, fn: (port: number, requests: IncomingMessage[]) => Promise<void>): Promise<void> {
  const requests: IncomingMessage[] = [];
  const server = createServer((req, res) => {
    requests.push(req);
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(port, requests);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

const base: SafeFetchOptions = {
  timeoutMs: 5000,
  maxBytes: 1024 * 1024,
  userAgent: "TestAgent/1.0",
  allowPrivateNetworks: false,
  allowedDomains: [],
  blockedDomains: [],
};

/** Lookup, das die angegebenen Namen fest abbildet; alle anderen gibt es nicht. Zählt die Aufrufe. */
function fakeLookup(map: Record<string, string | string[]>) {
  const calls: string[] = [];
  const lookup = async (hostname: string) => {
    calls.push(hostname);
    const entry = map[hostname];
    if (!entry) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" });
    return (Array.isArray(entry) ? entry : [entry]).map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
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

// ---------------------------------------------------------------------------------------------------------------------
// isPublicAddress

test("isPublicAddress: IPv4", () => {
  for (const ip of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "100.63.255.255", "100.128.0.0", "172.15.255.255", "172.32.0.0",
    "192.169.0.1", "169.253.255.255", "198.17.255.255", "198.20.0.0", "223.255.255.255", "192.0.1.1", "11.0.0.0"]) {
    assert.equal(isPublicAddress(ip), true, ip);
  }
  for (const ip of [
    "0.0.0.0", "0.1.2.3", "127.0.0.1", "127.255.255.254", "10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.255",
    "192.168.0.1", "192.168.255.255", "100.64.0.1", "100.127.255.255", "169.254.0.1", "169.254.169.254", "192.0.0.8",
    "192.0.2.1", "198.51.100.7", "203.0.113.9", "198.18.0.1", "198.19.255.255", "192.88.99.1", "224.0.0.1",
    "239.255.255.250", "240.0.0.1", "255.255.255.255",
  ]) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
});

test("isPublicAddress: IPv6", () => {
  for (const ip of ["2606:4700:4700::1111", "2a00:1450:4001:82a::200e", "2001:4860:4860::8888", "[2606:4700::1]",
    "::ffff:8.8.8.8", "::ffff:808:808", "64:ff9b::808:808", "64:ff9b::1.1.1.1", "2002:808:808::1", "2001:200::1"]) {
    assert.equal(isPublicAddress(ip), true, ip);
  }
  for (const ip of [
    "::", "::1", "[::1]", "0:0:0:0:0:0:0:1",
    // IPv4-mapped / -kompatibel auf interne Adressen
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::FFFF:7F00:0001", "::ffff:10.0.0.1", "::ffff:169.254.169.254", "::ffff:a9fe:a9fe",
    "::ffff:0.0.0.0", "::ffff:192.168.1.1", "::127.0.0.1", "::7f00:1", "::10.0.0.1", "0:0:0:0:0:ffff:7f00:1",
    // NAT64 mit privater eingebetteter IPv4, lokales NAT64-Präfix
    "64:ff9b::127.0.0.1", "64:ff9b::7f00:1", "64:ff9b::a00:1", "64:ff9b::169.254.169.254", "64:ff9b:1::808:808",
    // 6to4 mit privater IPv4
    "2002:7f00:1::", "2002:c0a8:101::1",
    // ULA, link-local, site-local, Multicast
    "fc00::1", "fd00::1", "fdff:ffff::1", "fe80::1", "fe80::1%eth0", "febf::1", "fec0::1", "ff02::1", "ff0e::1",
    // Dokumentation, Teredo/IETF, Discard, reserviert, SRv6
    "2001:db8::1", "3fff::1", "3fff:fff::1", "2001::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2", "100::1", "::ffff:0:7f00:1",
    "4000::1", "1000::1", "5f00::1",
  ]) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
});

test("isPublicAddress: keine IP oder ungewöhnliche Schreibweise → nie öffentlich", () => {
  for (const ip of ["", "localhost", "example.com", "0x7f000001", "2130706433", "0177.0.0.1", "127.1", "010.0.0.1",
    "08.8.8.8", "1.2.3.4.5", "256.1.1.1", "::ffff:1.2.3", "1:2:3:4:5:6:7:8:9", "gggg::1"]) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// hostAllowed

test("hostAllowed: Domainlisten", () => {
  const none = { allowedDomains: [], blockedDomains: [] };
  assert.equal(hostAllowed("example.com", none), true);
  assert.equal(hostAllowed("", none), false);

  const allow = { allowedDomains: ["example.com", "*.wiki.org"], blockedDomains: [] };
  assert.equal(hostAllowed("example.com", allow), true);
  assert.equal(hostAllowed("WWW.Example.COM.", allow), true);
  assert.equal(hostAllowed("a.b.example.com", allow), true);
  assert.equal(hostAllowed("badexample.com", allow), false);
  assert.equal(hostAllowed("example.com.evil.net", allow), false);
  assert.equal(hostAllowed("wiki.org", allow), false);
  assert.equal(hostAllowed("de.wiki.org", allow), true);
  assert.equal(hostAllowed("other.net", allow), false);

  const block = { allowedDomains: [], blockedDomains: ["evil.com", "*.tracker.net"] };
  assert.equal(hostAllowed("evil.com", block), false);
  assert.equal(hostAllowed("sub.evil.com", block), false);
  assert.equal(hostAllowed("notevil.com", block), true);
  assert.equal(hostAllowed("tracker.net", block), true);
  assert.equal(hostAllowed("x.tracker.net", block), false);

  // Sperrliste geht vor
  assert.equal(hostAllowed("ads.example.com", { allowedDomains: ["example.com"], blockedDomains: ["ads.example.com"] }), false);
  assert.equal(hostAllowed("www.example.com", { allowedDomains: ["example.com"], blockedDomains: ["ads.example.com"] }), true);
  // Einträge werden ebenfalls normalisiert
  assert.equal(hostAllowed("example.com", { allowedDomains: [" Example.COM. "], blockedDomains: [] }), true);
});

// ---------------------------------------------------------------------------------------------------------------------
// safeFetch: Prüfungen vor dem Verbindungsaufbau

test("safeFetch: ungültige Adressen", async () => {
  await rejectsWith(safeFetch("kein url", base), "invalid_url");
  await rejectsWith(safeFetch("ftp://example.com/datei", base), "invalid_url", /http/);
  await rejectsWith(safeFetch("file:///etc/passwd", base), "invalid_url");
  await rejectsWith(safeFetch("javascript:alert(1)", base), "invalid_url");
  await rejectsWith(safeFetch("https://user:pass@example.com/", base), "invalid_url", /Zugangsdaten/);
  await rejectsWith(safeFetch("https://user@example.com/", base), "invalid_url");
});

test("safeFetch: interne IP-Literale und Namen werden ohne Verbindung blockiert", async () => {
  await withServer((_req, res) => res.end("intern"), async (port, requests) => {
    const { lookup, calls } = fakeLookup({});
    const opts = { ...base, lookup };
    for (const host of [
      "127.0.0.1", "[::1]", "[::ffff:127.0.0.1]", "[::ffff:7f00:1]", "0.0.0.0", "169.254.169.254", "10.1.2.3",
      "100.64.0.1", "[fd00::1]", "[fe80::1]", "[64:ff9b::7f00:1]",
      // Dezimal-, Hex- und Oktalschreibweisen normalisiert WHATWG-URL zu 127.0.0.1
      "2130706433", "0x7f000001", "0177.0.0.1", "0x7f.1", "127.1",
    ]) {
      await rejectsWith(safeFetch(`http://${host}:${port}/`, opts), "blocked");
    }
    for (const host of ["localhost", "LOCALHOST.", "app.localhost", "drucker.local", "metadata.google.internal"]) {
      await rejectsWith(safeFetch(`http://${host}:${port}/`, opts), "blocked");
    }
    assert.deepEqual(calls, [], "interne Namen werden gar nicht erst aufgelöst");
    assert.equal(requests.length, 0);
  });
});

test("safeFetch: Name, der (auch nur teilweise) auf interne Adressen zeigt, wird blockiert", async () => {
  await withServer((_req, res) => res.end("intern"), async (port, requests) => {
    const { lookup } = fakeLookup({
      "rebind.example": "127.0.0.1",
      "mixed.example": ["93.184.216.34", "10.0.0.5"],
      "mapped.example": "::ffff:127.0.0.1",
      "meta.example": "169.254.169.254",
    });
    for (const host of ["rebind.example", "mixed.example", "mapped.example", "meta.example"]) {
      await rejectsWith(safeFetch(`http://${host}:${port}/`, { ...base, lookup }), "blocked", /intern/);
    }
    assert.equal(requests.length, 0);
  });
});

test("safeFetch: Domainlisten gelten vor der Auflösung", async () => {
  const { lookup, calls } = fakeLookup({});
  await rejectsWith(safeFetch("https://evil.com/", { ...base, lookup, blockedDomains: ["evil.com"] }), "blocked", /evil\.com/);
  await rejectsWith(safeFetch("https://sub.evil.com/", { ...base, lookup, blockedDomains: ["evil.com"] }), "blocked");
  await rejectsWith(safeFetch("https://other.org/", { ...base, lookup, allowedDomains: ["example.com"] }), "blocked");
  await rejectsWith(safeFetch("https://93.184.216.34/", { ...base, lookup, allowedDomains: ["example.com"] }), "blocked");
  assert.deepEqual(calls, []);
});

test("safeFetch: nicht auflösbarer Name → network", async () => {
  const { lookup } = fakeLookup({});
  await rejectsWith(safeFetch("https://gibt-es-nicht.example/", { ...base, lookup }), "network", /nicht gefunden/);
  const empty = async () => [];
  await rejectsWith(safeFetch("https://leer.example/", { ...base, lookup: empty }), "network");
});

// ---------------------------------------------------------------------------------------------------------------------
// safeFetch: Abruf (lokaler Server, daher allowPrivateNetworks)

const priv = { ...base, allowPrivateNetworks: true };

test("safeFetch: Inhalt, Status, Content-Type und gesendete Header", async () => {
  await withServer(
    (req, res) => {
      res.setHeader("content-type", 'Text/HTML; Charset="ISO-8859-1"');
      res.setHeader("set-cookie", "a=b");
      res.end(`<p>${req.url}</p>`);
    },
    async (port, requests) => {
      const res = await safeFetch(`http://127.0.0.1:${port}/seite?x=1#frag`, { ...priv, accept: "text/html" });
      assert.equal(res.status, 200);
      assert.equal(res.contentType, "text/html");
      assert.equal(res.charset, "iso-8859-1");
      assert.equal(res.body.toString(), "<p>/seite?x=1</p>");
      assert.equal(res.truncated, false);
      assert.equal(res.url, `http://127.0.0.1:${port}/seite?x=1#frag`);
      const h = requests[0]!.headers;
      assert.equal(h["user-agent"], "TestAgent/1.0");
      assert.equal(h.accept, "text/html");
      assert.match(h["accept-language"] ?? "", /de/);
      assert.equal(h.cookie, undefined);
      assert.equal(h.authorization, undefined);
    },
  );
});

test("safeFetch: HTTP-Fehlerstatus wirft nicht", async () => {
  await withServer(
    (_req, res) => {
      res.statusCode = 404;
      res.setHeader("content-type", "text/plain");
      res.end("nicht da");
    },
    async (port) => {
      const res = await safeFetch(`http://127.0.0.1:${port}/`, priv);
      assert.equal(res.status, 404);
      assert.equal(res.body.toString(), "nicht da");
      assert.equal(res.contentType, "text/plain");
      assert.equal(res.charset, undefined);
    },
  );
});

test("safeFetch: Verbindung läuft gegen die geprüfte IP (kein zweiter DNS-Lookup)", async () => {
  await withServer((req, res) => res.end(req.headers.host), async (port, requests) => {
    // Erster Lookup liefert die Server-Adresse, jeder weitere eine andere (DNS-Rebinding). Den Namen kennt das
    // System-DNS nicht (.invalid) – die Verbindung gelingt also nur über die gepinnte Adresse.
    let n = 0;
    const lookup = async () => [{ address: n++ === 0 ? "127.0.0.1" : "192.0.2.1", family: 4 }];
    const res = await safeFetch(`http://rebind.invalid:${port}/`, { ...priv, lookup });
    assert.equal(res.status, 200);
    assert.equal(res.body.toString(), `rebind.invalid:${port}`, "Host-Header bleibt der Name");
    assert.equal(n, 1, "genau ein Lookup pro Station");
    assert.equal(requests.length, 1);
  });
});

test("safeFetch: mehrere geprüfte Adressen (IPv6 und IPv4) werden genutzt", async () => {
  await withServer((_req, res) => res.end("ok"), async (port) => {
    // Mehrere geprüfte Adressen: Der Server lauscht nur auf IPv4, Node probiert die gepinnten Adressen der Reihe nach
    const lookup = async () => [
      { address: "::1", family: 6 },
      { address: "127.0.0.1", family: 4 },
    ];
    const res = await safeFetch(`http://dual.invalid:${port}/`, { ...priv, lookup });
    assert.equal(res.body.toString(), "ok");
  });
});

test("safeFetch: Weiterleitungen werden gefolgt und jede Station geprüft", async () => {
  await withServer(
    (req, res) => {
      if (req.url === "/start") {
        res.writeHead(302, { location: "/zwischen" });
        res.end("weiter");
      } else if (req.url === "/zwischen") {
        res.writeHead(301, { location: `http://ziel.invalid:${req.socket.localPort}/ende` });
        res.end();
      } else {
        res.end(`ende ${req.headers.host}`);
      }
    },
    async (port, requests) => {
      const { lookup, calls } = fakeLookup({ "start.invalid": "127.0.0.1", "ziel.invalid": "127.0.0.1" });
      const res = await safeFetch(`http://start.invalid:${port}/start`, { ...priv, lookup });
      assert.equal(res.url, `http://ziel.invalid:${port}/ende`);
      assert.equal(res.body.toString(), `ende ziel.invalid:${port}`);
      assert.deepEqual(calls, ["start.invalid", "start.invalid", "ziel.invalid"]);
      assert.equal(requests.length, 3);

      // Gesperrte Domain als Ziel der Weiterleitung
      await rejectsWith(safeFetch(`http://start.invalid:${port}/start`, { ...priv, lookup, blockedDomains: ["ziel.invalid"] }), "blocked");
    },
  );
});

test("safeFetch: Weiterleitung auf interne Adresse wird blockiert", async () => {
  await withServer(
    (req, res) => {
      if (req.url === "/meta") res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
      else if (req.url === "/v6") res.writeHead(307, { location: "http://[::ffff:7f00:1]/" });
      else if (req.url === "/name") res.writeHead(302, { location: "http://intern.example/" });
      else if (req.url === "/localhost") res.writeHead(308, { location: "http://localhost/" });
      else if (req.url === "/ftp") res.writeHead(302, { location: "ftp://example.org/" });
      else if (req.url === "/creds") res.writeHead(302, { location: "http://a:b@example.org/" });
      res.end();
    },
    async (port) => {
      // Ohne private Netze käme schon der Start (127.0.0.1) nicht durch. Daher private Netze an und die Domainliste
      // auf die Startdomain beschränkt: Jede Station wird erneut geprüft (Schema, Zugangsdaten, Domainliste, IP).
      const { lookup, calls } = fakeLookup({ "public.invalid": "127.0.0.1", "intern.example": "10.0.0.7" });
      for (const path of ["/meta", "/v6", "/name", "/localhost"]) {
        await rejectsWith(
          safeFetch(`http://public.invalid:${port}${path}`, { ...priv, lookup, allowedDomains: ["public.invalid"] }),
          "blocked",
        );
      }
      await rejectsWith(safeFetch(`http://public.invalid:${port}/ftp`, { ...priv, lookup }), "invalid_url");
      await rejectsWith(safeFetch(`http://public.invalid:${port}/creds`, { ...priv, lookup }), "invalid_url");
      assert.ok(!calls.includes("intern.example"), "gesperrte Station wird nicht aufgelöst");
    },
  );
});

test("safeFetch: zu viele Weiterleitungen", async () => {
  await withServer(
    (req, res) => {
      const n = Number(req.url?.slice(1) ?? 0);
      res.writeHead(302, { location: `/${n + 1}` });
      res.end();
    },
    async (port, requests) => {
      await rejectsWith(safeFetch(`http://127.0.0.1:${port}/0`, priv), "too_many_redirects");
      assert.equal(requests.length, 6, "Start + 5 Weiterleitungen");
      requests.length = 0;
      await rejectsWith(safeFetch(`http://127.0.0.1:${port}/0`, { ...priv, maxRedirects: 0 }), "too_many_redirects");
      assert.equal(requests.length, 1);
    },
  );
  await withServer(
    (req, res) => {
      if (req.url === "/0") res.writeHead(302, { location: "/1" });
      else if (req.url === "/1") res.writeHead(302, { location: "/2" });
      res.end("fertig");
    },
    async (port) => {
      const res = await safeFetch(`http://127.0.0.1:${port}/0`, { ...priv, maxRedirects: 2 });
      assert.equal(res.body.toString(), "fertig");
    },
  );
});

test("safeFetch: 3xx ohne Location wird zurückgegeben", async () => {
  await withServer(
    (_req, res) => {
      res.statusCode = 304;
      res.end();
    },
    async (port) => {
      const res = await safeFetch(`http://127.0.0.1:${port}/`, priv);
      assert.equal(res.status, 304);
      assert.equal(res.body.length, 0);
    },
  );
});

test("safeFetch: maxBytes kürzt den Inhalt und bricht den Abruf ab", async () => {
  let closed = false;
  await withServer(
    (req, res) => {
      if (req.url === "/genau") {
        res.end("x".repeat(100));
        return;
      }
      // Endloser Datenstrom: ohne Abbruch würde der Abruf nie enden
      res.setHeader("content-type", "text/plain");
      const chunk = Buffer.alloc(16 * 1024, "a");
      const write = () => {
        while (!res.destroyed && res.write(chunk));
        if (!res.destroyed) res.once("drain", write);
      };
      res.on("close", () => (closed = true));
      write();
    },
    async (port) => {
      const res = await safeFetch(`http://127.0.0.1:${port}/endlos`, { ...priv, maxBytes: 50_000 });
      assert.equal(res.truncated, true);
      assert.equal(res.body.length, 50_000);
      assert.ok(res.body.every((b) => b === 0x61));
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(closed, true, "Verbindung wird nach dem Abbruch geschlossen");

      const exact = await safeFetch(`http://127.0.0.1:${port}/genau`, { ...priv, maxBytes: 100 });
      assert.equal(exact.truncated, false);
      assert.equal(exact.body.length, 100);
      const less = await safeFetch(`http://127.0.0.1:${port}/genau`, { ...priv, maxBytes: 99 });
      assert.equal(less.truncated, true);
      assert.equal(less.body.length, 99);
    },
  );
});

test("safeFetch: maxBytes gilt für den entpackten Inhalt (gzip)", async () => {
  const packed = gzipSync(Buffer.alloc(1024 * 1024, "z"));
  await withServer(
    (_req, res) => {
      res.writeHead(200, { "content-encoding": "gzip", "content-type": "text/plain" });
      res.end(packed);
    },
    async (port) => {
      const res = await safeFetch(`http://127.0.0.1:${port}/`, { ...priv, maxBytes: 10_000 });
      assert.equal(res.truncated, true);
      assert.equal(res.body.length, 10_000);
      assert.equal(res.body.toString("latin1", 0, 3), "zzz");
    },
  );
});

test("safeFetch: Zeitlimit gilt auch für den Body", async () => {
  await withServer(
    (req, res) => {
      if (req.url === "/kopf") return; // antwortet nie
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("anfang"); // Body kommt nie zu Ende
    },
    async (port) => {
      const t0 = Date.now();
      await rejectsWith(safeFetch(`http://127.0.0.1:${port}/kopf`, { ...priv, timeoutMs: 200 }), "timeout", /Zeitlimit/);
      await rejectsWith(safeFetch(`http://127.0.0.1:${port}/body`, { ...priv, timeoutMs: 200 }), "timeout");
      assert.ok(Date.now() - t0 < 3000);
    },
  );
});

test("safeFetch: Zeitlimit gilt auch für die DNS-Auflösung", async () => {
  const lookup = () => new Promise<{ address: string; family: number }[]>(() => {});
  await rejectsWith(safeFetch("http://langsam.example/", { ...base, lookup, timeoutMs: 100 }), "timeout");
});

test("safeFetch: Abbruch durch den Aufrufer", async () => {
  await withServer(
    () => {},
    async (port) => {
      const ac = new AbortController();
      const reason = new Error("abgebrochen");
      setTimeout(() => ac.abort(reason), 50);
      await assert.rejects(safeFetch(`http://127.0.0.1:${port}/`, { ...priv, signal: ac.signal }), (err) => err === reason);
    },
  );
});

test("safeFetch: nicht erreichbarer Server → network", async () => {
  // Port eines gerade geschlossenen Servers
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  await rejectsWith(safeFetch(`http://127.0.0.1:${port}/`, priv), "network", /ECONNREFUSED/);
});
