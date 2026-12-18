import { isIP } from "node:net";
import { z } from "zod";
import { hostIpSchema, ignoreTlsErrorsSchema } from "./net.ts";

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

export const WEB_SEARCH_PROVIDERS = ["brave", "tavily", "searxng"] as const;
export type WebSearchProvider = (typeof WEB_SEARCH_PROVIDERS)[number];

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
  userAgent: z.string().trim().min(1).max(300).default("Mozilla/5.0 (compatible; ZormaAgent/1.0; KI-Assistent)"),
});

export type WebSettings = z.infer<typeof webSettingsSchema>;

/** Ist die Websuche eingerichtet (Anbieter samt nötiger Angaben)? */
export function webSearchConfigured(s: WebSettings): boolean {
  if (s.provider === "") return false;
  if (s.provider === "searxng") return s.baseUrl !== "";
  return s.apiKey !== "";
}
