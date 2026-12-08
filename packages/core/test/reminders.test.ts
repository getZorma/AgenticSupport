import { test } from "node:test";
import assert from "node:assert/strict";
import { callReminderTool, localIso, nextCronRun, validateCron, zonedTimeToUtc, type ReminderContext } from "../src/reminders.ts";
import { reminderInstruction } from "../src/scheduled.ts";
import { buildSystemPrompt } from "../src/runtime.ts";
import type { Agent } from "../src/agents.ts";

test("Ortszeit → UTC inkl. Sommer- und Winterzeit", () => {
  assert.equal(zonedTimeToUtc("2026-12-09T08:00", "Europe/Berlin").toISOString(), "2026-12-09T07:00:00.000Z");
  assert.equal(zonedTimeToUtc("2026-07-01T08:00", "Europe/Berlin").toISOString(), "2026-07-01T06:00:00.000Z");
  assert.equal(zonedTimeToUtc("2026-07-01 08:00", "America/New_York").toISOString(), "2026-07-01T12:00:00.000Z");
  assert.equal(zonedTimeToUtc("2026-03-29T03:30", "Europe/Berlin").toISOString(), "2026-03-29T01:30:00.000Z");
  assert.throws(() => zonedTimeToUtc("morgen", "Europe/Berlin"));
  assert.throws(() => zonedTimeToUtc("2026-02-30T08:00", "Europe/Berlin"));
});

test("aktuelle Ortszeit für den Prompt", () => {
  assert.equal(localIso(new Date("2026-12-08T13:05:00Z"), "Europe/Berlin"), "2026-12-08T14:05");
});

test("Cron in Ortszeit", () => {
  const now = new Date("2026-12-08T13:00:00Z"); // Dienstag, 14:00 in Berlin
  assert.equal(nextCronRun("0 8 * * *", "Europe/Berlin", now).toISOString(), "2026-12-09T07:00:00.000Z");
  assert.equal(validateCron("15 9 * * 1-5", "Europe/Berlin", now).toISOString(), "2026-12-09T08:15:00.000Z");
  // Freitag 9:15 → nächster Werktag ist Montag
  assert.equal(nextCronRun("15 9 * * 1-5", "Europe/Berlin", new Date("2026-12-11T09:00:00Z")).toISOString(), "2026-12-14T08:15:00.000Z");
});

test("Cron-Prüfung: 5 Felder, nicht zu häufig", () => {
  assert.throws(() => validateCron("* * * * *", "Europe/Berlin"), /15 Minuten/);
  assert.throws(() => validateCron("*/5 * * * *", "Europe/Berlin"), /15 Minuten/);
  assert.throws(() => validateCron("0 8 * *", "Europe/Berlin"), /5 Felder/);
  assert.throws(() => validateCron("0 0 8 * * *", "Europe/Berlin"), /5 Felder/);
  assert.throws(() => validateCron("0 25 * * *", "Europe/Berlin"), /Ungültig/);
  assert.doesNotThrow(() => validateCron("*/15 * * * *", "Europe/Berlin"));
});

test("Tool-Fehler gehen ans Modell zurück, ohne Datenbank", async () => {
  const ctx: ReminderContext = { userId: "u", agentId: "a", conversationId: "c", timeZone: "Europe/Berlin" };
  const sql = undefined as never;
  const now = new Date("2026-12-08T13:00:00Z");
  assert.match(await callReminderTool(sql, ctx, "reminder_create", "{kaputt", now), /kein gültiges JSON/);
  assert.match(await callReminderTool(sql, ctx, "reminder_create", JSON.stringify({ at: "2026-12-09T08:00" }), now), /text/);
  assert.match(await callReminderTool(sql, ctx, "reminder_create", JSON.stringify({ text: "x" }), now), /Genau eins/);
  assert.match(await callReminderTool(sql, ctx, "reminder_create", JSON.stringify({ text: "x", at: "2026-12-09T08:00", cron: "0 8 * * *" }), now), /Genau eins/);
  assert.match(await callReminderTool(sql, ctx, "reminder_create", JSON.stringify({ text: "x", at: "2026-12-08T09:00" }), now), /Vergangenheit/);
  assert.match(await callReminderTool(sql, ctx, "reminder_delete", JSON.stringify({ id: "abc" }), now), /Ungültige ID/);
});

test("System-Prompt: Uhrzeit, Zeitzone und Erinnerungs-Hinweise", () => {
  const agent = { name: "Assistent", description: "", persona: "", instructions: "", addressForm: "du", retrievalMode: "off" } as Agent;
  const now = new Date("2026-12-08T13:05:00Z");
  const withReminders = buildSystemPrompt(agent, "Anna Muster", now, { reminders: true, timeZone: "Europe/Berlin" });
  assert.match(withReminders, /14:05 Uhr \(Zeitzone Europe\/Berlin, Ortszeit 2026-12-08T14:05\)/);
  assert.match(withReminders, /reminder_create/);
  assert.doesNotMatch(buildSystemPrompt(agent, "Anna Muster", now, { timeZone: "Europe/Berlin" }), /reminder_create/);
});

test("Auftrag beim Auslösen", () => {
  const text = reminderInstruction({ text: "Standup um 9:15", cron: "0 9 * * 1-5", displayName: "Anna Muster" }, "Mittwoch, 9. Dezember 2026 um 09:00");
  assert.match(text, /wiederkehrende Erinnerung, die Anna bei dir angelegt hat/);
  assert.match(text, /Inhalt: Standup um 9:15/);
  assert.match(text, /Keine Rückfragen/);
});
