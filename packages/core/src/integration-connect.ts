/**
 * Verbinden eines persönlichen Microsoft-365-Kontos über einen Einmal-Link (Authorization Code Flow mit PKCE, delegiert).
 * Getrennt von der Admin-Anmeldung am Dashboard: eigener Callback, eigene Tabelle, nie eine Dashboard-Sitzung.
 *
 * Ablauf: Link öffnen (GET, nur Anzeige) → „Mit Microsoft verbinden“ (POST) legt den Zustand serverseitig an und leitet
 * zu Microsoft → Rücksprung verbraucht den Zustand genau einmal, prüft ID-Token und Identität → Verbindung speichern oder
 * – wenn die Identität nur über die E-Mail-Adresse passt – erst nach ausdrücklicher Bestätigung auf einer Seite.
 * Die HTTP-Seiten selbst stehen im Server (apps/server/src/routes/integrations.ts).
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Sql } from "./db.ts";
import {
  areasFromScopes,
  authorizeUrl,
  graphIdentity,
  intersectAreas,
  allowedAreas,
  m365Configured,
  PERSONAL_M365_AREAS,
  PERSONAL_M365_CALLBACK_PATH,
  personalM365Scopes,
  redeemCode,
  describeAadError,
  type M365Settings,
  type PersonalM365Areas,
  type PersonalM365Settings,
} from "./m365.ts";
import { clearIntegrationTokenCache, IntegrationError, linkTokenHash, M365_PROVIDER, personalM365Ready, sqlIntegrationStore } from "./integrations.ts";
import type { SecretBox } from "./secrets.ts";

/** So lange darf die Anmeldung bei Microsoft samt Bestätigung dauern. */
export const CONNECT_FLOW_TTL_MS = 10 * 60_000;

export type ConnectDeps = {
  sql: Sql;
  settings: { get(): { m365: M365Settings; personalM365?: PersonalM365Settings }; secrets: SecretBox };
  /** Austauschbar für Tests (Token-Endpunkt, Signaturschlüssel, Graph). */
  fetch?: typeof fetch;
};

export type LinkInfo = { userName: string; userEmail: string | null; agentName: string | null; areas: PersonalM365Areas; expiresAt: Date };

export type ConnectOutcome =
  | { kind: "connected"; userName: string; account: string }
  | { kind: "confirm"; confirmToken: string; userName: string; agentName: string | null; account: string; accountName: string | null; areas: PersonalM365Areas }
  | { kind: "error"; status: number; message: string };

const fail = (message: string, status = 400): ConnectOutcome => ({ kind: "error", status, message });
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const flowContext = (id: string, part: "secret" | "pending") => `integration_oauth_flows:${id}:${part}`;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const featureError = (deps: ConnectDeps): string | undefined => {
  const s = deps.settings.get();
  if (!s.personalM365?.enabled) return "Persönliche Integrationen sind nicht eingeschaltet. Bitte wende dich an deine Administration.";
  if (!personalM365Ready(s.m365, s.personalM365)) return "Microsoft 365 ist nicht vollständig eingerichtet. Bitte wende dich an deine Administration.";
  return undefined;
};

/** Gültiger, unbenutzter Link – ohne ihn zu verbrauchen. GET auf den Link (auch von Vorschau-Bots) ändert nichts. */
export async function describeConnectLink(deps: ConnectDeps, token: string): Promise<LinkInfo | undefined> {
  if (!token || token.length > 200) return undefined;
  const [row] = await deps.sql<{ userName: string; userEmail: string | null; agentName: string | null; expiresAt: Date }[]>`
    select u.display_name as user_name, u.email as user_email, a.name as agent_name, l.expires_at
    from integration_link_requests l join users u on u.id = l.user_id left join agents a on a.id = l.agent_id
    where l.token_hash = ${linkTokenHash(token)} and l.provider = ${M365_PROVIDER} and l.used_at is null and l.expires_at > now()`;
  if (!row) return undefined;
  const personal = deps.settings.get().personalM365;
  return { ...row, areas: allowedAreas(personal ?? { enabled: false, calendarRead: false, calendarWrite: false, mailRead: false, mailSend: false, mailDraft: false }) };
}

/** Klick auf „Mit Microsoft verbinden“: Zustand serverseitig anlegen. `state` kommt ins Cookie des Browsers. */
export async function startConnect(deps: ConnectDeps, token: string): Promise<{ ok: true; url: string; state: string } | { ok: false; status: number; message: string }> {
  const disabled = featureError(deps);
  if (disabled) return { ok: false, status: 403, message: disabled };
  const [link] = await deps.sql<{ userId: string; userEmail: string | null }[]>`
    select l.user_id, u.email as user_email from integration_link_requests l join users u on u.id = l.user_id
    where l.token_hash = ${linkTokenHash(token)} and l.provider = ${M365_PROVIDER} and l.used_at is null and l.expires_at > now()`;
  if (!link) return { ok: false, status: 410, message: "Dieser Link ist abgelaufen oder wurde schon verwendet. Lass dir von deinem Assistenten einen neuen geben." };
  const { m365, personalM365 } = deps.settings.get();
  const state = randomBytes(32).toString("base64url");
  const nonce = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const id = sha(state);
  // Redirect-Basis nur aus der Einstellung – nie aus Host-Headern der Anfrage
  const redirectUri = `${m365.dashboardUrl}${PERSONAL_M365_CALLBACK_PATH}`;
  await deps.sql`delete from integration_oauth_flows where expires_at < now() - interval '1 day'`;
  await deps.sql`
    insert into integration_oauth_flows (id, link_token_hash, user_id, provider, secret, redirect_uri, expires_at)
    values (${id}, ${linkTokenHash(token)}, ${link.userId}, ${M365_PROVIDER}, ${deps.settings.secrets.encryptBound(JSON.stringify({ nonce, verifier }), flowContext(id, "secret"))},
            ${redirectUri}, ${new Date(Date.now() + CONNECT_FLOW_TTL_MS)})`;
  const scopes = personalM365Scopes(allowedAreas(personalM365!));
  // select_account: nicht stillschweigend das Konto nehmen, das im Browser gerade angemeldet ist
  const url = authorizeUrl(m365, redirectUri, { state, nonce, verifier }, { scopes, prompt: "select_account", ...(link.userEmail ? { loginHint: link.userEmail } : {}) });
  return { ok: true, url, state };
}

const sameSecret = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * Rücksprung von Microsoft. Der Zustand wird atomar genau einmal verbraucht (Wiederholung → abgelehnt) und muss zum
 * Cookie des Browsers passen, der die Anmeldung gestartet hat.
 */
export async function finishConnect(
  deps: ConnectDeps,
  q: { cookieState: string | undefined; state: string | undefined; code: string | undefined; error: string | undefined; errorDescription: string | undefined },
): Promise<ConnectOutcome> {
  if (!q.state || !q.cookieState || !sameSecret(q.state, q.cookieState)) {
    return fail("Die Anmeldung wurde in einem anderen Browser gestartet oder ist abgelaufen. Bitte öffne den Link noch einmal.");
  }
  const id = sha(q.state);
  const [flow] = await deps.sql<{ linkTokenHash: string; userId: string; secret: string; redirectUri: string }[]>`
    update integration_oauth_flows set used_at = now()
    where id = ${id} and used_at is null and expires_at > now() and provider = ${M365_PROVIDER}
    returning link_token_hash, user_id, secret, redirect_uri`;
  if (!flow) return fail("Diese Anmeldung ist abgelaufen oder wurde schon abgeschlossen. Bitte lass dir einen neuen Link geben.");
  if (q.error) {
    return fail(q.error === "access_denied" && !q.errorDescription?.includes("AADSTS") ? "Die Anmeldung wurde abgebrochen." : describeAadError(q.error, q.errorDescription));
  }
  if (!q.code) return fail("Microsoft hat keinen Anmeldecode geliefert.");
  const disabled = featureError(deps);
  if (disabled) return fail(disabled, 403);
  const { m365, personalM365 } = deps.settings.get();
  if (!m365Configured(m365)) return fail("Microsoft 365 ist nicht vollständig eingerichtet.", 403);

  const { nonce, verifier } = JSON.parse(deps.settings.secrets.decryptBound(flow.secret, flowContext(id, "secret"))) as { nonce: string; verifier: string };
  const fetchFn = deps.fetch ?? fetch;
  let redeemed: Awaited<ReturnType<typeof redeemCode>>;
  try {
    redeemed = await redeemCode(m365, flow.redirectUri, q.code, { state: q.state, nonce, verifier }, fetchFn, { scopes: personalM365Scopes(allowedAreas(personalM365!)) });
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
  const { claims } = redeemed;
  if (!redeemed.refreshToken) return fail("Microsoft hat kein Refresh-Token geliefert – fehlt in der App-Registrierung die Berechtigung „offline_access“?");

  const [user] = await deps.sql<{ id: string; displayName: string; email: string | null; entraOid: string | null; teamsIds: string[] }[]>`
    select u.id, u.display_name, u.email, u.entra_oid,
           array(select ci.external_id from channel_identities ci where ci.user_id = u.id and ci.channel = 'teams') as teams_ids
    from users u where u.id = ${flow.userId}`;
  if (!user) return fail("Dein Konto gibt es nicht mehr.", 404);

  // Wer ist angemeldet? Laut Graph mit dem frischen Zugriffstoken – nicht laut den veränderlichen Angaben im ID-Token
  // (preferred_username, email lassen sich je nach Tenant von der Person selbst bzw. bei Gastkonten frei setzen)
  let me: Awaited<ReturnType<typeof graphIdentity>>;
  try {
    me = await graphIdentity(redeemed.accessToken, fetchFn);
  } catch (err) {
    return fail(`Das Microsoft-Konto ließ sich nicht prüfen: ${err instanceof Error ? err.message : String(err)} Bitte später noch einmal versuchen.`, 502);
  }
  const oid = claims.oid.toLowerCase();
  if (me.id && me.id.toLowerCase() !== oid) return fail("Microsoft hat widersprüchliche Angaben zum Konto geliefert. Bitte die Anmeldung neu starten.", 403);
  if (me.userType?.toLowerCase() === "guest") {
    return fail("Gastkonten aus anderen Organisationen lassen sich nicht verbinden. Melde dich mit dem Konto deiner eigenen Organisation an.", 403);
  }
  const graphAddresses = [me.userPrincipalName, me.mail].filter((v): v is string => !!v).map((v) => v.toLowerCase());
  const account = me.mail ?? me.userPrincipalName ?? claims.name ?? claims.oid;

  // Identität: bekannte Microsoft-Objekt-IDs (Dashboard-Anmeldung, Teams) müssen passen. Ohne sie muss die E-Mail-Adresse
  // laut Graph (UPN oder Postfach) passen, und die Person bestätigt die Verknüpfung ausdrücklich (Schutz gegen fremde Links).
  const known = [user.entraOid, ...user.teamsIds.filter((t) => GUID.test(t))].filter((v): v is string => !!v).map((v) => v.toLowerCase());
  let verified = false;
  if (known.length > 0) {
    if (!known.includes(oid)) {
      return fail(`Das Microsoft-Konto ${account} gehört nicht zu ${user.displayName}. Melde dich mit deinem eigenen Konto an – oder hat dir jemand anderes diesen Link geschickt?`, 403);
    }
    verified = true;
  } else if (!user.email) {
    return fail("Für dein Konto ist keine E-Mail-Adresse hinterlegt, deshalb lässt sich das Microsoft-Konto nicht sicher zuordnen. Bitte deine Administration, sie unter „Nutzer“ einzutragen.", 403);
  } else if (!graphAddresses.includes(user.email.trim().toLowerCase())) {
    return fail(`Das Microsoft-Konto ${account} passt nicht zu ${user.displayName} (${user.email}). Melde dich mit deinem eigenen Konto an – oder hat dir jemand anderes diesen Link geschickt?`, 403);
  }

  const [taken] = await deps.sql`select 1 from user_integrations where provider = ${M365_PROVIDER} and external_id = ${claims.oid} and user_id <> ${user.id}`;
  if (taken) return fail("Dieses Microsoft-Konto ist bereits mit einer anderen Person verbunden.", 409);

  const pending: PendingConnection = {
    externalId: claims.oid,
    accountName: me.userPrincipalName,
    accountEmail: (me.mail ?? me.userPrincipalName)?.toLowerCase() ?? null,
    accountDisplayName: claims.name,
    scopes: redeemed.scopes,
    refreshToken: redeemed.refreshToken,
  };
  if (verified) return save(deps, flow.linkTokenHash, user, pending, id);

  const confirmToken = randomBytes(32).toString("base64url");
  await deps.sql`
    update integration_oauth_flows set pending = ${deps.settings.secrets.encryptBound(JSON.stringify(pending), flowContext(id, "pending"))},
           confirm_hash = ${sha(confirmToken)}, expires_at = ${new Date(Date.now() + CONNECT_FLOW_TTL_MS)}
    where id = ${id}`;
  const [agent] = await deps.sql<{ name: string }[]>`
    select a.name from integration_link_requests l join agents a on a.id = l.agent_id where l.token_hash = ${flow.linkTokenHash}`;
  return {
    kind: "confirm",
    confirmToken,
    userName: user.displayName,
    agentName: agent?.name ?? null,
    account: pending.accountEmail ?? account,
    accountName: claims.name,
    areas: intersectAreas(allowedAreas(personalM365!), areasFromScopes(redeemed.scopes)),
  };
}

type PendingConnection = { externalId: string; accountName: string | null; accountEmail: string | null; accountDisplayName: string | null; scopes: string[]; refreshToken: string };

/** „Ja, verbinden“ auf der Bestätigungsseite: nur mit passendem Cookie und Code, genau einmal. `cancel` verwirft. */
export async function confirmConnect(deps: ConnectDeps, q: { cookieState: string | undefined; confirmToken: string | undefined; cancel?: boolean }): Promise<ConnectOutcome> {
  if (!q.cookieState || !q.confirmToken) return fail("Die Bestätigung ist abgelaufen oder kommt aus einem anderen Browser. Bitte öffne den Link noch einmal.");
  const id = sha(q.cookieState);
  // Atomar und genau einmal: den bisherigen Wert lesen und im selben Schritt löschen
  const [flow] = await deps.sql<{ linkTokenHash: string; userId: string; pending: string }[]>`
    with old as (
      select id, link_token_hash, user_id, pending from integration_oauth_flows
      where id = ${id} and confirm_hash = ${sha(q.confirmToken)} and pending is not null and expires_at > now()
      for update
    )
    update integration_oauth_flows f set pending = null, confirm_hash = null from old
    where f.id = old.id
    returning old.link_token_hash, old.user_id, old.pending`;
  if (!flow) return fail("Die Bestätigung ist abgelaufen oder wurde schon verwendet. Bitte lass dir einen neuen Link geben.");
  if (q.cancel) {
    await deps.sql`delete from integration_oauth_flows where id = ${id}`;
    return fail("Abgebrochen – es wurde nichts verbunden.", 200);
  }
  const disabled = featureError(deps);
  if (disabled) return fail(disabled, 403);
  const pending = JSON.parse(deps.settings.secrets.decryptBound(flow.pending, flowContext(id, "pending"))) as PendingConnection;
  const [user] = await deps.sql<{ id: string; displayName: string }[]>`select id, display_name from users where id = ${flow.userId}`;
  if (!user) return fail("Dein Konto gibt es nicht mehr.", 404);
  return save(deps, flow.linkTokenHash, user, pending, id);
}

async function save(deps: ConnectDeps, linkHash: string, user: { id: string; displayName: string }, pending: PendingConnection, flowId: string): Promise<ConnectOutcome> {
  // Der Link wird erst jetzt verbraucht – genau einmal und nur für die Person, für die er erzeugt wurde
  const [link] = await deps.sql<{ userId: string; originChannel: string | null; originExternalId: string | null }[]>`
    update integration_link_requests set used_at = now()
    where token_hash = ${linkHash} and used_at is null and expires_at > now() returning user_id, origin_channel, origin_external_id`;
  await deps.sql`delete from integration_oauth_flows where id = ${flowId}`;
  if (!link || link.userId !== user.id) return fail("Dieser Link ist abgelaufen oder wurde schon verwendet. Lass dir von deinem Assistenten einen neuen geben.", 410);
  const store = sqlIntegrationStore(deps.sql, deps.settings.secrets);
  try {
    // Das Chat-Konto, in dem der Link angefordert wurde, darf die Verbindung sofort nutzen (integrations.ts, holdForIdentity)
    const saved = await store.save({ userId: user.id, provider: M365_PROVIDER, ...pending, connectedChannel: link.originChannel, connectedExternalId: link.originExternalId });
    clearIntegrationTokenCache(saved.id);
  } catch (err) {
    if (err instanceof IntegrationError) return fail(err.message, err.status);
    throw err;
  }
  return { kind: "connected", userName: user.displayName, account: pending.accountEmail ?? pending.accountName ?? pending.externalId };
}

/** Lesbare Liste der Bereiche, z. B. für die Verbindungsseiten. */
export const areaNames = (areas: PersonalM365Areas, labels: Record<string, string>): string[] =>
  PERSONAL_M365_AREAS.filter((a) => areas[a] && !(a === "calendarRead" && areas.calendarWrite)).map((a) => labels[a]!);
