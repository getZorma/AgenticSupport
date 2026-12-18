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
  AGENT_REQUEST_STALE_MS,
  executeAutoRequest,
  getAgentRequest,
  loadAgentRequestResult,
  presentAgentRequests,
  resultNotice,
  type AgentRequestJob,
  type AgentRequestRow,
} from "./agent-requests.ts";
import type { Sql } from "./db.ts";
import { splitIntoBubbles } from "./humanize.ts";
import { appAgentChatId } from "./router.ts";
import { runAgent, type RuntimeDeps } from "./runtime.ts";
import type { DeliverJob } from "./scheduled.ts";

export type DirectChat = { id: string; channel: Channel; externalId: string; delivery: Record<string, string> | null };

/**
 * Direktchat, in dem eine Person von ihrem Agenten erreicht wird:
 *  1. der Direktchat, in dem sie zuletzt mit diesem Agenten geschrieben hat,
 *  2. sonst der Direktchat, in dem sie zuletzt überhaupt geschrieben hat (Telegram, Discord, Teams: ein Bot-Chat für alle Agenten),
 *  3. sonst – mit angemeldeter App – der App-Chat mit diesem Agenten (wird angelegt).
 * In der App hat jeder Agent seinen eigenen Chat, dort zählt nur der mit diesem Agenten. `undefined`: Die Person hat noch
 * keinen Chat; das Anliegen wird nachgereicht, sobald sie ihrem Agenten schreibt.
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

const noticeReply = (display: string, agent: Agent): OutboundReply => ({
  text: display,
  messages: splitIntoBubbles(display),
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

/** Führt einen Auftrag aus der Queue aus. Liefert die Nachricht, die das Gateway zustellen soll – falls es eine gibt. */
export async function processAgentRequestJob(deps: RuntimeDeps, job: AgentRequestJob): Promise<DeliverJob | undefined> {
  return job.step === "process" ? processAgentRequest(deps, job.requestId) : deliverAgentRequestResult(deps, job.requestId);
}

/**
 * Bearbeitet eine neue Anfrage genau einmal (atomar beansprucht). `auto`: Der Fachagent antwortet, das Ergebnis geht
 * sofort zurück. `owner`: Das Anliegen wird der Besitzerin bzw. dem Besitzer vorgelegt – hat sie bzw. er noch keinen Chat,
 * bleibt die Anfrage offen und wird bei der nächsten Nachricht an den Agenten nachgereicht (router.ts).
 */
export async function processAgentRequest(deps: RuntimeDeps, requestId: string): Promise<DeliverJob | undefined> {
  const { sql } = deps;
  const [claimed] = await sql<{ id: string }[]>`
    update agent_requests set claimed_at = now()
    where id = ${requestId} and status = 'open' and parent_id is null and expires_at > now() and claimed_at is null
    returning id`;
  if (!claimed) return undefined;
  const r = (await getAgentRequest(sql, requestId))!;

  if (r.mode === "auto") {
    await executeAutoRequest(deps, runAgent, r.id);
    return deliverAgentRequestResult(deps, r.id);
  }
  try {
    return await presentToOwner(deps, r);
  } catch (err) {
    // Für den nächsten Versuch (Queue-Wiederholung bzw. Minuten-Tick) wieder freigeben
    await sql`update agent_requests set claimed_at = null where id = ${r.id} and status = 'open'`.catch(() => {});
    throw err;
  }
}

async function presentToOwner(deps: RuntimeDeps, r: AgentRequestRow): Promise<DeliverJob | undefined> {
  const { sql } = deps;

  // Persönlicher Agent einer anderen Person: nur vorlegen. Kein Modell-Lauf, keine Tools, nichts geht zurück.
  const fail = async (error: string) => {
    await sql`update agent_requests set status = 'failed', error = ${error}, answered_at = now() where id = ${r.id} and status = 'open'`;
    return deliverAgentRequestResult(deps, r.id);
  };
  const target = await getAgentById(sql, r.toAgentId);
  const reachable = target?.enabled && target.visibility === "personal" && target.ownerUserId === r.toUserId && target.requestsInbound !== "off";
  if (!target || !reachable || !r.toUserId || !(await canUseAgent(sql, r.toUserId, target.id))) return fail("Der Zielagent ist nicht mehr erreichbar.");
  const ownerId = r.toUserId;
  const chat = await findDirectChat(sql, ownerId, target.id);
  if (!chat) {
    await sql`update agent_requests set note = 'Noch kein Direktchat – wird bei der nächsten Nachricht an den Agenten vorgelegt.' where id = ${r.id}`;
    return undefined;
  }
  const [presented] = await sql.begin(async (tx) => {
    const done = await presentAgentRequests(tx as unknown as Sql, { agentId: target.id, userId: ownerId, conversationId: chat.id, requestId: r.id });
    if (done.length > 0) await tx`update conversations set last_message_at = now() where id = ${chat.id}`;
    return done;
  });
  // Inzwischen im Chat nachgereicht (die Person hat gerade selbst geschrieben): nichts mehr zuzustellen
  return presented ? deliverJob(chat, noticeReply(presented.display, target), r.id) : undefined;
}

/**
 * Meldet das Ergebnis einer Anfrage (Antwort, Absage, Ablauf, Fehler) genau einmal in dem Direktchat zurück, in dem sie
 * gestellt wurde. Die Nachricht steht danach im Verlauf des anfragenden Agenten – der fremde Text im Rahmen.
 */
export async function deliverAgentRequestResult(deps: RuntimeDeps, requestId: string): Promise<DeliverJob | undefined> {
  const { sql } = deps;
  const stale = new Date(Date.now() - AGENT_REQUEST_STALE_MS);
  const [claimed] = await sql<{ fromAgentId: string; fromUserId: string; fromConversationId: string | null }[]>`
    update agent_requests set result_claimed_at = now()
    where id = ${requestId} and status in ('answered', 'declined', 'expired', 'failed') and parent_id is null
      and result_delivered_at is null and (result_claimed_at is null or result_claimed_at < ${stale})
    returning from_agent_id, from_user_id, from_conversation_id`;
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
    await sql.begin(async (tx) => {
      const [message] = await tx<{ id: string }[]>`
        insert into messages (conversation_id, agent_id, user_id, role, content, display_text)
        values (${chat.id}, ${agent.id}, ${claimed.fromUserId}, 'assistant', ${notice.content}, ${notice.display})
        returning id`;
      await tx`update agent_requests set result_delivered_at = now(), result_message_id = ${message!.id} where id = ${requestId}`;
      await tx`update conversations set last_message_at = now() where id = ${chat.id}`;
    });
    return deliverJob(chat, noticeReply(notice.display, agent), requestId);
  } catch (err) {
    // Für den nächsten Versuch (Queue-Wiederholung bzw. Minuten-Tick) wieder freigeben
    await sql`update agent_requests set result_claimed_at = null where id = ${requestId} and result_delivered_at is null`.catch(() => {});
    throw err;
  }
}
