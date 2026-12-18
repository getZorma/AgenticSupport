import { test } from "node:test";
import assert from "node:assert/strict";
import { parseConfirmationData } from "@zorma/channel-sdk";
import { confirmationParts, sendConfirmation } from "../src/adapter.ts";

const id = "123e4567-e89b-12d3-a456-426614174000";
type Sent = { content: string; components?: { components: { custom_id: string; label: string }[] }[] };
const channel = () => {
  const sent: Sent[] = [];
  return { sent, send: async (m: Sent) => void sent.push(JSON.parse(JSON.stringify(m)) as Sent) };
};

test("sendConfirmation: eine Nachricht mit beiden Buttons, der Text unverändert", async () => {
  const c = channel();
  const text = "🔐 **Bitte freigeben:** Antwort an Anna Muster\n\nDas geht zurück:\n```\nDonnerstag 14 Uhr passt.\n```";
  await sendConfirmation(c as never, { id, text, approveLabel: "Freigeben", denyLabel: "Abbrechen", expiresAt: "2030-01-01T00:00:00Z" });
  assert.equal(c.sent.length, 1);
  assert.equal(c.sent[0]!.content, text);
  const buttons = c.sent[0]!.components![0]!.components;
  assert.deepEqual(buttons.map((b) => [b.label, parseConfirmationData(b.custom_id)?.decision]), [["Freigeben", "approve"], ["Abbrechen", "deny"]]);
});

test("sendConfirmation: Überlänge wird nie abgeschnitten – der ganze Text steht vor den Buttons", async () => {
  // Früher: `text.slice(0, 1900)` bei bleibenden Buttons. Wer freigibt, sähe das Ende (z. B. ein Geheimnis ab Zeichen 1901) nicht.
  const text = `${"Zeile mit Inhalt. ".repeat(140)}\nGEHEIM am Ende`;
  assert.ok(text.length > 2000);
  const c = channel();
  await sendConfirmation(c as never, { id, text, approveLabel: "Bestätigen", denyLabel: "Abbrechen", expiresAt: "2030-01-01T00:00:00Z" });
  assert.ok(c.sent.length > 1);
  assert.ok(c.sent.every((m) => m.content.length <= 2000), "jede Nachricht passt in Discords Limit");
  assert.ok(c.sent.at(-1)!.content.endsWith("GEHEIM am Ende"));
  assert.equal(c.sent.map((m) => m.content).join(" ").replace(/\s+/g, " "), text.replace(/\s+/g, " "), "nichts fehlt");
  // Die Buttons hängen nur an der letzten Nachricht – darüber steht alles, was freigegeben wird
  assert.deepEqual(c.sent.map((m) => !!m.components?.length), [...c.sent.slice(1).map(() => false), true]);
  assert.deepEqual(confirmationParts("kurz"), ["kurz"]);
});
