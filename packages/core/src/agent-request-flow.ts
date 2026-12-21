/**
 * Verarbeitung von Agent-Anfragen im Worker (docs/agent-kommunikation.md):
 *  - `process`: Ein Fachagent bearbeitet die Anfrage sofort (`auto`), oder das Anliegen wird der Besitzerin bzw. dem
 *    Besitzer des persönlichen Zielagenten im Direktchat vorgelegt (`owner`).
 *  - `result`:  Das Ergebnis geht in den Direktchat zurück, in dem die Anfrage entstand.
 * Nachrichten an Menschen sind fester Text (agent-requests.ts) – kein Modell formuliert sie, also kann der Text einer
 * fremden Anfrage weder den Absender fälschen noch Tools auslösen. Zugestellt wird über das Gateway wie bei Erinnerungen.
 */
import type { Channel, OutboundReply } from "@zorma/channel-sdk";
import { canUseAgent } from "./access.ts";
import { getAgentById, type Agent } from "./agents.ts";
import {
  AGENT_REQUEST_NOT_ALLOWED,
  AGENT_REQUEST_REDELIVER_MS,
  AGENT_REQUEST_STALE_MS,
  executeAutoRequest,
  getAgentRequest,
  loadAgentRequestNotice,
  loadAgentRequestResult,
  presentAgentRequests,
  requestStillAllowed,
  resultNotice,
  usualAgentHintFor,
  type AgentRequestJob,
  type AgentRequestRow,
} from "./agent-requests.ts";
import type { Sql } from "./db.ts";
import type { User } from "./identity.ts";
import { appAgentChatId, currentAgent } from "./router.ts";
import { runAgent, type RuntimeDeps } from "./runtime.ts";
import type { DeliverJob } from "./scheduled.ts";
import { untrustedColumn } from "./taint.ts";

export type DirectChat = { id: string; channel: Channel; externalId: string; delivery: Record<string, string> | null };

/**
 * Direktchat, in dem eine Person von ihrem Agenten erreicht wird:
 *  1. der Direktchat, in dem sie zuletzt mit diesem Agenten geschrieben hat,
 *  2. sonst der Direktchat, in dem sie zuletzt überhaupt geschrieben hat (Telegram, Discord, Teams: ein Bot-Chat für alle Agenten),
 *  3. sonst – mit angemeldeter App – der App-Chat mit diesem Agenten (wird angelegt).
 * In der App hat jeder Agent seinen eigenen Chat, dort zählt nur der mit diesem Agenten. `undefined`: Die Person hat noch
 * keinen Chat; das Anliegen wird vorgelegt, sobald sie dem Bot schreibt (Minuten-Tick: `ownerReachable` in
 * agent-requests.ts prüft dieselben Bedingungen) bzw. ihrem persönlichen Agenten (Router).
 * Ein Direktchat mit irgendeinem Agenten genügt als Zustellweg: Telegram, Discord und Teams haben pro Person einen
 * Bot-Chat für alle Agenten. Die Vorlage erscheint dort als Nachricht ihres persönlichen Agenten.
 */
export async function findDirectChat(sql: Sql, userId: string, agentId: string): Promise<DirectChat | undefined> {
  const appChat = appAgentChatId(userId, agentId);
  const [chat] = await sql<DirectChat[]>`
    select c.id, c.channel, c.external_id, c.delivery
    from conversations c
    join lateral (
      select max(m.id) as last, max(m.id) filter (where m.agent_id = ${agentId}) as last_with_agent
      from messages m where m.conversation_id = c.id and m.user_id = ${userId} and m.role = 'user'
    ) m on true
    where c.type = 'direct' and c.channel <> 'web' and m.last is not null
      and (c.channel <> 'app' or c.external_id = ${appChat})
    order by (m.last_with_agent is not null) desc, coalesce(m.last_with_agent, m.last) desc
    limit 1`;
  if (chat) return chat;
  const [session] = await sql`select 1 from app_sessions where user_id = ${userId} and expires_at > now() limit 1`;
  if (!session) return undefined;
  const [created] = await sql<DirectChat[]>`
    insert into conversations (channel, external_id, type) values ('app', ${appChat}, 'direct')
    on conflict (channel, external_id) do update set type = excluded.type
    returning id, channel, external_id, delivery`;
  return created;
}

/**
 * Zusatz an der Vorlage, wenn die Person in diesem Chat sonst mit einem anderen Agenten schreibt (Telegram, Discord,
 * Teams: ein Bot-Chat für alle Agenten). Nach der kurzen Umleitung (`agentAwaitingReply`) landen ihre Nachrichten wieder
 * bei dem – der Hinweis sagt ihr, wie sie zum Antworten zurückfindet. In der App hat jeder Agent seinen eigenen Chat.
 */
async function vorlageHint(deps: RuntimeDeps, userId: string, own: Agent, chat: DirectChat): Promise<string | undefined> {
  if (chat.channel === "app") return undefined;
  const [user] = await deps.sql<User[]>`select id, display_name, email, role, default_agent_id from users where id = ${userId}`;
  if (!user) return undefined;
  return usualAgentHintFor(deps.sql, userId, own, await currentAgent(deps, user, { channel: chat.channel, conversationId: chat.externalId }));
}

const noticeReply = (bubbles: string[], agent: Agent): OutboundReply => ({
  text: bubbles.join("\n\n"),
  // Fertige Chat-Nachrichten aus agent-requests.ts – nicht erneut aufteilen, sonst könnte ein Codeblock zerfallen
  messages: bubbles,
  sources: [],
  agent: { slug: agent.slug, name: agent.name },
  // Der Text stammt von einem anderen Agenten bzw. einer anderen Person: Links darin nicht automatisch abrufen
  noLinkPreviews: true,
});

const deliverJob = (chat: DirectChat, reply: OutboundReply, requestId: string): DeliverJob => ({
  channel: chat.channel,
  conversationId: chat.externalId,
  conversationType: "direct",
  delivery: chat.delivery,
  reply,
  agentRequestId: requestId,
});

/**
 * Übergibt eine gespeicherte Nachricht dem Gateway (Worker: Queue `channel.deliver`). Erst wenn das gelungen ist, gilt
 * die Vorlage bzw. Rückmeldung als zugestellt – wirft der Aufruf oder stürzt der Worker vorher ab, reicht der
 * Minuten-Tick sie nach. Ohne Angabe (Tests) gilt sie sofort als zugestellt.
 */
export type Deliver = (job: DeliverJob) => Promise<unknown>;

/** Führt einen Auftrag aus der Queue aus. Liefert die Nachricht, die dem Gateway übergeben wurde – falls es eine gab. */
export async function processAgentRequestJob(deps: RuntimeDeps, job: AgentRequestJob, deliver?: Deliver): Promise<DeliverJob | undefined> {
  return job.step === "process" ? processAgentRequest(deps, job.requestId, deliver) : deliverAgentRequestResult(deps, job.requestId, deliver);
}

/**
 * Bearbeitet eine neue Anfrage genau einmal (atomar beansprucht). `auto`: Der Fachagent antwortet, das Ergebnis geht
 * sofort zurück. `owner`: Das Anliegen wird der Besitzerin bzw. dem Besitzer vorgelegt – hat sie bzw. er noch keinen Chat,
 * bleibt die Anfrage offen: Der Minuten-Tick legt sie vor, sobald es einen Direktchat gibt (egal mit welchem Agenten),
 * der Router, sobald die Person ihrem persönlichen Agenten schreibt.
 * Ist die Anfrage schon vorgelegt, aber der Zustellauftrag dafür fehlt noch, wird er nachgereicht.
 */
export async function processAgentRequest(deps: RuntimeDeps, requestId: string, deliver?: Deliver): Promise<DeliverJob | undefined> {
  const { sql } = deps;
  const [claimed] = await sql<{ id: string }[]>`
    update agent_requests set claimed_at = now()
    where id = ${requestId} and status = 'open' and parent_id is null and expires_at > now() and claimed_at is null
    returning id`;
  // Nichts zu beanspruchen: höchstens eine Übergabe ans Gateway nachholen (Wiederholung nach einem Fehler)
  if (!claimed) return (await redeliverNotice(deps, requestId, deliver)) ?? deliverAgentRequestResult(deps, requestId, deliver);
  const r = (await getAgentRequest(sql, requestId))!;
  try {
    if (r.mode === "auto") {
      await executeAutoRequest(deps, runAgent, r.id);
      return await deliverAgentRequestResult(deps, r.id, deliver);
    }
    return await presentToOwner(deps, r, deliver);
  } catch (err) {
    // Solange nichts begonnen hat (kein Lauf gestartet, nichts vorgelegt), für den nächsten Versuch wieder freigeben
    // (Queue-Wiederholung bzw. Minuten-Tick) – sonst gälte die Anfrage nach 15 Minuten als „unterbrochen“
    await sql`update agent_requests set claimed_at = null where id = ${r.id} and status = 'open'`.catch(() => {});
    throw err;
  }
}

async function presentToOwner(deps: RuntimeDeps, r: AgentRequestRow, deliver?: Deliver): Promise<DeliverJob | undefined> {
  const { sql } = deps;

  // Persönlicher Agent einer anderen Person: nur vorlegen. Kein Modell-Lauf, keine Tools, nichts geht zurück.
  const fail = async (error: string) => {
    await sql`update agent_requests set status = 'failed', error = ${error}, answered_at = now() where id = ${r.id} and status = 'open'`;
    return deliverAgentRequestResult(deps, r.id, deliver);
  };
  // Rechte gelten zum Zeitpunkt der Vorlage: Zielagent noch persönlich, erreichbar und im Besitz der Person, der Absender
  // noch freigegeben (auch nach Änderungen an „nur bestimmte“) und berechtigt anzufragen
  const target = await getAgentById(sql, r.toAgentId);
  if (!target || !r.toUserId || !(await requestStillAllowed(sql, r.id)) || !(await canUseAgent(sql, r.toUserId, target.id))) return fail(AGENT_REQUEST_NOT_ALLOWED);
  const ownerId = r.toUserId;
  const chat = await findDirectChat(sql, ownerId, target.id);
  if (!chat) {
    // Wieder freigeben: Der Minuten-Tick prüft, ob die Person inzwischen einen Direktchat hat (sweepAgentRequests)
    await sql`update agent_requests set claimed_at = null, note = ${NO_CHAT_NOTE} where id = ${r.id} and status = 'open'`;
    return undefined;
  }
  const hint = await vorlageHint(deps, ownerId, target, chat);
  const [presented] = await sql.begin(async (tx) => {
    const done = await presentAgentRequests(tx as unknown as Sql, { agentId: target.id, userId: ownerId, conversationId: chat.id, requestId: r.id, ...(hint ? { hint } : {}) });
    if (done.length > 0) await tx`update conversations set last_message_at = now() where id = ${chat.id}`;
    return done;
  });
  // Inzwischen im Chat nachgereicht (die Person hat gerade selbst geschrieben): nichts mehr zuzustellen
  if (!presented) return undefined;
  return handOverNotice(deps, r.id, deliverJob(chat, noticeReply(presented.bubbles, target), r.id), deliver);
}

/** Warum ein Anliegen noch nicht vorgelegt wurde (`agent_requests.note`). */
export const NO_CHAT_NOTE = "Noch kein Direktchat – wird vorgelegt, sobald die Person dem Bot schreibt.";

/** Übergibt die Vorlage dem Gateway und merkt sich das erst danach. Bei einem Fehler darf der nächste Versuch sofort ran. */
async function handOverNotice(deps: RuntimeDeps, requestId: string, job: DeliverJob, deliver?: Deliver): Promise<DeliverJob> {
  const { sql } = deps;
  try {
    await deliver?.(job);
  } catch (err) {
    await sql`update agent_requests set claimed_at = null where id = ${requestId} and notice_delivered_at is null`.catch(() => {});
    throw err;
  }
  await sql`update agent_requests set notice_delivered_at = now() where id = ${requestId}`;
  return job;
}

/**
 * Reicht den Zustellauftrag einer schon gespeicherten Vorlage nach (Einreihen fehlgeschlagen oder Worker abgestürzt).
 * Die Nachricht im Verlauf entsteht dabei nicht noch einmal: Der Text wird aus der Anfrage neu gebaut.
 */
async function redeliverNotice(deps: RuntimeDeps, requestId: string, deliver?: Deliver): Promise<DeliverJob | undefined> {
  const { sql } = deps;
  const undelivered = new Date(Date.now() - AGENT_REQUEST_REDELIVER_MS);
  const [claimed] = await sql<{ toAgentId: string; toUserId: string; noticeConversationId: string }[]>`
    update agent_requests set claimed_at = now()
    where id = ${requestId} and mode = 'owner' and status = 'working' and notice_message_id is not null and notice_delivered_at is null
      and notice_conversation_id is not null and (claimed_at is null or claimed_at < ${undelivered})
    returning to_agent_id, to_user_id, notice_conversation_id`;
  if (!claimed) return undefined;
  const [agent, [chat]] = await Promise.all([
    getAgentById(sql, claimed.toAgentId),
    sql<DirectChat[]>`select id, channel, external_id, delivery from conversations where id = ${claimed.noticeConversationId} and type = 'direct'`,
  ]);
  const notice = agent && chat ? await loadAgentRequestNotice(sql, requestId, await vorlageHint(deps, claimed.toUserId, agent, chat)) : undefined;
  if (!agent || !notice || !chat) {
    // Nichts mehr zuzustellen – die Vorlage steht im Verlauf, der Chat oder Agent existiert nicht mehr
    await sql`update agent_requests set notice_delivered_at = now(), note = 'Vorlage nicht zugestellt: Chat oder Agent gibt es nicht mehr.' where id = ${requestId}`;
    return undefined;
  }
  return handOverNotice(deps, requestId, deliverJob(chat, noticeReply(notice.bubbles, agent), requestId), deliver);
}

/**
 * Meldet das Ergebnis einer Anfrage (Antwort, Absage, Ablauf, Fehler) in dem Direktchat zurück, in dem sie gestellt wurde.
 * Die Nachricht steht danach im Verlauf des anfragenden Agenten – der fremde Text im Rahmen, mit seinen Quellen
 * (`messages.untrusted_sources`), damit Folgeläufe getaintet starten. Sie wird genau einmal gespeichert
 * (`result_message_id`); als zugestellt gilt die Rückmeldung erst, wenn sie dem Gateway übergeben ist
 * (`result_delivered_at`). Schlägt das fehl, wird nur die Übergabe wiederholt.
 */
export async function deliverAgentRequestResult(deps: RuntimeDeps, requestId: string, deliver?: Deliver): Promise<DeliverJob | undefined> {
  const { sql } = deps;
  const stale = new Date(Date.now() - AGENT_REQUEST_STALE_MS);
  const [claimed] = await sql<{ fromAgentId: string; fromUserId: string; fromConversationId: string | null; resultMessageId: string | null }[]>`
    update agent_requests set result_claimed_at = now()
    where id = ${requestId} and status in ('answered', 'declined', 'expired', 'failed') and parent_id is null
      and result_delivered_at is null and (result_claimed_at is null or result_claimed_at < ${stale})
    returning from_agent_id, from_user_id, from_conversation_id, result_message_id`;
  if (!claimed) return undefined;
  const skip = async (note: string) => {
    await sql`update agent_requests set result_delivered_at = now(), note = ${note} where id = ${requestId}`;
    return undefined;
  };
  try {
    const [agent, result] = await Promise.all([getAgentById(sql, claimed.fromAgentId), loadAgentRequestResult(sql, requestId)]);
    const [chat] = claimed.fromConversationId
      ? await sql<DirectChat[]>`select id, channel, external_id, delivery from conversations where id = ${claimed.fromConversationId} and type = 'direct'`
      : [];
    if (!agent || !result) return skip("Ergebnis nicht zugestellt: Der anfragende Agent existiert nicht mehr.");
    if (!chat) return skip("Ergebnis nicht zugestellt: Den Chat, in dem die Anfrage entstand, gibt es nicht mehr.");
    if (!agent.enabled || !(await canUseAgent(sql, claimed.fromUserId, agent.id))) return skip("Ergebnis nicht zugestellt: Die Person darf den anfragenden Agenten nicht mehr nutzen.");

    const notice = resultNotice(result);
    if (!claimed.resultMessageId) {
      await sql.begin(async (tx) => {
        const [message] = await tx<{ id: string }[]>`
          insert into messages (conversation_id, agent_id, user_id, role, content, display_text, untrusted_sources)
          values (${chat.id}, ${agent.id}, ${claimed.fromUserId}, 'assistant', ${notice.content}, ${notice.display}, ${untrustedColumn(notice.untrusted)})
          returning id`;
        await tx`update agent_requests set result_message_id = ${message!.id} where id = ${requestId}`;
        await tx`update conversations set last_message_at = now() where id = ${chat.id}`;
      });
    }
    const job = deliverJob(chat, noticeReply(notice.bubbles, agent), requestId);
    await deliver?.(job);
    await sql`update agent_requests set result_delivered_at = now() where id = ${requestId}`;
    return job;
  } catch (err) {
    // Für den nächsten Versuch (Queue-Wiederholung bzw. Minuten-Tick) wieder freigeben
    await sql`update agent_requests set result_claimed_at = null where id = ${requestId} and result_delivered_at is null`.catch(() => {});
    throw err;
  }
}
