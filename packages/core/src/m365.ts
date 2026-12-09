import { createHash, createPublicKey, randomBytes, verify as verifySignature, type webcrypto } from "node:crypto";
import { z } from "zod";

/**
 * Microsoft 365 / Entra ID: eine App-Registrierung für Teams-Bot und Dashboard-Anmeldung (OIDC).
 * Nur Single Tenant – Tokens anderer Organisationen werden abgelehnt.
 */
export const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Gespeicherter Zustand – bewusst ohne GUID-Prüfung, damit übernommene Altwerte nicht verloren gehen. */
export const m365SettingsSchema = z.object({
  tenantId: z.string().trim().default(""),
  clientId: z.string().trim().default(""),
  clientSecret: z.string().default(""),
  /** Anmeldung am Dashboard mit Microsoft-Konto (unabhängig vom Teams-Kanal). */
  loginEnabled: z.boolean().default(false),
  /** Öffentliche Adresse des Dashboards für die Redirect-URI. Leer = Adresse der aktuellen Anfrage. */
  dashboardUrl: z
    .string()
    .trim()
    .transform((v) => v.replace(/\/+$/, ""))
    .refine((v) => v === "" || /^https?:\/\/[^/\s]+$/.test(v), "Bitte nur Schema und Host angeben, z. B. https://agenthelper.firma.de")
    .default(""),
});
const guidOrEmpty = (label: string) => z.string().trim().refine((v) => v === "" || GUID_RE.test(v), `${label}: erwartet wird eine GUID (xxxxxxxx-xxxx-…)`);

/** Eingabe im Dashboard: IDs müssen GUIDs sein. */
export const m365InputSchema = m365SettingsSchema.extend({
  tenantId: guidOrEmpty("Verzeichnis-ID (Tenant-ID)"),
  clientId: guidOrEmpty("Anwendungs-ID (Client-ID)"),
});

export type M365Settings = z.infer<typeof m365SettingsSchema>;
export type M365Credentials = Pick<M365Settings, "tenantId" | "clientId" | "clientSecret">;

export const m365Configured = (s: M365Credentials): boolean => Boolean(s.tenantId && s.clientId && s.clientSecret);

export const M365_CALLBACK_PATH = "/api/v1/auth/m365/callback";
/** Delegierte Berechtigungen der Anmeldung. User.Read braucht es für den Test (/me) und als Standard jeder App. */
export const M365_LOGIN_SCOPES = ["openid", "profile", "email", "User.Read"];
export const GRAPH_SCOPE = "https://graph.microsoft.com/.default";
export const BOT_FRAMEWORK_SCOPE = "https://api.botframework.com/.default";

const authority = (tenantId: string) => `https://login.microsoftonline.com/${tenantId}`;
type Fetch = typeof fetch;

// ---- Fehler ----------------------------------------------------------------------------

export class M365Error extends Error {
  readonly code: string | undefined;
  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

/** Bekannte AADSTS-Codes in verständliche Sätze übersetzen. */
const AADSTS: Record<string, string> = {
  "7000215": "Das Client-Secret ist falsch. Achtung: Gemeint ist der Wert des Secrets, nicht die Secret-ID.",
  "7000222": "Das Client-Secret ist abgelaufen. Bitte in Entra ID ein neues erzeugen.",
  "700016": "Eine App mit dieser Anwendungs-ID gibt es in diesem Tenant nicht.",
  "90002": "Diesen Tenant gibt es nicht. Bitte die Verzeichnis-ID prüfen.",
  "900023": "Die Verzeichnis-ID ist ungültig.",
  "50011": "Die Redirect-URI ist in der App-Registrierung nicht eingetragen (Authentifizierung › Web).",
  "500113": "In der App-Registrierung ist keine Redirect-URI eingetragen.",
  "65001": "Die Berechtigungen wurden noch nicht erteilt. Bitte in Entra ID die Administratorzustimmung erteilen.",
  "50105": "Dein Konto ist dieser App nicht zugewiesen (Unternehmensanwendungen › Benutzer und Gruppen).",
  "700054": "Die Anmeldung verlangt einen anderen Antworttyp. Bitte in der App-Registrierung „Web“ als Plattform verwenden.",
  "53003": "Eine Richtlinie für bedingten Zugriff hat die Anmeldung blockiert.",
};

export function describeAadError(error: string | undefined, description: string | undefined): string {
  const code = /AADSTS(\d+)/.exec(description ?? "")?.[1];
  if (code && AADSTS[code]) return `${AADSTS[code]} (AADSTS${code})`;
  const first = (description ?? "").split(/\r?\n/)[0]?.replace(/\s*Trace ID:.*$/, "").trim();
  return first || error || "Unbekannter Fehler bei Microsoft";
}

async function tokenRequest(fetchFn: Fetch, tenantId: string, params: Record<string, string>) {
  let res: Response;
  try {
    res = await fetchFn(`${authority(tenantId)}/oauth2/v2.0/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new M365Error(`Microsoft ist nicht erreichbar: ${err instanceof Error ? err.message : String(err)}`);
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof data.access_token !== "string") {
    const desc = typeof data.error_description === "string" ? data.error_description : undefined;
    throw new M365Error(describeAadError(data.error as string | undefined, desc ?? `HTTP ${res.status}`), /AADSTS(\d+)/.exec(desc ?? "")?.[1]);
  }
  return data as { access_token: string; id_token?: string; scope?: string };
}

/** App-Token (Client Credentials) für eine Ressource, z. B. Graph oder Bot Framework. */
export async function clientCredentialsToken(creds: M365Credentials, scope: string, fetchFn: Fetch = fetch): Promise<string> {
  const data = await tokenRequest(fetchFn, creds.tenantId, {
    grant_type: "client_credentials",
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    scope,
  });
  return data.access_token;
}

// ---- JWT ---------------------------------------------------------------------------------

export function decodeJwt(token: string): { header: Record<string, unknown>; payload: Record<string, unknown>; signingInput: string; signature: Buffer } {
  const parts = token.split(".");
  if (parts.length !== 3) throw new M365Error("Ungültiges Token");
  const json = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
  try {
    return { header: json(parts[0]!), payload: json(parts[1]!), signingInput: `${parts[0]}.${parts[1]}`, signature: Buffer.from(parts[2]!, "base64url") };
  } catch {
    throw new M365Error("Ungültiges Token");
  }
}

export type Jwks = { keys: (webcrypto.JsonWebKey & { kid?: string })[] };

const jwksCache = new Map<string, { at: number; jwks: Jwks }>();

/** Signaturschlüssel des Tenants (1 h zwischengespeichert; bei unbekannter kid sofort neu geladen). */
export async function tenantJwks(tenantId: string, opts: { refresh?: boolean; fetchFn?: Fetch } = {}): Promise<Jwks> {
  const cached = jwksCache.get(tenantId);
  if (cached && !opts.refresh && Date.now() - cached.at < 3600_000) return cached.jwks;
  const res = await (opts.fetchFn ?? fetch)(`${authority(tenantId)}/discovery/v2.0/keys`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new M365Error(`Signaturschlüssel von Microsoft nicht abrufbar (HTTP ${res.status})`);
  const jwks = (await res.json()) as Jwks;
  jwksCache.set(tenantId, { at: Date.now(), jwks });
  return jwks;
}

export type IdTokenClaims = {
  oid: string;
  tid: string;
  name: string | null;
  /** Kandidaten für die Zuordnung zu einem Konto: email, preferred_username, upn (klein geschrieben). */
  emails: string[];
  raw: Record<string, unknown>;
};

/** Prüft Signatur (RS256), Aussteller, Zielgruppe, Tenant, Ablauf und Nonce eines ID-Tokens. */
export function verifyIdToken(
  token: string,
  expected: { tenantId: string; clientId: string; nonce: string },
  jwks: Jwks,
  now = Date.now(),
): IdTokenClaims {
  const { header, payload, signingInput, signature } = decodeJwt(token);
  if (header.alg !== "RS256") throw new M365Error("Nicht unterstützter Signaturalgorithmus im ID-Token");
  const jwk = jwks.keys.find((k) => k.kid === header.kid);
  if (!jwk) throw new M365Error("Unbekannter Signaturschlüssel", "kid");
  const key = createPublicKey({ key: jwk, format: "jwk" });
  if (!verifySignature("RSA-SHA256", Buffer.from(signingInput), key, signature)) throw new M365Error("Signatur des ID-Tokens ist ungültig");

  const tenant = expected.tenantId.toLowerCase();
  if (String(payload.tid ?? "").toLowerCase() !== tenant) throw new M365Error("Das Konto gehört nicht zu eurer Organisation (falscher Tenant)");
  if (payload.iss !== `https://login.microsoftonline.com/${payload.tid}/v2.0`) throw new M365Error("Unerwarteter Aussteller im ID-Token");
  if (payload.aud !== expected.clientId) throw new M365Error("Das ID-Token ist für eine andere App ausgestellt");
  if (payload.nonce !== expected.nonce) throw new M365Error("Nonce stimmt nicht – bitte die Anmeldung neu starten");
  const sec = now / 1000;
  const skew = 300;
  if (typeof payload.exp !== "number" || payload.exp + skew < sec) throw new M365Error("Das ID-Token ist abgelaufen");
  if (typeof payload.nbf === "number" && payload.nbf - skew > sec) throw new M365Error("Das ID-Token ist noch nicht gültig");
  if (typeof payload.oid !== "string" || !payload.oid) throw new M365Error("Im ID-Token fehlt die Objekt-ID (oid)");

  const emails = [payload.email, payload.preferred_username, payload.upn]
    .filter((v): v is string => typeof v === "string" && v.includes("@"))
    .map((v) => v.trim().toLowerCase());
  return { oid: payload.oid, tid: String(payload.tid), name: typeof payload.name === "string" ? payload.name : null, emails: [...new Set(emails)], raw: payload };
}

// ---- Anmeldung (Authorization Code + PKCE) ------------------------------------------------

export type LoginRequest = { state: string; nonce: string; verifier: string };

export function newLoginRequest(): LoginRequest {
  const r = () => randomBytes(32).toString("base64url");
  return { state: r(), nonce: r(), verifier: r() };
}

export function authorizeUrl(creds: Pick<M365Credentials, "tenantId" | "clientId">, redirectUri: string, req: LoginRequest): string {
  const url = new URL(`${authority(creds.tenantId)}/oauth2/v2.0/authorize`);
  url.search = new URLSearchParams({
    client_id: creds.clientId,
    response_type: "code",
    response_mode: "query",
    redirect_uri: redirectUri,
    scope: M365_LOGIN_SCOPES.join(" "),
    state: req.state,
    nonce: req.nonce,
    code_challenge: createHash("sha256").update(req.verifier).digest("base64url"),
    code_challenge_method: "S256",
    prompt: "select_account",
  }).toString();
  return url.toString();
}

export async function redeemCode(
  creds: M365Credentials,
  redirectUri: string,
  code: string,
  req: LoginRequest,
  fetchFn: Fetch = fetch,
): Promise<{ claims: IdTokenClaims; accessToken: string }> {
  const data = await tokenRequest(fetchFn, creds.tenantId, {
    grant_type: "authorization_code",
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    code,
    redirect_uri: redirectUri,
    code_verifier: req.verifier,
    scope: M365_LOGIN_SCOPES.join(" "),
  });
  if (!data.id_token) throw new M365Error("Microsoft hat kein ID-Token geliefert – fehlt die Berechtigung „openid“?");
  const expected = { tenantId: creds.tenantId, clientId: creds.clientId, nonce: req.nonce };
  let claims: IdTokenClaims;
  try {
    claims = verifyIdToken(data.id_token, expected, await tenantJwks(creds.tenantId, { fetchFn }));
  } catch (err) {
    // Microsoft rotiert Schlüssel – bei unbekannter kid einmal neu laden
    if (!(err instanceof M365Error && err.code === "kid")) throw err;
    claims = verifyIdToken(data.id_token, expected, await tenantJwks(creds.tenantId, { fetchFn, refresh: true }));
  }
  return { claims, accessToken: data.access_token };
}

// ---- Verbindungstest ------------------------------------------------------------------------

export type Check = { ok: boolean; error?: string };
export type M365TestResult = {
  /** Client-Credentials-Token für Microsoft Graph – prüft Tenant, App-ID und Secret. */
  credentials: Check & { appName?: string };
  /** Anwendungsberechtigungen (Graph, mit Administratorzustimmung) laut Token. */
  applicationPermissions: string[];
  /** Token für den Bot Framework – Voraussetzung für den Teams-Kanal. */
  botFramework: Check;
};

export async function testM365(creds: M365Credentials, fetchFn: Fetch = fetch): Promise<M365TestResult> {
  const result: M365TestResult = { credentials: { ok: false }, applicationPermissions: [], botFramework: { ok: false } };
  try {
    const token = await clientCredentialsToken(creds, GRAPH_SCOPE, fetchFn);
    const { payload } = decodeJwt(token);
    result.credentials = { ok: true, ...(typeof payload.app_displayname === "string" ? { appName: payload.app_displayname } : {}) };
    result.applicationPermissions = Array.isArray(payload.roles) ? (payload.roles as string[]).toSorted() : [];
  } catch (err) {
    result.credentials = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  try {
    await clientCredentialsToken(creds, BOT_FRAMEWORK_SCOPE, fetchFn);
    result.botFramework = { ok: true };
  } catch (err) {
    result.botFramework = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  return result;
}

export type M365LoginTest = {
  ok: boolean;
  error?: string;
  name?: string | null;
  emails?: string[];
  /** Delegierte Berechtigungen laut Zugriffstoken (scp). */
  delegatedPermissions?: string[];
  /** Ergebnis von GET /me mit dem Zugriffstoken. */
  graphMe?: Check & { userPrincipalName?: string; mail?: string | null };
  /** Admin-Konto, mit dem diese Person angemeldet würde. */
  matchedAccount?: { displayName: string; email: string | null } | null;
};

/** Ruft /me mit dem delegierten Token auf und liest die erteilten Berechtigungen. */
export async function inspectDelegatedToken(accessToken: string, fetchFn: Fetch = fetch): Promise<Pick<M365LoginTest, "delegatedPermissions" | "graphMe">> {
  let delegatedPermissions: string[] = [];
  try {
    const scp = decodeJwt(accessToken).payload.scp;
    delegatedPermissions = typeof scp === "string" ? scp.split(" ").filter(Boolean).toSorted() : [];
  } catch {
    /* Graph-Tokens können verschlüsselt sein – dann bleibt die Liste leer */
  }
  try {
    const res = await fetchFn("https://graph.microsoft.com/v1.0/me?$select=userPrincipalName,mail", {
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json().catch(() => ({}))) as { userPrincipalName?: string; mail?: string | null; error?: { message?: string } };
    if (!res.ok) return { delegatedPermissions, graphMe: { ok: false, error: data.error?.message ?? `HTTP ${res.status}` } };
    return { delegatedPermissions, graphMe: { ok: true, ...(data.userPrincipalName ? { userPrincipalName: data.userPrincipalName } : {}), mail: data.mail ?? null } };
  } catch (err) {
    return { delegatedPermissions, graphMe: { ok: false, error: err instanceof Error ? err.message : String(err) } };
  }
}
