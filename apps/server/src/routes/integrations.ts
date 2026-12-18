import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import {
  allowedAreas,
  AREA_LABELS,
  areaNames,
  clearIntegrationTokenCache,
  confirmConnect,
  describeConnectLink,
  finishConnect,
  hasAnyArea,
  M365_PROVIDER,
  m365Configured,
  m365LoginBase,
  PERSONAL_M365_CALLBACK_PATH,
  personalM365Ready,
  personalM365Scopes,
  personalM365SettingsSchema,
  startConnect,
  type ConnectDeps,
  type ConnectOutcome,
  type PersonalM365Areas,
} from "@zorma/core";
import { body, type AppDeps } from "../app.ts";
import { isHttps, type AuthVars } from "../auth.ts";

/**
 * Persönliche Integrationen: öffentliche Seiten zum Verbinden (Einmal-Link aus dem Chat) und die Admin-API.
 * Die Seiten legen nie eine Dashboard-Sitzung an; der Zustand der Anmeldung liegt serverseitig (integration-connect.ts).
 */

const BASE = "/api/v1/integrations/m365";
const STATE_COOKIE = "zorma_integration_state";
const COOKIE_SECONDS = 600;

const connectDeps = (deps: AppDeps): ConnectDeps => ({ sql: deps.sql, settings: deps.settings, ...(deps.m365?.fetch ? { fetch: deps.m365.fetch } : {}) });

const esc = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");

/** Schlichte HTML-Seite. Formulare dürfen nur an diese Seite bzw. zu Microsoft gehen; keine Skripte, kein Einbetten. */
function page(c: Context, title: string, content: string, status = 200) {
  let login = "https://login.microsoftonline.com";
  try {
    login = new URL(m365LoginBase()).origin;
  } catch {
    // ungültige Umgebungsvariable: Standard
  }
  return c.html(
    `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)}</title><style>
body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#f6f7f9;color:#1b1f24;margin:0;padding:24px}
main{max-width:520px;margin:48px auto;background:#fff;border:1px solid #e3e6ea;border-radius:14px;padding:28px}
h1{font-size:1.3rem;margin:0 0 12px}p,li{line-height:1.5}ul{padding-left:20px}.muted{color:#5b6470;font-size:.9rem}
button{font:inherit;padding:10px 16px;border-radius:10px;border:1px solid #c8ccd2;background:#fff;cursor:pointer;margin:4px 8px 0 0}
button.primary{background:#2563eb;border-color:#2563eb;color:#fff}.box{background:#f2f4f7;border-radius:10px;padding:12px 14px}
</style></head><body><main><h1>${esc(title)}</h1>${content}</main></body></html>`,
    status as 200,
    {
      "cache-control": "no-store",
      // same-origin statt no-referrer: Sonst schicken Browser bei Formularen „Origin: null“, und die Herkunftsprüfung greift nicht.
      // Fremde Seiten (Microsoft) bekommen weiterhin keinen Referer.
      "referrer-policy": "same-origin",
      "x-frame-options": "DENY",
      "x-content-type-options": "nosniff",
      "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${login}; frame-ancestors 'none'; base-uri 'none'`,
    },
  );
}

const areaItems = (areas: PersonalM365Areas) => areaNames(areas, AREA_LABELS).map((a) => `<li>${esc(a)}</li>`).join("");

function outcomePage(c: Context, outcome: ConnectOutcome) {
  if (outcome.kind === "connected") {
    deleteCookie(c, STATE_COOKIE, { path: BASE });
    return page(
      c,
      "Microsoft 365 ist verbunden",
      `<p>Dein Microsoft-Konto <strong>${esc(outcome.account)}</strong> ist jetzt mit deinem persönlichen Assistenten verbunden.</p>
<p>Du kannst dieses Fenster schließen und im Chat weiterschreiben.</p>
<p class="muted">Trennen kannst du jederzeit im Chat („trenn mein Microsoft-Konto“) oder über deine Administration.</p>`,
    );
  }
  if (outcome.kind === "confirm") {
    return page(
      c,
      "Verbindung bestätigen",
      `<p>Das Microsoft-Konto</p><p class="box"><strong>${esc(outcome.account)}</strong>${outcome.accountName ? `<br>${esc(outcome.accountName)}` : ""}</p>
<p>wird mit dem AgentHelper-Konto von <strong>${esc(outcome.userName)}</strong> verbunden${outcome.agentName ? ` – für den persönlichen Assistenten <strong>${esc(outcome.agentName)}</strong>` : ""}. Er bekommt dann Zugriff auf:</p>
<ul>${areaItems(outcome.areas)}</ul>
<p><strong>Bist du nicht ${esc(outcome.userName)}?</strong> Dann hat dir jemand anderes diesen Link geschickt – bitte abbrechen.</p>
<form method="post" action="${BASE}/confirm"><input type="hidden" name="token" value="${esc(outcome.confirmToken)}">
<button class="primary" type="submit" name="action" value="confirm">Ja, verbinden</button><button type="submit" name="action" value="cancel">Abbrechen</button></form>`,
    );
  }
  deleteCookie(c, STATE_COOKIE, { path: BASE });
  return page(c, outcome.status === 200 ? "Abgebrochen" : "Verbinden nicht möglich", `<p>${esc(outcome.message)}</p><p class="muted">Du kannst dieses Fenster schließen.</p>`, outcome.status);
}

/**
 * Formulare dieser Seiten dürfen nur von ihnen selbst kommen (Schutz gegen Login-CSRF: eine fremde Seite schickt den
 * Browser der Person mit einem untergeschobenen Link los). Geprüft werden Sec-Fetch-Site und Origin gegen die
 * öffentliche Adresse des Dashboards. Fehlen beide Kopfzeilen (keine Browser), wird nichts abgelehnt.
 */
export function sameOriginForm(headers: { origin: string | undefined; secFetchSite: string | undefined }, dashboardUrl: string): boolean {
  const site = headers.secFetchSite?.toLowerCase();
  if (site && site !== "same-origin") return false;
  const origin = headers.origin;
  if (origin === undefined) return true;
  if (origin === "null") return site === "same-origin";
  try {
    return dashboardUrl !== "" && origin === new URL(dashboardUrl).origin;
  } catch {
    return false;
  }
}

const formAllowed = (c: Context, deps: AppDeps) =>
  sameOriginForm({ origin: c.req.header("origin"), secFetchSite: c.req.header("sec-fetch-site") }, deps.settings.get().m365.dashboardUrl);

const FOREIGN_FORM = "Diese Anfrage kam nicht von der Verbindungsseite. Bitte öffne den Link aus dem Chat direkt im Browser.";

/** Öffentliche Seiten – ohne Dashboard-Anmeldung, geschützt durch den Einmal-Link. Muss vor der Admin-API registriert werden. */
export function registerIntegrationPublicRoutes(app: Hono, deps: AppDeps): void {
  // GET ist idempotent: Vorschau-Bots von Teams, Telegram und Discord rufen Links ab – das darf nichts auslösen
  app.get(`${BASE}/connect/:token`, async (c) => {
    const info = await describeConnectLink(connectDeps(deps), c.req.param("token"));
    if (!info) return page(c, "Link ungültig", "<p>Dieser Link ist abgelaufen oder wurde schon verwendet. Lass dir von deinem Assistenten im Chat einen neuen geben.</p>", 410);
    return page(
      c,
      "Microsoft 365 verbinden",
      `<p>Hallo ${esc(info.userName.split(/\s+/)[0] ?? info.userName)}! Hier verbindest du dein Microsoft-365-Konto mit ${info.agentName ? `deinem persönlichen Assistenten <strong>${esc(info.agentName)}</strong>` : "deinem persönlichen Assistenten"}.</p>
<p>Er bekommt Zugriff auf:</p><ul>${areaItems(info.areas)}</ul>
<p>Nur dein persönlicher Assistent nutzt den Zugriff, und nur in deinem Direktchat. Termine anlegen und Mails senden bestätigst du jedes Mal per Button.</p>
<p>Melde dich bei Microsoft mit <strong>deinem eigenen</strong> Konto an${info.userEmail ? ` (${esc(info.userEmail)})` : ""}.</p>
<form method="post"><button class="primary" type="submit">Mit Microsoft verbinden</button></form>
<p class="muted">Dieser Link gilt nur für ${esc(info.userName)}, nur einmal und nur kurze Zeit.</p>`,
    );
  });

  app.post(`${BASE}/connect/:token`, async (c) => {
    if (!formAllowed(c, deps)) return page(c, "Verbinden nicht möglich", `<p>${esc(FOREIGN_FORM)}</p>`, 403);
    const started = await startConnect(connectDeps(deps), c.req.param("token"));
    if (!started.ok) return page(c, "Verbinden nicht möglich", `<p>${esc(started.message)}</p>`, started.status);
    // Lax: Das Cookie muss beim Rücksprung von Microsoft (Top-Level-GET) mitkommen. Es enthält nur den state.
    // Secure auch hinter einem TLS-Proxy, der die Anfrage intern per HTTP weitergibt: maßgeblich ist die öffentliche Adresse
    const secure = isHttps(c) || deps.settings.get().m365.dashboardUrl.startsWith("https:");
    setCookie(c, STATE_COOKIE, started.state, { httpOnly: true, sameSite: "Lax", secure, path: BASE, maxAge: COOKIE_SECONDS });
    return c.redirect(started.url, 302);
  });

  app.get(`${BASE}/callback`, async (c) =>
    outcomePage(
      c,
      await finishConnect(connectDeps(deps), {
        cookieState: getCookie(c, STATE_COOKIE),
        state: c.req.query("state"),
        code: c.req.query("code"),
        error: c.req.query("error"),
        errorDescription: c.req.query("error_description"),
      }),
    ),
  );

  app.post(`${BASE}/confirm`, async (c) => {
    if (!formAllowed(c, deps)) return page(c, "Verbinden nicht möglich", `<p>${esc(FOREIGN_FORM)}</p>`, 403);
    const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
    const token = typeof form.token === "string" ? form.token : undefined;
    return outcomePage(c, await confirmConnect(connectDeps(deps), { cookieState: getCookie(c, STATE_COOKIE), confirmToken: token, cancel: form.action === "cancel" }));
  });
}

type ConnectionRow = {
  id: string;
  userId: string;
  userName: string;
  userEmail: string | null;
  accountEmail: string | null;
  accountName: string | null;
  accountDisplayName: string | null;
  scopes: string[];
  status: "active" | "invalid";
  lastError: string | null;
  connectedAt: Date;
  lastUsedAt: Date | null;
};

/** Admin-API (hinter requireAdmin). Tokens verlassen den Server nie – die Liste zeigt nur Konto, Zeitpunkte, Status und Berechtigungen. */
export function registerIntegrationAdminRoutes(api: Hono<AuthVars>, deps: AppDeps): void {
  const { sql, settings: store } = deps;

  const view = async () => {
    const m = store.get().m365;
    const p = store.get().personalM365;
    const connections = await sql<ConnectionRow[]>`
      select i.id, i.user_id, u.display_name as user_name, u.email as user_email, i.account_email, i.account_name, i.account_display_name,
             i.scopes, i.status, i.last_error, i.connected_at, i.last_used_at
      from user_integrations i join users u on u.id = i.user_id
      where i.provider = ${M365_PROVIDER}
      order by u.display_name`;
    return {
      ...p,
      configured: m365Configured(m),
      dashboardUrl: m.dashboardUrl,
      ready: personalM365Ready(m, p),
      redirectUri: m.dashboardUrl ? `${m.dashboardUrl}${PERSONAL_M365_CALLBACK_PATH}` : null,
      /** Delegierte Berechtigungen (Microsoft Graph), die die App-Registrierung braucht. */
      permissions: personalM365Scopes(allowedAreas(p)),
      connections,
    };
  };

  api.get("/integrations/m365", async (c) => c.json(await view()));

  api.put("/integrations/m365", async (c) => {
    const b = await body(c, personalM365SettingsSchema);
    const m = store.get().m365;
    if (b.enabled) {
      if (!m365Configured(m)) throw new HTTPException(400, { message: "Zuerst die App-Registrierung (Tenant-ID, Client-ID, Secret) unter Microsoft 365 speichern." });
      if (!m.dashboardUrl) throw new HTTPException(400, { message: "Bitte unter Microsoft 365 die öffentliche Adresse des Dashboards eintragen – daraus entstehen die Links zum Verbinden." });
      if (!hasAnyArea(allowedAreas(b))) throw new HTTPException(400, { message: "Bitte mindestens einen Bereich erlauben." });
    }
    await store.save("personalM365", b);
    return c.json(await view());
  });

  api.delete("/integrations/m365/connections/:id", async (c) => {
    const id = z.uuid().parse(c.req.param("id"));
    const rows = await sql<{ id: string }[]>`delete from user_integrations where id = ${id} and provider = ${M365_PROVIDER} returning id`;
    if (rows.length === 0) throw new HTTPException(404, { message: "Verbindung nicht gefunden" });
    clearIntegrationTokenCache(id);
    return c.body(null, 204);
  });
}

/** Andere App oder anderer Tenant: Persönliche Tokens gehören zur alten App und werden gelöscht. */
export async function dropPersonalM365Connections(deps: Pick<AppDeps, "sql">): Promise<void> {
  await deps.sql`delete from user_integrations where provider = ${M365_PROVIDER}`;
  await deps.sql`delete from integration_oauth_flows where provider = ${M365_PROVIDER}`;
  await deps.sql`delete from integration_link_requests where provider = ${M365_PROVIDER}`;
  clearIntegrationTokenCache();
}
