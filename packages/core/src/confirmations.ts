import type { Channel, ConfirmationDecision, ConfirmationRequest } from "@zorma/channel-sdk";
import type { Sql } from "./db.ts";
import type { McpToolRef } from "./mcp.ts";
import { hasInvisible, taintSources, untrustedColumn, type TaintSource } from "./taint.ts";

/**
 * Bestätigung per Button für verändernde Tool-Aufrufe (Human-in-the-Loop).
 *
 * Das Modell löst den Aufruf nur aus. Das Programm hält ihn zurück, zeigt der Person eine Zusammenfassung aus den
 * tatsächlichen Argumenten mit „Bestätigen“/„Abbrechen“ und führt ihn erst nach dem Klick selbst aus. Weder die Freigabe
 * noch die Zusammenfassung stammen vom Modell – es kann also nichts bestätigen und keinen Erfolg vortäuschen.
 */

/** So lange kann eine Anfrage bestätigt werden. */
export const CONFIRMATION_TTL_MS = 15 * 60_000;
export const APPROVE_LABEL = "Bestätigen";
export const DENY_LABEL = "Abbrechen";
export const EXPLICIT_APPROVE_LABEL = "Freigeben";
export const ALWAYS_LABEL = "Immer erlauben";

export type ConfirmationStatus = "pending" | "approved" | "executed" | "failed" | "denied" | "expired";

export type StoredConfirmation = {
  id: string;
  userId: string;
  conversationId: string;
  agentId: string;
  /** Wissensbereiche der ursprünglichen Anfrage – die Fortsetzung nach der Bestätigung läuft mit denselben Rechten. */
  spaceIds: string[];
  serverId: string | null;
  serverSlug: string;
  toolName: string;
  functionName: string;
  /** Tool-Call-ID des Modells, mit der der Aufruf angefordert wurde. */
  toolCallId: string;
  arguments: Record<string, unknown>;
  summary: string;
  status: ConfirmationStatus;
  result: string | null;
  expiresAt: Date;
  /** Chat, in dem die Anfrage steht (Kanal und Plattform-ID). */
  channel: Channel;
  externalConversationId: string;
  conversationType: "direct" | "group";
  /**
   * Ausdrückliche Freigabe nötig: Ein bloßes „ja“ im Chat genügt nicht, nur der Button oder „freigeben <Kennung>“.
   * Für Aufrufe, die etwas an Dritte weitergeben (Antworten und Anfragen an andere Agenten) – ein „ja“ auf eine
   * Rückfrage des Agenten darf so etwas nicht versehentlich freigeben.
   */
  explicit?: boolean;
  /**
   * Quellen nicht vertrauenswürdiger Inhalte, die im Lauf galten, als der Aufruf gehalten wurde – selbst gelesene und aus dem
   * Verlauf geerbte (taint.ts). Die Fortsetzung nach der Bestätigung übernimmt sie, auch wenn die markierte Nachricht
   * inzwischen aus dem geladenen Verlauf gewandert ist. `NULL`/leer: nichts Fremdes.
   */
  taintSources?: TaintSource[] | null;
};

export type NewConfirmation = Pick<StoredConfirmation, "userId" | "conversationId" | "agentId" | "spaceIds" | "serverId" | "serverSlug" | "toolName" | "functionName" | "toolCallId" | "arguments" | "summary" | "explicit" | "taintSources">;

/** Speicher für gehaltene Aufrufe. Austauschbar für Tests. */
export type ConfirmationStore = {
  create(c: NewConfirmation): Promise<{ id: string; expiresAt: Date }>;
  get(id: string): Promise<StoredConfirmation | undefined>;
  /** Setzt `pending` → `approved`/`denied`, aber nur einmal und nur vor Ablauf. `false`: schon entschieden oder abgelaufen. */
  claim(id: string, status: "approved" | "denied"): Promise<boolean>;
  expire(id: string): Promise<void>;
  finish(id: string, status: "executed" | "failed", result: string): Promise<void>;
  /** Offene, noch gültige Bestätigungen dieser Person in diesem Chat, neueste zuletzt. */
  pendingInChat(channel: Channel, externalConversationId: string, userId: string): Promise<StoredConfirmation[]>;
  /** „Immer erlauben“: MCP-Tools, die diese Person für sich dauerhaft freigegeben hat. */
  alwaysAllowed?(userId: string): Promise<{ serverId: string; toolName: string }[]>;
  allowAlways?(userId: string, serverId: string, toolName: string): Promise<void>;
};

/**
 * Lässt sich diese Anfrage dauerhaft freigeben? Nur echte MCP-Tools (mit Server) und nie ausdrückliche Freigaben –
 * die gibt es nach fremden Inhalten und bei Weitergabe an Dritte, dort soll die Person jedes Mal selbst entscheiden.
 */
export const canAllowAlways = (c: { serverId?: string | null; explicit?: boolean | null }): boolean => !!c.serverId && !c.explicit;

const SELECT = (sql: Sql) => sql`
  select t.id, t.user_id, t.conversation_id, t.agent_id, t.space_ids, t.server_id, t.server_slug, t.tool_name, t.function_name, t.tool_call_id,
         t.arguments, t.summary, t.status, t.result, t.expires_at, t.explicit, t.taint_sources, c.channel, c.external_id as external_conversation_id, c.type as conversation_type
  from tool_confirmations t join conversations c on c.id = t.conversation_id`;

export function sqlConfirmationStore(sql: Sql): ConfirmationStore {
  return {
    async create(c) {
      const [row] = await sql<{ id: string; expiresAt: Date }[]>`
        insert into tool_confirmations (user_id, conversation_id, agent_id, space_ids, server_id, server_slug, tool_name, function_name, tool_call_id, arguments, summary, explicit, taint_sources, expires_at)
        values (${c.userId}, ${c.conversationId}, ${c.agentId}, ${c.spaceIds}::uuid[], ${c.serverId}, ${c.serverSlug}, ${c.toolName}, ${c.functionName}, ${c.toolCallId},
                ${sql.json(c.arguments as never)}, ${c.summary}, ${c.explicit ?? false}, ${untrustedColumn(c.taintSources)}, now() + ${CONFIRMATION_TTL_MS / 1000} * interval '1 second')
        returning id, expires_at`;
      return row!;
    },
    async get(id) {
      const [row] = await sql<StoredConfirmation[]>`${SELECT(sql)} where t.id = ${id}`;
      return row && { ...row, taintSources: taintSources(row.taintSources) };
    },
    async claim(id, status) {
      const rows = await sql`update tool_confirmations set status = ${status}, decided_at = now() where id = ${id} and status = 'pending' and expires_at > now() returning id`;
      return rows.length > 0;
    },
    async expire(id) {
      await sql`update tool_confirmations set status = 'expired', decided_at = now() where id = ${id} and status = 'pending'`;
    },
    async finish(id, status, result) {
      await sql`update tool_confirmations set status = ${status}, result = ${result.slice(0, 20_000)} where id = ${id} and status = 'approved'`;
    },
    async pendingInChat(channel, externalConversationId, userId) {
      const rows = await sql<StoredConfirmation[]>`
        ${SELECT(sql)}
        where c.channel = ${channel} and c.external_id = ${externalConversationId} and t.user_id = ${userId} and t.status = 'pending' and t.expires_at > now()
        order by t.created_at`;
      return rows.map((row) => ({ ...row, taintSources: taintSources(row.taintSources) }));
    },
    async alwaysAllowed(userId) {
      return sql<{ serverId: string; toolName: string }[]>`select server_id, tool_name from user_tool_approvals where user_id = ${userId}`;
    },
    async allowAlways(userId, serverId, toolName) {
      await sql`insert into user_tool_approvals (user_id, server_id, tool_name) values (${userId}, ${serverId}, ${toolName}) on conflict do nothing`;
    },
  };
}

// ---- Text für die Person ------------------------------------------------------------------------

const MAX_PARAMS = 10;
const MAX_KEY_CHARS = 60;
/** Discord erlaubt 2000 Zeichen pro Nachricht; die Zusammenfassung muss darin vollständig Platz haben. */
const MAX_SUMMARY_CHARS = 1800;

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** Parameterwert für die Anzeige: eine Zeile, keine Backticks (Markdown), gekürzt. */
function displayValue(v: unknown, max: number): string {
  const text = oneLine((typeof v === "string" ? v : (JSON.stringify(v) ?? String(v))).replaceAll("`", "'"));
  return text.length > max ? `${text.slice(0, max)}…` : text || "(leer)";
}

/**
 * Zusammenfassung, die die Person zur Bestätigung sieht. Sie entsteht aus den gespeicherten Argumenten, nicht aus Modelltext –
 * was hier steht, wird bei „Bestätigen“ genau so ausgeführt. Bestätigungstokens des Tools bleiben ausgeblendet.
 * Lange Werte werden gekürzt, damit die Zusammenfassung in eine Chat-Nachricht passt.
 */
export function confirmationSummary(p: { ref: McpToolRef; args: Record<string, unknown>; requesterFirstName?: string; group?: boolean }): string {
  const entries = Object.entries(p.args).filter(([k]) => !p.ref.tokenKeys.includes(k));
  for (const max of [300, 150, 80, 40]) {
    const text = buildSummary(p, entries, max);
    if (text.length <= MAX_SUMMARY_CHARS) return text;
  }
  return buildSummary(p, entries, 40).slice(0, MAX_SUMMARY_CHARS);
}

function buildSummary(p: { ref: McpToolRef; requesterFirstName?: string; group?: boolean }, entries: [string, unknown][], valueMax: number): string {
  const { ref } = p;
  const name = ref.title && ref.title !== ref.toolName ? ref.title : ref.toolName;
  const description = oneLine(ref.description.split(/\n|\. /)[0] ?? "").slice(0, 200);
  return [
    `🔐 **Bitte bestätigen:** ${oneLine(name.replaceAll("`", "'")).slice(0, 100)} (${oneLine(ref.serverName).slice(0, 60)})`,
    description,
    entries.length > 0
      ? [
          "Parameter:",
          ...entries.slice(0, MAX_PARAMS).map(([k, v]) => `- \`${oneLine(k).replaceAll("`", "'").slice(0, MAX_KEY_CHARS)}\`: \`${displayValue(v, valueMax)}\``),
          ...(entries.length > MAX_PARAMS ? [`- … und ${entries.length - MAX_PARAMS} weitere`] : []),
        ].join("\n")
      : "Ohne Parameter.",
    `Das Tool wird erst nach der Bestätigung ausgeführt${p.group && p.requesterFirstName ? ` – bestätigen kann nur ${p.requesterFirstName}` : ""} (gilt ${CONFIRMATION_TTL_MS / 60_000} Minuten).`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Zusammenfassung für Läufe nach fremden Inhalten (Taint): Hier kann fremder Text die Argumente bestimmt haben, und die
 * Person gibt genau das frei, was sie sieht. Deshalb nichts kürzen und nichts Unsichtbares durchlassen: Passt die vollständige
 * Fassung nicht in eine Chat-Nachricht (zu viele oder zu lange Parameter), enthält ein Wert unsichtbare Zeichen oder ist ein
 * Parametername zu lang, wird der Aufruf abgelehnt (wie in taint-holds.ts). Ohne Taint gilt weiter `confirmationSummary`.
 */
export function strictConfirmationSummary(p: { ref: McpToolRef; args: Record<string, unknown>; requesterFirstName?: string; group?: boolean }): { ok: true; summary: string } | { ok: false; text: string } {
  const entries = Object.entries(p.args).filter(([k]) => !p.ref.tokenKeys.includes(k));
  const asText = (v: unknown): string => (typeof v === "string" ? v : (JSON.stringify(v) ?? String(v)));
  const reject = (why: string) => ({ ok: false as const, text: `Fehler: Nicht ausgeführt – ${why}. Nach fremden Inhalten muss die Person alle Angaben vollständig sehen können; ohne Kürzen passt das nicht in die Bestätigung. Fass dich kürzer und ruf das Tool erneut auf.` });
  if (entries.length > MAX_PARAMS) return reject(`es sind mehr als ${MAX_PARAMS} Parameter`);
  for (const [k, v] of entries) {
    if (k.length > MAX_KEY_CHARS) return reject("ein Parametername ist zu lang");
    if (hasInvisible(k) || hasInvisible(asText(v))) return reject(`der Parameter „${oneLine(k).slice(0, 40)}“ enthält unsichtbare Zeichen`);
  }
  const summary = buildSummary(p, entries, Infinity);
  if (summary.length > MAX_SUMMARY_CHARS) return reject("die Angaben sind zu lang, um sie vollständig anzuzeigen");
  return { ok: true, summary };
}

/** Kennung für die Freigabe per Text („freigeben 3fa9c1“): die ersten Zeichen der ID der Bestätigung. */
export const approvalCode = (confirmationId: string): string => confirmationId.replaceAll("-", "").slice(0, 6).toLowerCase();

/**
 * `explicit`: Freigabe nur per Button oder mit Kennung – Kanäle ohne Buttons zeigen dann „freigeben <Kennung>“ statt „ja“.
 * `always`: zusätzlich „Immer erlauben“ anbieten (siehe `canAllowAlways`; nie zusammen mit `explicit`).
 */
export const confirmationRequest = (id: string, text: string, expiresAt: Date, explicit = false, always = false): ConfirmationRequest => ({
  id,
  text,
  approveLabel: explicit ? EXPLICIT_APPROVE_LABEL : APPROVE_LABEL,
  denyLabel: DENY_LABEL,
  expiresAt: expiresAt.toISOString(),
  ...(explicit ? { approveText: `freigeben ${approvalCode(id)}` } : always ? { alwaysLabel: ALWAYS_LABEL } : {}),
});

/** Ergebnis für das Modell, solange der Aufruf noch wartet. Die Person sieht die Zusammenfassung mit den Buttons. */
export const PENDING_RESULT =
  "Noch NICHT ausgeführt: Der Person wurde eine Bestätigungsanfrage mit Buttons gezeigt. Das Tool läuft erst, wenn sie bestätigt. " +
  "Behaupte nicht, es sei erledigt, und frag nicht selbst per Text nach.";

/** Ergebnis für das Modell, wenn in diesem Lauf niemand bestätigen kann (z. B. automatische Erinnerung). */
export const UNCONFIRMABLE_RESULT =
  "Nicht ausgeführt: Dieses Tool verändert Daten und braucht die Bestätigung der Person per Button im Chat. " +
  "In diesem automatischen Lauf ist das nicht möglich. Sag ehrlich, dass nichts ausgeführt wurde.";

export const DENIED_RESULT = "Die Person hat die Ausführung abgelehnt. Das Tool wurde nicht ausgeführt. Frag nicht erneut nach, außer sie wünscht es ausdrücklich.";

export const DENIED_TEXT = "Okay, abgebrochen – es wurde nichts ausgeführt.";

// ---- Antwort per Text ------------------------------------------------------------------------------

const YES = /^(ja|jo|jap|j|yes|y|ok|okay|passt|bestätigt?|bestätigen|freigeben|ausführen|mach(?: es| das)?|los|go)$/i;
const ALWAYS = /^(immer|immer erlauben|immer freigeben)$/i;
const NO = /^(nein|nee|n|no|nö|nope|abbrechen|abbruch|stopp?|lass es|lass das|cancel)$/i;

/** Erkennt eine reine Ja/Nein-Antwort. Gilt nur, wenn gerade genau eine Bestätigung offen ist. */
export function parseDecisionText(text: string): ConfirmationDecision | undefined {
  const t = text.trim().replace(/[.!\s]+$/u, "").replace(/^[\s👍✅❌👎]+|[\s👍✅❌👎]+$/gu, "");
  if (!t || t.length > 20) return undefined;
  if (ALWAYS.test(t)) return "always";
  if (YES.test(t)) return "approve";
  if (NO.test(t)) return "deny";
  return undefined;
}

/** Erkennt „freigeben 3fa9c1“ und liefert die Kennung (siehe `approvalCode`). */
export function parseApprovalText(text: string): string | undefined {
  return /^\s*freigeben\s+([0-9a-f]{6})\s*[.!]?\s*$/i.exec(text)?.[1]?.toLowerCase();
}

// ---- Zweistufige Tools -------------------------------------------------------------------------------

/**
 * Freigabe für den Folgeaufruf eines zweistufigen Tools (z. B. `confirmation_token`): Die Person hat Schritt 1 bestätigt.
 * Ruft das Modell danach dasselbe Tool mit denselben Argumenten plus einem Token auf, das im Ergebnis von Schritt 1 stand,
 * ist dasselbe Vorhaben gemeint und die Person muss nicht ein zweites Mal klicken. Gilt nur für diesen einen Folgeaufruf
 * innerhalb der Fortsetzung nach dem Klick.
 */
export type ApprovalGrant = { functionName: string; args: Record<string, unknown>; tokenKeys: string[]; result: string; used: boolean };

export const stable = (v: unknown): string =>
  JSON.stringify(v, (_, x: unknown) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x));

export const withoutKeys = (args: Record<string, unknown>, keys: string[]): Record<string, unknown> => Object.fromEntries(Object.entries(args).filter(([k]) => !keys.includes(k)));

export function makeGrant(functionName: string, args: Record<string, unknown>, tokenKeys: string[], result: string): ApprovalGrant | undefined {
  return tokenKeys.length > 0 ? { functionName, args: withoutKeys(args, tokenKeys), tokenKeys, result, used: false } : undefined;
}

/** Deckt die Freigabe diesen Aufruf ab? Das Token muss wörtlich im Ergebnis des ersten Schritts stehen – ein erratenes zählt nicht. */
export function grantCovers(grant: ApprovalGrant, functionName: string, args: Record<string, unknown>): boolean {
  if (grant.used || grant.functionName !== functionName) return false;
  const tokens = grant.tokenKeys.map((k) => args[k]).filter((v) => v !== undefined);
  if (tokens.length === 0) return false;
  if (!tokens.every((t) => typeof t === "string" && t.length >= 4 && grant.result.includes(t))) return false;
  return stable(withoutKeys(args, grant.tokenKeys)) === stable(grant.args);
}
