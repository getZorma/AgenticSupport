import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPromptAssistMessages, cleanInstructions, generateInstructions, promptAssistInputSchema, resolveAssistModel } from "../src/prompt-assist.ts";
import type { ChatRequest, Llm } from "../src/llm.ts";
import type { Settings } from "../src/settings.ts";

const settings = (assistModel: string, chatModel = "chat-standard") => ({ llm: { chatModel }, assist: { model: assistModel } }) as Settings;

const fakeLlm = (reply: string, seen: ChatRequest[] = []): Llm => ({
  embed: async () => [],
  listModels: async () => [],
  chat: async (req) => {
    seen.push(req);
    return { choices: [{ index: 0, message: { role: "assistant", content: reply, refusal: null }, finish_reason: "stop", logprobs: null }] } as never;
  },
});

test("Modell: eigenes Assistenz-Modell, sonst Standard-Chat-Modell", () => {
  assert.equal(resolveAssistModel(settings("gross-70b")), "gross-70b");
  assert.equal(resolveAssistModel(settings("")), "chat-standard");
});

test("Nachrichten enthalten Profil, Fähigkeiten und Wunsch", () => {
  const input = promptAssistInputSchema.parse({
    mode: "create",
    request: "Hilft bei VPN-Problemen",
    agent: { name: "Mia", description: "IT-Support", addressForm: "sie", email: "it@firma.de", remindersEnabled: true },
  });
  const [system, user] = buildPromptAssistMessages(input, {
    spaces: [{ name: "IT-Doku", description: "Anleitungen" }],
    tools: [{ server: "Jira", name: "create_issue", description: "Legt ein Ticket an" }],
  });
  assert.equal(system!.role, "system");
  const text = String(user!.content);
  for (const part of ["Name: Mia", "Anrede: Sie", "IT-Doku: Anleitungen", "Jira: create_issue", "it@firma.de", "Erinnerungen", "Hilft bei VPN-Problemen"]) {
    assert.ok(text.includes(part), `fehlt: ${part}`);
  }
});

test("Fähigkeiten nennen den Internet-Zugriff nur, wenn er eingeschaltet ist", () => {
  const user = (agent: Record<string, unknown>) => String(buildPromptAssistMessages(promptAssistInputSchema.parse({ mode: "create", agent }), { spaces: [], tools: [] })[1]!.content);
  const both = user({ name: "Mia", webSearchEnabled: true, webFetchEnabled: true });
  assert.ok(both.includes("Kann im Internet suchen") && both.includes("Kann Webseiten abrufen"));
  const onlySearch = user({ name: "Mia", webSearchEnabled: true });
  assert.ok(onlySearch.includes("Kann im Internet suchen") && !onlySearch.includes("Kann Webseiten abrufen"));
  // Standard: aus
  assert.doesNotMatch(user({ name: "Mia" }), /Internet|Webseiten/);
  assert.deepEqual([promptAssistInputSchema.parse({ mode: "create" }).agent.webSearchEnabled, promptAssistInputSchema.parse({ mode: "create" }).agent.webFetchEnabled], [false, false]);
});

test("Überarbeiten schickt die bisherigen Anweisungen mit", () => {
  const input = promptAssistInputSchema.parse({ mode: "improve", current: "Sei nett.", request: "kürzer" });
  const text = String(buildPromptAssistMessages(input, { spaces: [], tools: [] })[1]!.content);
  assert.ok(text.includes("Sei nett.") && text.includes("kürzer") && text.includes("Überarbeite"));
});

test("Antwort wird von Codeblock, Einleitung und Denkblock befreit", () => {
  assert.equal(cleanInstructions("```\nDu hilfst bei IT.\n```"), "Du hilfst bei IT.");
  assert.equal(cleanInstructions("<think>hmm</think>\nHier sind die Anweisungen:\n\nDu hilfst bei IT."), "Du hilfst bei IT.");
  assert.equal(cleanInstructions("„Du hilfst bei IT.“"), "Du hilfst bei IT.");
  assert.equal(cleanInstructions("Du hilfst.\n\n- Punkt"), "Du hilfst.\n\n- Punkt");
});

test("generateInstructions nutzt das eingestellte Modell", async () => {
  const seen: ChatRequest[] = [];
  const out = await generateInstructions(fakeLlm("```text\nDu hilfst bei IT.\n```", seen), settings("gross-70b"), promptAssistInputSchema.parse({ mode: "create" }), { spaces: [], tools: [] });
  assert.deepEqual(out, { instructions: "Du hilfst bei IT.", model: "gross-70b" });
  assert.equal(seen[0]!.model, "gross-70b");
});

test("ohne Modell oder ohne Text gibt es einen Fehler", async () => {
  const input = promptAssistInputSchema.parse({ mode: "create" });
  await assert.rejects(generateInstructions(fakeLlm("x"), settings("", ""), input, { spaces: [], tools: [] }), /Prompt-Assistenten/);
  await assert.rejects(generateInstructions(fakeLlm("  "), settings("m"), input, { spaces: [], tools: [] }), /keinen Text/);
});
