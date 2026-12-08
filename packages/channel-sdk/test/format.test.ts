import { test } from "node:test";
import assert from "node:assert/strict";
import { deliverReply, splitMessage, typingDelayMs } from "../src/index.ts";

test("splitMessage respektiert das Limit und trennt an Zeilen", () => {
  const text = Array.from({ length: 50 }, (_, i) => `Zeile ${i} ` + "x".repeat(50)).join("\n");
  const parts = splitMessage(text, 500);
  assert.ok(parts.length > 1);
  for (const p of parts) assert.ok(p.length <= 500);
  assert.equal(parts.join("\n"), text);
});

test("deliverReply schickt Bubbles nacheinander mit Tipp-Pausen", async () => {
  const log: string[] = [];
  await deliverReply(
    { text: "", sources: [], messages: ["Hi Alice!", "Der Server heißt vpn.intern."] },
    { send: async (t) => log.push(`send:${t}`), typing: async () => log.push("typing") },
    { maxLength: 2000, humanTyping: true, sleep: async (ms) => void log.push(`sleep:${ms}`) },
  );
  assert.deepEqual(log, ["send:Hi Alice!", "typing", `sleep:${typingDelayMs("Der Server heißt vpn.intern.")}`, "send:Der Server heißt vpn.intern."]);
});

test("Tipp-Pause ist gedeckelt", () => {
  assert.equal(typingDelayMs("x".repeat(10_000)), 3500);
});
