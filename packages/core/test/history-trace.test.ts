import assert from "node:assert/strict";
import { test } from "node:test";
import { historyMessages, type HistoryMessage } from "../src/index.ts";

const trace = (n: number) => [
  { role: "assistant" as const, content: null, tool_calls: [{ id: `c${n}`, type: "function" as const, function: { name: "pve__stop", arguments: "{}" } }] },
  { role: "tool" as const, tool_call_id: `c${n}`, content: `token-${n}` },
];

test("historyMessages: Tool-Verlauf steht vor der zugehörigen Antwort, user bleibt unverändert", () => {
  const out = historyMessages([
    { role: "user", content: "Stopp VM" },
    { role: "assistant", content: "Sicher?", toolTrace: trace(1) },
  ]);
  assert.deepEqual(out.map((m) => m.role), ["user", "assistant", "tool", "assistant"]);
  assert.deepEqual(out[2], { role: "tool", tool_call_id: "c1", content: "token-1" });
  assert.equal(out[3]?.content, "Sicher?");
});

test("historyMessages: nur die letzten beiden Tool-Verläufe werden wiederholt", () => {
  const history: HistoryMessage[] = [1, 2, 3].map((n) => ({ role: "assistant", content: `a${n}`, toolTrace: trace(n) }));
  const tokens = historyMessages(history).filter((m) => m.role === "tool").map((m) => m.content);
  assert.deepEqual(tokens, ["token-2", "token-3"]);
});

test("historyMessages: ohne Verlauf unverändert", () => {
  assert.deepEqual(historyMessages([{ role: "user", content: "hi", toolTrace: null }, { role: "assistant", content: "hallo" }]), [
    { role: "user", content: "hi" },
    { role: "assistant", content: "hallo" },
  ]);
});
