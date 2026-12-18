/**
 * Ausführen einer fälligen Erinnerung: Der Agent formuliert die Nachricht (bzw. erledigt die Aufgabe),
 * das Ergebnis wird protokolliert und als zuzustellende Nachricht zurückgegeben.
 */
import type { Channel, OutboundReply } from "@zorma/channel-sdk";
import { canUseAgent, effectiveSpaceIds } from "./access.ts";
import { getAgentById } from "./agents.ts";
import { splitIntoBubbles } from "./humanize.ts";
import type { Sql } from "./db.ts";
import { conversationScope, findBinding } from "./router.ts";
import { loadHistory, runAgent, type RuntimeDeps } from "./runtime.ts";
import { formatInZone } from "./reminders.ts";
import { untrustedColumn } from "./taint.ts";
import { touchedWeb } from "./web.ts";

/** Auftrag an das Gateway: diese Nachricht in diesen Chat schicken. */
export type DeliverJob = {
  channel: Channel;
  conversationId: string;
  conversationType: "direct" | "group";
  delivery: Record<string, string> | null;
  reply: OutboundReply;
  /** Herkunft – bei Zustellfehlern wird der Fehler an der Erinnerung vermerkt. */
  reminderId?: string;
  /** Herkunft – bei Zustellfehlern wird der Fehler an der Agent-Anfrage vermerkt (`agent_requests.note`). */
  agentRequestId?: string;
};

export type FireReminderJob = { reminderId: string; scheduledFor: string };

/**
 * Vermerkt das Ergebnis eines Zustellversuchs des Gateways an der Herkunft der Nachricht (Erinnerung bzw. Agent-Anfrage):
 * bei einem Fehler „Zustellung fehlgeschlagen: …“ (sichtbar im Dashboard), nach erfolgreicher Zustellung wird ein solcher
 * Vermerk wieder gelöscht – andere Vermerke bleiben stehen.
 */
export async function noteDeliveryOutcome(sql: Sql, job: Pick<DeliverJob, "reminderId" | "agentRequestId">, error?: string): Promise<void> {
  const { reminderId, agentRequestId } = job;
  if (error === undefined) {
    if (reminderId) await sql`update reminders set last_error = null where id = ${reminderId} and last_error like 'Zustellung%'`;
    if (agentRequestId) await sql`update agent_requests set note = null where id = ${agentRequestId} and note like 'Zustellung%'`;
    return;
  }
  const note = `Zustellung fehlgeschlagen: ${error}`;
  if (reminderId) await sql`update reminders set last_error = ${note} where id = ${reminderId}`;
  if (agentRequestId) await sql`update agent_requests set note = ${note} where id = ${agentRequestId}`;
}

type ReminderTarget = {
  id: string;
  userId: string;
  agentId: string;
  conversationId: string;
  text: string;
  cron: string | null;
  timezone: string;
  displayName: string;
  userEmail: string | null;
  channel: Channel;
  externalId: string;
  conversationType: "direct" | "group";
  delivery: Record<string, string> | null;
};

/** Nachricht an den Agenten zum Fälligkeitszeitpunkt. */
export function reminderInstruction(r: { text: string; cron: string | null; displayName: string }, scheduledFor: string): string {
  const firstName = r.displayName.split(/\s+/)[0] ?? r.displayName;
  return [
    `[Automatisch ausgelöst – ${r.cron ? "wiederkehrende" : "einmalige"} Erinnerung, die ${firstName} bei dir angelegt hat, fällig ${scheduledFor}]`,
    `Inhalt: ${r.text}`,
    "",
    `Schreib ${firstName} jetzt von dir aus. Ist es eine Erinnerung, erinnere kurz und freundlich daran. Ist es eine Aufgabe (etwas nachschlagen, zusammenfassen, prüfen), erledige sie mit deinen Tools und schick das Ergebnis.`,
    "Keine Rückfragen – die Person hat gerade nicht geschrieben. Erwähne nicht, dass diese Nachricht automatisch ausgelöst wurde.",
  ].join("\n");
}

/**
 * Lässt den Agenten die Erinnerung formulieren. Liefert den Zustellauftrag – oder `undefined`, wenn die Erinnerung
 * nicht mehr gilt (gelöscht, Agent deaktiviert, keine Berechtigung mehr). Fällt das Sprachmodell aus,
 * geht der Erinnerungstext unverändert raus, damit niemand eine Erinnerung verpasst.
 */
export async function fireReminder(deps: RuntimeDeps, job: FireReminderJob): Promise<DeliverJob | undefined> {
  const { sql } = deps;
  const [r] = await sql<ReminderTarget[]>`
    select r.id, r.user_id, r.agent_id, r.conversation_id, r.text, r.cron, r.timezone, u.display_name, u.email as user_email,
           c.channel, c.external_id, c.type as conversation_type, c.delivery
    from reminders r join users u on u.id = r.user_id join conversations c on c.id = r.conversation_id
    where r.id = ${job.reminderId} and r.active`;
  if (!r) return undefined;

  const agent = await getAgentById(sql, r.agentId);
  const deactivate = async (reason: string) => {
    await sql`update reminders set active = false, last_error = ${reason} where id = ${r.id}`;
    return undefined;
  };
  if (!agent || !agent.enabled) return deactivate("Agent ist deaktiviert");
  if (!agent.remindersEnabled) return deactivate("Erinnerungen sind für diesen Agenten abgeschaltet");
  if (!(await canUseAgent(sql, r.userId, agent.id))) return deactivate("Person darf den Agenten nicht mehr nutzen");

  const target = { channel: r.channel, conversationId: r.externalId, conversationType: r.conversationType, delivery: r.delivery, reminderId: r.id };
  const scope = await conversationScope(deps, r.conversationType, await findBinding(deps, { channel: r.channel, conversationId: r.externalId }));
  const spaceIds = await effectiveSpaceIds(sql, { agentId: agent.id, userId: r.userId, scope });
  // Ohne Tool-Verläufe, aber mit den Quellen fremder Inhalte: Steht im Verlauf z. B. die Antwort eines anderen Agenten,
  // startet auch der Erinnerungslauf getaintet (taint.ts) – hier kann niemand bestätigen, also laufen die Sperren hart
  const history = await loadHistory(sql, r.conversationId, agent.id, deps.settings.get().chat.historyMessages, { traces: false });

  const started = Date.now();
  let reply: OutboundReply;
  let runError: string | null = null;
  let run: Awaited<ReturnType<typeof runAgent>> | undefined;
  try {
    // Ohne Erinnerungs-Tools: eine Erinnerung legt keine neuen Erinnerungen an (E-Mails darf sie verschicken)
    run = await runAgent(deps, {
      agent,
      userName: r.displayName,
      text: reminderInstruction(r, formatInZone(new Date(job.scheduledFor), r.timezone)),
      history,
      spaceIds,
      timeZone: r.timezone,
      email: { userId: r.userId, conversationId: r.conversationId, userEmail: r.userEmail, reminderId: r.id },
    });
    reply = { text: run.text, messages: run.messages, sources: run.sources, agent: { slug: agent.slug, name: agent.name }, ...(touchedWeb(run.tools) ? { noLinkPreviews: true } : {}) };
  } catch (err) {
    runError = err instanceof Error ? err.message : String(err);
    const text = `⏰ Erinnerung: ${r.text}`;
    reply = { text, messages: splitIntoBubbles(text), sources: [], agent: { slug: agent.slug, name: agent.name } };
  }

  await sql.begin(async (tx) => {
    // Nur die Antwort landet im Verlauf – so kann die Person direkt darauf eingehen („danke, erledigt“)
    await tx`
      insert into messages (conversation_id, agent_id, user_id, role, content, sources, untrusted_sources)
      values (${r.conversationId}, ${agent.id}, ${r.userId}, 'assistant', ${reply.text}, ${reply.sources.length > 0 ? tx.json(reply.sources) : null},
              ${untrustedColumn(run?.untrusted)})`;
    await tx`
      insert into runs (conversation_id, agent_id, user_id, model, prompt_tokens, completion_tokens, allowed_space_ids, sources, tool_calls, tools, duration_ms, error)
      values (${r.conversationId}, ${agent.id}, ${r.userId}, ${run?.model ?? (agent.model || deps.settings.get().llm.chatModel || "?")},
              ${run?.promptTokens ?? null}, ${run?.completionTokens ?? null}, ${spaceIds}::uuid[], ${tx.json(run?.sources ?? [])},
              ${run?.toolCalls ?? 0}, ${tx.json([{ name: "reminder", server: "erinnerungen", ok: runError === null, ms: 0 }, ...(run?.tools ?? [])])},
              ${Date.now() - started}, ${runError})`;
    await tx`update reminders set last_run_at = now(), run_count = run_count + 1, last_error = ${runError} where id = ${r.id}`;
    await tx`update conversations set last_message_at = now() where id = ${r.conversationId}`;
  });
  return { ...target, reply };
}
