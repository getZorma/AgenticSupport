import { randomBytes } from "node:crypto";
import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import {
  authorizeUrl,
  describeAadError,
  inspectDelegatedToken,
  keepSecret,
  M365_CALLBACK_PATH,
  m365Configured,
  m365InputSchema,
  newLoginRequest,
  redeemCode,
  testM365,
  type IdTokenClaims,
  type LoginRequest,
  type M365LoginTest,
  type Sql,
} from "@zorma/core";
import { body, type AppDeps } from "../app.ts";
import { createSession, isHttps, m365LoginActive, sessionUser, type AuthVars } from "../auth.ts";
import { dropPersonalM365Connections } from "./integrations.ts";

/**
 * Microsoft 365: App-Registrierung pflegen und testen, Anmeldung am Dashboard per OIDC
 * (Authorization Code Flow mit PKCE, vertraulicher Client).
 */

const FLOW_COOKIE = "zorma_m365_flow";
const FLOW_PATH = "/api/v1/auth/m365";
const FLOW_SECONDS = 600;

/**
 * Zustand zwischen Start und Rücksprung, verschlüsselt und authentifiziert (AES-GCM) im Cookie.
 * `adminId`: wer den Test gestartet hat – beim Rücksprung von Microsoft (Cross-Site) fehlt das
 * SameSite=Strict-Sitzungs-Cookie, deshalb wird die Berechtigung schon beim Start festgehalten.
 */
type Flow = LoginRequest & { mode: "login" | "test"; redirectUri: string; exp: number; adminId?: string };

/** Öffentliche Adresse des Dashboards: Einstellung oder – falls leer – die Adresse der Anfrage. */
export function dashboardOrigin(c: Context, configured: string): string {
  if (configured) return configured;
  const host = c.req.header("x-forwarded-host")?.split(",")[0]?.trim() ?? c.req.header("host") ?? new URL(c.req.url).host;
  return `${isHttps(c) ? "https" : "http"}://${host}`;
}

/** Kleine HTML-Seite statt 302: So ist die nächste Navigation same-site und das SameSite=Strict-Cookie wird mitgeschickt. */
const continueTo = (c: Context, target: string) => {
  const url = JSON.stringify(target).replaceAll("<", "\\u003c");
  const attr = target.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
  return c.html(
    `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${attr}"><title>Weiter …</title><script>location.replace(${url})</script>`,
    200,
    { "cache-control": "no-store", "referrer-policy": "no-referrer" },
  );
};

/** Findet das Admin-Konto zur Microsoft-Identität: zuerst über die Objekt-ID, sonst über die E-Mail-Adresse. */
export async function findAdminForM365(sql: Sql, claims: Pick<IdTokenClaims, "oid" | "emails">) {
  const [byOid] = await sql<{ id: string; displayName: string; email: string | null }[]>`
    select id, display_name, email from users where role = 'admin' and entra_oid = ${claims.oid}`;
  if (byOid) return { user: byOid, link: false };
  if (claims.emails.length === 0) return null;
  const [byMail] = await sql<{ id: string; displayName: string; email: string | null; entraOid: string | null }[]>`
    select id, display_name, email, entra_oid from users where role = 'admin' and lower(email) in ${sql(claims.emails)} limit 1`;
  // Schon mit einem anderen Microsoft-Konto verknüpft → nicht über die Adresse übernehmen
  if (!byMail || byMail.entraOid) return null;
  return { user: { id: byMail.id, displayName: byMail.displayName, email: byMail.email }, link: true };
}

/** Ergebnisse von Test-Anmeldungen, bis das Dashboard sie abholt. */
const loginTests = new Map<string, { at: number; adminId: string; result: M365LoginTest }>();
const rememberTest = (adminId: string, result: M365LoginTest) => {
  for (const [id, t] of loginTests) if (Date.now() - t.at > FLOW_SECONDS * 1000) loginTests.delete(id);
  const id = randomBytes(16).toString("base64url");
  loginTests.set(id, { at: Date.now(), adminId, result });
  return id;
};

export function registerM365AuthRoutes(api: Hono<AuthVars>, deps: AppDeps): void {
  const { sql, settings: store } = deps;
  const box = store.secrets;

  api.get("/auth/m365/start", async (c) => {
    const mode = c.req.query("mode") === "test" ? "test" : "login";
    const m = store.get().m365;
    let adminId: string | undefined;
    if (mode === "test") {
      adminId = (await sessionUser(c, sql, store))?.id;
      if (!adminId) throw new HTTPException(401, { message: "Bitte anmelden" });
      if (!m365Configured(m)) return continueTo(c, `/einstellungen?m365test=error&message=${encodeURIComponent("Zuerst Tenant-ID, Client-ID und Secret speichern.")}`);
    } else if (!m365LoginActive(store)) {
      return continueTo(c, `/?loginError=${encodeURIComponent("Die Anmeldung mit Microsoft ist nicht eingeschaltet.")}`);
    }
    const req = newLoginRequest();
    const redirectUri = `${dashboardOrigin(c, m.dashboardUrl)}${M365_CALLBACK_PATH}`;
    const flow: Flow = { ...req, mode, redirectUri, exp: Date.now() + FLOW_SECONDS * 1000, ...(adminId ? { adminId } : {}) };
    // Lax: Das Cookie muss beim Rücksprung von login.microsoftonline.com (Top-Level-GET) mitkommen
    setCookie(c, FLOW_COOKIE, box.encrypt(JSON.stringify(flow)), { httpOnly: true, sameSite: "Lax", secure: isHttps(c), path: FLOW_PATH, maxAge: FLOW_SECONDS });
    return c.redirect(authorizeUrl(m, redirectUri, req), 302);
  });

  api.get("/auth/m365/callback", async (c) => {
    const raw = getCookie(c, FLOW_COOKIE);
    deleteCookie(c, FLOW_COOKIE, { path: FLOW_PATH });
    let flow: Flow | null = null;
    try {
      flow = raw ? (JSON.parse(box.decrypt(raw)) as Flow) : null;
    } catch {
      flow = null;
    }
    const fail = (message: string) =>
      continueTo(c, flow?.mode === "test" ? `/einstellungen?m365test=error&message=${encodeURIComponent(message)}` : `/?loginError=${encodeURIComponent(message)}`);

    if (!flow || flow.exp < Date.now()) return fail("Die Anmeldung ist abgelaufen oder wurde in einem anderen Browser gestartet. Bitte erneut versuchen.");
    if (c.req.query("state") !== flow.state) return fail("Ungültige Antwort von Microsoft (state). Bitte erneut versuchen.");
    const error = c.req.query("error");
    if (error) {
      return fail(error === "access_denied" && !c.req.query("error_description")?.includes("AADSTS") ? "Die Anmeldung wurde abgebrochen." : describeAadError(error, c.req.query("error_description")));
    }
    const code = c.req.query("code");
    if (!code) return fail("Microsoft hat keinen Anmeldecode geliefert.");

    const m = store.get().m365;
    if (!m365Configured(m)) return fail("Microsoft 365 ist nicht vollständig eingerichtet.");
    let claims: IdTokenClaims;
    let accessToken: string;
    try {
      ({ claims, accessToken } = await redeemCode(m, flow.redirectUri, code, flow));
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
    const match = await findAdminForM365(sql, claims);

    if (flow.mode === "test") {
      const [admin] = flow.adminId ? await sql`select 1 from users where id = ${flow.adminId} and role = 'admin'` : [];
      if (!admin) return fail("Der Test wurde nicht von einem Admin gestartet.");
      const result: M365LoginTest = {
        ok: true,
        name: claims.name,
        emails: claims.emails,
        ...(await inspectDelegatedToken(accessToken)),
        matchedAccount: match ? { displayName: match.user.displayName, email: match.user.email } : null,
      };
      return continueTo(c, `/einstellungen?m365test=${rememberTest(flow.adminId!, result)}`);
    }

    if (!m365LoginActive(store)) return fail("Die Anmeldung mit Microsoft ist nicht eingeschaltet.");
    if (!match) {
      const who = claims.emails[0] ?? claims.name ?? "dieses Konto";
      return fail(`Für ${who} gibt es kein Admin-Konto. Ein Admin kann es unter „Nutzer & Gruppen“ mit dieser E-Mail-Adresse und der Rolle Admin anlegen.`);
    }
    if (match.link) await sql`update users set entra_oid = ${claims.oid} where id = ${match.user.id} and entra_oid is null`;
    await createSession(c, sql, match.user.id, "m365");
    return continueTo(c, "/");
  });
}

export function registerM365SettingsRoutes(api: Hono<AuthVars>, deps: AppDeps): void {
  const { sql, settings: store } = deps;

  const view = async (c: Context) => {
    const m = store.masked("m365");
    const [linked] = await sql<{ count: number }[]>`select count(*)::int as count from users where role = 'admin' and entra_oid is not null`;
    return {
      ...m,
      redirectUri: `${dashboardOrigin(c, m.dashboardUrl)}${M365_CALLBACK_PATH}`,
      configured: m365Configured(store.get().m365),
      loginActive: m365LoginActive(store),
      teamsEnabled: store.get().channels.teams.enabled,
      linkedAdmins: linked?.count ?? 0,
    };
  };

  api.get("/settings/m365", async (c) => c.json(await view(c)));

  api.put("/settings/m365", async (c) => {
    const b = await body(c, m365InputSchema);
    const prev = store.get().m365;
    const next = { ...b, clientSecret: keepSecret(b.clientSecret, prev.clientSecret) };
    if (!m365Configured(next)) {
      if (b.loginEnabled) throw new HTTPException(400, { message: "Für die Anmeldung mit Microsoft bitte Tenant-ID, Client-ID und Secret eintragen" });
      if (store.get().channels.teams.enabled) throw new HTTPException(400, { message: "Der Teams-Kanal ist aktiv und braucht Tenant-ID, Client-ID und Secret. Zuerst unter Kanäle abschalten." });
    }
    await store.save("m365", b);
    // Abgeschaltet oder andere App/anderer Tenant → bestehende Microsoft-Sitzungen beenden
    if (!b.loginEnabled || prev.tenantId !== b.tenantId || prev.clientId !== b.clientId) await sql`delete from sessions where method = 'm365'`;
    // Andere App/anderer Tenant → Verknüpfungen gelten nicht mehr (Objekt-IDs sind je Tenant)
    if (prev.tenantId && prev.tenantId.toLowerCase() !== b.tenantId.toLowerCase()) await sql`update users set entra_oid = null where entra_oid is not null`;
    // Persönliche Integrationen: Refresh-Tokens gelten nur für diese App in diesem Tenant
    if ((prev.tenantId && prev.tenantId.toLowerCase() !== b.tenantId.toLowerCase()) || (prev.clientId && prev.clientId.toLowerCase() !== b.clientId.toLowerCase())) {
      await dropPersonalM365Connections(deps);
    }
    return c.json(await view(c));
  });

  api.post("/settings/m365/test", async (c) => {
    const b = await body(c, m365InputSchema.pick({ tenantId: true, clientId: true, clientSecret: true }));
    const creds = { ...b, clientSecret: keepSecret(b.clientSecret, store.get().m365.clientSecret) };
    if (!m365Configured(creds)) throw new HTTPException(400, { message: "Bitte Tenant-ID, Client-ID und Secret angeben" });
    return c.json(await testM365(creds));
  });

  api.get("/settings/m365/login-test/:id", (c) => {
    const entry = loginTests.get(c.req.param("id"));
    // Nur für den Admin, der den Test gestartet hat (Bearer-Token-Zugriff: ohne Person, daher erlaubt)
    const me = c.get("me");
    if (!entry || (me && me.id !== entry.adminId)) throw new HTTPException(404, { message: "Testergebnis nicht gefunden oder abgelaufen" });
    loginTests.delete(c.req.param("id"));
    return c.json(entry.result);
  });

  api.delete("/users/:id/m365", async (c) => {
    const id = z.uuid().parse(c.req.param("id"));
    await sql`update users set entra_oid = null where id = ${id}`;
    await sql`delete from sessions where user_id = ${id} and method = 'm365'`;
    return c.body(null, 204);
  });
}
