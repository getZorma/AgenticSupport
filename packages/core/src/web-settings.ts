import { isIP } from "node:net";
import { z } from "zod";
import { hostIpSchema, ignoreTlsErrorsSchema } from "./net.ts";
import { parseCidr, type WebProxy } from "./web-fetch.ts";

/**
 * Internet-Zugriff der Agenten (docs/internet-zugriff.md): Websuche über einen Suchanbieter und Abruf öffentlicher Webseiten.
 * Pro Agent einzeln einzuschalten (agents.web_search_enabled, agents.web_fetch_enabled); diese Einstellungen gelten für alle.
 */
/** Domain (auch interne Namen ohne Punkt wie „intranet“, IDN als xn--) oder IP-Adresse (exakter Vergleich). */
const HOST_RE = /^(\*\.)?(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const domainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .refine((v) => HOST_RE.test(v) || isIP(v.replace(/^\[|\]$/g, "")) === 6, "Ungültige Domain");

/** „searxng-builtin“ = das mitinstallierte SearXNG (./setup.sh --searxng), Adresse aus ZORMA_SEARXNG_URL. */
export const WEB_SEARCH_PROVIDERS = ["brave", "tavily", "searxng", "searxng-builtin"] as const;
export type WebSearchProvider = (typeof WEB_SEARCH_PROVIDERS)[number];

/**
 * Adresse des inkludierten SearXNG (Dienst „searxng“), von setup.sh nur bei eingeschaltetem Dienst gesetzt; sonst "".
 * Wird bei jedem Aufruf gelesen, damit Tests die Umgebung setzen können.
 */
export function builtinSearxngUrl(env: NodeJS.ProcessEnv = process.env): string {
  return env.ZORMA_SEARXNG_URL?.trim() ?? "";
}

export const webSettingsSchema = z.object({
  /** Suchanbieter; leer = Websuche für alle Agenten aus. */
  provider: z.enum(["", ...WEB_SEARCH_PROVIDERS]).default(""),
  /** API-Schlüssel (Brave, Tavily); bei SearXNG optional. Geheimnis. */
  apiKey: z.string().default(""),
  /** Adresse der eigenen SearXNG-Instanz, z. B. http://searxng:8080. Nur für provider = searxng. */
  baseUrl: z
    .string()
    .trim()
    .refine((v) => !/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(v), "Keine Zugangsdaten in der Adresse – für SearXNG den API-Schlüssel nutzen")
    .default(""),
  /** Feste IP / Zertifikatsprüfung für den Suchanbieter (wie bei anderen internen Diensten). */
  hostIp: hostIpSchema,
  ignoreTlsErrors: ignoreTlsErrorsSchema,
  /** Treffer pro Suche. */
  maxResults: z.number().int().min(1).max(20).default(5),
  /** Bevorzugte Sprache der Treffer (ISO-639-1), leer = egal. */
  language: z
    .string()
    .trim()
    .toLowerCase()
    .refine((v) => v === "" || /^[a-z]{2}$/.test(v), "Bitte einen zweistelligen Sprachcode angeben, z. B. de")
    .default("de"),
  safeSearch: z.enum(["off", "moderate", "strict"]).default("moderate"),

  /** Abruf von Webseiten (web_fetch) global erlaubt. Aus = kein Agent bekommt das Tool. */
  fetchEnabled: z.boolean().default(true),
  fetchTimeoutSeconds: z.number().int().min(1).max(60).default(15),
  /** Höchstgröße einer abgerufenen Antwort (vor der Textextraktion). */
  fetchMaxKb: z.number().int().min(16).max(20_480).default(3072),
  /** Höchstlänge des Textes, den das Modell pro Abruf bekommt. */
  fetchMaxChars: z.number().int().min(1000).max(100_000).default(15_000),
  /** Auch private/interne Adressen (10.x, 192.168.x, localhost, Docker-Netze …) erlauben. Standard aus (SSRF-Schutz). */
  allowPrivateNetworks: z.boolean().default(false),
  /** Leer = alle Domains; sonst nur diese (inkl. Subdomains). Gilt für web_fetch und filtert Suchtreffer. */
  allowedDomains: z.array(domainSchema).max(500).default([]),
  /** Immer gesperrt (inkl. Subdomains). Gilt für web_fetch und filtert Suchtreffer. */
  blockedDomains: z.array(domainSchema).max(500).default([]),
  /** Erlaubte Ziel-Ports für web_fetch; leer = alle. Standard: übliche Web-Ports. */
  allowedPorts: z.array(z.number().int().min(1).max(65535)).max(50).default([80, 443, 8080, 8443]),
  /** Immer gesperrte Netze (CIDR oder einzelne IP), auch bei „Interne Netze erlauben“ – z. B. die öffentliche IP des
   *  eigenen Servers oder intern genutzte öffentliche Adressbereiche. */
  blockedNetworks: z
    .array(z.string().trim().toLowerCase().refine((v) => parseCidr(v) !== null, "Ungültiges Netz – bitte z. B. 203.0.113.7 oder 198.51.100.0/24 angeben"))
    .max(200)
    .default([]),
  /** HTTP(S)-Proxy für Abruf und Websuche (Brave, Tavily), z. B. http://proxy.firma.de:3128; leer = direkt. */
  proxyUrl: z
    .string()
    .trim()
    .refine((v) => v === "" || /^https?:\/\/[^/?#@]+\/?$/i.test(v), "Bitte eine Proxy-Adresse wie http://proxy:3128 angeben (ohne Pfad und ohne Zugangsdaten)")
    .default(""),
  /** Anmeldung am Proxy (Basic); Passwort ist ein Geheimnis. */
  proxyUsername: z.string().trim().max(200).default(""),
  proxyPassword: z.string().max(500).default(""),
  userAgent: z.string().trim().min(1).max(300).default("Mozilla/5.0 (compatible; ZormaAgent/1.0; KI-Assistent)"),
});

export type WebSettings = z.infer<typeof webSettingsSchema>;

/** Ist die Websuche eingerichtet (Anbieter samt nötiger Angaben)? */
export function webSearchConfigured(s: WebSettings): boolean {
  if (s.provider === "") return false;
  if (s.provider === "searxng") return s.baseUrl !== "";
  if (s.provider === "searxng-builtin") return builtinSearxngUrl() !== "";
  return s.apiKey !== "";
}

/** Proxy für ausgehende Web-Verbindungen laut Einstellungen, sonst undefined. */
export function webProxy(s: Pick<WebSettings, "proxyUrl" | "proxyUsername" | "proxyPassword">): WebProxy | undefined {
  if (!s.proxyUrl) return undefined;
  return { url: s.proxyUrl, ...(s.proxyUsername ? { username: s.proxyUsername, password: s.proxyPassword } : {}) };
}

/** Sicherheitsregeln für safeFetch aus den Einstellungen (web_fetch und Testabruf). */
export function webFetchPolicy(s: WebSettings) {
  const proxy = webProxy(s);
  return {
    allowPrivateNetworks: s.allowPrivateNetworks,
    allowedDomains: s.allowedDomains,
    blockedDomains: s.blockedDomains,
    allowedPorts: s.allowedPorts,
    blockedNetworks: s.blockedNetworks,
    ...(proxy ? { proxy } : {}),
  };
}
