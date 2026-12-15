import assert from "node:assert/strict";
import { test } from "node:test";
import { historyMessages, withToolCallIds, type HistoryMessage } from "../src/index.ts";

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

test("withToolCallIds: leere und doppelte IDs werden ersetzt, gültige bleiben", () => {
  const call = (id: string) => ({ id, type: "function" as const, function: { name: "x", arguments: "{}" } });
  const out = withToolCallIds([call("a"), call(""), call("a")]);
  assert.equal(out[0]?.id, "a");
  assert.match(out[1]!.id, /^call_\w+$/);
  assert.match(out[2]!.id, /^call_\w+$/);
  assert.notEqual(out[1]!.id, out[2]!.id);
});

test("historyMessages: gespeicherter Verlauf ohne Tool-Call-ID bekommt passende IDs", () => {
  const broken = [
    { role: "assistant" as const, content: null, tool_calls: [{ id: "", type: "function" as const, function: { name: "pve__stop", arguments: "{}" } }] },
    { role: "tool" as const, tool_call_id: "", content: "token" },
  ];
  const out = historyMessages([{ role: "assistant", content: "ok", toolTrace: broken }]);
  const id = (out[0] as { tool_calls: { id: string }[] }).tool_calls[0]!.id;
  assert.ok(id);
  assert.deepEqual(out[1], { role: "tool", tool_call_id: id, content: "token" });
});

test("historyMessages: Tool-Ergebnis ohne zuordenbaren Aufruf lässt den Verlauf weg", () => {
  const out = historyMessages([{ role: "assistant", content: "ok", toolTrace: [{ role: "tool", tool_call_id: "", content: "x" }] }]);
  assert.deepEqual(out, [{ role: "assistant", content: "ok" }]);
});
