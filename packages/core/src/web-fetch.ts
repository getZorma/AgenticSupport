import { promises as dns, type LookupOptions } from "node:dns";
import { isIP } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";

/**
 * Sicherer Abruf von Webseiten für Agenten (docs/internet-zugriff.md, Abschnitt 3.1) mit SSRF-Schutz:
 * Jede Station (auch nach Weiterleitungen) wird auf Schema, Domainlisten und Ziel-IP geprüft, und die
 * Verbindung läuft fest gegen die geprüfte IP, damit DNS-Rebinding nicht greift.
 */
export type WebFetchErrorCode =
  | "invalid_url"
  | "blocked"
  | "timeout"
  | "too_large"
  | "too_many_redirects"
  | "network"
  | "http"
  | "unsupported_type";

export class WebFetchError extends Error {
  readonly code: WebFetchErrorCode;
  constructor(code: WebFetchErrorCode, message: string) {
    super(message);
    this.name = "WebFetchError";
    this.code = code;
  }
}

export type SafeFetchOptions = {
  timeoutMs: number;
  maxBytes: number;
  userAgent: string;
  allowPrivateNetworks: boolean;
  allowedDomains: string[]; // leer = alle
  blockedDomains: string[];
  maxRedirects?: number; // Standard 5
  accept?: string;
  signal?: AbortSignal;
  /** Für Tests austauschbar; Standard: dns.promises.lookup(host, { all: true, verbatim: true }). */
  lookup?: (hostname: string) => Promise<{ address: string; family: number }[]>;
};

export type FetchedResource = {
  url: string; // endgültige URL nach Weiterleitungen
  status: number;
  contentType: string; // ohne Parameter, klein, z. B. "text/html"
  charset?: string; // aus Content-Type, falls angegeben
  body: Buffer;
  truncated: boolean; // maxBytes erreicht, Rest verworfen
};

const DEFAULT_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,application/json;q=0.8,*/*;q=0.5";
const ACCEPT_LANGUAGE = "de-DE,de;q=0.9,en;q=0.8";
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

// ---------------------------------------------------------------------------------------------------------------------
// Adressprüfung

function parseIPv4(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const bytes: number[] = [];
  for (const p of parts) {
    // Führende Nullen könnten anderswo oktal gelesen werden – solche Schreibweisen nie als öffentlich werten
    if (!/^(0|[1-9]\d{0,2})$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    bytes.push(n);
  }
  return bytes;
}

/** IPv6 → 16 Bytes (Zonen-ID wird abgeschnitten), null bei ungültiger Schreibweise. */
function parseIPv6(input: string): number[] | null {
  let ip = input.split("%")[0] ?? "";
  if (isIP(ip) !== 6) return null;
  let tail: number[] = [];
  const lastColon = ip.lastIndexOf(":");
  if (ip.slice(lastColon + 1).includes(".")) {
    const v4 = parseIPv4(ip.slice(lastColon + 1));
    if (!v4) return null;
    tail = v4;
    ip = ip.slice(0, lastColon + 1) + "0:0"; // Platzhalter, wird unten ersetzt
  }
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const toGroups = (s: string) => (s === "" ? [] : s.split(":"));
  const head = toGroups(halves[0] ?? "");
  const rest = halves.length === 2 ? toGroups(halves[1] ?? "") : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...rest];
  const bytes: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    const n = parseInt(g, 16);
    bytes.push(n >> 8, n & 0xff);
  }
  if (tail.length === 4) bytes.splice(12, 4, ...tail);
  return bytes;
}

function isPublicIPv4(b: number[]): boolean {
  const [a = 0, c = 0, d = 0] = b;
  if (a === 0) return false; // 0.0.0.0/8 „dieses Netz“, unspecified
  if (a === 10) return false; // RFC1918
  if (a === 100 && c >= 64 && c <= 127) return false; // 100.64.0.0/10 CGNAT
  if (a === 127) return false; // loopback
  if (a === 169 && c === 254) return false; // link-local inkl. Cloud-Metadaten 169.254.169.254
  if (a === 172 && c >= 16 && c <= 31) return false; // RFC1918
  if (a === 192 && c === 0 && d === 0) return false; // 192.0.0.0/24 IETF-Protokollzuweisungen
  if (a === 192 && c === 0 && d === 2) return false; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && c === 88 && d === 99) return false; // 192.88.99.0/24 6to4-Relay (veraltet)
  if (a === 192 && c === 168) return false; // RFC1918
  if (a === 198 && (c === 18 || c === 19)) return false; // 198.18.0.0/15 Benchmarking
  if (a === 198 && c === 51 && d === 100) return false; // TEST-NET-2
  if (a === 203 && c === 0 && d === 113) return false; // TEST-NET-3
  if (a >= 224) return false; // Multicast 224/4, reserviert 240/4, Broadcast
  return true;
}

function isPublicIPv6(b: number[]): boolean {
  const word = (i: number) => ((b[i * 2] ?? 0) << 8) | (b[i * 2 + 1] ?? 0);
  const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  const v4 = (offset: number) => b.slice(offset, offset + 4);

  // ::ffff:0:0/96 IPv4-mapped und ::/96 IPv4-kompatibel (darunter auch :: und ::1) → eingebettete IPv4 prüfen
  if (zero(0, 10) && word(5) === 0xffff) return isPublicIPv4(v4(12));
  if (zero(0, 12)) return isPublicIPv4(v4(12));
  // 64:ff9b::/96 NAT64 (Well-Known Prefix) → eingebettete IPv4 prüfen
  if (word(0) === 0x64 && word(1) === 0xff9b && zero(4, 12)) return isPublicIPv4(v4(12));

  // Global routbar ist nur 2000::/3; alles andere (ULA fc00::/7, link-local fe80::/10, site-local fec0::/10,
  // Multicast ff00::/8, 64:ff9b:1::/48, 100::/64, ::ffff:0:0:0/96 …) ist intern bzw. reserviert
  if (((b[0] ?? 0) & 0xe0) !== 0x20) return false;
  if (word(0) === 0x2001 && word(1) < 0x200) return false; // 2001::/23 IETF-Protokollzuweisungen inkl. Teredo
  if (word(0) === 0x2001 && word(1) === 0x0db8) return false; // 2001:db8::/32 Dokumentation
  if (word(0) === 0x2002) return isPublicIPv4(v4(2)); // 2002::/16 6to4 → eingebettete IPv4 prüfen
  if (word(0) === 0x3fff && word(1) < 0x1000) return false; // 3fff::/20 Dokumentation (RFC 9637)
  return true;
}

/** true für öffentlich routbare Adressen; false für loopback, privat (RFC1918), link-local, CGNAT, ULA, multicast,
 *  unspecified, reserviert, Dokumentations-Netze, IPv4-mapped/-compatible IPv6 auf solche Adressen, NAT64 usw. */
export function isPublicAddress(ip: string): boolean {
  const addr = ip.trim().replace(/^\[|\]$/g, "");
  if (addr.includes(":")) {
    if (addr.includes("%")) return false; // Zonen-ID → nur lokal gültig
    const bytes = parseIPv6(addr);
    return bytes !== null && isPublicIPv6(bytes);
  }
  const bytes = parseIPv4(addr);
  return bytes !== null && isPublicIPv4(bytes);
}

// ---------------------------------------------------------------------------------------------------------------------
// Domainlisten

function normalizeHost(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

function matchesEntry(host: string, rawEntry: string): boolean {
  const entry = normalizeHost(rawEntry);
  if (entry === "" || entry === "*.") return false;
  if (entry.startsWith("*.")) return host.endsWith(entry.slice(1)); // nur Subdomains
  return host === entry || host.endsWith(`.${entry}`);
}

/** Domainlisten: Eintrag "example.com" passt auf example.com und *.example.com; "*.example.com" nur auf Subdomains. */
export function hostAllowed(hostname: string, lists: { allowedDomains: string[]; blockedDomains: string[] }): boolean {
  const host = normalizeHost(hostname);
  if (host === "") return false;
  if (lists.blockedDomains.some((e) => matchesEntry(host, e))) return false;
  if (lists.allowedDomains.length === 0) return true;
  return lists.allowedDomains.some((e) => matchesEntry(host, e));
}

/** Namen, die immer ins interne Netz zeigen (unabhängig von der DNS-Antwort). */
function isInternalName(host: string): boolean {
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "local" ||
    host === "internal"
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Abruf

type Address = { address: string; family: number };

function defaultLookup(hostname: string): Promise<Address[]> {
  return dns.lookup(hostname, { all: true, verbatim: true });
}

/** Wirft, sobald `signal` abbricht (für Schritte ohne eigenes Signal, z. B. die DNS-Auflösung). */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

function parseUrl(raw: string, base?: URL): URL {
  let url: URL;
  try {
    url = base ? new URL(raw, base) : new URL(raw);
  } catch {
    throw new WebFetchError("invalid_url", `Ungültige Adresse: ${raw.slice(0, 200)}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new WebFetchError("invalid_url", `Nur http- und https-Adressen sind erlaubt (nicht ${url.protocol}).`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new WebFetchError("invalid_url", "Adressen mit Zugangsdaten (benutzer:passwort@…) sind nicht erlaubt.");
  }
  if (normalizeHost(url.hostname) === "") throw new WebFetchError("invalid_url", "Die Adresse enthält keinen Hostnamen.");
  return url;
}

/** Prüft eine Station (Domainlisten, interne Namen, Ziel-IPs) und liefert die Adressen, gegen die verbunden wird. */
async function checkTarget(url: URL, opts: SafeFetchOptions, signal: AbortSignal): Promise<Address[]> {
  const host = normalizeHost(url.hostname);
  if (!hostAllowed(host, opts)) {
    throw new WebFetchError("blocked", `Die Domain ${host} ist für den Abruf gesperrt bzw. nicht freigegeben.`);
  }
  const literal = isIP(host);
  if (literal !== 0) {
    if (!opts.allowPrivateNetworks && !isPublicAddress(host)) {
      throw new WebFetchError("blocked", `Die Adresse ${host} ist intern und darf nicht abgerufen werden.`);
    }
    return [{ address: host, family: literal }];
  }
  if (!opts.allowPrivateNetworks && isInternalName(host)) {
    throw new WebFetchError("blocked", `Der Name ${host} zeigt ins interne Netz und darf nicht abgerufen werden.`);
  }
  let addresses: Address[];
  try {
    addresses = await raceAbort((opts.lookup ?? defaultLookup)(host), signal);
  } catch (err) {
    if (signal.aborted) throw err;
    const code = (err as { code?: string }).code;
    const detail = code === "ENOTFOUND" || code === "ENODATA" ? "Name nicht gefunden" : code ?? (err as Error).message;
    throw new WebFetchError("network", `${host} konnte nicht aufgelöst werden (${detail}).`);
  }
  addresses = addresses.filter((a) => isIP(a.address) !== 0).map((a) => ({ address: a.address, family: isIP(a.address) }));
  if (addresses.length === 0) throw new WebFetchError("network", `${host} konnte nicht aufgelöst werden (keine Adresse).`);
  if (!opts.allowPrivateNetworks) {
    const internal = addresses.find((a) => !isPublicAddress(a.address));
    if (internal) {
      throw new WebFetchError("blocked", `${host} zeigt auf die interne Adresse ${internal.address} und darf nicht abgerufen werden.`);
    }
  }
  return addresses;
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | Address[], family?: number) => void;

/** Dispatcher, der für `host` ausschließlich die geprüften Adressen verwendet (kein zweiter DNS-Lookup). */
function pinnedAgent(host: string, addresses: Address[]): Agent {
  const lookup = (name: string, options: LookupOptions, callback: LookupCallback): void => {
    if (normalizeHost(name) !== host) {
      const err: NodeJS.ErrnoException = new Error(`Unerwarteter Hostname ${name}`);
      err.code = "ENOTFOUND";
      callback(err, "", 0);
      return;
    }
    const usable = options.family ? addresses.filter((a) => a.family === options.family) : addresses;
    if (usable.length === 0) {
      const err: NodeJS.ErrnoException = new Error(`Keine passende Adresse für ${name}`);
      err.code = "ENOTFOUND";
      callback(err, "", 0);
      return;
    }
    if (options.all) callback(null, usable);
    else callback(null, usable[0]!.address, usable[0]!.family);
  };
  return new Agent({ connect: { lookup: lookup as never } });
}

function parseContentType(header: string | null): { contentType: string; charset?: string } {
  if (!header) return { contentType: "" };
  const [type = "", ...params] = header.split(";");
  let charset: string | undefined;
  for (const p of params) {
    const m = /^\s*charset\s*=\s*"?([^";\s]+)"?\s*$/i.exec(p);
    if (m?.[1]) charset = m[1].toLowerCase();
  }
  return { contentType: type.trim().toLowerCase(), ...(charset ? { charset } : {}) };
}

async function readLimited(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<{ body: Buffer; truncated: boolean }> {
  if (!body) return { body: Buffer.alloc(0), truncated: false };
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { body: Buffer.concat(chunks, total), truncated: false };
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { body: Buffer.concat(chunks, total).subarray(0, maxBytes), truncated: true };
      }
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }
}

function networkError(err: unknown, url: URL): WebFetchError {
  const cause = (err as { cause?: { code?: string; message?: string } }).cause;
  const detail = cause?.code ?? cause?.message ?? (err as Error).message ?? String(err);
  return new WebFetchError("network", `${url.host} ist nicht erreichbar (${detail}).`);
}

/** Ruft `url` ab (nur GET) und prüft dabei jede Station gegen SSRF; HTTP-Fehlerstatus werden nicht geworfen. */
export async function safeFetch(url: string, opts: SafeFetchOptions): Promise<FetchedResource> {
  let current = parseUrl(url); // vor dem Timer, damit bei ungültiger Adresse nichts offen bleibt
  const maxRedirects = opts.maxRedirects ?? 5;
  const timeout = new AbortController();
  const timer = setTimeout(
    () => timeout.abort(new WebFetchError("timeout", `Zeitlimit von ${Math.round(opts.timeoutMs / 100) / 10} s überschritten.`)),
    opts.timeoutMs,
  );
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout.signal]) : timeout.signal;
  const headers = {
    "user-agent": opts.userAgent,
    accept: opts.accept ?? DEFAULT_ACCEPT,
    "accept-language": ACCEPT_LANGUAGE,
  };

  const fail = (err: unknown, current: URL): never => {
    if (opts.signal?.aborted) throw opts.signal.reason;
    if (timeout.signal.aborted) throw timeout.signal.reason;
    if (err instanceof WebFetchError) throw err;
    throw networkError(err, current);
  };

  try {
    for (let redirects = 0; ; redirects++) {
      const addresses = await checkTarget(current, opts, signal).catch((err: unknown) => fail(err, current));
      const dispatcher = pinnedAgent(normalizeHost(current.hostname), addresses);
      try {
        let res: Awaited<ReturnType<typeof undiciFetch>>;
        try {
          res = await undiciFetch(current, { method: "GET", headers, redirect: "manual", signal, dispatcher, credentials: "omit" });
        } catch (err) {
          return fail(err, current);
        }
        const location = res.headers.get("location");
        if (REDIRECT_STATUS.has(res.status) && location) {
          await res.body?.cancel().catch(() => {});
          if (redirects >= maxRedirects) {
            throw new WebFetchError("too_many_redirects", `Zu viele Weiterleitungen (mehr als ${maxRedirects}).`);
          }
          current = parseUrl(location, current);
          continue;
        }
        let body: { body: Buffer; truncated: boolean };
        try {
          body = await readLimited(res.body as ReadableStream<Uint8Array> | null, opts.maxBytes);
        } catch (err) {
          return fail(err, current);
        }
        return { url: current.href, status: res.status, ...parseContentType(res.headers.get("content-type")), ...body };
      } finally {
        void dispatcher.destroy().catch(() => {});
      }
    }
  } finally {
    clearTimeout(timer);
  }
}
