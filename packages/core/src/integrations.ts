/**
 * Persönliche Integrationen: Eine Person verbindet ihr eigenes Konto bei einem Anbieter (zuerst Microsoft 365) mit
 * ihrem persönlichen Agenten. Hier liegen die zentrale Zugriffsregel, der Speicher (Tabelle `user_integrations`,
 * Einmal-Links) und die Token-Verwaltung. Tools und Prompt stehen in m365-tools.ts, die Verbindungsseiten im Server.
 */
import { createHash, randomBytes } from "node:crypto";
import { getAgentById, type Agent } from "./agents.ts";
import type { Sql } from "./db.ts";
import {
  allowedAreas,
  areasFromScopes,
  hasAnyArea,
  intersectAreas,
  m365Configured,
  M365Error,
  noAreas,
  personalM365Scopes,
  personalM365SettingsSchema,
  refreshDelegatedToken,
  type M365Settings,
  type PersonalM365Areas,
  type PersonalM365Settings,
} from "./m365.ts";
import type { SecretBox } from "./secrets.ts";

export const M365_PROVIDER = "m365";
/** So lange gilt ein Link zum Verbinden. */
export const INTEGRATION_LINK_TTL_MS = 15 * 60_000;

// ---- Zugriffsregel --------------------------------------------------------------------------------------------------

/**
 * Wer handelt in diesem Lauf, und wo? Ohne diese Angabe (Test-Chat im Dashboard, unbekannte Herkunft) gibt es keinen
 * Zugriff auf persönliche Integrationen. Das Feature „Inter-Agent-Kommunikation“ setzt hier den Besitzer des Agenten ein.
 */
export type IntegrationActor = { userId: string; conversationType: "direct" | "group" };

export type PersonalAccessDenial = "no-actor" | "agent-disabled" | "not-personal" | "not-owner" | "not-direct" | "feature-disabled" | "not-configured";

export type PersonalIntegrationGate = { ok: true } | { ok: false; reason: PersonalAccessDenial; message: string };

const DENIAL_TEXT: Record<PersonalAccessDenial, string> = {
  "no-actor": "In diesem Lauf ist nicht bekannt, wer fragt.",
  "agent-disabled": "Der Agent ist deaktiviert.",
  "not-personal": "Persönliche Integrationen gibt es nur für persönliche Agenten.",
  "not-owner": "Nur die Besitzerin bzw. der Besitzer des persönlichen Agenten hat Zugriff.",
  "not-direct": "In Gruppenchats ist der Zugriff auf persönliche Daten gesperrt – nur im Direktchat.",
  "feature-disabled": "Die Administration hat persönliche Integrationen nicht eingeschaltet.",
  "not-configured": "Microsoft 365 ist nicht vollständig eingerichtet (App-Registrierung oder Adresse des Dashboards fehlt).",
};

const deny = (reason: PersonalAccessDenial): PersonalIntegrationGate => ({ ok: false, reason, message: DENIAL_TEXT[reason] });

/** Ist Microsoft 365 für persönliche Integrationen nutzbar (App-Registrierung, öffentliche Adresse, mindestens ein Bereich)? */
export const personalM365Ready = (m365: M365Settings | undefined, personal: PersonalM365Settings | undefined): boolean =>
  Boolean(m365 && personal && m365Configured(m365) && m365.dashboardUrl && hasAnyArea(allowedAreas(personal)));

/**
 * DIE Zugriffsregel für persönliche Integrationen (Bedingungen a–d; e = „verbunden“ prüft `personalM365Access`):
 *   (a) der Agent ist persönlich (`visibility = 'personal'`) und aktiv,
 *   (b) die handelnde Person ist seine Besitzerin bzw. sein Besitzer,
 *   (c) der Chat ist ein Direktchat – in Gruppenchats nie, sonst lesen andere fremde Mails mit,
 *   (d) die Administration hat das Feature eingeschaltet und Microsoft 365 ist eingerichtet.
 * Reine Funktion ohne Datenbank; wird beim Anbieten der Tools UND vor jeder Ausführung aufgerufen.
 */
export function personalIntegrationGate(
  agent: Pick<Agent, "visibility" | "ownerUserId" | "enabled">,
  actor: IntegrationActor | undefined,
  settings: { m365?: M365Settings; personalM365?: PersonalM365Settings },
): PersonalIntegrationGate {
  if (!actor?.userId) return deny("no-actor");
  if (!agent.enabled) return deny("agent-disabled");
  if (agent.visibility !== "personal") return deny("not-personal");
  if (!agent.ownerUserId || agent.ownerUserId !== actor.userId) return deny("not-owner");
  if (actor.conversationType !== "direct") return deny("not-direct");
  if (!settings.personalM365?.enabled) return deny("feature-disabled");
  if (!personalM365Ready(settings.m365, settings.personalM365)) return deny("not-configured");
  return { ok: true };
}

export type PersonalM365Access =
  | ({ ok: false } & Extract<PersonalIntegrationGate, { ok: false }>)
  | {
      ok: true;
      /** Verbindung der Person; null = noch nicht verbunden. */
      connection: IntegrationConnection | null;
      /** Vom Admin erlaubte Bereiche. */
      allowed: PersonalM365Areas;
      /** Wirksame Bereiche: erlaubt UND in einer aktiven Verbindung erteilt. Ohne aktive Verbindung alle false. */
      areas: PersonalM365Areas;
    };

/**
 * Zugriffsregel samt Verbindung (Bedingung e). Mit `agentId` wird der Agent frisch geladen – so greifen Änderungen
 * (Sichtbarkeit, Besitzer, deaktiviert) auch zwischen Anbieten und Ausführen bzw. vor einer bestätigten Ausführung.
 * Exportiert für andere Abläufe, die im Namen des Besitzers handeln (z. B. Anfragen anderer Agenten).
 */
export async function personalM365Access(
  deps: { store: IntegrationStore; settings: { get(): { m365?: M365Settings; personalM365?: PersonalM365Settings } } },
  agent: Pick<Agent, "visibility" | "ownerUserId" | "enabled"> | { id: string },
  actor: IntegrationActor | undefined,
): Promise<PersonalM365Access> {
  const current = "visibility" in agent ? agent : await deps.store.agent(agent.id);
  if (!current) return { ok: false, reason: "agent-disabled", message: DENIAL_TEXT["agent-disabled"] };
  const settings = deps.settings.get();
  const gate = personalIntegrationGate(current, actor, settings);
  if (!gate.ok) return { ok: false, reason: gate.reason, message: gate.message };
  const allowed = allowedAreas(settings.personalM365 ?? personalM365SettingsSchema.parse({}));
  const connection = (await deps.store.connection(actor!.userId, M365_PROVIDER)) ?? null;
  const areas = connection?.status === "active" ? intersectAreas(allowed, areasFromScopes(connection.scopes)) : noAreas();
  return { ok: true, connection, allowed, areas };
}

// ---- Speicher -------------------------------------------------------------------------------------------------------

export type IntegrationConnection = {
  id: string;
  userId: string;
  provider: string;
  externalId: string;
  accountName: string | null;
  accountEmail: string | null;
  accountDisplayName: string | null;
  scopes: string[];
  status: "active" | "invalid";
  lastError: string | null;
  connectedAt: Date;
  lastUsedAt: Date | null;
};

export type NewIntegrationConnection = Pick<IntegrationConnection, "userId" | "provider" | "externalId" | "accountName" | "accountEmail" | "accountDisplayName" | "scopes"> & {
  refreshToken: string;
};

export type IntegrationLink = { userId: string; agentId: string | null; provider: string; expiresAt: Date };

export class IntegrationError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/** Die Verbindung ist ungültig geworden (Refresh-Token abgelehnt, getrennt) – die Person muss neu verbinden. */
export class IntegrationInvalidError extends Error {}

/** Speicher für Verbindungen und Einmal-Links. Austauschbar für Tests. Refresh-Tokens gehen nur entschlüsselt hinein und heraus. */
export type IntegrationStore = {
  connection(userId: string, provider: string): Promise<IntegrationConnection | undefined>;
  /**
   * Gibt das entschlüsselte Refresh-Token an `fn` und speichert ein von `fn` geliefertes neues (Rotation). Die Zeile ist
   * währenddessen gesperrt (SELECT … FOR UPDATE), damit Server und Worker nicht gleichzeitig mit demselben Token erneuern.
   */
  withRefreshToken<T>(connectionId: string, fn: (refreshToken: string) => Promise<{ refreshToken?: string; value: T }>): Promise<T>;
  /** Legt die Verbindung an bzw. ersetzt die bisherige der Person. Wirft IntegrationError (409), wenn das Konto schon jemand anderem gehört. */
  save(c: NewIntegrationConnection): Promise<IntegrationConnection>;
  touch(connectionId: string): Promise<void>;
  markInvalid(connectionId: string, error: string): Promise<void>;
  /** Löscht die Verbindung der Person. true, wenn es eine gab. */
  remove(userId: string, provider: string): Promise<boolean>;
  createLink(userId: string, agentId: string | null, provider: string, ttlMs?: number): Promise<{ token: string; expiresAt: Date }>;
  agent(id: string): Promise<Agent | undefined>;
};

export const linkTokenHash = (token: string) => createHash("sha256").update(`zorma-integration-link:${token}`).digest("hex");
/** Kontext, an den das Refresh-Token einer Verbindung gebunden ist (AES-GCM-Zusatzdaten). */
export const refreshTokenContext = (userId: string, provider: string) => `user_integrations:${userId}:${provider}`;

const CONNECTION_COLUMNS = (sql: Sql) =>
  sql`id, user_id, provider, external_id, account_name, account_email, account_display_name, scopes, status, last_error, connected_at, last_used_at`;

const DUPLICATE_ACCOUNT = "Dieses Microsoft-Konto ist bereits mit einer anderen Person verbunden.";

export function sqlIntegrationStore(sql: Sql, box: SecretBox): IntegrationStore {
  return {
    async connection(userId, provider) {
      const [row] = await sql<IntegrationConnection[]>`
        select ${CONNECTION_COLUMNS(sql)} from user_integrations where user_id = ${userId} and provider = ${provider}`;
      return row;
    },
    async withRefreshToken(connectionId, fn) {
      return sql.begin(async (tx) => {
        const [row] = await tx<{ userId: string; provider: string; refreshToken: string; status: string }[]>`
          select user_id, provider, refresh_token, status from user_integrations where id = ${connectionId} for update`;
        if (!row || row.status !== "active") throw new IntegrationInvalidError("Die Verbindung besteht nicht mehr.");
        const context = refreshTokenContext(row.userId, row.provider);
        const current = box.decryptBound(row.refreshToken, context);
        const r = await fn(current);
        if (r.refreshToken && r.refreshToken !== current) {
          await tx`update user_integrations set refresh_token = ${box.encryptBound(r.refreshToken, context)}, last_used_at = now(), updated_at = now() where id = ${connectionId}`;
        } else {
          await tx`update user_integrations set last_used_at = now() where id = ${connectionId}`;
        }
        return r.value;
      }) as never;
    },
    async save(c) {
      const [taken] = await sql<{ userId: string }[]>`
        select user_id from user_integrations where provider = ${c.provider} and external_id = ${c.externalId} and user_id <> ${c.userId}`;
      if (taken) throw new IntegrationError(DUPLICATE_ACCOUNT, 409);
      try {
        const [row] = await sql<IntegrationConnection[]>`
          insert into user_integrations (user_id, provider, external_id, account_name, account_email, account_display_name, scopes, refresh_token)
          values (${c.userId}, ${c.provider}, ${c.externalId}, ${c.accountName}, ${c.accountEmail}, ${c.accountDisplayName}, ${c.scopes}::text[],
                  ${box.encryptBound(c.refreshToken, refreshTokenContext(c.userId, c.provider))})
          on conflict (user_id, provider) do update set
            external_id = excluded.external_id, account_name = excluded.account_name, account_email = excluded.account_email,
            account_display_name = excluded.account_display_name, scopes = excluded.scopes, refresh_token = excluded.refresh_token,
            status = 'active', last_error = null, connected_at = now(), last_used_at = null, updated_at = now()
          returning ${CONNECTION_COLUMNS(sql)}`;
        return row!;
      } catch (err) {
        if ((err as { code?: string }).code === "23505") throw new IntegrationError(DUPLICATE_ACCOUNT, 409);
        throw err;
      }
    },
    async touch(connectionId) {
      // höchstens einmal pro Minute schreiben
      await sql`update user_integrations set last_used_at = now() where id = ${connectionId} and (last_used_at is null or last_used_at < now() - interval '1 minute')`;
    },
    async markInvalid(connectionId, error) {
      await sql`update user_integrations set status = 'invalid', last_error = ${error.slice(0, 500)}, updated_at = now() where id = ${connectionId}`;
    },
    async remove(userId, provider) {
      const rows = await sql`delete from user_integrations where user_id = ${userId} and provider = ${provider} returning id`;
      return rows.length > 0;
    },
    async createLink(userId, agentId, provider, ttlMs = INTEGRATION_LINK_TTL_MS) {
      const token = randomBytes(32).toString("base64url");
      const expiresAt = new Date(Date.now() + ttlMs);
      await sql`delete from integration_link_requests where expires_at < now() - interval '1 day'`;
      await sql`insert into integration_link_requests (token_hash, user_id, agent_id, provider, expires_at) values (${linkTokenHash(token)}, ${userId}, ${agentId}, ${provider}, ${expiresAt})`;
      return { token, expiresAt };
    },
    agent: (id) => getAgentById(sql, id),
  };
}

// ---- Token-Verwaltung -------------------------------------------------------------------------------------------------

type CachedToken = { token: string; expiresAt: number; scopeKey: string };
/**
 * Zugriffstokens pro Verbindung, nur im Speicher dieses Prozesses. Schlüssel enthält den Verbindungszeitpunkt: Nach
 * Trennen und neuem Verbinden (andere Person, anderes Konto) wird nie ein altes Token weiterverwendet. Vor jeder Nutzung
 * prüft der Aufrufer die Verbindung in der Datenbank.
 */
const tokenCache = new Map<string, CachedToken>();
const inflight = new Map<string, Promise<string>>();
/** So lange vor Ablauf wird ein Zugriffstoken schon erneuert. */
const EXPIRY_MARGIN_MS = 2 * 60_000;

const cacheKey = (c: Pick<IntegrationConnection, "id" | "connectedAt">) => `${c.id}:${new Date(c.connectedAt).getTime()}`;

export const clearIntegrationTokenCache = (connectionId?: string) => {
  if (!connectionId) return tokenCache.clear();
  for (const key of tokenCache.keys()) if (key.startsWith(`${connectionId}:`)) tokenCache.delete(key);
};

/**
 * Zugriffstoken für Microsoft Graph im Namen der Person. Holt es per Refresh-Token (Zeile gesperrt), speichert ein
 * rotiertes Refresh-Token und hält das Zugriffstoken bis kurz vor Ablauf im Speicher. Angefragt werden nur die
 * Berechtigungen der wirksamen Bereiche. `invalid_grant` markiert die Verbindung als ungültig (IntegrationInvalidError).
 */
export async function m365AccessToken(
  deps: { store: IntegrationStore; m365: M365Settings; fetch?: typeof fetch; now?: () => number },
  connection: IntegrationConnection,
  areas: PersonalM365Areas,
  opts: { forceRefresh?: boolean } = {},
): Promise<string> {
  if (connection.status !== "active") throw new IntegrationInvalidError(connection.lastError ?? "Die Verbindung ist nicht mehr gültig.");
  const now = deps.now ?? Date.now;
  // Je Bereich eine Berechtigung, die die Verbindung auch hat: Eine nie erteilte würde den Refresh scheitern lassen
  const scopes = personalM365Scopes(areas, connection.scopes);
  const scopeKey = scopes.join(" ");
  const key = cacheKey(connection);
  const cached = tokenCache.get(key);
  if (!opts.forceRefresh && cached && cached.scopeKey === scopeKey && cached.expiresAt - EXPIRY_MARGIN_MS > now()) {
    await deps.store.touch(connection.id).catch(() => {});
    return cached.token;
  }
  const flight = `${key}:${scopeKey}`;
  const running = inflight.get(flight);
  if (running) return running;
  const task = (async () => {
    try {
      const r = await deps.store.withRefreshToken(connection.id, async (refreshToken) => {
        try {
          const fresh = await refreshDelegatedToken(deps.m365, refreshToken, scopes, deps.fetch ?? fetch);
          return { refreshToken: fresh.refreshToken, value: fresh };
        } catch (err) {
          // Fehlertexte von Microsoft dürfen das Refresh-Token nie weitertragen (Protokoll, Tool-Ergebnis, Log)
          if (err instanceof M365Error && err.message.includes(refreshToken)) throw new M365Error(err.message.replaceAll(refreshToken, "[Token entfernt]"), err.code, err.oauthError);
          throw err;
        }
      });
      tokenCache.set(key, { token: r.accessToken, expiresAt: now() + r.expiresIn * 1000, scopeKey });
      return r.accessToken;
    } catch (err) {
      if (err instanceof M365Error && err.oauthError === "invalid_grant") {
        tokenCache.delete(key);
        await deps.store.markInvalid(connection.id, err.message);
        throw new IntegrationInvalidError(err.message);
      }
      throw err;
    } finally {
      inflight.delete(flight);
    }
  })();
  inflight.set(flight, task);
  return task;
}
