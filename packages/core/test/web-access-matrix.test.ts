/**
 * Tool-Freigabe-Matrix (docs/internet-zugriff.md §2): Agent-Schalter (webSearchEnabled × webFetchEnabled) ×
 * globale Einstellung (Anbieter leer/Brave/Tavily/SearXNG, jeweils mit und ohne Zugangsdaten bzw. Adresse) ×
 * fetchEnabled an/aus → welche Tools das Modell in runAgent bekommt, welcher Prompt-Abschnitt erscheint und was
 * passiert, wenn das Modell ein nicht freigegebenes Web-Tool trotzdem aufruft. Alle 64 Kombinationen.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  McpToolbox,
  runAgent,
  webAccessFor,
  webPrompt,
  webSettingsSchema,
  webToolsFor,
  type Agent,
  type ChatCompletion,
  type ChatRequest,
  type Llm,
  type WebDeps,
  type WebSettings,
} from "../src/index.ts";

const agentBase: Agent = {
  id: "a1", slug: "m", name: "Matrix", description: "", visibility: "global", ownerUserId: null, ownerGroupId: null, model: "m",
  instructions: "", retrievalMode: "off", topK: 6, temperature: null, enabled: true, addressForm: "du", persona: "", remindersEnabled: false,
  email: null, emailSenderName: null, computerId: null, webSearchEnabled: false, webFetchEnabled: false, requestsOutbound: false, requestsInbound: "off",
};

const PROVIDERS: { label: string; web: Partial<WebSettings>; configured: boolean }[] = [
  { label: "kein Anbieter", web: { provider: "" }, configured: false },
  { label: "kein Anbieter, aber Schlüssel/Adresse", web: { provider: "", apiKey: "k", baseUrl: "http://searxng:8080" }, configured: false },
  { label: "Brave mit Schlüssel", web: { provider: "brave", apiKey: "k" }, configured: true },
  { label: "Brave ohne Schlüssel", web: { provider: "brave", apiKey: "" }, configured: false },
  { label: "Tavily mit Schlüssel", web: { provider: "tavily", apiKey: "k" }, configured: true },
  { label: "Tavily ohne Schlüssel (nur Adresse)", web: { provider: "tavily", apiKey: "", baseUrl: "http://searxng:8080" }, configured: false },
  { label: "SearXNG mit Adresse", web: { provider: "searxng", baseUrl: "http://searxng:8080" }, configured: true },
  { label: "SearXNG ohne Adresse (nur Schlüssel)", web: { provider: "searxng", baseUrl: "", apiKey: "k" }, configured: false },
];
const BOOL = [false, true];

type Case = { label: string; agentSearch: boolean; agentFetch: boolean; web: WebSettings; expect: { search: boolean; fetch: boolean } };
const cases: Case[] = [];
for (const p of PROVIDERS) {
  for (const fetchEnabled of BOOL) {
    for (const agentSearch of BOOL) {
      for (const agentFetch of BOOL) {
        cases.push({
          label: `${p.label}, fetchEnabled=${fetchEnabled}, Agent suche=${agentSearch} abruf=${agentFetch}`,
          agentSearch, agentFetch,
          web: webSettingsSchema.parse({ ...p.web, fetchEnabled }),
          expect: { search: agentSearch && p.configured, fetch: agentFetch && fetchEnabled },
        });
      }
    }
  }
}

/** Ein Lauf: Das Modell ruft im ersten Zug beide Web-Tools auf (auch wenn es sie nicht bekommen hat), dann antwortet es. */
async function runCase(c: Case) {
  const requests: { tools: string[] | undefined; system: string; toolResults: string[] }[] = [];
  let n = 0;
  const llm: Llm = {
    embed: async () => [],
    listModels: async () => [],
    async chat(req: ChatRequest) {
      const msgs = req.messages as { role: string; content?: unknown }[];
      requests.push({
        tools: req.tools?.map((t) => (t as { function: { name: string } }).function.name),
        system: String(msgs[0]!.content),
        toolResults: msgs.filter((m) => m.role === "tool").map((m) => String(m.content)),
      });
      const first = n++ === 0;
      const message = {
        role: "assistant",
        content: first ? null : "Fertig.",
        refusal: null,
        ...(first
          ? {
              tool_calls: [
                { id: "c1", type: "function", function: { name: "web_search", arguments: JSON.stringify({ query: "q" }) } },
                { id: "c2", type: "function", function: { name: "web_fetch", arguments: JSON.stringify({ url: "https://example.org/" }) } },
              ],
            }
          : {}),
      };
      return { id: "x", object: "chat.completion", created: 0, model: req.model, choices: [{ index: 0, message, finish_reason: "stop", logprobs: null }] } as ChatCompletion;
    },
  };
  const called = { search: 0, fetch: 0 };
  const web: WebDeps = {
    search: async () => (called.search++, [{ title: "T", url: "https://example.org/", snippet: "s" }]),
    fetch: async (url) => (called.fetch++, { url, status: 200, contentType: "text/plain", charset: "utf-8", body: Buffer.from("Inhalt"), truncated: false }),
  };
  const settings = { get: () => ({ llm: { chatModel: "m" }, chat: { timezone: "Europe/Berlin", historyMessages: 20 }, web: c.web }) } as never;
  const deps = { sql: {} as never, llm, settings, web, loadToolbox: async (_a: Agent, reserved: string[]) => new McpToolbox([], { reserved }) };
  const out = await runAgent(deps, { agent: { ...agentBase, webSearchEnabled: c.agentSearch, webFetchEnabled: c.agentFetch }, userName: "Anna", text: "Hallo", history: [], spaceIds: [] });
  return { requests, called, out };
}

test("Matrix: webAccessFor = Agent-Schalter UND globale Einstellung (alle Kombinationen)", () => {
  assert.equal(cases.length, 64);
  for (const c of cases) {
    assert.deepEqual(webAccessFor({ webSearchEnabled: c.agentSearch, webFetchEnabled: c.agentFetch }, c.web), c.expect, c.label);
  }
});

test("Matrix: runAgent gibt dem Modell genau die freigegebenen Tools und den passenden Prompt; Gesperrtes wird nie ausgeführt", async () => {
  for (const c of cases) {
    const { requests, called, out } = await runCase(c);
    const expectedTools = [...(c.expect.search ? ["web_search"] : []), ...(c.expect.fetch ? ["web_fetch"] : [])];
    // Ohne jedes Tool schickt die Runtime keine Tool-Liste
    assert.deepEqual(requests[0]!.tools ?? [], expectedTools, `Tools – ${c.label}`);
    if (expectedTools.length === 0) assert.equal(requests[0]!.tools, undefined, `keine leere Tool-Liste – ${c.label}`);

    const sys = requests[0]!.system;
    assert.equal(/^Internet:$/m.test(sys), c.expect.search || c.expect.fetch, `Prompt-Abschnitt – ${c.label}`);
    assert.equal(/web_search/.test(sys), c.expect.search, `web_search im Prompt – ${c.label}`);
    assert.equal(/web_fetch/.test(sys), c.expect.fetch, `web_fetch im Prompt – ${c.label}`);
    assert.equal(sys, requests[0]!.system); // stabil

    // Das Modell ruft beide Tools trotzdem auf: nur Freigegebenes läuft
    assert.deepEqual(called, { search: c.expect.search ? 1 : 0, fetch: c.expect.fetch ? 1 : 0 }, `ausgeführt – ${c.label}`);
    const webLog = out.tools.filter((t) => t.server === "web");
    if (c.expect.search || c.expect.fetch) {
      // Mit Web-Zugang protokolliert WebTools beide Aufrufe; der gesperrte mit ok=false und klarer Meldung
      assert.deepEqual(webLog.map((t) => [t.name, t.ok]), [["web_search", c.expect.search], ["web_fetch", c.expect.fetch]], `Protokoll – ${c.label}`);
      const [searchRes, fetchRes] = requests[1]!.toolResults;
      if (!c.expect.search) assert.equal(searchRes, "Fehler: Die Websuche ist für diesen Agenten nicht freigeschaltet.", c.label);
      if (!c.expect.fetch) assert.equal(fetchRes, "Fehler: Der Abruf von Webseiten ist für diesen Agenten nicht freigeschaltet.", c.label);
    } else {
      assert.deepEqual(webLog, [], `kein Web-Protokoll ohne Zugang – ${c.label}`);
      for (const r of requests[1]?.toolResults ?? []) assert.doesNotMatch(r, /<<<Webinhalt/, c.label);
    }
    assert.equal(out.text, "Fertig.", c.label);
  }
});

test("Matrix: Tool-Beschreibung und Prompt passen sich an (nur Suche ↔ Suche + Abruf ↔ nur Abruf)", () => {
  const desc = (access: { search: boolean; fetch: boolean }) =>
    Object.fromEntries(webToolsFor(access).map((t) => [(t as { function: { name: string } }).function.name, (t as { function: { description: string } }).function.description]));
  assert.deepEqual(webToolsFor({ search: false, fetch: false }), []);
  assert.match(desc({ search: true, fetch: true }).web_search!, /mit web_fetch ab/);
  assert.match(desc({ search: true, fetch: false }).web_search!, /Seiten selbst lassen sich nicht öffnen/);
  assert.equal(desc({ search: true, fetch: false }).web_fetch, undefined);
  assert.equal(desc({ search: false, fetch: true }).web_search, undefined);

  assert.equal(webPrompt({ search: false, fetch: false }), "");
  assert.match(webPrompt({ search: false, fetch: true }), /Eine Websuche hast du nicht/);
  assert.match(webPrompt({ search: true, fetch: false }), /die Seiten selbst kannst du nicht öffnen/);
  assert.match(webPrompt({ search: true, fetch: true }), /web_search\) und Webseiten abrufen \(web_fetch\)/);
});
