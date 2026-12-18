import type { ConfirmationAnswer, ConfirmationOutcome, InboundMessage, OutboundReply } from "@zorma/channel-sdk";
import { canUseAgent } from "./access.ts";
import { getAgentById, type Agent } from "./agents.ts";
import {
  approvalCode,
  canAllowAlways,
  DENIED_RESULT,
  DENIED_TEXT,
  sqlConfirmationStore,
  type ConfirmationStatus,
  type ConfirmationStore,
  type StoredConfirmation,
} from "./confirmations.ts";
import { splitIntoBubbles } from "./humanize.ts";
import { untrustedColumn } from "./taint.ts";
import { touchedWeb } from "./web.ts";
import type { Sql } from "./db.ts";
import type { User } from "./identity.ts";
import { findUserByChannel } from "./identity.ts";
import type { ChatMessage } from "./llm.ts";
import { loadHistory, m365ToolDeps, runAgent, toolCallTrace, touchedM365, type RunOutput, type RuntimeDeps } from "./runtime.ts";
import { personalM365Access, type IntegrationActor } from "./integrations.ts";
import { M365_SERVER } from "./m365-tools.ts";

/**
 * Entscheidung der Person über einen gehaltenen Tool-Aufruf (Klick auf „Bestätigen“/„Abbrechen“ oder die Antwort „ja“/„nein“).
 * Hier – und nur hier – wird ein Aufruf mit Bestätigungspflicht ausgeführt, und zwar vom Programm, nicht vom Modell.
 */

const textReply = (text: string, agent?: Agent): OutboundReply => ({
  text,
  messages: splitIntoBubbles(text),
  sources: [],
  ...(agent ? { agent: { slug: agent.slug, name: agent.name } } : {}),
});

/**
 * Was eine Verarbeitung in `messages` gespeichert hat. Kanäle, die ihren Verlauf selbst anzeigen (App), geben ein leeres
 * Protokoll mit und bekommen so die IDs der gespeicherten Zeilen zurück.
 */
export type MessageLog = {
  /** Schon gespeicherte Nutzernachricht, auf die geantwortet wird (`messages.reply_to`). */
  userMessageId?: string;
  replyIds: string[];
};

/** Verknüpft Bestätigungsanfragen mit der Antwort, unter der sie stehen. */
export async function linkConfirmations(sql: Sql, messageId: string, confirmations: { id: string }[]): Promise<void> {
  if (confirmations.length > 0) await sql`update tool_confirmations set message_id = ${messageId} where id in ${sql(confirmations.map((c) => c.id))}`;
}

const ALREADY: Record<Exclude<ConfirmationStatus, "pending">, [string, "approved" | "denied" | "expired"]> = {
  approved: ["Das wurde schon bestätigt.", "approved"],
  executed: ["Das wurde schon bestätigt.", "approved"],
  failed: ["Das wurde schon bestätigt.", "approved"],
  denied: ["Das wurde schon abgebrochen.", "denied"],
  expired: ["Die Anfrage ist abgelaufen – bitte stoß die Aktion noch einmal an.", "expired"],
};

const alreadyDecided = (status: Exclude<ConfirmationStatus, "pending">): ConfirmationOutcome => ({ notice: ALREADY[status][0], settled: ALREADY[status][1] });

export async function decideConfirmation(deps: RuntimeDeps, answer: ConfirmationAnswer, log?: MessageLog): Promise<ConfirmationOutcome> {
  const { sql } = deps;
  const store = deps.confirmations ?? sqlConfirmationStore(sql);
  const user = await findUserByChannel(sql, answer.channel, answer.channelUserId);
  const c = await store.get(answer.confirmationId);
  // Nur die Person, die den Aufruf angefragt hat, und nur in dem Chat, in dem die Anfrage steht
  if (!c || !user || c.channel !== answer.channel || c.externalConversationId !== answer.conversationId) return { notice: "Diese Anfrage gibt es nicht (mehr).", settled: null };
  if (c.userId !== user.id) return { notice: "Nur die Person, die das angefragt hat, kann bestätigen.", settled: null };
  if (c.status !== "pending") return alreadyDecided(c.status);

  // Atomar: Doppelklicks und gleichzeitige Antworten führen höchstens einmal aus
  if (!(await store.claim(c.id, answer.decision === "deny" ? "denied" : "approved"))) {
    const again = await store.get(c.id);
    if (again && again.status !== "pending") return alreadyDecided(again.status);
    await store.expire(c.id); // noch offen, aber abgelaufen
    return alreadyDecided("expired");
  }

  let agent: Agent | undefined;
  try {
    agent = await getAgentById(sql, c.agentId);
    if (answer.decision === "deny") {
      const reply = await persistDecision(deps, c, DENIED_TEXT, toolCallTrace(c.functionName, c.arguments, DENIED_RESULT), agent, undefined, log);
      return { notice: "Abgebrochen.", settled: "denied", reply };
    }
    // „Immer erlauben“: erst merken, dann ausführen – auch wenn das Tool gleich scheitert, bleibt die Freigabe bestehen
    const always = answer.decision === "always" && canAllowAlways(c) && !!store.allowAlways;
    if (always) await store.allowAlways!(user.id, c.serverId!, c.toolName);
    const notice = always ? "Bestätigt – künftig ohne Rückfrage." : "Bestätigt.";
    return { notice, settled: "approved", reply: await execute(deps, store, c, user, agent, answer, log) };
  } catch (err) {
    console.error("[confirmation]", err);
    await store.finish(c.id, "failed", err instanceof Error ? err.message : String(err)).catch(() => {});
    const text = "Das hat leider nicht geklappt – es ist ein technischer Fehler aufgetreten. Bitte versuch es noch einmal.";
    const denied = answer.decision === "deny";
    return { notice: denied ? "Abgebrochen." : "Bestätigt.", settled: denied ? "denied" : "approved", reply: textReply(text, agent) };
  }
}

/** Ergebnis des bestätigten Aufrufs als kurzer fester Text (gekürzt, eine Nachricht). */
function executedNote(r: { text: string; ok: boolean }): string {
  const body = r.text.length > 600 ? `${r.text.slice(0, 600)} [gekürzt]` : r.text;
  return `${r.ok ? "✅ Ausgeführt." : "⚠️ Das Tool meldet einen Fehler."}\n\n${body}`;
}

/** Führt den bestätigten Aufruf aus und lässt das Modell das Ergebnis berichten. */
async function execute(
  deps: RuntimeDeps,
  store: ConfirmationStore,
  c: StoredConfirmation,
  user: User,
  agent: Agent | undefined,
  answer: Pick<ConfirmationAnswer, "channel" | "channelUserId">,
  log?: MessageLog,
): Promise<OutboundReply> {
  const { sql } = deps;
  if (!agent || !agent.enabled || !(await canUseAgent(sql, user.id, agent.id))) {
    await store.finish(c.id, "failed", "Agent nicht mehr verfügbar");
    return textReply("Das geht gerade nicht mehr, der Assistent ist nicht mehr für dich erreichbar. Es wurde nichts ausgeführt.", agent);
  }
  // Die Person bestätigt selbst in ihrem Chat; maßgeblich ist das Chat-Konto, über das sie den Button drückt
  const actor: IntegrationActor = { userId: user.id, conversationType: c.conversationType, origin: "human-direct", channel: answer.channel, externalId: answer.channelUserId };
  if (c.serverId === null && c.serverSlug === M365_SERVER) {
    // Persönliche Integration: Zugriffsregel vor der Ausführung erneut (Besitzer, persönlicher Agent, Direktchat, Freigabe, Verbindung)
    const access = await personalM365Access(m365ToolDeps(deps), agent, actor);
    if (!access.ok) {
      await store.finish(c.id, "failed", `Kein Zugriff auf Microsoft 365: ${access.message}`);
      return textReply(`Das geht nicht mehr: ${access.message} Es wurde nichts ausgeführt.`, agent);
    }
  }

  const settings = deps.settings.get();
  // Der Verlauf bringt seine Quellen fremder Inhalte mit: Auch die Fortsetzung startet getaintet, wenn die gehaltene
  // Anfrage aus einem getainteten Lauf stammt (ihre Zusammenfassung steht als markierte Nachricht im Verlauf)
  const history = await loadHistory(sql, c.conversationId, agent.id, settings.chat.historyMessages);
  let executed: { text: string; ok: boolean } | undefined;
  const started = Date.now();
  let out: RunOutput | undefined;
  let llmError: string | undefined;
  try {
    out = await runAgent(deps, {
      agent,
      userName: user.displayName,
      text: "",
      history,
      spaceIds: c.spaceIds,
      timeZone: settings.chat.timezone,
      reminders: { userId: user.id, agentId: agent.id, conversationId: c.conversationId, timeZone: settings.chat.timezone },
      email: { userId: user.id, conversationId: c.conversationId, userEmail: user.email },
      confirm: { userId: user.id, conversationId: c.conversationId, ...(c.conversationType === "group" ? { group: true } : {}) },
      actor,
      // Zusammenarbeit mit anderen Agenten nur im Direktchat – auch in der Fortsetzung nach einer Bestätigung
      ...(c.conversationType === "direct" ? { agentRequests: { userId: user.id, conversationId: c.conversationId } } : {}),
      resume: {
        functionName: c.functionName,
        arguments: c.arguments,
        expect: { serverId: c.serverId, toolName: c.toolName },
        // Der Taint, der beim Halten galt, gilt auch in der Fortsetzung (nur geerbt: die Antwort trägt ihn nicht weiter)
        ...(c.taintSources?.length ? { taint: c.taintSources } : {}),
        onExecuted: async (r) => {
          executed = r;
          await store.finish(c.id, r.ok ? "executed" : "failed", r.text);
        },
      },
    });
  } catch (err) {
    llmError = err instanceof Error ? err.message : String(err);
    if (!executed) throw err; // Tool lief nicht – dann ist ein technischer Fehler die ehrliche Antwort
  }

  if (!out) {
    // Das Tool lief, aber das Modell hat nicht geantwortet: das echte Ergebnis trotzdem zeigen und merken
    const r = executed!;
    const text = `${r.ok ? "✅ Ausgeführt." : "⚠️ Das Tool meldet einen Fehler."}\n\n${r.text.length > 1500 ? `${r.text.slice(0, 1500)}\n[gekürzt]` : r.text}`;
    return persistDecision(deps, c, text, toolCallTrace(c.functionName, c.arguments, r.text), agent, { error: llmError, ms: Date.now() - started }, log);
  }

  // Hält die Fortsetzung gleich wieder einen Aufruf, schicken die Kanäle nur die neue Bestätigung – das Ergebnis des gerade
  // bestätigten Aufrufs (etwa ein Fehler des Tools) bekäme die Person sonst nie zu sehen. Fester Text vom Programm.
  const note = executed && out.confirmations.length > 0 ? executedNote(executed) : undefined;
  const text = note ? `${note}\n\n${out.text}` : out.text;
  const messageId = await sql.begin(async (tx) => {
    const [stored] = await tx<{ id: string }[]>`
      insert into messages (conversation_id, agent_id, user_id, role, content, tool_trace, sources, reply_to, untrusted_sources)
      values (${c.conversationId}, ${agent.id}, ${user.id}, 'assistant', ${text}, ${out.toolTrace.length > 0 ? tx.json(out.toolTrace as never) : null},
              ${out.sources.length > 0 ? tx.json(out.sources) : null}, ${log?.userMessageId ?? null}, ${untrustedColumn(out.untrusted)})
      returning id`;
    await linkConfirmations(tx as unknown as Sql, stored!.id, out.confirmations);
    await tx`
      insert into runs (conversation_id, agent_id, user_id, model, prompt_tokens, completion_tokens, allowed_space_ids, sources, tool_calls, tools, duration_ms)
      values (${c.conversationId}, ${agent.id}, ${user.id}, ${out.model}, ${out.promptTokens}, ${out.completionTokens},
              ${c.spaceIds}::uuid[], ${tx.json(out.sources)}, ${out.toolCalls}, ${tx.json(out.tools)}, ${Date.now() - started})`;
    await tx`update conversations set last_message_at = now() where id = ${c.conversationId}`;
    return stored!.id;
  });
  log?.replyIds.push(messageId);
  return {
    text,
    messages: note ? [note, ...out.messages] : out.messages,
    sources: out.sources,
    agent: { slug: agent.slug, name: agent.name },
    ...(out.confirmations.length > 0 ? { confirmations: out.confirmations } : {}),
    ...(touchedWeb(out.tools) || touchedM365(out.tools) ? { noLinkPreviews: true } : {}),
  };
}

/** Speichert die feste Antwort samt Tool-Verlauf, damit das Modell im nächsten Zug weiß, was passiert ist. */
async function persistDecision(
  deps: RuntimeDeps,
  c: StoredConfirmation,
  text: string,
  trace: ChatMessage[],
  agent: Agent | undefined,
  run?: { error: string | undefined; ms: number },
  log?: MessageLog,
): Promise<OutboundReply> {
  const { sql } = deps;
  const messageId = await sql.begin(async (tx) => {
    // Der gespeicherte Tool-Verlauf enthält die Argumente des gehaltenen Aufrufs. Stammt er aus einem getainteten Lauf,
    // trägt diese Nachricht dieselben Quellen wie die Nachricht mit der Bestätigungsanfrage.
    const [stored] = await tx<{ id: string }[]>`
      insert into messages (conversation_id, agent_id, user_id, role, content, tool_trace, reply_to, untrusted_sources)
      values (${c.conversationId}, ${c.agentId}, ${c.userId}, 'assistant', ${text}, ${tx.json(trace as never)}, ${log?.userMessageId ?? null},
              (select m.untrusted_sources from tool_confirmations t join messages m on m.id = t.message_id where t.id = ${c.id}))
      returning id`;
    if (run) {
      await tx`
        insert into runs (conversation_id, agent_id, user_id, model, allowed_space_ids, tools, duration_ms, error)
        values (${c.conversationId}, ${c.agentId}, ${c.userId}, ${agent?.model || deps.settings.get().llm.chatModel || "?"}, ${c.spaceIds}::uuid[],
                ${tx.json([{ name: c.toolName, server: c.serverSlug, ok: true, ms: 0 }])}, ${run.ms}, ${run.error ?? null})`;
    }
    await tx`update conversations set last_message_at = now() where id = ${c.conversationId}`;
    return stored!.id;
  });
  log?.replyIds.push(messageId);
  return textReply(text, agent);
}

/** Feste Antwort auf ein bloßes „ja“, wenn nur ausdrückliche Freigaben offen sind. Teams hat noch keine Buttons – dort nur Text. */
export function explicitApprovalHint(channel: string, open: Pick<StoredConfirmation, "id">[]): string {
  const codes = open.map((c) => `„freigeben ${approvalCode(c.id)}“`).join(" oder ");
  const way = channel === "teams" ? `antworte mit ${codes}` : `nutze den Button „Freigeben“ oder antworte mit ${codes}`;
  return `Ein „ja“ genügt hier nicht – das ist eine ausdrückliche Freigabe. Bitte ${way}. Mit „nein“ brichst du ab.`;
}

/**
 * Antwort „ja“/„nein“ als Text (Kanäle ohne Buttons, oder wenn jemand lieber tippt). Gilt nur für eine offene Bestätigung
 * dieser Person in diesem Chat; „nein“ bricht alle offenen ab. `undefined`: nichts offen – die Nachricht ist ein normaler Text.
 */
export async function answerByText(
  deps: RuntimeDeps,
  msg: Pick<InboundMessage, "channel" | "channelUserId" | "conversationId">,
  user: User,
  decision: ConfirmationAnswer["decision"],
  log?: MessageLog,
): Promise<OutboundReply | undefined> {
  const store = deps.confirmations ?? sqlConfirmationStore(deps.sql);
  const all = await store.pendingInChat(msg.channel, msg.conversationId, user.id);
  // Bestätigungen mit ausdrücklicher Freigabe (Weitergabe an Dritte) gibt ein bloßes „ja“ nie frei – es könnte die Antwort
  // auf eine Rückfrage des Agenten sein. „nein“ bricht dagegen alles Offene ab.
  const approving = decision !== "deny";
  const pending = approving ? all.filter((c) => !c.explicit) : all;
  if (pending.length === 0) {
    // Nur ausdrückliche Freigaben offen: ein getipptes „ja“ nicht still an das Modell geben (es würde ins Leere laufen),
    // sondern fest sagen, wie freigegeben wird – ohne Modellaufruf
    if (approving && all.length > 0) return textReply(explicitApprovalHint(msg.channel, all));
    return undefined;
  }
  if (all.length > 1 && approving) {
    return textReply("Es warten mehrere Bestätigungen. Bitte nutze die Buttons unter der jeweiligen Nachricht – oder antworte mit „nein“, um alle abzubrechen.");
  }
  let outcome: ConfirmationOutcome | undefined;
  for (const c of pending) outcome = await decideConfirmation(deps, { channel: msg.channel, channelUserId: msg.channelUserId, conversationId: msg.conversationId, confirmationId: c.id, decision }, log);
  return outcome?.reply ?? textReply(outcome?.notice ?? "");
}

/**
 * Freigabe per Text mit Kennung („freigeben 3fa9c1“) für Kanäle ohne Buttons. Die Kennung muss zu genau einer offenen
 * Bestätigung dieser Person in diesem Chat passen. `undefined`: passt zu nichts – die Nachricht ist ein normaler Text.
 */
export async function approveByCode(
  deps: RuntimeDeps,
  msg: Pick<InboundMessage, "channel" | "channelUserId" | "conversationId">,
  user: User,
  code: string,
  log?: MessageLog,
): Promise<OutboundReply | undefined> {
  const store = deps.confirmations ?? sqlConfirmationStore(deps.sql);
  const matches = (await store.pendingInChat(msg.channel, msg.conversationId, user.id)).filter((c) => approvalCode(c.id) === code);
  if (matches.length !== 1) return undefined;
  const outcome = await decideConfirmation(deps, { channel: msg.channel, channelUserId: msg.channelUserId, conversationId: msg.conversationId, confirmationId: matches[0]!.id, decision: "approve" }, log);
  return outcome.reply ?? textReply(outcome.notice);
}
