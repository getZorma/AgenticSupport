import type { InboundMessage, OutboundReply } from "@zorma/channel-sdk";
import { canUseAgent, effectiveSpaceIds, publicSpaceIds, type ConversationScope } from "./access.ts";
import { getAgentById, getAgentBySlug, listUsableAgents, pickAgent, type Agent } from "./agents.ts";
import { findUserByChannel, redeemLinkCode, type User } from "./identity.ts";
import { loadHistory, runAgent, touchedM365, type RuntimeDeps } from "./runtime.ts";
import { answerByText, approveByCode, linkConfirmations, type MessageLog } from "./confirmation-flow.ts";
import type { Sql } from "./db.ts";
import { parseApprovalText, parseDecisionText } from "./confirmations.ts";
import { agentAwaitingReply, isOwnerChat, pendingReplyHint, presentAgentRequests, usualAgentHintFor } from "./agent-requests.ts";
import { LlmNotConfiguredError } from "./llm.ts";
import { looksLikeLinkCode, matchAgentByName, splitIntoBubbles } from "./humanize.ts";
import { untrustedColumn } from "./taint.ts";
import { touchedWeb } from "./web.ts";

export type ParsedCommand =
  | { kind: "help" }
  | { kind: "link"; code: string }
  | { kind: "agents" }
  | { kind: "agent"; query: string }
  | { kind: "ask"; slug: string; text: string }
  | { kind: "message"; text: string; slug?: string };

/**
 * Erkennt Befehle. Telegram hängt in Gruppen den Botnamen an (/link@AgentHelperBot), das wird entfernt.
 * "@slug Frage" wählt einen Agenten explizit aus.
 */
export function parseCommand(raw: string): ParsedCommand {
  const text = raw.trim();
  const cmd = /^\/([a-z]+)(?:@\S+)?(?:\s+([\s\S]*))?$/i.exec(text);
  if (cmd) {
    const name = cmd[1]!.toLowerCase();
    const args = (cmd[2] ?? "").trim();
    switch (name) {
      case "start":
      case "help":
      case "hilfe":
        return { kind: "help" };
      case "link":
        return { kind: "link", code: args };
      case "agents":
      case "agenten":
        return { kind: "agents" };
      case "agent":
      case "assistent":
      case "use":
        return { kind: "agent", query: args };
      case "ask": {
        const [slug = "", ...rest] = args.split(/\s+/);
        return { kind: "ask", slug: slug.toLowerCase().replace(/^@/, ""), text: rest.join(" ") };
      }
    }
  }
  const mention = /^@([a-z0-9][a-z0-9-]*)\s+([\s\S]+)$/i.exec(text);
  if (mention) return { kind: "message", slug: mention[1]!.toLowerCase(), text: mention[2]!.trim() };
  return { kind: "message", text };
}

const HELP = [
  "Schreib mir einfach ganz normal, was du wissen willst.",
  "Wenn du einen bestimmten Assistenten brauchst, sprich ihn mit Namen an, z. B. „IT-Support, wie komme ich ins VPN?“. Wer alles da ist, siehst du mit /agents.",
  "Mit /agent <name> wechselst du, mit wem du schreibst, z. B. /agent it-support oder /agent persönlich für deinen eigenen Assistenten. /agent allein zeigt dir, mit wem du gerade schreibst.",
].join("\n\n");

const reply = (text: string, agent?: Agent): OutboundReply => ({
  text,
  messages: splitIntoBubbles(text),
  sources: [],
  ...(agent ? { agent: { slug: agent.slug, name: agent.name } } : {}),
});

const firstName = (name: string) => name.split(/\s+/)[0] ?? name;

const CHANNEL_NAMES = { teams: "Teams", discord: "Discord", telegram: "Telegram", web: "das Web", app: "die App" } as const;

/** Audioaufnahme zu einer Nutzernachricht, wie sie in `messages.audio` steht. Die Datei liegt unter `<UPLOAD_DIR>/app-audio/<id>.<Endung>`. */
export type MessageAudio = { id: string; kind: "voice" | "recording"; durationMs: number; transcript: string; mimeType: string; bytes: number; note?: string };

/**
 * Vollständiger Verlauf für Kanäle, die ihre Unterhaltung selbst anzeigen (App): Die Nutzernachricht wird sofort gespeichert,
 * und auch Antworten ohne Agentenlauf (Befehle, Hinweise, Fehlertexte) landen in `messages` – mit `agent_id = null`,
 * damit sie nicht in den Verlauf fürs Modell geraten (der filtert auf `agent_id`).
 */
export type RecordOptions = {
  /** Angemeldete Person; der Aufrufer hat sie bereits geprüft. */
  userId: string;
  /** Idempotenz-Schlüssel der App, steht an der Nutzernachricht. */
  clientId?: string;
  audio?: MessageAudio;
  /** Text für die Anzeige, falls er von `msg.text` abweicht (z. B. Notiz statt des aufbereiteten Transkripts). */
  displayText?: string;
};

export type InboundResult = {
  reply: OutboundReply;
  /** Nur mit `record`: die gespeicherten Zeilen in `messages`. */
  userMessageId?: string;
  replyMessageIds: string[];
};

/** Zentrale Verarbeitung einer eingehenden Nachricht aus einem beliebigen Kanal. */
export async function handleInbound(deps: RuntimeDeps, msg: InboundMessage): Promise<OutboundReply> {
  return route(deps, msg);
}

/** Wie `handleInbound`, liefert aber zusätzlich, was gespeichert wurde. Mit `record` wird der Verlauf vollständig geführt. */
export async function processInbound(deps: RuntimeDeps, msg: InboundMessage, opts: { record?: RecordOptions } = {}): Promise<InboundResult> {
  const { record } = opts;
  if (!record) return { reply: await route(deps, msg), replyMessageIds: [] };
  const { sql } = deps;
  const conversationId = await upsertConversation(deps, msg);
  const [row] = await sql<{ id: string }[]>`
    insert into messages (conversation_id, user_id, role, content, client_id, audio, display_text)
    values (${conversationId}, ${record.userId}, 'user', ${msg.text.trim()}, ${record.clientId ?? null},
            ${record.audio ? sql.json(record.audio) : null}, ${record.displayText ?? null})
    returning id`;
  const log: MessageLog = { userMessageId: row!.id, replyIds: [] };
  try {
    const reply = await route(deps, msg, log);
    if (log.replyIds.length === 0) {
      // Antwort ohne Agentenlauf: nur für die Anzeige, nicht für das Modell
      const [stored] = await sql<{ id: string }[]>`
        insert into messages (conversation_id, user_id, role, content, reply_to)
        values (${conversationId}, ${record.userId}, 'assistant', ${reply.text}, ${row!.id})
        returning id`;
      log.replyIds.push(stored!.id);
    }
    return { reply, userMessageId: row!.id, replyMessageIds: log.replyIds };
  } catch (err) {
    // Ohne Antwort gilt die Nachricht als nicht angekommen – die App kann sie mit derselben clientId erneut schicken
    if (log.replyIds.length === 0) await sql`delete from messages where id = ${row!.id}`.catch(() => {});
    throw err;
  }
}

async function route(deps: RuntimeDeps, msg: InboundMessage, log?: MessageLog): Promise<OutboundReply> {
  const { sql } = deps;
  const settings = deps.settings.get();
  const command = parseCommand(msg.text);

  // Unbekannte Nutzer können den Code auch einfach so schicken – ohne /link
  const linkCode =
    command.kind === "link"
      ? command.code
      : msg.conversationType === "direct" && looksLikeLinkCode(msg.text) && !(await findUserByChannel(sql, msg.channel, msg.channelUserId))
        ? msg.text.trim()
        : undefined;
  if (linkCode !== undefined) {
    // In der App steht die Person durch die Anmeldung fest – ein Code darf sie nicht umhängen
    if (msg.channel === "app") return reply("In der App bist du schon angemeldet, einen Zugangscode brauchst du hier nicht.");
    if (msg.conversationType !== "direct") return reply("Lass uns das lieber privat machen – schick mir den Code bitte als Direktnachricht.");
    const user = await redeemLinkCode(sql, {
      code: linkCode,
      channel: msg.channel,
      externalId: msg.channelUserId,
      ...(msg.channelUserName ? { displayName: msg.channelUserName } : {}),
    });
    if (!user) return reply("Hm, der Code passt leider nicht – vielleicht ist er schon abgelaufen? Frag am besten nach einem neuen.");
    return greet(deps, user, msg.channel);
  }
  if (command.kind === "link") return reply(HELP); // nicht erreichbar – oben behandelt, dient der Typ-Eingrenzung
  if (command.kind === "help") return reply(HELP);

  const user = await findUserByChannel(sql, msg.channel, msg.channelUserId);
  if (!user) {
    if (msg.conversationType !== "direct") return reply("Hi! Wir kennen uns noch nicht – schreib mir kurz privat, dann richten wir das ein.");
    return reply(
      "Hi! Ich bin der KI-Assistent eures Unternehmens. Damit ich weiß, wer du bist und welche Infos ich dir zeigen darf, brauche ich einmalig deinen Zugangscode.\n\n" +
        "Den bekommst du von deiner IT bzw. Administration – schick ihn mir dann einfach hier rein.",
    );
  }

  // „ja“/„nein“ auf eine offene Bestätigung (Kanäle ohne Buttons, oder wenn jemand lieber tippt)
  const decision = command.kind === "message" && !command.slug ? parseDecisionText(command.text) : undefined;
  if (decision) {
    const answered = await answerByText(deps, msg, user, decision, log);
    if (answered) return answered;
  }
  // „freigeben <Kennung>“: ausdrückliche Freigabe per Text (Kanäle ohne Buttons)
  const approval = command.kind === "message" && !command.slug ? parseApprovalText(command.text) : undefined;
  if (approval) {
    const answered = await approveByCode(deps, msg, user, approval, log);
    if (answered) return answered;
  }

  if (command.kind === "agents") return listAgents(deps, user, msg);
  if (command.kind === "agent") return switchAgent(deps, user, msg, command.query);

  const binding = await findBinding(deps, msg);
  // Chat der App mit einem bestimmten Agenten: Hier antwortet immer dieser, andere spricht man in ihrem eigenen Chat an
  let explicitSlug: string | undefined = binding?.pinned ? undefined : command.slug;
  let text = command.text;
  if (!explicitSlug && !binding?.pinned) {
    // "IT-Support, wie …" – Agent per Namen ansprechen
    const byName = matchAgentByName(text, await listUsableAgents(sql, user.id));
    if (byName) {
      explicitSlug = byName.agent.slug;
      text = byName.text || "Hallo!";
    }
  }
  if (!text) return reply("Ja? Was kann ich für dich tun?");

  // Hat sich ein Agent gerade wegen einer Agent-Anfrage von selbst gemeldet, geht die nächste Nachricht der Person an ihn –
  // eng begrenzt und nie gegen ihre ausdrückliche Wahl (/agent …), siehe agentAwaitingReply
  const waitingId = !explicitSlug && !binding?.pinned && msg.conversationType === "direct" ? await agentAwaitingReply(sql, msg, user.id) : undefined;
  const waiting = waitingId && (await canUseAgent(sql, user.id, waitingId)) ? await getAgentById(sql, waitingId) : undefined;
  const agent = waiting ?? (await resolveAgent(deps, user, explicitSlug, binding));
  if (!agent) {
    return reply(
      binding?.pinned
        ? "Dieser Assistent ist für dich leider nicht mehr erreichbar. Wähl oben einfach einen anderen aus."
        : explicitSlug
        ? `„${explicitSlug}“ ist für dich leider nicht erreichbar. Mit /agents siehst du, wer da ist.`
        : "Gerade ist leider kein Assistent für dich freigeschaltet. Sprich am besten deine Administration an.",
    );
  }

  const scope = await conversationScope(deps, msg.conversationType, binding);
  const spaceIds = await effectiveSpaceIds(sql, { agentId: agent.id, userId: user.id, scope });

  const conversationId = await upsertConversation(deps, msg);
  const history = await loadHistory(sql, conversationId, agent.id, settings.chat.historyMessages);

  // Zusammenarbeit mit anderen Agenten gibt es nur im Direktchat: Ergebnisse und Anliegen gehen an genau eine Person
  const agentRequests = msg.conversationType === "direct" ? { userId: user.id, conversationId } : undefined;
  // Antwortet hier sonst ein anderer Agent (die Person hat ihren persönlichen gerade angesprochen, oder er hat sich wegen
  // eines Anliegens gemeldet), bekommt eine nachgereichte Vorlage den Hinweis, wie sie später zu ihm zurückfindet
  const ownerChat = !!agentRequests && isOwnerChat(agent, agentRequests);
  const vorlageHint =
    ownerChat && !binding?.pinned && (waiting || explicitSlug) ? await usualAgentHintFor(sql, user.id, agent, await resolveAgent(deps, user, undefined, binding)) : undefined;
  const started = Date.now();
  try {
    const out = await runAgent(deps, {
      agent,
      userName: user.displayName,
      text,
      history,
      spaceIds,
      timeZone: settings.chat.timezone,
      reminders: { userId: user.id, agentId: agent.id, conversationId, timeZone: settings.chat.timezone },
      email: { userId: user.id, conversationId, userEmail: user.email },
      confirm: { userId: user.id, conversationId, ...(msg.conversationType === "group" ? { group: true } : {}) },
      // Persönliche Integrationen: handelnde Person und Art des Chats (Gruppenchat → nie Zugriff auf Mails/Kalender)
      // Nur hier (Mensch schreibt selbst, auch wenn die Nachricht wegen agentAwaitingReply an den Agenten geht, der sich
      // wegen einer Agent-Anfrage gemeldet hat) und bei Bestätigungen – nie in Läufen für Anfragen anderer (integrations.ts)
      actor: { userId: user.id, conversationType: msg.conversationType, origin: "human-direct", channel: msg.channel, externalId: msg.channelUserId },
      ...(agentRequests ? { agentRequests } : {}),
    });
    const { replyId, notices } = await sql.begin(async (tx) => {
      if (log?.userMessageId) {
        // Schon gespeicherte Nachricht (App) dem Agenten zuordnen – erst damit zählt sie zum Verlauf fürs Modell
        await tx`
          update messages set agent_id = ${agent.id}, content = ${text}, display_text = coalesce(display_text, nullif(content, ${text}))
          where id = ${log.userMessageId}`;
      } else {
        await tx`insert into messages (conversation_id, agent_id, user_id, role, content) values (${conversationId}, ${agent.id}, ${user.id}, 'user', ${text})`;
      }
      // untrusted_sources: Hat der Lauf fremde Inhalte gelesen, startet der nächste Lauf mit dieser Antwort im Verlauf getaintet
      const [stored] = await tx<{ id: string }[]>`
        insert into messages (conversation_id, agent_id, user_id, role, content, tool_trace, sources, reply_to, untrusted_sources)
        values (${conversationId}, ${agent.id}, ${user.id}, 'assistant', ${out.text}, ${out.toolTrace.length > 0 ? tx.json(out.toolTrace as never) : null},
                ${out.sources.length > 0 ? tx.json(out.sources) : null}, ${log?.userMessageId ?? null}, ${untrustedColumn(out.untrusted)})
        returning id`;
      await linkConfirmations(tx as unknown as Sql, stored!.id, out.confirmations);
      await tx`
        insert into runs (conversation_id, agent_id, user_id, model, prompt_tokens, completion_tokens, allowed_space_ids, sources, tool_calls, tools, duration_ms)
        values (${conversationId}, ${agent.id}, ${user.id}, ${out.model}, ${out.promptTokens}, ${out.completionTokens},
                ${spaceIds}::uuid[], ${tx.json(out.sources)}, ${out.toolCalls}, ${tx.json(out.tools)}, ${Date.now() - started})`;
      // Anliegen anderer Agenten, die der Person noch nicht gezeigt wurden (kein Chat zum Zeitpunkt der Anfrage): jetzt
      // nachreichen, als eigene Nachrichten nach der Antwort – fester Text mit dem Absender aus der Datenbank
      const notices = ownerChat
        ? await presentAgentRequests(tx as unknown as Sql, { agentId: agent.id, userId: user.id, conversationId, delivered: true, ...(vorlageHint ? { hint: vorlageHint } : {}) })
        : [];
      return { replyId: stored!.id, notices };
    });
    log?.replyIds.push(replyId, ...notices.map((n) => n.messageId));
    // Geantwortet hat ein anderer Agent, in diesem Chat wartet aber noch ein Anliegen auf die Antwort der Person: Das kann
    // nur ihr persönlicher Agent zurückschicken. Fester Hinweis unter der Antwort, nicht im Verlauf fürs Modell.
    // Die Antwort ist schon gespeichert: Ein Fehler beim Hinweis darf sie nicht verhindern
    const switchHint = agentRequests && !binding?.pinned ? await pendingReplyHint(sql, { userId: user.id, conversationId, agent }).catch(() => undefined) : undefined;
    const extra = [...notices.map((n) => n.display), ...(switchHint ? [switchHint] : [])];
    return {
      text: [out.text, ...extra].join("\n\n"),
      // Vorlagen als fertige Chat-Nachrichten (agent-requests.ts) – nicht erneut aufteilen, sonst könnte ein Codeblock zerfallen
      messages: [...out.messages, ...notices.flatMap((n) => n.bubbles), ...(switchHint ? [switchHint] : [])],
      sources: out.sources,
      agent: { slug: agent.slug, name: agent.name },
      ...(out.confirmations.length > 0 ? { confirmations: out.confirmations } : {}),
      // Fremder Text (Webinhalte, Mails und Termine, Anliegen anderer Agenten): Links darin nicht automatisch abrufen
      ...(touchedWeb(out.tools) || touchedM365(out.tools) || notices.length > 0 ? { noLinkPreviews: true } : {}),
    };
  } catch (err) {
    await sql`
      insert into runs (conversation_id, agent_id, user_id, model, allowed_space_ids, duration_ms, error)
      values (${conversationId}, ${agent.id}, ${user.id}, ${agent.model || settings.llm.chatModel || "?"}, ${spaceIds}::uuid[],
              ${Date.now() - started}, ${err instanceof Error ? err.message : String(err)})`;
    if (err instanceof LlmNotConfiguredError) {
      return reply("Ich bin leider noch nicht ganz fertig eingerichtet – meine KI-Anbindung fehlt noch. Sag am besten deiner Administration Bescheid.");
    }
    throw err;
  }
}

const agentLine = (a: Agent, bySlug = false) =>
  a.visibility === "personal" && !bySlug
    ? `- ${a.name} (/agent persönlich) – dein persönlicher Assistent`
    : `- ${a.name} (/agent ${a.slug})${a.description ? ` – ${a.description}` : ""}`;

async function listAgents(deps: RuntimeDeps, user: User, msg: InboundMessage): Promise<OutboundReply> {
  const agents = await listUsableAgents(deps.sql, user.id);
  if (agents.length === 0) return reply("Gerade ist leider niemand für dich freigeschaltet. Sprich am besten deine Administration an.");
  const current = await currentAgent(deps, user, msg);
  return reply(
    (current ? `Gerade schreibst du mit ${current.name}.\n\n` : "") +
      `Diese Assistenten sind für dich da:\n${agents.map((a) => agentLine(a)).join("\n")}\n\n` +
      `Wechseln kannst du mit /agent <name> – oder sprich jemanden direkt an, z. B. „${agents[0]!.name}, …“.`,
  );
}

/** /agent <name>: legt fest, mit wem der Nutzer schreibt (gilt plattformübergreifend für alle Chats ohne feste Kanalbindung). */
async function switchAgent(deps: RuntimeDeps, user: User, msg: InboundMessage, query: string): Promise<OutboundReply> {
  const { sql } = deps;
  if (!query) return listAgents(deps, user, msg);
  const binding = await findBinding(deps, msg);
  if (binding?.pinned) {
    const own = await getAgentById(sql, binding.agentId);
    return reply(`Hier schreibst du immer mit ${own?.name ?? "diesem Assistenten"}. Zu einem anderen wechselst du oben über den Namen – jeder hat seinen eigenen Chat.`, own);
  }
  const boundNote = async () => {
    const bound = binding ? await getAgentById(sql, binding.agentId) : undefined;
    return bound ? `\n\nHier im Kanal antwortet allerdings fest ${bound.name} – deine Auswahl gilt für deine anderen Chats.` : "";
  };

  // agent_selected_at: Eine ausdrückliche Wahl gilt auch gegenüber einem Agenten, der sich wegen einer Agent-Anfrage gemeldet hat
  if (/^(standard|default|reset|zurück|zurueck)$/i.test(query)) {
    await sql`update users set default_agent_id = null, agent_selected_at = now() where id = ${user.id}`;
    const agent = await resolveAgent(deps, { ...user, defaultAgentId: null }, undefined, undefined);
    return reply(`Okay, du schreibst wieder mit ${agent?.name ?? "dem Standard-Assistenten"}.${await boundNote()}`, agent);
  }

  const pick = pickAgent(query, await listUsableAgents(sql, user.id), user.id);
  switch (pick.kind) {
    case "not-found":
      return reply(`„${query}“ kenne ich leider nicht. Mit /agents siehst du, wer da ist.`);
    case "no-personal":
      return reply("Du hast noch keinen eigenen Assistenten. Den kann dir deine Administration einrichten – bis dahin helfen dir gern die anderen (/agents).");
    case "ambiguous":
      return reply(`Da passen mehrere – wen meinst du?\n${pick.agents.map((a) => agentLine(a, true)).join("\n")}`);
    case "found": {
      const { agent } = pick;
      await sql`update users set default_agent_id = ${agent.id}, agent_selected_at = now() where id = ${user.id}`;
      return reply(`Alles klar, ab jetzt schreibst du mit ${agent.name}.${await boundNote()}`, agent);
    }
  }
}

/** `pinned`: Chat der App mit genau diesem Agenten (aus der Unterhaltungs-ID, nicht aus `channel_bindings`). */
export type ChannelBinding = { agentId: string; allowedSpaceIds: string[]; pinned?: boolean };

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const APP_AGENT_CHAT = new RegExp(`^${UUID}:(${UUID})$`, "i");

/** In der App hat jede Person mit jedem Agenten einen eigenen Chat: Unterhaltung `<users.id>:<agents.id>`. */
export const appAgentChatId = (userId: string, agentId: string) => `${userId}:${agentId}`;

/** Fester Agent eines App-Chats – `undefined` bei anderen Kanälen und der früheren gemeinsamen Unterhaltung (`<users.id>`). */
export const pinnedAppAgentId = (msg: Pick<InboundMessage, "channel" | "conversationId">): string | undefined =>
  msg.channel === "app" ? APP_AGENT_CHAT.exec(msg.conversationId)?.[1]?.toLowerCase() : undefined;

export async function findBinding(deps: Pick<RuntimeDeps, "sql">, msg: Pick<InboundMessage, "channel" | "conversationId">): Promise<ChannelBinding | undefined> {
  const pinned = pinnedAppAgentId(msg);
  if (pinned) return { agentId: pinned, allowedSpaceIds: [], pinned: true };
  const [binding] = await deps.sql<ChannelBinding[]>`
    select agent_id, allowed_space_ids from channel_bindings where channel = ${msg.channel} and conversation_id = ${msg.conversationId}`;
  return binding;
}

/** Direktchat: Rechte der Person. Gruppenchat: zusätzlich nur, was für die Unterhaltung freigegeben ist (sonst öffentliche Bereiche). */
export async function conversationScope(
  deps: Pick<RuntimeDeps, "sql">,
  type: InboundMessage["conversationType"],
  binding: ChannelBinding | undefined,
): Promise<ConversationScope> {
  if (type === "direct") return { type: "direct" };
  return { type: "group", allowedSpaceIds: binding && binding.allowedSpaceIds.length > 0 ? binding.allowedSpaceIds : await publicSpaceIds(deps.sql) };
}

/** Reihenfolge: explizit (@agent, /ask) → Kanalbindung → Standard-Agent des Nutzers → globaler Standard-Agent. */
async function resolveAgent(deps: RuntimeDeps, user: User, explicitSlug: string | undefined, binding: ChannelBinding | undefined): Promise<Agent | undefined> {
  const { sql } = deps;
  const usable = async (agent: Agent | undefined) => (agent && (await canUseAgent(sql, user.id, agent.id)) ? agent : undefined);
  if (explicitSlug) return usable(await getAgentBySlug(sql, explicitSlug));
  // Fester Agent eines App-Chats: kein Ausweichen auf einen anderen
  if (binding?.pinned) return usable(await getAgentById(sql, binding.agentId));
  const boundAgentId = binding?.agentId;
  for (const candidate of [
    boundAgentId ? () => getAgentById(sql, boundAgentId) : undefined,
    user.defaultAgentId ? () => getAgentById(sql, user.defaultAgentId!) : undefined,
    () => getAgentBySlug(sql, deps.settings.get().chat.defaultAgent),
  ]) {
    const agent = candidate ? await usable(await candidate()) : undefined;
    if (agent) return agent;
  }
  return undefined;
}

/** Der Agent, der in diesem Chat ohne ausdrückliche Auswahl antwortet. */
export const currentAgent = async (deps: RuntimeDeps, user: User, msg: Pick<InboundMessage, "channel" | "conversationId">): Promise<Agent | undefined> =>
  resolveAgent(deps, user, undefined, await findBinding(deps, msg));

async function upsertConversation(deps: RuntimeDeps, msg: InboundMessage): Promise<string> {
  const [row] = await deps.sql<{ id: string }[]>`
    insert into conversations (channel, external_id, type, title, last_message_at, delivery)
    values (${msg.channel}, ${msg.conversationId}, ${msg.conversationType}, ${msg.conversationName ?? null}, now(), ${msg.delivery ? deps.sql.json(msg.delivery) : null})
    on conflict (channel, external_id) do update
      set type = excluded.type, title = coalesce(excluded.title, conversations.title), last_message_at = now(),
          delivery = coalesce(excluded.delivery, conversations.delivery)
    returning id`;
  return row!.id;
}

/** Begrüßung nach dem Verknüpfen – beim allerersten Mal mit Vorstellung, sonst kurz. */
async function greet(deps: RuntimeDeps, user: User, channel: InboundMessage["channel"]): Promise<OutboundReply> {
  const { sql } = deps;
  const [prev] = await sql<{ greetedAt: Date | null }[]>`select greeted_at from users where id = ${user.id}`;
  await sql`update users set greeted_at = now() where id = ${user.id} and greeted_at is null`;
  const name = firstName(user.displayName);
  if (prev?.greetedAt) return reply(`Super, ${name} – jetzt erreichst du mich auch über ${CHANNEL_NAMES[channel]}.`);
  const agent = await resolveAgent(deps, user, undefined, undefined);
  const intro = agent && !/assistent/i.test(agent.name) ? `Ich bin ${agent.name}, ein KI-Assistent,` : "Ich bin dein KI-Assistent";
  return reply(
    `Hi ${name}, schön dass du da bist! ${intro} und kenne mich mit dem internen Wissen aus, das für dich freigegeben ist.\n\n` +
      "Frag mich einfach, was du wissen willst – so wie du einer Kollegin oder einem Kollegen schreiben würdest.",
    agent,
  );
}
