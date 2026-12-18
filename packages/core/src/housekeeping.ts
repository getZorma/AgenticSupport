/**
 * Regelmäßige Aufgaben des Workers rund um Konten und persönliche Integrationen:
 * - Hinweise an bestehende Chats, wenn ein weiteres Kanal-Konto mit einer Person verknüpft wurde (identity.ts legt die
 *   Ereignisse beim Einlösen eines Codes an). Wer einen fremden Code einlöst, fällt so der betroffenen Person auf.
 * - Abgelaufene Anmeldungen bei Microsoft aufräumen – darin kann ein noch unbestätigtes Refresh-Token liegen.
 */
import type { Channel } from "@zorma/channel-sdk";
import type { Sql } from "./db.ts";
import { splitIntoBubbles } from "./humanize.ts";
import type { DeliverJob } from "./scheduled.ts";

const CHANNEL_NAMES: Record<string, string> = { teams: "Microsoft Teams", telegram: "Telegram", discord: "Discord", app: "die App", web: "den Web-Chat" };

/**
 * Text des Hinweises an die bisherigen Chats der Person. Der Hinweis zu Kalender und Mails steht nur bei aktivierter
 * persönlicher Microsoft-365-Integration (`m365`) – sonst wäre er für die Person nur verwirrend.
 */
export function identityLinkNotice(e: { channel: string; displayName: string | null; createdAt: Date }, timeZone: string, m365 = false): string {
  const when = new Intl.DateTimeFormat("de-DE", { timeZone, dateStyle: "medium", timeStyle: "short" }).format(e.createdAt);
  const name = e.displayName ? ` („${e.displayName.replace(/\s+/g, " ").trim().slice(0, 80)}“)` : "";
  return [
    `🔐 Sicherheitshinweis: Mit deinem Konto wurde am ${when} Uhr ein weiteres Chat-Konto verknüpft – ${CHANNEL_NAMES[e.channel] ?? e.channel}${name}.`,
    "Warst du das selbst, ist alles in Ordnung. Wenn nicht, melde dich bitte sofort bei deiner Administration – sie kann die Verknüpfung unter „Nutzer“ lösen.",
    ...(m365 ? ["Auf deinen Kalender und deine Mails kommt ein neu verknüpftes Chat-Konto erst nach 24 Stunden."] : []),
  ].join("\n\n");
}

type LinkEvent = { id: string; userId: string; channel: string; externalId: string; displayName: string | null; createdAt: Date };
type Chat = { id: string; channel: Channel; externalId: string; delivery: Record<string, string> | null; agentId: string | null; agentSlug: string | null; agentName: string | null };

/**
 * Verarbeitet neue Kanal-Verknüpfungen: Je Kanal bekommt der zuletzt genutzte Direktchat der Person (aus der Zeit vor der
 * Verknüpfung) einen Hinweis. Die Nachricht steht im Verlauf (die App holt sie dort ab); für alle anderen Kanäle kommt
 * ein Zustellauftrag zurück, den der Worker wie bei Erinnerungen ans Gateway gibt. Ließ sich kein Chat finden, bleibt
 * `notified_chats = 0` stehen – das zeigt das Dashboard, und `onUnreachable` meldet es (Log).
 */
export async function processIdentityLinkEvents(
  sql: Sql,
  opts: { timeZone: string; /** Persönliche Microsoft-365-Integration aktiv? Dann erwähnt der Hinweis Kalender und Mails. */ m365?: boolean; onUnreachable?: (e: LinkEvent) => void },
): Promise<DeliverJob[]> {
  const events = await sql<LinkEvent[]>`
    update identity_link_events set processed_at = now()
    where id in (select id from identity_link_events where processed_at is null order by created_at limit 50 for update skip locked)
    returning id, user_id, channel, external_id, display_name, created_at`;
  const jobs: DeliverJob[] = [];
  for (const e of events) {
    const chats = await sql<Chat[]>`
      select distinct on (c.channel) c.id, c.channel, c.external_id, c.delivery, a.id as agent_id, a.slug as agent_slug, a.name as agent_name
      from conversations c
      left join lateral (
        select m.agent_id from messages m where m.conversation_id = c.id and m.agent_id is not null order by m.id desc limit 1
      ) last on true
      left join agents a on a.id = last.agent_id
      where c.type = 'direct'
        and not (c.channel = ${e.channel} and c.external_id = ${e.externalId})
        and exists (select 1 from messages m where m.conversation_id = c.id and m.user_id = ${e.userId} and m.role = 'user' and m.created_at < ${e.createdAt})
      order by c.channel, c.last_message_at desc nulls last`;
    const text = identityLinkNotice(e, opts.timeZone, opts.m365 ?? false);
    for (const chat of chats) {
      await sql.begin(async (tx) => {
        await tx`insert into messages (conversation_id, agent_id, user_id, role, content) values (${chat.id}, ${chat.agentId}, ${e.userId}, 'assistant', ${text})`;
        await tx`update conversations set last_message_at = now() where id = ${chat.id}`;
      });
      jobs.push({
        channel: chat.channel,
        conversationId: chat.externalId,
        conversationType: "direct",
        delivery: chat.delivery,
        reply: { text, messages: splitIntoBubbles(text), sources: [], ...(chat.agentSlug && chat.agentName ? { agent: { slug: chat.agentSlug, name: chat.agentName } } : {}) },
      });
    }
    await sql`update identity_link_events set notified_chats = ${chats.length} where id = ${e.id}`;
    if (chats.length === 0) opts.onUnreachable?.(e);
  }
  return jobs;
}

/**
 * Räumt abgelaufene Anmeldungen bei Microsoft auf (samt einem noch nicht bestätigten, verschlüsselten Refresh-Token) und
 * alte Einmal-Links. Liefert die Zahl der gelöschten Anmeldungen.
 */
export async function cleanupIntegrationFlows(sql: Sql): Promise<number> {
  const flows = await sql`delete from integration_oauth_flows where expires_at < now() returning id`;
  await sql`delete from integration_link_requests where expires_at < now() - interval '1 day'`;
  return flows.length;
}
