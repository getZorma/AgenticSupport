import { test } from "node:test";
import assert from "node:assert/strict";
import { GrammyError } from "grammy";
import { parseConfirmationData } from "@zorma/channel-sdk";
import { sendConfirmation } from "../src/adapter.ts";

const c = { id: "123e4567-e89b-12d3-a456-426614174000", text: "🔐 **Bitte bestätigen:** stop <b>", approveLabel: "Bestätigen", denyLabel: "Abbrechen", expiresAt: "2030-01-01T00:00:00Z" };

type Sent = { chat: number | string; text: string; other: any };

test("sendConfirmation: zwei Buttons mit Callback-Daten, Text als HTML", async () => {
  const sent: Sent[] = [];
  await sendConfirmation({ sendMessage: async (chat: number | string, text: string, other: any) => void sent.push({ chat, text, other }) } as never, 42, c, { replyTo: 7 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.text, "🔐 <b>Bitte bestätigen:</b> stop &lt;b&gt;");
  assert.equal(sent[0]!.other.parse_mode, "HTML");
  assert.deepEqual(sent[0]!.other.reply_parameters, { message_id: 7 });
  const buttons = sent[0]!.other.reply_markup.inline_keyboard.flat() as { text: string; callback_data: string }[];
  assert.deepEqual(buttons.map((b) => parseConfirmationData(b.callback_data)), [{ id: c.id, decision: "approve" }, { id: c.id, decision: "deny" }]);
  assert.ok(buttons.every((b) => b.callback_data.length <= 64));
});

test("sendConfirmation: HTML abgelehnt → Klartext, Buttons bleiben", async () => {
  const sent: Sent[] = [];
  const api = {
    sendMessage: async (chat: number | string, text: string, other: any) => {
      if (other.parse_mode) throw new GrammyError("bad", { ok: false, error_code: 400, description: "can't parse entities" }, "sendMessage", {});
      sent.push({ chat, text, other });
    },
  };
  await sendConfirmation(api as never, 42, c);
  assert.equal(sent[0]!.text, c.text);
  assert.equal(sent[0]!.other.reply_markup.inline_keyboard.flat().length, 2);
});

test("sendConfirmation: ohne Link-Vorschau (die Zusammenfassung kann Adressen aus Tool-Argumenten enthalten)", async () => {
  const sent: Sent[] = [];
  await sendConfirmation({ sendMessage: async (chat: number | string, text: string, other: any) => void sent.push({ chat, text, other }) } as never, 42, c);
  assert.deepEqual(sent[0]!.other.link_preview_options, { is_disabled: true });
});

test("sendConfirmation: „Immer erlauben“ als eigene Zeile, nur wenn angeboten", async () => {
  const sent: Sent[] = [];
  await sendConfirmation({ sendMessage: async (chat: number | string, text: string, other: any) => void sent.push({ chat, text, other }) } as never, 42, { ...c, alwaysLabel: "Immer erlauben" });
  const rows = sent[0]!.other.reply_markup.inline_keyboard as { text: string; callback_data: string }[][];
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[1]!.map((b) => [b.text, parseConfirmationData(b.callback_data)]), [["♾️ Immer erlauben", { id: c.id, decision: "always" }]]);
  assert.ok(rows.flat().every((b) => b.callback_data.length <= 64));
});
