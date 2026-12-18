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
/**
 * So lange muss ein Kanal-Konto mit der Person verknüpft sein, bevor es an Kalender und Mails kommt – es sei denn, die
 * Verbindung zu Microsoft wurde aus genau diesem Kanal-Konto heraus hergestellt. Schutz gegen fremd eingelöste Codes.
 */
export const IDENTITY_GRACE_MS = 24 * 60 * 60_000;
/** Höchstdauer der Token-Anfrage, während die Zeile der Verbindung gesperrt ist. */
const REFRESH_TIMEOUT_MS = 8_000;
/** OAuth-Fehler beim Erneuern, nach denen nur ein neues Verbinden hilft. */
const INVALIDATING_OAUTH_ERRORS = new Set(["invalid_grant", "interaction_required", "consent_required", "login_required"]);

// ---- Zugriffsregel --------------------------------------------------------------------------------------------------

/**
 * Wer handelt in diesem Lauf, und wo? Gesetzt wird das NUR, wenn ein Mensch selbst in seinem Chat schreibt bzw. eine
 * Bestätigung anklickt (router.ts, confirmation-flow.ts). Ohne diese Angabe (Test-Chat im Dashboard, Erinnerungen,
 * automatische Läufe) gibt es keinen Zugriff auf persönliche Integrationen.
 *
 * Läufe, die Anfragen anderer Agenten bzw. anderer Personen bearbeiten (z. B. Inter-Agent-Kommunikation), setzen KEIN
 * actor – auch nicht den Besitzer des Agenten. Sonst könnte jemand über den Agenten eines anderen dessen Mails lesen
 * lassen (Confused Deputy). `origin` ist deshalb Pflicht und wird von der Zugriffsregel verlangt.
 */
export type IntegrationActor = {
  userId: string;
  conversationType: "direct" | "group";
  /** Herkunft des Laufs: nur „ein Mensch schreibt bzw. bestätigt selbst in seinem Chat“ bekommt Zugriff. */
  origin: "human-direct";
  /** Kanal-Konto, über das die Person schreibt (channel_identities) – für die Wartezeit neu verknüpfter Konten. */
  channel: string;
  externalId: string;
};

export type PersonalAccessDenial = "no-actor" | "not-human" | "agent-disabled" | "not-personal" | "not-owner" | "not-direct" | "feature-disabled" | "not-configured";

export type PersonalIntegrationGate = { ok: true } | { ok: false; reason: PersonalAccessDenial; message: string };

const DENIAL_TEXT: Record<PersonalAccessDenial, string> = {
  "no-actor": "In diesem Lauf ist nicht bekannt, wer fragt.",
  "not-human": "Dieser Lauf wurde nicht von der Person selbst in ihrem Chat ausgelöst.",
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
  if (actor.origin !== "human-direct" || !actor.channel || !actor.externalId) return deny("not-human");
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
      /**
       * Das Kanal-Konto, über das die Person schreibt, ist erst kürzlich verknüpft (und die Verbindung stammt nicht von
       * dort): keine Bereiche, nur „verbinden“. `message` erklärt der Person, warum.
       */
      identityHold: { until: Date | null; message: string } | null;
    };

/**
 * Zugriffsregel samt Verbindung (Bedingung e). Mit `agentId` wird der Agent frisch geladen – so greifen Änderungen
 * (Sichtbarkeit, Besitzer, deaktiviert) auch zwischen Anbieten und Ausführen bzw. vor einer bestätigten Ausführung.
 * Läufe, die Anfragen anderer Agenten oder Personen bearbeiten, rufen das NIE mit dem Besitzer als actor auf (siehe
 * IntegrationActor) – sie bekommen keinen Zugriff auf persönliche Integrationen.
 */
export async function personalM365Access(
  deps: { store: IntegrationStore; settings: { get(): { m365?: M365Settings; personalM365?: PersonalM365Settings } }; now?: () => Date },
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
  const identityHold = connection ? await holdForIdentity(deps.store, actor!, connection, (deps.now?.() ?? new Date()).getTime()) : null;
  const areas = connection?.status === "active" && !identityHold ? intersectAreas(allowed, areasFromScopes(connection.scopes)) : noAreas();
  return { ok: true, connection, allowed, areas, identityHold };
}

/**
 * Wartezeit für neu verknüpfte Kanal-Konten: Wer (z. B. mit einem fremden Code) ein Chat-Konto an eine Person hängt, kommt
 * erst nach IDENTITY_GRACE_MS an deren Kalender und Mails – die Person bekommt in ihren bisherigen Chats einen Hinweis
 * (housekeeping.ts) und kann reagieren. Sofort geht es nur, wenn die Verbindung aus genau diesem Kanal-Konto heraus
 * hergestellt wurde: Dafür musste sich die Person bei Microsoft mit dem eigenen Konto anmelden.
 */
async function holdForIdentity(store: IntegrationStore, actor: IntegrationActor, connection: IntegrationConnection, now: number): Promise<{ until: Date | null; message: string } | null> {
  if (connection.connectedChannel === actor.channel && connection.connectedExternalId === actor.externalId) return null;
  const linkedAt = await store.identityLinkedAt(actor.userId, actor.channel, actor.externalId);
  if (!linkedAt) {
    return { until: null, message: "Dieses Chat-Konto ist nicht (mehr) mit dem Konto der Person verknüpft. Kalender und Mails gibt es hier deshalb nicht." };
  }
  const until = new Date(new Date(linkedAt).getTime() + IDENTITY_GRACE_MS);
  if (until.getTime() <= now) return null;
  return {
    until,
    message:
      "Dieses Chat-Konto wurde erst vor Kurzem mit dem Konto der Person verknüpft. Aus Sicherheitsgründen kommt es erst 24 Stunden danach an Kalender und Mails " +
      "– damit niemand mit einem fremden Zugangscode an private Daten kommt. Sofort geht es, wenn die Person ihr Microsoft-Konto von hier aus neu verbindet (m365_verbinden); " +
      "dafür meldet sie sich bei Microsoft mit ihrem eigenen Konto an.",
  };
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
  /** Kanal-Konto, aus dem heraus die Verbindung hergestellt wurde (Link aus diesem Chat); null = unbekannt. */
  connectedChannel: string | null;
  connectedExternalId: string | null;
};

export type NewIntegrationConnection = Pick<IntegrationConnection, "userId" | "provider" | "externalId" | "accountName" | "accountEmail" | "accountDisplayName" | "scopes"> &
  Partial<Pick<IntegrationConnection, "connectedChannel" | "connectedExternalId">> & {
    refreshToken: string;
  };

/** Kanal-Konto, aus dessen Chat ein Link zum Verbinden angefordert wurde. */
export type IntegrationOrigin = { channel: string; externalId: string };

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
  /**
   * Markiert die Verbindung als ungültig – aber nur, wenn sie nicht neuer ist als `connectedAt` (die gelesene). Hat die
   * Person inzwischen neu verbunden, bleibt die neue Verbindung unberührt.
   */
  markInvalid(connectionId: string, error: string, connectedAt: Date): Promise<void>;
  /** Löscht die Verbindung der Person. true, wenn es eine gab. */
  remove(userId: string, provider: string): Promise<boolean>;
  /** `origin`: Chat-Konto, in dem der Link angefordert wurde – die Verbindung merkt es sich (Wartezeit, holdForIdentity). */
  createLink(userId: string, agentId: string | null, provider: string, ttlMs?: number, origin?: IntegrationOrigin): Promise<{ token: string; expiresAt: Date }>;
  agent(id: string): Promise<Agent | undefined>;
  /** Seit wann ist das Kanal-Konto mit dieser Person verknüpft? undefined = gar nicht (mehr). */
  identityLinkedAt(userId: string, channel: string, externalId: string): Promise<Date | undefined>;
};

export const linkTokenHash = (token: string) => createHash("sha256").update(`zorma-integration-link:${token}`).digest("hex");
/** Kontext, an den das Refresh-Token einer Verbindung gebunden ist (AES-GCM-Zusatzdaten). */
export const refreshTokenContext = (userId: string, provider: string) => `user_integrations:${userId}:${provider}`;

const CONNECTION_COLUMNS = (sql: Sql) =>
  sql`id, user_id, provider, external_id, account_name, account_email, account_display_name, scopes, status, last_error, connected_at, last_used_at,
      connected_channel, connected_external_id`;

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
        // Nicht ewig auf eine Sperre warten (Server und Worker erneuern gleichzeitig); die Token-Anfrage selbst ist kurz begrenzt
        await tx`set local lock_timeout = '15s'`;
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
          insert into user_integrations (user_id, provider, external_id, account_name, account_email, account_display_name, scopes, refresh_token,
                                         connected_channel, connected_external_id)
          values (${c.userId}, ${c.provider}, ${c.externalId}, ${c.accountName}, ${c.accountEmail}, ${c.accountDisplayName}, ${c.scopes}::text[],
                  ${box.encryptBound(c.refreshToken, refreshTokenContext(c.userId, c.provider))}, ${c.connectedChannel ?? null}, ${c.connectedExternalId ?? null})
          on conflict (user_id, provider) do update set
            external_id = excluded.external_id, account_name = excluded.account_name, account_email = excluded.account_email,
            account_display_name = excluded.account_display_name, scopes = excluded.scopes, refresh_token = excluded.refresh_token,
            connected_channel = excluded.connected_channel, connected_external_id = excluded.connected_external_id,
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
    async markInvalid(connectionId, error, connectedAt) {
      // Eine inzwischen neu hergestellte Verbindung (connected_at später) darf der alte Fehler nicht treffen
      await sql`
        update user_integrations set status = 'invalid', last_error = ${error.slice(0, 500)}, updated_at = now()
        where id = ${connectionId} and connected_at <= ${new Date(connectedAt)}::timestamptz + interval '1 millisecond'`;
    },
    async remove(userId, provider) {
      const rows = await sql`delete from user_integrations where user_id = ${userId} and provider = ${provider} returning id`;
      return rows.length > 0;
    },
    async createLink(userId, agentId, provider, ttlMs = INTEGRATION_LINK_TTL_MS, origin) {
      const token = randomBytes(32).toString("base64url");
      const expiresAt = new Date(Date.now() + ttlMs);
      await sql`delete from integration_link_requests where expires_at < now() - interval '1 day'`;
      await sql`
        insert into integration_link_requests (token_hash, user_id, agent_id, provider, expires_at, origin_channel, origin_external_id)
        values (${linkTokenHash(token)}, ${userId}, ${agentId}, ${provider}, ${expiresAt}, ${origin?.channel ?? null}, ${origin?.externalId ?? null})`;
      return { token, expiresAt };
    },
    agent: (id) => getAgentById(sql, id),
    async identityLinkedAt(userId, channel, externalId) {
      const [row] = await sql<{ linkedAt: Date }[]>`
        select linked_at from channel_identities where user_id = ${userId} and channel = ${channel} and external_id = ${externalId}`;
      return row?.linkedAt;
    },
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
 * Berechtigungen der wirksamen Bereiche. `invalid_grant`, `interaction_required`, `consent_required` und `login_required`
 * markieren die Verbindung als ungültig (IntegrationInvalidError) – die Person muss neu verbinden.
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
          const fresh = await refreshDelegatedToken(deps.m365, refreshToken, scopes, deps.fetch ?? fetch, { timeoutMs: REFRESH_TIMEOUT_MS });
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
      if (err instanceof M365Error && err.oauthError && INVALIDATING_OAUTH_ERRORS.has(err.oauthError)) {
        // Abgelaufen, widerrufen, Passwort geändert, neue Zustimmung oder Anmeldung nötig: nur neu verbinden hilft
        tokenCache.delete(key);
        await deps.store.markInvalid(connection.id, err.message, connection.connectedAt);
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
