import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from "node:dns";
import { isIP } from "node:net";
import { Agent } from "undici";
import { z } from "zod";

/**
 * Verbindungsoptionen für Dienste im internen Netz (MCP-Server, Wiki.js, KI-Endpunkt).
 *
 * - `hostIp`: feste IP für den Hostnamen der URL („interner DNS“), für Namen, die der DNS-Server des
 *   Containers nicht kennt. Die URL bleibt unverändert, Host-Header und TLS-Prüfung (SNI, Zertifikatsname)
 *   laufen also weiter über den Hostnamen.
 * - `ignoreTlsErrors`: Zertifikat nicht prüfen (selbstsignierte oder abgelaufene Zertifikate).
 *   Die Verbindung ist dann weiter verschlüsselt, aber nicht mehr gegen Mithörer abgesichert.
 */
export type NetOptions = { hostIp?: string | null; ignoreTlsErrors?: boolean | null };

export const hostIpSchema = z
  .string()
  .trim()
  .refine((v) => v === "" || isIP(v) !== 0, "Bitte eine gültige IPv4- oder IPv6-Adresse angeben, z. B. 10.0.5.20")
  .default("");

export const ignoreTlsErrorsSchema = z.boolean().default(false);

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** Löst `hostname` immer zu `ip` auf, alle anderen Namen (z. B. nach einer Weiterleitung) normal per DNS. */
export function pinnedLookup(hostname: string, ip: string) {
  const host = hostname.toLowerCase();
  const family = isIP(ip);
  return (name: string, options: LookupOptions, callback: LookupCallback): void => {
    if (name.toLowerCase() !== host) {
      dnsLookup(name, options, callback as never);
      return;
    }
    if (options.all) callback(null, [{ address: ip, family }]);
    else callback(null, ip, family);
  };
}

const agents = new Map<string, Agent>();

function agentFor(pin: { hostname: string; ip: string } | undefined, ignoreTlsErrors: boolean): Agent {
  const key = `${pin ? `${pin.hostname.toLowerCase()}\n${pin.ip}` : "*"}\n${ignoreTlsErrors}`;
  let agent = agents.get(key);
  if (!agent) {
    agent = new Agent({
      connect: {
        ...(pin ? { lookup: pinnedLookup(pin.hostname, pin.ip) as never } : {}),
        ...(ignoreTlsErrors ? { rejectUnauthorized: false } : {}),
      },
    });
    agents.set(key, agent);
  }
  return agent;
}

/**
 * `fetch` für eine Verbindung: ohne Optionen das normale fetch, sonst eines mit fester IP für den
 * Hostnamen der URL bzw. ohne Zertifikatsprüfung.
 */
export function fetchFor(url: string, opts: NetOptions = {}): typeof fetch {
  const ip = opts.hostIp?.trim();
  const { hostname } = new URL(url);
  // Enthält die URL schon eine IP, gibt es nichts aufzulösen
  const pin = ip && !isIP(hostname.replace(/^\[|\]$/g, "")) ? { hostname, ip } : undefined;
  const ignoreTlsErrors = !!opts.ignoreTlsErrors;
  if (!pin && !ignoreTlsErrors) return fetch;
  const dispatcher = agentFor(pin, ignoreTlsErrors);
  return ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, { ...init, dispatcher } as RequestInit)) as typeof fetch;
}
