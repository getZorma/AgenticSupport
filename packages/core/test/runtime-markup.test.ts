import { test } from "node:test";
import assert from "node:assert/strict";
import {
  leakedToolCallMarkup,
  mailSettingsSchema,
  McpToolbox,
  runAgent,
  stripToolCallMarkup,
  type Agent,
  type ChatCompletion,
  type ChatRequest,
  type Llm,
} from "../src/index.ts";

const LEAK =
  '<｜DSML｜tool_calls>\n<｜DSML｜invoke name="pve01__pve_guest_stop">\n<｜DSML｜parameter name="vmid" string="false">1128</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜tool_calls>';

test("leakedToolCallMarkup erkennt DSML, normale Texte nicht", () => {
  assert.equal(leakedToolCallMarkup(LEAK), true);
  assert.equal(leakedToolCallMarkup("<tool_calls><invoke name=\"x\">"), true);
  assert.equal(leakedToolCallMarkup("Ich stoppe die VM jetzt."), false);
  assert.equal(leakedToolCallMarkup("Nutze <b>fett</b> und a < b."), false);
});

test("stripToolCallMarkup schneidet Markup ab", () => {
  assert.equal(stripToolCallMarkup(LEAK), "");
  assert.equal(stripToolCallMarkup(`Okay, mach ich.\n\n${LEAK}`), "Okay, mach ich.");
  assert.equal(stripToolCallMarkup("Alles normal"), "Alles normal");
});

const agent: Agent = {
  id: "a1", slug: "it", name: "IT", description: "", visibility: "global", ownerUserId: null, ownerGroupId: null, model: "m",
  instructions: "", retrievalMode: "off", topK: 6, temperature: null, enabled: true, addressForm: "du", persona: "", remindersEnabled: false,
  email: null, emailSenderName: null, computerId: null, webSearchEnabled: false, webFetchEnabled: false, requestsOutbound: false, requestsInbound: "off",
};
const settings = { get: () => ({ llm: { chatModel: "m" }, mail: mailSettingsSchema.parse({}) }) } as never;
const input = { agent, userName: "Anna", text: "Ja", history: [], spaceIds: [] as string[] };

function llmWith(replies: (string | null)[], requests: ChatRequest[]): Llm {
  let i = 0;
  return {
    embed: async () => [],
    listModels: async () => [],
    async chat(req) {
      requests.push(structuredClone(req));
      const content = replies[Math.min(i++, replies.length - 1)] ?? null;
      return { id: "x", object: "chat.completion", created: 0, model: req.model, choices: [{ index: 0, message: { role: "assistant", content, refusal: null }, finish_reason: "stop", logprobs: null }] } as ChatCompletion;
    },
  };
}
const run = (llm: Llm) => runAgent({ sql: undefined as never, llm, settings, loadToolbox: async () => McpToolbox.empty() }, input);

test("runAgent: durchgerutschtes Tool-Markup wird einmal neu angestoßen", async () => {
  const requests: ChatRequest[] = [];
  const out = await run(llmWith([LEAK, "Erledigt."], requests));
  assert.equal(out.text, "Erledigt.");
  assert.equal(requests.length, 2);
  assert.match(String(requests[1]!.messages.at(-1)!.content), /nicht angekommen/);
});

test("runAgent: Markup wird nie an den Nutzer ausgeliefert", async () => {
  const requests: ChatRequest[] = [];
  const out = await run(llmWith([LEAK], requests));
  assert.equal(requests.length, 2);
  assert.doesNotMatch(out.text, /DSML|tool_calls|invoke/);
  assert.match(out.text, /nicht ausgeführt werden/);
});
