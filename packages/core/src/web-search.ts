import { ProxyAgent } from "undici";
import { fetchFor } from "./net.ts";
import { hostAllowed } from "./web-fetch.ts";
import { builtinSearxngUrl, webProxy, type WebSearchProvider, type WebSettings } from "./web-settings.ts";

/**
 * Websuche über einen Suchanbieter (docs/internet-zugriff.md, Abschnitt 3.3): Brave Search, Tavily oder eine eigene
 * SearXNG-Instanz. Liefert bereinigte Treffer (nur http(s), ohne Duplikate, gefiltert nach erlaubten/gesperrten Domains)
 * und wirft bei Problemen einen `WebSearchError` mit verständlicher deutscher Meldung.
 */

export type WebSearchResult = { title: string; url: string; snippet: string; published?: string };

export type WebSearchErrorCode =
  | "not_configured"
  | "invalid_query"
  | "auth"
  | "quota"
  | "rate_limit"
  | "server"
  | "http"
  | "redirect"
  | "network"
  | "tls"
  | "timeout"
  | "aborted"
  | "invalid_response";

export class WebSearchError extends Error {
  readonly code: WebSearchErrorCode;
  /** HTTP-Status der Anbieter-Antwort, falls es eine gab. */
  readonly status?: number;
  constructor(code: WebSearchErrorCode, message: string, options: { status?: number; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "WebSearchError";
    this.code = code;
    if (options.status !== undefined) this.status = options.status;
  }
}

/** Zeitlimit für eine Suche (Anfrage samt Antwort). */
export const WEB_SEARCH_TIMEOUT_MS = 15_000;
const MAX_COUNT = 20;
const MAX_QUERY_CHARS = 400;
const MAX_TITLE_CHARS = 300;
const MAX_SNIPPET_CHARS = 500;
/** Größere Antworten eines Suchanbieters sind kein Suchergebnis mehr. */
const MAX_RESPONSE_CHARS = 5_000_000;

const LABEL: Record<WebSearchProvider, string> = { brave: "Brave Search", tavily: "Tavily", searxng: "SearXNG", "searxng-builtin": "SearXNG (inkludiert)" };
const SETTINGS_HINT = "Dashboard › Internet";

type RawResult = { title?: unknown; url?: unknown; snippet?: unknown; published?: unknown };
type ProviderRequest = { url: string; init: RequestInit; parse: (data: unknown) => RawResult[] | null };

const proxyAgents = new Map<string, ProxyAgent>();

/** fetch über den eingestellten Proxy, ohne Proxy das normale fetch. */
function proxiedFetch(settings: WebSettings): typeof fetch {
  const proxy = webProxy(settings);
  if (!proxy) return fetch;
  const token = proxy.username ? `Basic ${Buffer.from(`${proxy.username}:${proxy.password ?? ""}`).toString("base64")}` : undefined;
  const key = `${proxy.url}\n${token ?? ""}`;
  let dispatcher = proxyAgents.get(key);
  if (!dispatcher) {
    for (const old of proxyAgents.values()) void old.close().catch(() => {});
    proxyAgents.clear();
    dispatcher = new ProxyAgent({ uri: proxy.url, ...(token ? { token } : {}) });
    proxyAgents.set(key, dispatcher);
  }
  const d = dispatcher;
  return ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, { ...init, dispatcher: d } as RequestInit)) as typeof fetch;
}

export async function webSearch(
  settings: WebSettings,
  query: string,
  opts: { count?: number; signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<WebSearchResult[]> {
  const chosen = settings.provider;
  if (chosen === "") throw new WebSearchError("not_configured", `Es ist kein Suchanbieter eingerichtet (${SETTINGS_HINT}).`);
  const builtin = chosen === "searxng-builtin";
  if (builtin) {
    const baseUrl = builtinSearxngUrl();
    if (!baseUrl) {
      throw new WebSearchError("not_configured", `Das inkludierte SearXNG ist auf diesem Server nicht installiert (./setup.sh --searxng) – bitte einen anderen Anbieter wählen (${SETTINGS_HINT}).`);
    }
    // Wie eine eigene SearXNG-Instanz, aber mit fester Adresse aus der Installation; Schlüssel, feste IP und TLS-Ausnahme
    // aus dem Formular gelten hier nicht
    settings = { ...settings, provider: "searxng", baseUrl, apiKey: "", hostIp: "", ignoreTlsErrors: false };
  }
  const provider: WebSearchProvider = builtin ? "searxng" : chosen;
  const label = LABEL[chosen];
  const q = query.replace(/\s+/g, " ").trim().slice(0, MAX_QUERY_CHARS).trim();
  if (!q) throw new WebSearchError("invalid_query", "Die Suchanfrage ist leer.");
  const count = clampCount(Math.min(opts.count ?? settings.maxResults, settings.maxResults));
  // Mit Domainfiltern fallen Treffer weg – dann mehr anfragen, damit genug übrig bleiben
  const filtering = settings.allowedDomains.length > 0 || settings.blockedDomains.length > 0;
  const requestCount = filtering ? MAX_COUNT : count;

  const req = buildRequest(settings, q, requestCount);
  if (opts.signal?.aborted) throw new WebSearchError("aborted", "Die Suche wurde abgebrochen.");
  const timeout = AbortSignal.timeout(WEB_SEARCH_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  // Feste IP und TLS-Ausnahme nur für die eigene SearXNG-Instanz, nie für die öffentlichen APIs (Schlüssel im Header)
  // SearXNG läuft meist intern (feste IP/TLS wie andere interne Dienste); Brave/Tavily gehen bei Bedarf über den Proxy
  const doFetch = opts.fetchImpl ?? (provider === "searxng" ? fetchFor(req.url, { hostIp: settings.hostIp, ignoreTlsErrors: settings.ignoreTlsErrors }) : proxiedFetch(settings));

  let res: Response;
  let body: string;
  try {
    // Keine automatischen Weiterleitungen: der Schlüssel steht im Header und soll nicht woanders landen
    res = await doFetch(req.url, { ...req.init, signal, redirect: "manual" });
    body = await res.text();
  } catch (err) {
    if (opts.signal?.aborted) throw new WebSearchError("aborted", "Die Suche wurde abgebrochen.", { cause: err });
    if (timeout.aborted) {
      throw new WebSearchError("timeout", `${label} hat nicht innerhalb von ${WEB_SEARCH_TIMEOUT_MS / 1000} Sekunden geantwortet.`, { cause: err });
    }
    throw networkError(err, label, hostOf(req.url));
  }

  if (res.status >= 300 && res.status < 400) throw redirectError(provider, res, req.url);
  if (!res.ok) throw httpError(provider, res.status, body, settings.apiKey, req.url);

  const invalid = (why: string) => new WebSearchError("invalid_response", `${label} hat eine ungültige Antwort geliefert (${why}).`, { status: res.status });
  if (body.length > MAX_RESPONSE_CHARS) throw invalid("Antwort zu groß");
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    const html = /^\s*</.test(body) || /html/i.test(res.headers.get("content-type") ?? "");
    if (provider === "searxng" && html) {
      throw new WebSearchError(
        "invalid_response",
        "SearXNG hat HTML statt JSON geliefert. Stimmt die Adresse, und ist in der settings.yml unter search.formats „json“ freigegeben?",
        { status: res.status },
      );
    }
    throw invalid(html ? "HTML statt JSON" : "kein JSON");
  }
  const raw = req.parse(data);
  if (!raw) throw invalid("unerwartetes Format");
  return normalizeResults(raw, settings, count);
}

/** Verständliche deutsche Meldung (Schlüssel ungültig, Kontingent erschöpft, nicht erreichbar …). */
export function describeWebSearchError(err: unknown): string {
  if (err instanceof WebSearchError) return err.message;
  if (err instanceof Error && err.name === "TimeoutError") return "Der Suchanbieter hat nicht rechtzeitig geantwortet.";
  if (err instanceof Error && err.name === "AbortError") return "Die Suche wurde abgebrochen.";
  if (err instanceof TypeError && causeCodes(err).length > 0) return networkError(err, "Der Suchanbieter", "").message;
  if (err instanceof Error) return err.message || "Unbekannter Fehler bei der Websuche.";
  return String(err);
}

// ---------------------------------------------------------------------------------------------
// Anfragen je Anbieter

function buildRequest(s: WebSettings, q: string, count: number): ProviderRequest {
  const headers: Record<string, string> = { Accept: "application/json", "User-Agent": s.userAgent };
  switch (s.provider) {
    case "brave": {
      if (!s.apiKey) throw new WebSearchError("not_configured", `Für Brave Search fehlt der API-Schlüssel (${SETTINGS_HINT}).`);
      const url = new URL("https://api.search.brave.com/res/v1/web/search");
      url.searchParams.set("q", q);
      url.searchParams.set("count", String(count));
      const lang = braveLanguage(s.language);
      if (lang) url.searchParams.set("search_lang", lang);
      url.searchParams.set("safesearch", s.safeSearch);
      return {
        url: url.href,
        init: { method: "GET", headers: { ...headers, "X-Subscription-Token": s.apiKey } },
        parse: parseBrave,
      };
    }
    case "tavily": {
      if (!s.apiKey) throw new WebSearchError("not_configured", `Für Tavily fehlt der API-Schlüssel (${SETTINGS_HINT}).`);
      const body: Record<string, unknown> = { query: q, max_results: count, search_depth: "basic" };
      // Tavily kann selbst nach Domains filtern (Grenzen laut API: 300 bzw. 150 Einträge); gefiltert wird danach trotzdem
      const include = tavilyDomains(s.allowedDomains);
      const exclude = tavilyDomains(s.blockedDomains);
      if (include.length > 0 && include.length <= 300) body.include_domains = include;
      if (exclude.length > 0 && exclude.length <= 150) body.exclude_domains = exclude;
      return {
        url: "https://api.tavily.com/search",
        init: {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json", Authorization: `Bearer ${s.apiKey}` },
          body: JSON.stringify(body),
        },
        parse: parseTavily,
      };
    }
    case "searxng": {
      if (!s.baseUrl) throw new WebSearchError("not_configured", `Für SearXNG fehlt die Adresse der Instanz, z. B. http://searxng:8080 (${SETTINGS_HINT}).`);
      const url = searxngUrl(s.baseUrl);
      url.searchParams.set("q", q);
      url.searchParams.set("format", "json");
      if (s.language) url.searchParams.set("language", s.language);
      url.searchParams.set("safesearch", String({ off: 0, moderate: 1, strict: 2 }[s.safeSearch]));
      // Der Bot-Schutz (limiter) von SearXNG weist Anfragen ohne Accept-Language ab
      const h: Record<string, string> = { ...headers, "Accept-Language": s.language ? `${s.language},en;q=0.5` : "en" };
      if (s.apiKey) h.Authorization = `Bearer ${s.apiKey}`;
      return { url: url.href, init: { method: "GET", headers: h }, parse: parseSearxng };
    }
    default:
      throw new WebSearchError("not_configured", `Unbekannter Suchanbieter „${String(s.provider)}“ (${SETTINGS_HINT}).`);
  }
}

function searxngUrl(baseUrl: string): URL {
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    throw new WebSearchError("not_configured", `Die SearXNG-Adresse „${baseUrl}“ ist ungültig, z. B. http://searxng:8080 (${SETTINGS_HINT}).`);
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    throw new WebSearchError("not_configured", `Die SearXNG-Adresse muss mit http:// oder https:// beginnen (${SETTINGS_HINT}).`);
  }
  base.search = "";
  base.hash = "";
  // Pfad der Instanz bleibt erhalten (z. B. https://host/searxng); „/search“ nicht doppelt anhängen
  const path = base.pathname.replace(/\/+$/, "");
  base.pathname = path.endsWith("/search") ? path : `${path}/search`;
  return base;
}

/** Sprachcodes, die Brave für `search_lang` kennt (andere Werte lehnt die API mit 422 ab). */
const BRAVE_LANGS = new Set(
  ("ar eu bn bg ca zh-hans zh-hant hr cs da nl en en-gb et fi fr gl de gu he hi hu is it jp kn ko lv lt ms ml mr nb pl " +
    "pt-br pt-pt pa ro ru sr sk sl es sv ta te th tr uk vi").split(" "),
);
const BRAVE_LANG_ALIASES: Record<string, string> = { ja: "jp", zh: "zh-hans", pt: "pt-br", no: "nb", iw: "he" };

function braveLanguage(lang: string): string | undefined {
  if (!lang) return undefined;
  const code = BRAVE_LANG_ALIASES[lang] ?? lang;
  return BRAVE_LANGS.has(code) ? code : undefined;
}

function tavilyDomains(list: string[]): string[] {
  return [...new Set(list.map((d) => d.replace(/^\*\./, "")))];
}

// ---------------------------------------------------------------------------------------------
// Antworten parsen (defensiv: fehlende/falsche Felder führen zum Auslassen des Treffers, nicht zum Fehler)

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function parseBrave(data: unknown): RawResult[] | null {
  if (!isObject(data)) return null;
  // Ohne Treffer fehlt „web“ ganz
  if (data.web === undefined || data.web === null) return [];
  if (!isObject(data.web)) return null;
  const results = data.web.results ?? [];
  if (!Array.isArray(results)) return null;
  return results.filter(isObject).map((r) => ({ title: r.title, url: r.url, snippet: r.description, published: r.page_age ?? r.age }));
}

function parseTavily(data: unknown): RawResult[] | null {
  if (!isObject(data) || !Array.isArray(data.results)) return null;
  return data.results.filter(isObject).map((r) => ({ title: r.title, url: r.url, snippet: r.content, published: r.published_date }));
}

function parseSearxng(data: unknown): RawResult[] | null {
  if (!isObject(data) || !Array.isArray(data.results)) return null;
  return data.results.filter(isObject).map((r) => ({ title: r.title, url: r.url, snippet: r.content, published: r.publishedDate }));
}

function normalizeResults(raw: RawResult[], s: WebSettings, count: number): WebSearchResult[] {
  const out: WebSearchResult[] = [];
  const seen = new Set<string>();
  const lists = { allowedDomains: s.allowedDomains, blockedDomains: s.blockedDomains };
  for (const r of raw) {
    if (out.length >= count) break;
    if (typeof r.url !== "string") continue;
    let u: URL;
    try {
      u = new URL(r.url.trim());
    } catch {
      continue;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") continue;
    if (u.username || u.password) continue;
    const host = u.hostname.toLowerCase().replace(/\.$/, "");
    if (!host || !hostAllowed(host, lists)) continue;
    const key = dedupeKey(u);
    if (seen.has(key)) continue;
    seen.add(key);
    const title = cleanSnippet(typeof r.title === "string" ? r.title : "", MAX_TITLE_CHARS) || host;
    const snippet = cleanSnippet(typeof r.snippet === "string" ? r.snippet : "", MAX_SNIPPET_CHARS);
    const published = normalizeDate(r.published);
    out.push({ title, url: u.href, snippet, ...(published ? { published } : {}) });
  }
  return out;
}

/** Gleiche Seite = gleiche URL ohne Fragment, Schema-unabhängig, ohne abschließenden Schrägstrich. */
function dedupeKey(u: URL): string {
  const path = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, "") : "";
  return `${u.hostname.toLowerCase().replace(/\.$/, "")}${u.port ? `:${u.port}` : ""}${path}${u.search}`;
}

/** ISO-Datum → JJJJ-MM-TT; sonst (z. B. „2 days ago“, RFC-Datum) gekürzt übernommen. */
function normalizeDate(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = cleanSnippet(v, 60);
  if (!s) return undefined;
  const iso = /^(\d{4}-\d{2}-\d{2})(?:[T ]|$)/.exec(s);
  return iso ? iso[1] : s;
}

// ---------------------------------------------------------------------------------------------
// Text bereinigen

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", thinsp: " ", shy: "",
  hellip: "…", ndash: "–", mdash: "—", minus: "−", laquo: "«", raquo: "»", lsaquo: "‹", rsaquo: "›",
  bdquo: "„", ldquo: "“", rdquo: "”", sbquo: "‚", lsquo: "‘", rsquo: "’", middot: "·", bull: "•",
  auml: "ä", ouml: "ö", uuml: "ü", Auml: "Ä", Ouml: "Ö", Uuml: "Ü", szlig: "ß",
  eacute: "é", egrave: "è", ecirc: "ê", aacute: "á", agrave: "à", acirc: "â", oacute: "ó", ocirc: "ô",
  uacute: "ú", iacute: "í", ccedil: "ç", ntilde: "ñ", Eacute: "É",
  euro: "€", pound: "£", yen: "¥", cent: "¢", copy: "©", reg: "®", trade: "™", deg: "°", sect: "§", para: "¶",
  times: "×", divide: "÷", plusmn: "±", frac12: "½", frac14: "¼", frac34: "¾", micro: "µ",
};

/** Inline-Auszeichnungen (Brave markiert Suchbegriffe mit <strong>) ohne, alle anderen Tags mit Leerzeichen entfernen. */
const INLINE_TAGS = new Set(["strong", "b", "em", "i", "u", "mark", "span", "a", "small", "sub", "sup", "code", "abbr", "q", "s", "font"]);

/**
 * Snippet/Titel bereinigen: HTML-Tags und Kommentare entfernen, Entities dekodieren, Steuerzeichen und überflüssigen
 * Leerraum entfernen, auf `max` Zeichen kürzen (an einer Wortgrenze, mit „…“).
 */
export function cleanSnippet(input: string, max = MAX_SNIPPET_CHARS): string {
  // Obergrenze vor den Regexen, damit große Eingaben nie teuer werden
  let s = input.length > 20_000 ? input.slice(0, 20_000) : input;
  s = s.replace(/<!--[\s\S]*?(?:-->|$)/g, " ");
  s = s.replace(/<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, " ");
  s = s.replace(/<\/?([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*>/g, (_, tag: string) => (INLINE_TAGS.has(tag.toLowerCase()) ? "" : " "));
  s = s.replace(/&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z][a-zA-Z0-9]{1,31});/g, (m, ent: string) => {
    if (ent[0] === "#") {
      const cp = ent[1] === "x" || ent[1] === "X" ? Number.parseInt(ent.slice(2), 16) : Number.parseInt(ent.slice(1), 10);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return "";
      return String.fromCodePoint(cp);
    }
    return NAMED_ENTITIES[ent] ?? NAMED_ENTITIES[ent.toLowerCase()] ?? m;
  });
  s = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200d\ufeff]/g, "");
  s = s.replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max - 60 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

// ---------------------------------------------------------------------------------------------
// Fehler

function clampCount(n: number): number {
  if (!Number.isFinite(n)) return 5;
  return Math.min(MAX_COUNT, Math.max(1, Math.trunc(n)));
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

/** Kurze Fehlermeldung aus dem Antworttext (Brave: error.detail, Tavily: detail.error, sonst message/error/detail). */
function serverDetail(body: string, apiKey: string): { text: string; code: string } {
  let text = "";
  let code = "";
  try {
    const data: unknown = JSON.parse(body);
    if (isObject(data)) {
      const err = data.error;
      const detail = data.detail;
      if (isObject(err)) {
        text = String(err.detail ?? err.message ?? "");
        code = String(err.code ?? "");
      } else if (typeof err === "string") text = err;
      if (!text && isObject(detail)) text = String(detail.error ?? detail.message ?? "");
      else if (!text && typeof detail === "string") text = detail;
      if (!text && typeof data.message === "string") text = data.message;
    }
  } catch {
    // Kein JSON: kurzer Klartext ist brauchbar, HTML-Fehlerseiten nicht
    if (!/<[a-z!]/i.test(body)) text = body;
  }
  if (apiKey) text = text.split(apiKey).join("***");
  text = cleanSnippet(text, 200);
  return { text, code };
}

function httpError(provider: WebSearchProvider, status: number, body: string, apiKey: string, url: string): WebSearchError {
  const label = LABEL[provider];
  const { text, code } = serverDetail(body, apiKey);
  const detail = text ? ` (${label}: „${text}“)` : "";
  const make = (c: WebSearchErrorCode, msg: string) => new WebSearchError(c, msg, { status });

  if (provider === "searxng") {
    if (status === 401) return make("auth", `SearXNG verlangt eine Anmeldung (HTTP 401). Bitte den API-Schlüssel (Bearer-Token) prüfen (${SETTINGS_HINT}).`);
    if (status === 403) {
      return make(
        "auth",
        "SearXNG verweigert die Anfrage (HTTP 403). Meist ist das JSON-Format nicht freigegeben: in der settings.yml unter search.formats „json“ ergänzen. Steht ein Zugangsschutz davor, den API-Schlüssel prüfen.",
      );
    }
    if (status === 404) return make("http", `Unter ${url.split("?")[0]} antwortet keine SearXNG-Suche (HTTP 404). Stimmt die Adresse der Instanz?`);
  }
  if (status === 401 || status === 403 || (status === 422 && /TOKEN|SUBSCRIPTION|AUTH/i.test(code))) {
    return make("auth", `${label} hat den API-Schlüssel abgelehnt (HTTP ${status}). Bitte den Schlüssel prüfen (${SETTINGS_HINT}).${detail ? ` ${detail.trim()}` : ""}`);
  }
  if (status === 402 || status === 432 || status === 433 || /QUOTA|USAGE_LIMIT/i.test(code)) {
    return make("quota", `Das Kontingent bei ${label} ist erschöpft (HTTP ${status}). Bitte Tarif bzw. Abrechnung beim Anbieter prüfen.`);
  }
  if (status === 429) {
    return make("rate_limit", `${label} meldet zu viele Anfragen oder ein erschöpftes Kontingent (HTTP 429). Bitte kurz warten und sonst den Tarif prüfen.`);
  }
  if (status >= 500) return make("server", `${label} ist gerade gestört (HTTP ${status}). Bitte später erneut versuchen.`);
  return make("http", `${label} meldet einen Fehler (HTTP ${status})${detail}.`);
}

function redirectError(provider: WebSearchProvider, res: Response, url: string): WebSearchError {
  const label = LABEL[provider];
  let target = "";
  const location = res.headers.get("location");
  if (location) {
    try {
      const t = new URL(location, url);
      target = `${t.origin}${t.pathname}`;
    } catch {
      // ungültige Location – ohne Ziel melden
    }
  }
  const hint = provider === "searxng" ? " Bitte die endgültige Adresse der Instanz eintragen (z. B. https statt http)." : "";
  return new WebSearchError("redirect", `${label} leitet die Suche weiter${target ? ` nach ${target}` : ""} (HTTP ${res.status}).${hint}`, { status: res.status });
}

/** Fehlercodes entlang der cause-Kette (undici: TypeError „fetch failed“ → cause mit code, ggf. AggregateError). */
function causeCodes(err: unknown): string[] {
  const codes: string[] = [];
  const stack: unknown[] = [err];
  for (let i = 0; i < 20 && stack.length > 0; i++) {
    const e = stack.shift();
    if (!isObjectLike(e)) continue;
    if (typeof e.code === "string") codes.push(e.code);
    if (e.cause !== undefined) stack.push(e.cause);
    if (Array.isArray(e.errors)) stack.push(...e.errors);
  }
  return codes;
}

const isObjectLike = (v: unknown): v is Record<string, unknown> => (typeof v === "object" || typeof v === "function") && v !== null;

function networkError(err: unknown, label: string, host: string): WebSearchError {
  const codes = causeCodes(err);
  const at = host ? ` (${host})` : "";
  const make = (code: WebSearchErrorCode, msg: string) => new WebSearchError(code, msg, { cause: err });
  const has = (...c: string[]) => codes.find((x) => c.includes(x));

  if (has("ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "EAI_FAIL", "EAI_NODATA")) {
    return make("network", `${label} ist nicht erreichbar: Der Name${host ? ` „${host.replace(/:\d+$/, "")}“` : ""} lässt sich nicht auflösen (DNS). Stimmt die Adresse, und hat der Server Internet bzw. DNS?`);
  }
  if (has("ECONNREFUSED")) return make("network", `${label}${at} lehnt die Verbindung ab. Läuft der Dienst, und stimmt der Port?`);
  if (has("ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "EHOSTUNREACH", "ENETUNREACH", "EHOSTDOWN", "ENETDOWN")) {
    return make("network", `${label}${at} ist nicht erreichbar (keine Verbindung). Bitte Netzwerk, Firewall und Proxy prüfen.`);
  }
  const tls = codes.find((c) => /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|ERR_TLS|ERR_SSL/.test(c));
  if (tls) {
    return make("tls", `Das TLS-Zertifikat von ${label}${at} wird nicht akzeptiert (${tls}). Bei eigenen Zertifikaten „Zertifikatsfehler ignorieren“ einschalten.`);
  }
  if (has("EPROTO")) return make("tls", `Die TLS-Verbindung zu ${label}${at} ist fehlgeschlagen. Spricht der Server überhaupt HTTPS (sonst http:// verwenden)?`);
  if (has("ECONNRESET", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CLOSED")) return make("network", `Die Verbindung zu ${label}${at} wurde unterbrochen. Bitte erneut versuchen.`);
  const msg = err instanceof Error ? err.message : String(err);
  // Die Meldung kann die vollständige Adresse enthalten (ggf. mit Zugangsdaten) – URLs daraus entfernen
  const safe = msg.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[Adresse]").slice(0, 200);
  return make("network", `${label}${at} ist nicht erreichbar${msg ? ` (${codes[codes.length - 1] ?? safe})` : ""}.`);
}
