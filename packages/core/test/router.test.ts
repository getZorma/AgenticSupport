import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCommand } from "../src/router.ts";
import { intersect } from "../src/access.ts";

test("erkennt Befehle inkl. Telegram-Botsuffix", () => {
  assert.deepEqual(parseCommand("/link abcd1234"), { kind: "link", code: "abcd1234" });
  assert.deepEqual(parseCommand("/link@ZormaBot ABCD"), { kind: "link", code: "ABCD" });
  assert.deepEqual(parseCommand("/agents"), { kind: "agents" });
  assert.deepEqual(parseCommand("/start"), { kind: "help" });
  assert.deepEqual(parseCommand("/use IT-Support"), { kind: "agent", query: "IT-Support" });
  assert.deepEqual(parseCommand("/agent vertrieb"), { kind: "agent", query: "vertrieb" });
  assert.deepEqual(parseCommand("/agent@ZormaBot persönlich"), { kind: "agent", query: "persönlich" });
  assert.deepEqual(parseCommand("/agent"), { kind: "agent", query: "" });
  assert.deepEqual(parseCommand("/ask it-support Wie geht VPN?"), { kind: "ask", slug: "it-support", text: "Wie geht VPN?" });
});

test("@agent wählt Agenten, sonst normale Nachricht", () => {
  assert.deepEqual(parseCommand("@hr Wie viele Urlaubstage?"), { kind: "message", slug: "hr", text: "Wie viele Urlaubstage?" });
  assert.deepEqual(parseCommand("Hallo"), { kind: "message", text: "Hallo" });
  assert.deepEqual(parseCommand("/unbekannt x"), { kind: "message", text: "/unbekannt x" });
});

test("Rechte-Schnittmenge", () => {
  assert.deepEqual(intersect(["a", "b", "c"], ["b", "c", "d"]), ["b", "c"]);
  assert.deepEqual(intersect(["a", "b"], ["a", "b"], ["b"]), ["b"]);
  assert.deepEqual(intersect(["a"], []), []);
  assert.deepEqual(intersect(), []);
});
