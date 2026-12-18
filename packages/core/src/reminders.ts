/**
 * Erinnerungen und zeitgesteuerte Aufgaben.
 *
 * Im Chat legt der Agent sie über eingebaute Tools an („erinnere mich werktags um 8 an den Standup“).
 * Der Worker prüft jede Minute, was fällig ist, lässt den Agenten eine Nachricht formulieren
 * (bzw. die Aufgabe erledigen) und reicht sie zum Versand an das Gateway weiter.
 */
import { CronExpressionParser } from "cron-parser";
import type { Sql } from "./db.ts";
import type { ChatTool } from "./llm.ts";

/** Kleinster Abstand zwischen zwei Ausführungen einer wiederkehrenden Erinnerung. */
export const MIN_REPEAT_MINUTES = 15;
/** Aktive Erinnerungen pro Person. */
export const MAX_ACTIVE_REMINDERS = 25;
/** Wiederkehrende Termine, die länger als das verpasst wurden (z. B. Server war aus), werden übersprungen. */
export const MAX_CRON_LATENESS_MS = 60 * 60_000;

export class ReminderInputError extends Error {}

// ---- Zeitzonen -----------------------------------------------------------------------------

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Abstand der Zeitzone zu UTC in Millisekunden zum Zeitpunkt `date`. */
function tzOffsetMs(date: Date, timeZone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(date)
      .map((p) => [p.type, Number(p.value)]),
  ) as Record<string, number>;
  const asUtc = Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** „2026-12-09T08:00“ in der Zeitzone `timeZone` → UTC-Zeitpunkt. */
export function zonedTimeToUtc(local: string, timeZone: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(local.trim());
  if (!m) throw new ReminderInputError(`Ungültiger Zeitpunkt „${local}“ – erwartet wird JJJJ-MM-TTTHH:MM, z. B. 2026-12-09T08:00`);
  const [y, mo, d, h, mi, s] = m.slice(1).map((v) => Number(v ?? 0)) as [number, number, number, number, number, number];
  const naive = Date.UTC(y, mo - 1, d, h, mi, s);
  const check = new Date(naive);
  if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d || h > 23 || mi > 59) {
    throw new ReminderInputError(`Ungültiger Zeitpunkt „${local}“`);
  }
  // Zweimal korrigieren, damit Sommer-/Winterzeitwechsel stimmen
  let utc = naive - tzOffsetMs(new Date(naive), timeZone);
  utc = naive - tzOffsetMs(new Date(utc), timeZone);
  return new Date(utc);
}

export function formatInZone(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("de-DE", { timeZone, dateStyle: "full", timeStyle: "short" }).format(date);
}

/** „2026-12-08T14:05“ – so sieht das Modell die aktuelle Ortszeit. */
export function localIso(date: Date, timeZone: string): string {
  return new Date(date.getTime() + tzOffsetMs(date, timeZone)).toISOString().slice(0, 16);
}

// ---- Cron ----------------------------------------------------------------------------------

/** Nächster Termin nach `after`. Wirft bei ungültigem Ausdruck. */
export function nextCronRun(cron: string, timeZone: string, after: Date): Date {
  return CronExpressionParser.parse(cron, { tz: timeZone, currentDate: after }).next().toDate();
}

/** Prüft einen Cron-Ausdruck (genau 5 Felder, nicht zu häufig) und liefert den nächsten Termin. */
export function validateCron(cron: string, timeZone: string, now = new Date()): Date {
  const expr = cron.trim().replace(/\s+/g, " ");
  if (expr.split(" ").length !== 5) {
    throw new ReminderInputError("Der Cron-Ausdruck braucht genau 5 Felder: Minute Stunde Tag Monat Wochentag, z. B. „0 8 * * 1-5“");
  }
  let parsed;
  try {
    parsed = CronExpressionParser.parse(expr, { tz: timeZone, currentDate: now, strict: false });
  } catch (err) {
    throw new ReminderInputError(`Ungültiger Cron-Ausdruck „${cron}“: ${err instanceof Error ? err.message : String(err)}`);
  }
  const runs = parsed.take(6).map((d) => d.getTime());
  if (runs.length === 0) throw new ReminderInputError(`„${cron}“ trifft nie zu`);
  for (let i = 1; i < runs.length; i++) {
    if (runs[i]! - runs[i - 1]! < MIN_REPEAT_MINUTES * 60_000) {
      throw new ReminderInputError(`Höchstens alle ${MIN_REPEAT_MINUTES} Minuten – „${cron}“ wäre zu häufig`);
    }
  }
  return new Date(runs[0]!);
}

// ---- Tools für den Agenten -----------------------------------------------------------------

export const REMINDER_TOOLS = [
  {
    type: "function",
    function: {
      name: "reminder_create",
      description:
        "Legt eine Erinnerung oder geplante Aufgabe an. Zum Zeitpunkt schreibst du der Person von dir aus in diesem Chat. " +
        "Genau eins von `at` (einmalig) oder `cron` (wiederkehrend) angeben. Zeiten sind Ortszeit.",
      parameters: {
        type: "object",
        properties: {
          text: {
            type: "string",
            description:
              "Woran erinnert werden soll, aus Sicht der Person formuliert (z. B. „Standup um 9:15“) – oder eine Aufgabe für dich (z. B. „Neue Wiki-Artikel der Woche zusammenfassen“).",
          },
          at: { type: "string", description: "Einmaliger Zeitpunkt in Ortszeit, Format JJJJ-MM-TTTHH:MM, z. B. 2026-12-09T08:00" },
          cron: {
            type: "string",
            description: "Wiederkehrend, Cron mit 5 Feldern (Minute Stunde Tag Monat Wochentag, 0 = Sonntag). Beispiele: „0 8 * * *“ täglich 8 Uhr, „15 9 * * 1-5“ werktags 9:15, „0 10 1 * *“ am Monatsersten 10 Uhr.",
          },
        },
        required: ["text"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "reminder_list",
      description: "Listet die aktiven Erinnerungen der Person auf (mit ID, Zeitplan und nächstem Termin).",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "reminder_delete",
      description: "Löscht eine Erinnerung der Person. Die ID vorher mit reminder_list ermitteln.",
      parameters: { type: "object", properties: { id: { type: "string", description: "ID der Erinnerung" } }, required: ["id"] },
    },
  },
] as const satisfies ChatTool[];

export const REMINDER_TOOL_NAMES: string[] = REMINDER_TOOLS.map((t) => t.function.name);

/** In welchem Chat und für wen der Agent gerade Erinnerungen verwalten darf. */
export type ReminderContext = {
  userId: string;
  agentId: string;
  /** Interne ID der Unterhaltung (Tabelle conversations). */
  conversationId: string;
  timeZone: string;
};

type ReminderRow = { id: string; text: string; cron: string | null; nextRunAt: Date | null; agentName: string; channel: string };

function describe(r: ReminderRow, timeZone: string): string {
  const when = r.cron ? `wiederkehrend (${r.cron})` : "einmalig";
  const next = r.nextRunAt ? formatInZone(r.nextRunAt, timeZone) : "–";
  return `- ID ${r.id}: „${r.text}“ · ${when} · nächster Termin: ${next} · ${r.agentName} über ${r.channel}`;
}

/** Führt einen Erinnerungs-Tool-Aufruf aus. Liefert den Text für das Modell. */
export async function callReminderTool(sql: Sql, ctx: ReminderContext, name: string, rawArgs: string, now = new Date()): Promise<string> {
  let args: { text?: unknown; at?: unknown; cron?: unknown; id?: unknown } = {};
  try {
    args = JSON.parse(rawArgs || "{}") as typeof args;
  } catch {
    return "Fehler: Die Argumente sind kein gültiges JSON.";
  }
  try {
    switch (name) {
      case "reminder_create":
        return await createReminder(sql, ctx, args, now);
      case "reminder_list": {
        const rows = await sql<ReminderRow[]>`
          select r.id, r.text, r.cron, r.next_run_at, a.name as agent_name, c.channel
          from reminders r join agents a on a.id = r.agent_id join conversations c on c.id = r.conversation_id
          where r.user_id = ${ctx.userId} and r.active and r.next_run_at is not null
          order by r.next_run_at`;
        if (rows.length === 0) return "Keine aktiven Erinnerungen.";
        return rows.map((r) => describe(r, ctx.timeZone)).join("\n");
      }
      case "reminder_delete": {
        const id = typeof args.id === "string" ? args.id.trim() : "";
        if (!/^[0-9a-f-]{36}$/i.test(id)) return "Fehler: Ungültige ID. Ermittle sie mit reminder_list.";
        const [row] = await sql<{ text: string }[]>`delete from reminders where id = ${id} and user_id = ${ctx.userId} returning text`;
        return row ? `Gelöscht: „${row.text}“` : "Fehler: Keine Erinnerung mit dieser ID gefunden.";
      }
      default:
        return `Unbekanntes Tool: ${name}`;
    }
  } catch (err) {
    if (err instanceof ReminderInputError) return `Fehler: ${err.message}`;
    throw err;
  }
}

/** Geprüfte Angaben einer neuen Erinnerung (`reminder_create`). */
export type ReminderInput = { text: string; at?: string; cron?: string; nextRunAt: Date };

/**
 * Prüft die Argumente von `reminder_create`, ohne etwas anzulegen – auch für die Freigabe nach fremden Inhalten
 * (taint-holds.ts). Wirft `ReminderInputError` mit einer Meldung fürs Modell.
 */
export function checkReminderInput(timeZone: string, args: { text?: unknown; at?: unknown; cron?: unknown }, now = new Date()): ReminderInput {
  const text = typeof args.text === "string" ? args.text.trim() : "";
  const at = typeof args.at === "string" && args.at.trim() ? args.at.trim() : undefined;
  const cron = typeof args.cron === "string" && args.cron.trim() ? args.cron.trim().replace(/\s+/g, " ") : undefined;
  if (!text) throw new ReminderInputError("`text` fehlt – woran soll erinnert werden?");
  if (text.length > 2000) throw new ReminderInputError("`text` ist zu lang (höchstens 2000 Zeichen).");
  if (!at === !cron) throw new ReminderInputError("Genau eins von `at` (einmalig) oder `cron` (wiederkehrend) angeben.");

  let nextRunAt: Date;
  if (at) {
    nextRunAt = zonedTimeToUtc(at, timeZone);
    if (nextRunAt.getTime() <= now.getTime()) {
      throw new ReminderInputError(`${formatInZone(nextRunAt, timeZone)} liegt in der Vergangenheit. Jetzt ist ${formatInZone(now, timeZone)}.`);
    }
    if (nextRunAt.getTime() - now.getTime() > 5 * 365 * 24 * 3600_000) throw new ReminderInputError("Höchstens 5 Jahre im Voraus.");
  } else {
    nextRunAt = validateCron(cron!, timeZone, now);
  }
  return { text, ...(at ? { at } : {}), ...(cron ? { cron } : {}), nextRunAt };
}

async function createReminder(sql: Sql, ctx: ReminderContext, args: { text?: unknown; at?: unknown; cron?: unknown }, now: Date): Promise<string> {
  const { text, cron, nextRunAt } = checkReminderInput(ctx.timeZone, args, now);

  const [count] = await sql<{ n: number }[]>`select count(*)::int as n from reminders where user_id = ${ctx.userId} and active and next_run_at is not null`;
  if ((count?.n ?? 0) >= MAX_ACTIVE_REMINDERS) {
    throw new ReminderInputError(`Es sind schon ${MAX_ACTIVE_REMINDERS} Erinnerungen aktiv. Bitte zuerst eine löschen.`);
  }

  const [row] = await sql<{ id: string }[]>`
    insert into reminders (user_id, agent_id, conversation_id, text, cron, timezone, next_run_at)
    values (${ctx.userId}, ${ctx.agentId}, ${ctx.conversationId}, ${text}, ${cron ?? null}, ${ctx.timeZone}, ${nextRunAt})
    returning id`;
  return `Angelegt (ID ${row!.id}). ${cron ? `Wiederkehrend (${cron}), erstes Mal` : "Einmalig"}: ${formatInZone(nextRunAt, ctx.timeZone)}.`;
}

/** Hinweise im System-Prompt, wenn der Agent Erinnerungen anlegen darf. */
export function reminderPrompt(): string {
  return [
    "Erinnerungen und geplante Aufgaben:",
    "- Mit reminder_create kannst du dich zu einem Zeitpunkt oder regelmäßig von selbst in diesem Chat melden – für Erinnerungen („erinnere mich morgen um 9 an …“) oder wiederkehrende Aufgaben („schick mir jeden Montag eine Zusammenfassung von …“).",
    "- Rechne Zeitangaben selbst in Ortszeit um („morgen früh“ = 08:00, „nach Feierabend“ = 17:00). Fehlt nur die Uhrzeit bei etwas Wichtigem, frag kurz nach.",
    "- Bestätige danach in einem Satz mit Tag und Uhrzeit in Worten, z. B. „Okay, ich erinnere dich werktags um 8:00.“ Keine IDs oder Cron-Ausdrücke in der Antwort.",
    "- Zum Ändern alte Erinnerung löschen und neu anlegen. Mit reminder_list siehst du alle aktiven.",
  ].join("\n");
}

// ---- Fällige Erinnerungen (Worker) ---------------------------------------------------------

export type DueReminder = { id: string; scheduledFor: Date; late: boolean };

/**
 * Holt fällige Erinnerungen und plant sie sofort weiter (wiederkehrend: nächster Termin, einmalig: erledigt).
 * Läuft in einer Transaktion mit SKIP LOCKED – mehrere Worker kommen sich nicht in die Quere.
 */
export async function claimDueReminders(sql: Sql, now = new Date(), limit = 100): Promise<DueReminder[]> {
  return sql.begin(async (tx) => {
    const rows = await tx<{ id: string; cron: string | null; timezone: string; nextRunAt: Date }[]>`
      select id, cron, timezone, next_run_at from reminders
      where active and next_run_at is not null and next_run_at <= ${now}
      order by next_run_at
      limit ${limit}
      for update skip locked`;
    const due: DueReminder[] = [];
    for (const r of rows) {
      let next: Date | null = null;
      let error: string | null = null;
      if (r.cron) {
        try {
          next = nextCronRun(r.cron, r.timezone, now);
        } catch (err) {
          error = `Zeitplan ungültig: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      // Wiederkehrende Termine, die lange verpasst wurden, nicht nachholen – nur weiterplanen
      const late = r.cron !== null && now.getTime() - r.nextRunAt.getTime() > MAX_CRON_LATENESS_MS;
      await tx`
        update reminders set next_run_at = ${next}, active = ${error === null}, last_error = coalesce(${error}, last_error)
        where id = ${r.id}`;
      if (error === null) due.push({ id: r.id, scheduledFor: r.nextRunAt, late });
    }
    return due;
  });
}
