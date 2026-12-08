import { test } from "node:test";
import assert from "node:assert/strict";
import { inlineCitations, looksLikeLinkCode, matchAgentByName, splitIntoBubbles } from "../src/humanize.ts";

const sources = new Map([
  [1, { title: "VPN-Zugang", uri: "https://wiki/vpn", space: "IT" }],
  [2, { title: "Handbuch.pdf", uri: null, space: "IT" }],
]);

test("Zitat-Marker werden zu beiläufigen Quellen im Satz", () => {
  const { text, used } = inlineCitations("Der Server ist vpn.intern [1]. Port 51820 [1]. Laut Handbuch [2] geht das auch per App.", sources);
  assert.equal(text, "Der Server ist vpn.intern ([VPN-Zugang](https://wiki/vpn)). Port 51820. Laut Handbuch (Handbuch.pdf) geht das auch per App.");
  assert.deepEqual(used.map((s) => s.title), ["VPN-Zugang", "Handbuch.pdf"]);
});

test("mehrere Quellen in einem Marker, unbekannte Marker bleiben stehen", () => {
  assert.equal(inlineCitations("Siehe [1, 2].", sources).text, "Siehe ([VPN-Zugang](https://wiki/vpn), Handbuch.pdf).");
  assert.equal(inlineCitations("Array a[7] bleibt", sources).text, "Array a[7] bleibt");
});

test("Antworten werden an Absätzen in Chat-Nachrichten geteilt", () => {
  assert.deepEqual(splitIntoBubbles("Hi Alice!\n\nDer Server heißt vpn.intern."), ["Hi Alice!", "Der Server heißt vpn.intern."]);
});

test("Listen bleiben beim einleitenden Satz, Code bleibt zusammen", () => {
  const text = "So geht's:\n\n1. App öffnen\n2. Verbinden\n\nDanach:\n\n```\na\n\nb\n```";
  assert.deepEqual(splitIntoBubbles(text), ["So geht's:\n1. App öffnen\n2. Verbinden", "Danach:\n```\na\n\nb\n```"]);
});

test("höchstens drei Nachrichten, Rest landet in der letzten", () => {
  assert.deepEqual(splitIntoBubbles("a\n\nb\n\nc\n\nd\n\ne"), ["a", "b", "c\n\nd\n\ne"]);
});

test("Agenten per Namen ansprechen", () => {
  const agents = [{ slug: "it-support", name: "IT-Support" }, { slug: "assistent", name: "Assistent" }];
  assert.deepEqual(matchAgentByName("IT-Support, wie geht VPN?", agents), { agent: agents[0], text: "wie geht VPN?" });
  assert.deepEqual(matchAgentByName("hey it-support: Drucker?", agents), { agent: agents[0], text: "Drucker?" });
  assert.deepEqual(matchAgentByName("@Assistent hallo", agents), { agent: agents[1], text: "hallo" });
  assert.equal(matchAgentByName("Assistent ist ein Wort im Satz", agents), undefined);
  assert.equal(matchAgentByName("Wie geht VPN?", agents), undefined);
});

test("Verknüpfungs-Code wird erkannt", () => {
  assert.ok(looksLikeLinkCode(" ab3d4ef9 "));
  assert.ok(!looksLikeLinkCode("Hallo du"));
  assert.ok(!looksLikeLinkCode("ABCDEFG0")); // 0 ist nicht im Alphabet
});
