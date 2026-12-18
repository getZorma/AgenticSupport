/**
 * Gehaltene Freigaben nach fremden Inhalten (taint.ts): E-Mails an Dritte (`email_send`) und neue Erinnerungen
 * (`reminder_create`).
 *
 * Steht im Lauf oder im geladenen Verlauf nicht vertrauenswürdiger Inhalt (Webseiten, Mails und Kalender, Nachrichten
 * anderer Agenten), führt das Programm diese Tools nicht aus – eine Aufforderung im fremden Text könnte sonst Daten nach
 * außen schicken oder einen dauerhaften Auftrag anlegen. Statt einer Sperre bis zum Abklingen des Taints legt das System
 * der Person den Aufruf vollständig zur ausdrücklichen Freigabe vor (Button „Freigeben“ bzw. „freigeben <Kennung>“, nie
 * ein bloßes „ja“): Empfänger, Betreff und Text bzw. Zeitpunkt und Text der Erinnerung stehen ungekürzt und unverfälscht
 * da. Was nicht vollständig in eine Chat-Nachricht passt, wird abgelehnt, nicht gekürzt. Gespeichert und nach dem Klick
 * ausgeführt werden genau die angezeigten, bereinigten Werte (Runtime: `isTaintHoldResume`).
 *
 * In Läufen ohne Bestätigungsmöglichkeit (Erinnerungen, automatische Bearbeitung von Agent-Anfragen, Test-Chat) bleibt
 * es bei der Sperre (`taintEmailResult`, `taintReminderResult`).
 */
import { CHAT_MESSAGE_MAX_CHARS, cleanWording, wordingBlock } from "./agent-requests.ts";
import { CONFIRMATION_TTL_MS } from "./confirmations.ts";
import { EMAIL_TOOL, EmailInputError, parseEmailArgs, recipientAllowed } from "./email.ts";
import type { MailSettings } from "./settings.ts";
import { checkReminderInput, formatInZone, ReminderInputError } from "./reminders.ts";
import type { Taint } from "./taint.ts";

export const TAINT_HOLD_EMAIL = EMAIL_TOOL.function.name;
export const TAINT_HOLD_REMINDER = "reminder_create";
/** Tools, die nach fremden Inhalten gehalten statt gesperrt werden (nur mit Person im Chat). */
export const TAINT_HOLD_TOOLS: string[] = [TAINT_HOLD_EMAIL, TAINT_HOLD_REMINDER];

/**
 * Zusammenfassung einer Bestätigung, die nur wegen fremder Inhalte als ausdrückliche Freigabe läuft (MCP-Tool, Computer,
 * Microsoft 365, Web): Überschrift „Bitte freigeben“ – passend zum Button „Freigeben“ – und der Grund der Rückfrage.
 * Ohne ihn wundert sich die Person, warum ein Tool fragt, das sie auf „nie bestätigen“ gestellt hat.
 */
export function withTaintReason(summary: string, taint: Taint): string {
  const head = summary.replace(/^(🔐 \*\*)Bitte bestätigen:/, "$1Bitte freigeben:");
  const long = `Grund der Rückfrage: In diesem Gespräch wurden ${taint.describe()} gelesen. Danach braucht alles, was etwas verändern oder weitergeben kann, deine ausdrückliche Freigabe – auch wenn das Tool sonst ohne Rückfrage laufen darf.`;
  // Discord erlaubt 2000 Zeichen pro Nachricht: Ist die Zusammenfassung schon lang, genügt der kurze Grund
  const reason = head.length + long.length + 2 <= 1990 ? long : `Grund der Rückfrage: In diesem Gespräch wurden ${taint.describe()} gelesen.`;
  return `${head}\n\n${reason}`;
}

export type TaintHold = { ok: true; args: Record<string, unknown>; summary: string } | { ok: false; text: string };

/** Fortsetzung nach der Freigabe einer gehaltenen E-Mail bzw. Erinnerung? (Die Namen sind reserviert, `server_id` ist leer.) */
export const isTaintHoldResume = (r: { functionName: string; expect: { serverId: string | null; toolName: string } }): boolean =>
  r.expect.serverId === null && r.functionName === r.expect.toolName && TAINT_HOLD_TOOLS.includes(r.expect.toolName);

type HoldOpts = { taint: Taint; requesterFirstName: string; group?: boolean };

const parseObject = (raw: string): Record<string, unknown> | undefined => {
  try {
    const v: unknown = JSON.parse(raw || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};

/** Was die Freigabe zeigt, ist alles, was ausgeführt wird: unbekannte Parameter (z. B. bcc) werden abgelehnt. */
function unknownParams(args: Record<string, unknown>, allowed: string[], tool: string): string | undefined {
  const unknown = Object.keys(args).filter((k) => !allowed.includes(k));
  return unknown.length > 0 ? `Fehler: Unbekannte Parameter für ${tool}: ${unknown.map((k) => k.slice(0, 40)).join(", ")}. Erlaubt sind: ${allowed.join(", ")}.` : undefined;
}

const footer = (o: HoldOpts, what: string) =>
  `${what} erst nach deiner Freigabe${o.group ? ` – freigeben kann nur ${o.requesterFirstName}` : ""} (gilt ${CONFIRMATION_TTL_MS / 60_000} Minuten). ` +
  `Grund der Rückfrage: In diesem Gespräch stehen ${o.taint.describe()} – prüf, ob das wirklich von dir gewünscht ist.`;

/**
 * `email_send` an Dritte nach fremden Inhalten: prüft wie der Versand selbst (Adressen, Längen, erlaubte Domains) und
 * baut die Freigabe mit allen Empfängern, dem Betreff und dem vollständigen Text.
 */
export function prepareEmailHold(rawArgs: string, mail: MailSettings, opts: HoldOpts): TaintHold {
  const raw = parseObject(rawArgs);
  if (!raw) return { ok: false, text: "Fehler: Die Argumente sind kein gültiges JSON-Objekt." };
  const unknown = unknownParams(raw, Object.keys(EMAIL_TOOL.function.parameters.properties), TAINT_HOLD_EMAIL);
  if (unknown) return { ok: false, text: unknown };
  let input;
  try {
    input = parseEmailArgs(JSON.stringify(raw), mail);
  } catch (err) {
    if (err instanceof EmailInputError) return { ok: false, text: `Fehler: ${err.message}` };
    throw err;
  }
  const blocked = [...input.to, ...input.cc].filter((a) => !recipientAllowed(a, mail.allowedRecipientDomains));
  if (blocked.length > 0) return { ok: false, text: `Fehler: An ${blocked.join(", ")} dürfen keine E-Mails gehen (nicht erlaubte Domain).` };
  // Bereinigt (ohne unsichtbare Zeichen, Codeblock-Zäune): genau das wird angezeigt und verschickt
  const subject = cleanWording(input.subject).replace(/\s+/g, " ");
  const body = cleanWording(input.body);
  if (!subject || !body) return { ok: false, text: "Fehler: Betreff und Text dürfen nicht leer sein." };
  const header = [`An: ${input.to.join(", ")}`, input.cc.length > 0 && `Kopie: ${input.cc.join(", ")}`, input.replyTo && `Antwort an: ${input.replyTo}`, `Betreff: ${subject}`]
    .filter(Boolean)
    .join("\n");
  const summary = [
    "🔐 **Bitte freigeben:** E-Mail an andere verschicken",
    `Das geht raus:\n${wordingBlock(`${header}\n\n${body}`)}`,
    footer(opts, "Verschickt wird"),
  ].join("\n\n");
  if (summary.length > CHAT_MESSAGE_MAX_CHARS) {
    return {
      ok: false,
      text: "Fehler: Die Mail ist zu lang, um sie vollständig zur Freigabe anzuzeigen. Kürze sie deutlich – oder biete an, sie nur an die Person selbst zu schicken, damit sie sie weiterleitet.",
    };
  }
  return {
    ok: true,
    args: { to: input.to, ...(input.cc.length > 0 ? { cc: input.cc } : {}), subject, body, ...(input.replyTo ? { reply_to: input.replyTo } : {}) },
    summary,
  };
}

/**
 * `reminder_create` nach fremden Inhalten: prüft Zeitpunkt bzw. Zeitplan und baut die Freigabe mit dem vollständigen
 * Text. Der Text ist später der Auftrag des Agenten, wenn die Erinnerung auslöst – deshalb wörtlich im Codeblock.
 */
export function prepareReminderHold(rawArgs: string, timeZone: string, opts: HoldOpts, now = new Date()): TaintHold {
  const raw = parseObject(rawArgs);
  if (!raw) return { ok: false, text: "Fehler: Die Argumente sind kein gültiges JSON-Objekt." };
  const unknown = unknownParams(raw, ["text", "at", "cron"], TAINT_HOLD_REMINDER);
  if (unknown) return { ok: false, text: unknown };
  let input;
  try {
    input = checkReminderInput(timeZone, { ...raw, text: typeof raw.text === "string" ? cleanWording(raw.text) : raw.text }, now);
  } catch (err) {
    if (err instanceof ReminderInputError) return { ok: false, text: `Fehler: ${err.message}` };
    throw err;
  }
  const when = input.cron
    ? `Wiederkehrend nach dem Zeitplan \`${input.cron.replaceAll("`", "'")}\`, zum ersten Mal am ${formatInZone(input.nextRunAt, timeZone)}`
    : `Einmalig am ${formatInZone(input.nextRunAt, timeZone)}`;
  const summary = [
    "🔐 **Bitte freigeben:** Erinnerung bzw. geplante Aufgabe anlegen",
    `${when}. Dann melde ich mich von selbst in diesem Chat, mit diesem Text als Auftrag:\n${wordingBlock(input.text)}`,
    footer(opts, "Angelegt wird"),
  ].join("\n\n");
  if (summary.length > CHAT_MESSAGE_MAX_CHARS) return { ok: false, text: "Fehler: Der Text ist zu lang, um ihn vollständig zur Freigabe anzuzeigen. Fass ihn kürzer." };
  return { ok: true, args: { text: input.text, ...(input.at ? { at: input.at } : {}), ...(input.cron ? { cron: input.cron } : {}) }, summary };
}
