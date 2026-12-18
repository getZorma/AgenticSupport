/**
 * Kanal „App“ (Mobile-App). Anders als Telegram, Discord und Teams hängt die App nicht am Gateway, sondern spricht direkt
 * mit dem Server (`/api/app/v1`, Vertrag: docs/app-api.md). Fachlich bleibt sie ein Kanal: Pro Person und Agent gibt es
 * einen eigenen Chat (`conversations.channel = 'app'`, `external_id = <users.id>:<agents.id>`, Agent fest), Nachrichten
 * laufen durch denselben Router. Die frühere gemeinsame Unterhaltung (`external_id = users.id`) bleibt nur für Personen
 * ohne erreichbaren Agenten; Migration 016 hat ihren Verlauf auf die Agenten-Chats verteilt.
 * Hier liegt, was nur die App braucht: Sitzungen, der anzeigbare Verlauf und die Idempotenz über die `clientId`.
 */
import { randomBytes } from "node:crypto";
import { readdir, rm, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import type { ConfirmationDecision, ConfirmationRequest, InboundMessage, SourceRef } from "@zorma/channel-sdk";
import { canUseAgent } from "./access.ts";
import { getAgentBySlug, listUsableAgents, type Agent } from "./agents.ts";
import { decideConfirmation, type MessageLog } from "./confirmation-flow.ts";
import { canAllowAlways, confirmationRequest } from "./confirmations.ts";
import type { Sql } from "./db.ts";
import type { User } from "./identity.ts";
import { appAgentChatId, currentAgent, processInbound, type MessageAudio } from "./router.ts";
import type { RuntimeDeps } from "./runtime.ts";
import { hashPassword, sha256, verifyPassword } from "./secrets.ts";

export const APP_CHANNEL = "app";
export const APP_SESSION_DAYS = 90;

// ---- Anmeldung und Sitzungen -----------------------------------------------------------------------

const USER_COLUMNS = (sql: Sql) => sql`u.id, u.display_name, u.email, u.role, u.default_agent_id`;

let dummyHash: Promise<string> | undefined;

/**
 * Prüft Benutzername (= E-Mail, Groß-/Kleinschreibung egal) und Passwort. Jede Person mit Passwort darf sich anmelden,
 * unabhängig von der Rolle. Auch bei unbekanntem Namen wird ein Hash gerechnet, damit die Antwortzeit nichts verrät.
 */
export async function verifyAppLogin(sql: Sql, username: string, password: string): Promise<User | undefined> {
  const [row] = await sql<(User & { passwordHash: string | null })[]>`
    select ${USER_COLUMNS(sql)}, u.password_hash from users u where lower(u.email) = ${username.trim().toLowerCase()}`;
  if (!row?.passwordHash) {
    await verifyPassword(password, await (dummyHash ??= hashPassword(randomBytes(16).toString("hex"))));
    return undefined;
  }
  if (!(await verifyPassword(password, row.passwordHash))) return undefined;
  const { passwordHash: _hash, ...user } = row;
  return user;
}

export type AppDevice = { deviceName?: string; platform?: string };

/** Legt eine Sitzung an. Das Token verlässt den Server nur in dieser Antwort; gespeichert wird sein SHA-256-Hash. */
export async function createAppSession(sql: Sql, userId: string, device: AppDevice = {}): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString("base64url");
  await sql`delete from app_sessions where expires_at < now()`;
  const [row] = await sql<{ expiresAt: Date }[]>`
    insert into app_sessions (token_hash, user_id, device_name, platform, expires_at)
    values (${sha256(token)}, ${userId}, ${device.deviceName ?? ""}, ${device.platform ?? ""}, now() + ${`${APP_SESSION_DAYS} days`}::interval)
    returning expires_at`;
  return { token, expiresAt: row!.expiresAt };
}

export type AppSession = { id: string; user: User };

/** Sitzung zum Token – nur solange sie gilt und die Person noch ein Passwort hat. Verlängert sich bei Nutzung (gleitend). */
export async function findAppSession(sql: Sql, token: string): Promise<AppSession | undefined> {
  if (!token || token.length > 200) return undefined;
  const [row] = await sql<(User & { sessionId: string; lastSeenAt: Date })[]>`
    select ${USER_COLUMNS(sql)}, s.id as session_id, s.last_seen_at
    from app_sessions s join users u on u.id = s.user_id
    where s.token_hash = ${sha256(token)} and s.expires_at > now() and u.password_hash is not null`;
  if (!row) return undefined;
  // Höchstens alle paar Minuten schreiben
  if (Date.now() - row.lastSeenAt.getTime() > 5 * 60_000) {
    await sql`update app_sessions set last_seen_at = now(), expires_at = now() + ${`${APP_SESSION_DAYS} days`}::interval where id = ${row.sessionId}`;
  }
  const { sessionId, lastSeenAt: _seen, ...user } = row;
  return { id: sessionId, user };
}

export type AppSessionInfo = { id: string; deviceName: string; platform: string; createdAt: Date; lastSeenAt: Date; expiresAt: Date };

/** Angemeldete Geräte einer Person (Dashboard › Nutzer), zuletzt aktive zuerst. */
export const listAppSessions = (sql: Sql, userId: string) => sql<AppSessionInfo[]>`
  select id, device_name, platform, created_at, last_seen_at, expires_at from app_sessions
  where user_id = ${userId} and expires_at > now() order by last_seen_at desc`;

/** Widerruft eine Sitzung der Person – oder alle, wenn keine ID angegeben ist. Liefert die Anzahl. */
export async function revokeAppSessions(sql: Sql, userId: string, sessionId?: string): Promise<number> {
  const rows = await sql`delete from app_sessions where user_id = ${userId} ${sessionId ? sql`and id = ${sessionId}` : sql``} returning id`;
  return rows.length;
}

/** Kanal-Identität `('app', users.id)`. Wird bei jeder Nutzung sichergestellt, falls sie im Dashboard entfernt wurde. */
export async function ensureAppIdentity(sql: Sql, user: Pick<User, "id" | "displayName">): Promise<void> {
  await sql`
    insert into channel_identities (channel, external_id, user_id, display_name) values (${APP_CHANNEL}, ${user.id}, ${user.id}, ${user.displayName})
    on conflict (channel, external_id) do update set user_id = excluded.user_id, display_name = excluded.display_name,
      linked_at = case when channel_identities.user_id = excluded.user_id then channel_identities.linked_at else now() end
    where channel_identities.user_id <> excluded.user_id or channel_identities.display_name is distinct from excluded.display_name`;
}

// ---- Profil und Agentenwahl -------------------------------------------------------------------------

export type AppUser = { id: string; displayName: string; email: string };
export type AppAgent = { slug: string; name: string; description: string };
/** Letzte Nachricht im Chat mit einem Agenten (Vorschau in der Agentenwahl; `id` für „ungelesen“ in der App). */
export type AppLastMessage = { id: string; role: "user" | "assistant"; text: string; createdAt: string };
export type AppProfile = {
  user: AppUser;
  currentAgent: AppAgent | null;
  agents: (AppAgent & { personal: boolean; lastMessage: AppLastMessage | null })[];
};

export const toAppUser = (u: Pick<User, "id" | "displayName" | "email">): AppUser => ({ id: u.id, displayName: u.displayName, email: u.email ?? "" });
const toAppAgent = (a: Agent): AppAgent => ({ slug: a.slug, name: a.name, description: a.description });

/** ID der Unterhaltung: Chat mit dem Agenten bzw. ohne Agent die frühere gemeinsame Unterhaltung. */
export const appConversationKey = (userId: string, agentId: string | undefined) => (agentId ? appAgentChatId(userId, agentId) : userId);

/** Ein Chat der Person in der App – als Nachricht für den Router. Mit `agentId` antwortet dort immer dieser Agent. */
export const appInbound = (user: Pick<User, "id" | "displayName">, text: string, agentId?: string): InboundMessage => ({
  channel: APP_CHANNEL,
  channelUserId: user.id,
  channelUserName: user.displayName,
  conversationId: appConversationKey(user.id, agentId),
  conversationType: "direct",
  text,
});

const PREVIEW_CHARS = 200;

export async function appProfile(deps: RuntimeDeps, userId: string): Promise<AppProfile | undefined> {
  const { sql } = deps;
  const [user] = await sql<User[]>`select ${USER_COLUMNS(sql)} from users u where u.id = ${userId}`;
  if (!user) return undefined;
  const [current, agents, last] = await Promise.all([
    currentAgent(deps, user, appInbound(user, "")),
    listUsableAgents(sql, user.id),
    sql<{ externalId: string; id: string; role: "user" | "assistant"; text: string; createdAt: Date }[]>`
      select c.external_id, m.id, m.role, left(coalesce(m.display_text, m.content), ${PREVIEW_CHARS}) as text, m.created_at
      from conversations c
      join lateral (select * from messages m where m.conversation_id = c.id order by m.id desc limit 1) m on true
      where c.channel = ${APP_CHANNEL} and c.external_id like ${`${user.id}:%`}`,
  ]);
  const lastByAgent = new Map(last.map((r) => [r.externalId.slice(user.id.length + 1).toLowerCase(), r]));
  return {
    user: toAppUser(user),
    currentAgent: current ? toAppAgent(current) : null,
    agents: agents.map((a) => {
      const m = lastByAgent.get(a.id.toLowerCase());
      return {
        ...toAppAgent(a),
        personal: a.visibility === "personal",
        lastMessage: m ? { id: String(m.id), role: m.role, text: m.text, createdAt: m.createdAt.toISOString() } : null,
      };
    }),
  };
}

/**
 * Welcher Chat gemeint ist: mit `slug` der Chat mit diesem Agenten (`undefined`, wenn die Person ihn nicht nutzen darf),
 * ohne den Chat mit dem aktuellen Agenten der Person (ältere App-Versionen kennen nur einen Chat). Ist gar kein Agent
 * erreichbar, bleibt es bei der früheren gemeinsamen Unterhaltung (`agentId` fehlt).
 */
export async function resolveAppChat(deps: RuntimeDeps, user: User, slug: string | undefined): Promise<{ agentId?: string } | undefined> {
  const { sql } = deps;
  if (slug !== undefined) {
    const agent = await getAgentBySlug(sql, slug);
    return agent && (await canUseAgent(sql, user.id, agent.id)) ? { agentId: agent.id } : undefined;
  }
  const current = await currentAgent(deps, user, appInbound(user, ""));
  return current ? { agentId: current.id } : {};
}

/** Wie `/agent <name>`: legt den Standard-Agenten der Person fest, `null` = zurück zum Standard. `false`: Agent nicht erreichbar. */
export async function setAppAgent(sql: Sql, userId: string, slug: string | null): Promise<boolean> {
  const agent = slug === null ? null : await getAgentBySlug(sql, slug);
  if (slug !== null && (!agent || !(await canUseAgent(sql, userId, agent.id)))) return false;
  await sql`update users set default_agent_id = ${agent?.id ?? null} where id = ${userId}`;
  return true;
}

// ---- Verlauf ------------------------------------------------------------------------------------------

export type AppAudioRef = Pick<MessageAudio, "id" | "durationMs" | "kind" | "transcript">;

/** Nachricht, wie die App sie anzeigt (Vertrag „Message“). */
export type AppMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt: string;
  /** `clientId` der App an der Nutzernachricht (Zuordnung nach Verbindungsabbruch), bei Antworten `null`. */
  clientId: string | null;
  agent: { slug: string; name: string } | null;
  sources: SourceRef[];
  audio: AppAudioRef | null;
  confirmations: ConfirmationRequest[];
};

export type AppMessageRow = {
  id: string;
  role: "user" | "assistant";
  content: string;
  displayText: string | null;
  createdAt: Date;
  clientId: string | null;
  agentSlug: string | null;
  agentName: string | null;
  sources: SourceRef[] | null;
  audio: MessageAudio | null;
  /** Noch offene Bestätigungen unter dieser Antwort. */
  confirmations: { id: string; text: string; expiresAt: string; /** Ausdrückliche Freigabe („Freigeben“ statt „Bestätigen“). */ explicit?: boolean; serverId?: string | null }[] | null;
};

export function toAppMessage(row: AppMessageRow): AppMessage {
  return {
    id: String(row.id),
    role: row.role,
    text: row.displayText ?? row.content,
    createdAt: row.createdAt.toISOString(),
    clientId: row.role === "user" ? (row.clientId ?? null) : null,
    agent: row.role === "assistant" && row.agentSlug ? { slug: row.agentSlug, name: row.agentName ?? row.agentSlug } : null,
    sources: row.sources ?? [],
    audio: row.audio ? { id: row.audio.id, durationMs: row.audio.durationMs, kind: row.audio.kind, transcript: row.audio.transcript } : null,
    // Dieselbe Beschriftung wie in den anderen Kanälen: „Freigeben“ bei ausdrücklicher Freigabe (Weitergabe an Dritte)
    confirmations: (row.confirmations ?? []).map((c) => confirmationRequest(c.id, c.text, new Date(c.expiresAt), c.explicit === true, canAllowAlways({ serverId: c.serverId, explicit: c.explicit === true }))),
  };
}

const MESSAGES = (sql: Sql) => sql`
  select m.id, m.role, m.content, m.display_text, m.created_at, m.client_id, m.sources, m.audio, a.slug as agent_slug, a.name as agent_name,
         (select json_agg(json_build_object('id', t.id, 'text', t.summary, 'expiresAt', t.expires_at, 'explicit', t.explicit, 'serverId', t.server_id) order by t.created_at)
          from tool_confirmations t where t.message_id = m.id and t.status = 'pending' and t.expires_at > now()) as confirmations
  from messages m left join agents a on a.id = m.agent_id`;

/** Bedingung „gehört zu einem App-Chat dieser Person“ (egal mit welchem Agenten). Ohne Unterhaltung trifft sie nichts. */
const inAppConversation = (sql: Sql, userId: string) =>
  sql`m.conversation_id in (select id from conversations where channel = ${APP_CHANNEL} and ${ownAppConversations(sql, userId)})`;
const ownAppConversations = (sql: Sql, userId: string) => sql`(external_id = ${userId} or external_id like ${`${userId}:%`})`;
/** Bedingung „gehört zu genau diesem Chat“. */
const inAppChat = (sql: Sql, userId: string, agentId: string | undefined) =>
  sql`m.conversation_id = (select id from conversations where channel = ${APP_CHANNEL} and external_id = ${appConversationKey(userId, agentId)})`;

export type AppMessagesPage = { messages: AppMessage[]; hasMore: boolean };

/**
 * Verlauf, aufsteigend nach `id`. Ohne `after` die neuesten `limit` Nachrichten (vor `before`), mit `after` die nächsten
 * danach (für den regelmäßigen Abruf). `hasMore` gilt in Blätterrichtung: ohne `after` gibt es ältere Nachrichten als
 * diese Seite, mit `after` weitere neuere (dann mit `after` = letzte ID dieser Seite weiterholen).
 */
export async function listAppMessages(
  sql: Sql,
  userId: string,
  p: { agentId?: string; before?: string; after?: string; limit?: number } = {},
): Promise<AppMessagesPage> {
  const limit = Math.min(Math.max(Math.trunc(p.limit ?? 50), 1), 200);
  const mine = inAppChat(sql, userId, p.agentId);
  const before = p.before === undefined ? sql`` : sql`and m.id < ${p.before}`;
  if (p.after !== undefined) {
    const rows = await sql<AppMessageRow[]>`${MESSAGES(sql)} where ${mine} and m.id > ${p.after} ${before} order by m.id limit ${limit + 1}`;
    return { messages: rows.slice(0, limit).map(toAppMessage), hasMore: rows.length > limit };
  }
  const rows = await sql<AppMessageRow[]>`${MESSAGES(sql)} where ${mine} ${before} order by m.id desc limit ${limit + 1}`;
  return { messages: rows.slice(0, limit).reverse().map(toAppMessage), hasMore: rows.length > limit };
}

async function appMessagesById(sql: Sql, ids: string[]): Promise<AppMessage[]> {
  if (ids.length === 0) return [];
  return (await sql<AppMessageRow[]>`${MESSAGES(sql)} where m.id in ${sql(ids)} order by m.id`).map(toAppMessage);
}

/** Eine Nachricht der eigenen Unterhaltung mit dem gespeicherten Inhalt (für die Sprachausgabe). */
export async function findAppMessage(sql: Sql, userId: string, messageId: string): Promise<{ id: string; role: "user" | "assistant"; content: string } | undefined> {
  const [row] = await sql<{ id: string; role: "user" | "assistant"; content: string }[]>`
    select m.id, m.role, m.content from messages m where ${inAppConversation(sql, userId)} and m.id = ${messageId}`;
  return row;
}

/** Eine eigene Aufnahme (für den Abruf der Originaldatei). */
export async function findAppAudio(sql: Sql, userId: string, audioId: string): Promise<MessageAudio | undefined> {
  const [row] = await sql<{ audio: MessageAudio }[]>`
    select m.audio from messages m where ${inAppConversation(sql, userId)} and m.audio is not null and m.audio ->> 'id' = ${audioId}`;
  return row?.audio;
}

// ---- Senden mit Idempotenz ----------------------------------------------------------------------------

export type AppSendResult = { clientId: string; userMessage: AppMessage; replies: AppMessage[] };

/** Dieselbe `clientId` wird gerade verarbeitet. */
export class RequestInProgressError extends Error {
  constructor() {
    super("Diese Nachricht wird gerade verarbeitet.");
  }
}

/** Anfragen, die dieser Prozess gerade bearbeitet – auch solange noch nichts gespeichert ist (z. B. während der Spracherkennung). */
const inFlight = new Set<string>();
const PROCESS_STARTED = Date.now() - process.uptime() * 1000;

/**
 * Führt `run` höchstens einmal je `clientId` aus: Eine Wiederholung bekommt das gespeicherte Ergebnis (ohne zeitliche
 * Grenze – die App kann „Erneut senden“ auch viel später antippen), während des Laufs einen `RequestInProgressError`. Grundlage ist die sofort gespeicherte Nutzernachricht
 * (`messages.client_id`) mit ihren Antworten (`messages.reply_to`).
 */
export async function withClientId(
  sql: Sql,
  userId: string,
  clientId: string,
  run: () => Promise<AppSendResult>,
  opts: { uploadDir?: string } = {},
): Promise<AppSendResult> {
  const key = `${userId}:${clientId}`;
  if (inFlight.has(key)) throw new RequestInProgressError();
  inFlight.add(key);
  try {
    return (await storedResult(sql, userId, clientId, opts.uploadDir)) ?? (await run());
  } finally {
    inFlight.delete(key);
  }
}

async function storedResult(sql: Sql, userId: string, clientId: string, uploadDir?: string): Promise<AppSendResult | undefined> {
  const [sent] = await sql<{ id: string; createdAt: Date }[]>`
    select m.id, m.created_at from messages m
    where ${inAppConversation(sql, userId)} and m.client_id = ${clientId} and m.role = 'user'
    order by m.id desc limit 1`;
  if (!sent) return undefined;
  const replies = await sql<{ id: string }[]>`select id from messages where reply_to = ${sent.id} order by id`;
  if (replies.length === 0) {
    // Gespeichert, aber unbeantwortet: Entweder arbeitet ein anderer Prozess noch daran – oder der Server wurde
    // mittendrin beendet. Dann ist die Nachricht verwaist und wird neu verarbeitet.
    if (sent.createdAt.getTime() >= PROCESS_STARTED) throw new RequestInProgressError();
    const [orphan] = await sql<{ audio: MessageAudio | null }[]>`delete from messages where id = ${sent.id} returning audio`;
    if (uploadDir && orphan?.audio) await rm(appAudioFile(uploadDir, orphan.audio), { force: true });
    return undefined;
  }
  const messages = await appMessagesById(sql, [sent.id, ...replies.map((r) => r.id)]);
  return { clientId, userMessage: messages[0]!, replies: messages.slice(1) };
}

/** Schickt eine Nachricht der Person durch den Router und liefert, was dabei im Verlauf gespeichert wurde. */
export async function sendAppMessage(
  deps: RuntimeDeps,
  user: Pick<User, "id" | "displayName">,
  input: { text: string; clientId: string; agentId?: string; audio?: MessageAudio; displayText?: string },
): Promise<AppSendResult> {
  await ensureAppIdentity(deps.sql, user);
  const result = await processInbound(deps, appInbound(user, input.text, input.agentId), {
    record: {
      userId: user.id,
      clientId: input.clientId,
      ...(input.audio ? { audio: input.audio } : {}),
      ...(input.displayText !== undefined ? { displayText: input.displayText } : {}),
    },
  });
  const messages = await appMessagesById(deps.sql, [result.userMessageId!, ...result.replyMessageIds]);
  const userMessage = messages.find((m) => m.id === String(result.userMessageId));
  if (!userMessage) throw new Error("Gespeicherte Nachricht nicht gefunden");
  return { clientId: input.clientId, userMessage, replies: messages.filter((m) => m !== userMessage) };
}

export type AppConfirmationResult = { notice: string; settled: "approved" | "denied" | "expired" | null; replies: AppMessage[] };

/** Klick auf „Bestätigen“/„Abbrechen“ in der App. Die Antwort darauf steht danach im Verlauf. */
export async function decideAppConfirmation(deps: RuntimeDeps, user: Pick<User, "id" | "displayName">, confirmationId: string, decision: ConfirmationDecision): Promise<AppConfirmationResult> {
  const { sql } = deps;
  await ensureAppIdentity(sql, user);
  // Die Anfrage steht in einem der Chats der Person – in welchem, weiß nur die Anfrage selbst
  const [chat] = await sql<{ externalId: string }[]>`
    select c.external_id from tool_confirmations t join conversations c on c.id = t.conversation_id
    where t.id = ${confirmationId} and c.channel = ${APP_CHANNEL} and ${ownAppConversations(sql, user.id)}`;
  const conversationId = chat?.externalId ?? user.id;
  const log: MessageLog = { replyIds: [] };
  const outcome = await decideConfirmation(deps, { channel: APP_CHANNEL, channelUserId: user.id, conversationId, confirmationId, decision }, log);
  if (outcome.reply && log.replyIds.length === 0 && chat) {
    // Antwort ohne Agentenlauf (z. B. Assistent nicht mehr erreichbar): gehört trotzdem in den Verlauf
    const [stored] = await sql<{ id: string }[]>`
      insert into messages (conversation_id, user_id, role, content)
      select id, ${user.id}, 'assistant', ${outcome.reply.text} from conversations where channel = ${APP_CHANNEL} and external_id = ${conversationId}
      returning id`;
    if (stored) log.replyIds.push(stored.id);
  }
  return { notice: outcome.notice, settled: outcome.settled, replies: await appMessagesById(sql, log.replyIds) };
}

// ---- Gemeldete Antworten ------------------------------------------------------------------------------------

/**
 * Meldet eine Antwort der eigenen Unterhaltung als anstößig oder falsch (Google Play verlangt das für KI-Inhalte).
 * Gespeichert wird eine Kopie von Antwort und Frage, damit die Meldung auch nach dem Löschen des Verlaufs lesbar bleibt.
 * Eine zweite Meldung derselben Antwort ersetzt den Grund. `false`: Es gibt keine solche Antwort.
 */
export async function reportAppMessage(sql: Sql, userId: string, messageId: string, reason: string): Promise<boolean> {
  const rows = await sql`
    insert into message_reports (message_id, user_id, agent_id, channel, content, question, reason)
    select m.id, ${userId}, m.agent_id, ${APP_CHANNEL}, m.content, q.question, ${reason}
    from messages m
    left join lateral (select coalesce(u.display_text, u.content) as question from messages u where u.id = m.reply_to) q on true
    where ${inAppConversation(sql, userId)} and m.id = ${messageId} and m.role = 'assistant'
    on conflict (message_id, user_id) do update set reason = excluded.reason, created_at = now()
    returning id`;
  return rows.length > 0;
}

export type MessageReport = {
  id: string;
  createdAt: Date;
  messageId: string | null;
  channel: string;
  userId: string;
  userName: string;
  userEmail: string | null;
  agentId: string | null;
  agentName: string | null;
  content: string;
  question: string | null;
  reason: string;
};

/** Gemeldete Antworten für das Dashboard, neueste zuerst. */
export const listMessageReports = (sql: Sql, limit = 200) => sql<MessageReport[]>`
  select r.id, r.created_at, r.message_id::text as message_id, r.channel, r.user_id, u.display_name as user_name, u.email as user_email,
         r.agent_id, a.name as agent_name, r.content, r.question, r.reason
  from message_reports r join users u on u.id = r.user_id left join agents a on a.id = r.agent_id
  order by r.created_at desc limit ${limit}`;

/** Meldung als erledigt entfernen. `false`, wenn es sie nicht (mehr) gibt. */
export async function deleteMessageReport(sql: Sql, id: string): Promise<boolean> {
  return (await sql`delete from message_reports where id = ${id} returning id`).length > 0;
}

// ---- Audio ------------------------------------------------------------------------------------------------

/** Angenommene Audioformate und ihre Dateiendung. */
export const APP_AUDIO_TYPES: Record<string, string> = {
  "audio/mp4": ".m4a",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/webm": ".webm",
  "audio/ogg": ".ogg",
};

const AUDIO_ALIASES: Record<string, string> = {
  "audio/m4a": "audio/mp4",
  "audio/x-m4a": "audio/mp4",
  "audio/aac": "audio/mp4",
  "audio/mp4a-latm": "audio/mp4",
  "audio/mp3": "audio/mpeg",
  "audio/x-wav": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/vnd.wave": "audio/wav",
  "application/ogg": "audio/ogg",
  "audio/opus": "audio/ogg",
};

const AUDIO_EXTENSIONS: Record<string, string> = { ".m4a": "audio/mp4", ".mp4": "audio/mp4", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".webm": "audio/webm", ".ogg": "audio/ogg", ".oga": "audio/ogg" };

/** Einheitlicher Medientyp einer hochgeladenen Aufnahme – `undefined`, wenn das Format nicht unterstützt wird. */
export function audioMimeType(mimeType: string, filename: string): string | undefined {
  const type = mimeType.split(";")[0]!.trim().toLowerCase();
  const known = AUDIO_ALIASES[type] ?? type;
  if (known in APP_AUDIO_TYPES) return known;
  // Manche Clients schicken keinen oder einen allgemeinen Typ – dann entscheidet die Dateiendung
  return type === "" || type === "application/octet-stream" ? AUDIO_EXTENSIONS[extname(filename).toLowerCase()] : undefined;
}

export const appAudioDir = (uploadDir: string) => join(uploadDir, "app-audio");
export const appTtsDir = (uploadDir: string) => join(uploadDir, "app-tts");
export const appAudioFile = (uploadDir: string, audio: Pick<MessageAudio, "id" | "mimeType">) =>
  join(appAudioDir(uploadDir), `${audio.id}${APP_AUDIO_TYPES[audio.mimeType] ?? ".bin"}`);
export const appTtsFile = (uploadDir: string, messageId: string, cacheKey: string) => join(appTtsDir(uploadDir), `${messageId}-${cacheKey}.mp3`);

const mmss = (ms: number) => {
  const total = Math.max(0, Math.round(ms / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
};

/** Text, den der Agent zu einer längeren Aufnahme bekommt: Kennzeichnung, Notiz der Person (oder eine Standardbitte), Transkript. */
export function recordingMessage(p: { durationMs: number; transcript: string; note?: string }): string {
  const note = p.note?.trim();
  return [
    `[Audioaufnahme, ${mmss(p.durationMs)}, automatisch transkribiert]`,
    note || "Bitte verarbeite die Aufnahme sinnvoll: Fass sie zusammen, halte erkennbare Aufgaben und Entscheidungen fest und frag nach, wenn etwas unklar ist.",
    "",
    "Transkript:",
    p.transcript,
  ].join("\n");
}

/** Löscht die App-Chats einer Person samt Aufnahmen und vorgelesenen Antworten (wenn ihr Konto gelöscht wird). */
export async function deleteAppData(sql: Sql, uploadDir: string, userId: string): Promise<void> {
  const rows = await sql<{ id: string; audio: MessageAudio | null }[]>`
    delete from messages m where ${inAppConversation(sql, userId)} returning m.id, m.audio`;
  await sql`delete from conversations where channel = ${APP_CHANNEL} and ${ownAppConversations(sql, userId)}`;
  await Promise.all(rows.flatMap((r) => (r.audio ? [rm(appAudioFile(uploadDir, r.audio), { force: true })] : [])));
  await removeSpeechCache(uploadDir, new Set(rows.map((r) => String(r.id))));
}

/** Entfernt vorgelesene Antworten aus dem Cache: die der angegebenen Nachrichten bzw. alles, was älter als `maxAgeMs` ist. */
export async function removeSpeechCache(uploadDir: string, messageIds: Set<string> | null, maxAgeMs?: number): Promise<void> {
  const dir = appTtsDir(uploadDir);
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const file = join(dir, name);
    const old = maxAgeMs !== undefined && (await stat(file).then((s) => Date.now() - s.mtimeMs > maxAgeMs, () => false));
    if (old || messageIds?.has(name.split("-")[0]!)) await rm(file, { force: true });
  }
}
