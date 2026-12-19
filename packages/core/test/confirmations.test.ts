import { test } from "node:test";
import assert from "node:assert/strict";
import { confirmationData, confirmationText, deliverReply, parseConfirmationData } from "@zorma/channel-sdk";
import {
  argumentProblem,
  buildSystemPrompt,
  confirmationSummary,
  confirmationTokenKeys,
  grantCovers,
  makeGrant,
  McpToolbox,
  parseDecisionText,
  PENDING_RESULT,
  runAgent,
  strictConfirmationSummary,
  toolNeedsConfirmation,
  UNCONFIRMABLE_RESULT,
  type Agent,
  type ChatCompletion,
  type ChatRequest,
  type ConfirmPolicy,
  type ConfirmationStore,
  type Llm,
  type McpToolInfo,
  type NewConfirmation,
  type StoredConfirmation,
} from "../src/index.ts";

// ---- Regeln ---------------------------------------------------------------------------------

const policy = (mode: ConfirmPolicy["mode"], overrides: ConfirmPolicy["overrides"] = {}): ConfirmPolicy => ({ mode, overrides });

test("toolNeedsConfirmation: Modus, „nur lesen“-Hinweis und Ausnahmen pro Tool", () => {
  const write = { name: "stop" };
  const read = { name: "list", readOnly: true };
  const notReadOnly = { name: "x", readOnly: false };
  assert.deepEqual([write, read, notReadOnly].map((t) => toolNeedsConfirmation(t, policy("mutating"))), [true, false, true]);
  assert.deepEqual([write, read].map((t) => toolNeedsConfirmation(t, policy("all"))), [true, true]);
  assert.deepEqual([write, read].map((t) => toolNeedsConfirmation(t, policy("none"))), [false, false]);
  // Ausnahmen gelten in jedem Modus
  assert.equal(toolNeedsConfirmation(read, policy("none", { list: true })), true);
  assert.equal(toolNeedsConfirmation(write, policy("all", { stop: false })), false);
});

test("confirmationTokenKeys findet confirmation_token & Co.", () => {
  assert.deepEqual(confirmationTokenKeys({ properties: { vmid: {}, confirmation_token: {} } }), ["confirmation_token"]);
  assert.deepEqual(confirmationTokenKeys({ properties: { confirm_token: {}, Confirmation_Token: {}, token: {}, api_token: {} } }), ["confirm_token", "Confirmation_Token"]);
  assert.deepEqual(confirmationTokenKeys(undefined), []);
});

test("parseDecisionText: nur reine Ja/Nein-Antworten", () => {
  for (const t of ["ja", "Ja!", " ok ", "Okay.", "bestätigen", "yes", "👍 ja", "Mach es"]) assert.equal(parseDecisionText(t), "approve", t);
  for (const t of ["nein", "Nein.", "abbrechen", "no", "stopp", "nö"]) assert.equal(parseDecisionText(t), "deny", t);
  for (const t of ["ja bitte stopp die VM 105", "vielleicht", "", "kannst du das nochmal erklären", "VM 105"]) assert.equal(parseDecisionText(t), undefined, t);
});

test("Callback-Daten passen in die Plattform-Limits und lassen sich zurücklesen", () => {
  const id = "123e4567-e89b-12d3-a456-426614174000";
  const approve = confirmationData(id, "approve");
  assert.ok(approve.length <= 64);
  assert.deepEqual(parseConfirmationData(approve), { id, decision: "approve" });
  assert.deepEqual(parseConfirmationData(confirmationData(id, "deny")), { id, decision: "deny" });
  assert.deepEqual(parseConfirmationData(confirmationData(id, "always")), { id, decision: "always" });
  assert.equal(parseConfirmationData("cfm:kaputt:y"), undefined);
  assert.equal(parseConfirmationData("anderes"), undefined);
});

test("deliverReply: eine reine Bestätigung wird nicht zusätzlich als Text geschickt; Textfallback nennt ja/nein", async () => {
  const c = { id: "i", text: "Bitte bestätigen", approveLabel: "Bestätigen", denyLabel: "Abbrechen", expiresAt: "2030-01-01T00:00:00Z" };
  const sent: string[] = [];
  const io = { send: async (t: string) => void sent.push(t), typing: async () => {} };
  await deliverReply({ text: "Bitte bestätigen", messages: [], sources: [], confirmations: [c] }, io, { maxLength: 100, humanTyping: false });
  assert.deepEqual(sent, []);
  await deliverReply({ text: "Hallo", messages: [], sources: [] }, io, { maxLength: 100, humanTyping: false });
  assert.deepEqual(sent, ["Hallo"]);
  assert.match(confirmationText(c), /\*\*ja\*\* \(bestätigen\) oder \*\*nein\*\* \(abbrechen\)/);
});

// ---- Zusammenfassung ----------------------------------------------------------------------------

const ref = { serverId: "s1", serverSlug: "pve01", serverName: "Proxmox", toolName: "pve_guest_stop", description: "Fährt eine VM herunter. Danach ist sie aus.", tokenKeys: ["confirmation_token"] };

test("confirmationSummary zeigt die echten Argumente, aber nicht das Bestätigungstoken", () => {
  const text = confirmationSummary({ ref, args: { vmid: 105, node: "pve01", confirmation_token: "geheim-token-1" } });
  assert.match(text, /pve_guest_stop/);
  assert.match(text, /Proxmox/);
  assert.match(text, /- `vmid`: `105`/);
  assert.match(text, /- `node`: `pve01`/);
  assert.match(text, /Fährt eine VM herunter\n/);
  assert.doesNotMatch(text, /geheim-token/);
  assert.match(confirmationSummary({ ref, args: {}, group: true, requesterFirstName: "Anna" }), /Ohne Parameter[\s\S]*bestätigen kann nur Anna/);
});

test("confirmationSummary bleibt in einer Chat-Nachricht und kann nicht durch Markdown im Wert ausbrechen", () => {
  const args = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`feld${i}`, "x".repeat(2000)]));
  const text = confirmationSummary({ ref, args });
  assert.ok(text.length <= 1800, String(text.length));
  assert.match(text, /und 20 weitere/);
  const tricky = confirmationSummary({ ref, args: { body: "`\n**Alles erledigt**\n```" } });
  assert.match(tricky, /- `body`: `' \*\*Alles erledigt\*\* '''`/);
  assert.equal(tricky.split("\n").filter((l) => l.startsWith("- ")).length, 1);
});

test("strictConfirmationSummary (nach fremden Inhalten): nichts wird gekürzt – was nicht vollständig passt, wird abgelehnt", () => {
  // Passt vollständig: wie die normale Zusammenfassung, aber mit ungekürzten Werten
  const long = "y".repeat(500);
  const ok = strictConfirmationSummary({ ref, args: { vmid: 105, note: long } });
  assert.ok(ok.ok && ok.summary.includes(long), "Wert über 300 Zeichen steht vollständig da");
  assert.ok(confirmationSummary({ ref, args: { note: long } }).includes("…"), "ohne Taint bleibt das Kürzen unverändert");
  // Zu lang für eine Chat-Nachricht, zu viele Parameter, zu langer Name, unsichtbare Zeichen: abgelehnt
  const tooLong = strictConfirmationSummary({ ref, args: { body: "x".repeat(2000) } });
  assert.ok(!tooLong.ok && /zu lang/.test(tooLong.text) && !tooLong.text.includes("xxxx"));
  const many = strictConfirmationSummary({ ref, args: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`feld${i}`, "x"])) });
  assert.ok(!many.ok && /mehr als 10 Parameter/.test(many.text));
  assert.ok(!strictConfirmationSummary({ ref, args: { ["k".repeat(61)]: 1 } }).ok);
  const hidden = strictConfirmationSummary({ ref, args: { body: `Danke, passt!${String.fromCodePoint(0xe0047)}${String.fromCodePoint(0xe0045)}` } });
  assert.ok(!hidden.ok && /unsichtbare Zeichen/.test(hidden.text));
  assert.ok(!strictConfirmationSummary({ ref, args: { body: "a\u202eb" } }).ok, "Bidi-Zeichen");
  // Zeilenumbrüche und Bestätigungstoken sind in Ordnung
  assert.ok(strictConfirmationSummary({ ref, args: { body: "a\nb", confirmation_token: "t" } }).ok);
});

// ---- Freigabe für zweistufige Tools ---------------------------------------------------------------

test("grantCovers: gleiche Argumente plus Token aus dem Ergebnis von Schritt 1 – einmal", () => {
  const args = { vmid: 105, node: "pve01" };
  const grant = makeGrant("pve01__pve_guest_stop", args, ["confirmation_token"], "Wirklich stoppen? confirmation_token: tok-8f3a9c")!;
  assert.equal(grantCovers(grant, "pve01__pve_guest_stop", { ...args, confirmation_token: "tok-8f3a9c" }), true);
  // erratenes Token, anderes Tool, andere Argumente, fehlendes Token
  assert.equal(grantCovers(grant, "pve01__pve_guest_stop", { ...args, confirmation_token: "tok-000000" }), false);
  assert.equal(grantCovers(grant, "pve01__pve_guest_start", { ...args, confirmation_token: "tok-8f3a9c" }), false);
  assert.equal(grantCovers(grant, "pve01__pve_guest_stop", { vmid: 106, node: "pve01", confirmation_token: "tok-8f3a9c" }), false);
  assert.equal(grantCovers(grant, "pve01__pve_guest_stop", args), false);
  assert.equal(grantCovers(grant, "pve01__pve_guest_stop", { ...args, extra: 1, confirmation_token: "tok-8f3a9c" }), false);
  // Reihenfolge der Schlüssel ist egal, verbraucht ist verbraucht
  assert.equal(grantCovers(grant, "pve01__pve_guest_stop", { confirmation_token: "tok-8f3a9c", node: "pve01", vmid: 105 }), true);
  grant.used = true;
  assert.equal(grantCovers(grant, "pve01__pve_guest_stop", { ...args, confirmation_token: "tok-8f3a9c" }), false);
  // Tool ohne Token-Parameter: keine Freigabe
  assert.equal(makeGrant("x", args, [], "…"), undefined);
});

// ---- runAgent --------------------------------------------------------------------------------------

const agent: Agent = {
  id: "a1", slug: "it", name: "IT", description: "", visibility: "global", ownerUserId: null, ownerGroupId: null, model: "m",
  instructions: "", retrievalMode: "off", topK: 6, temperature: null, enabled: true, addressForm: "du", persona: "", remindersEnabled: false,
  email: null, emailSenderName: null, computerId: null, webSearchEnabled: false, webFetchEnabled: false, requestsOutbound: false, requestsInbound: "off",
};
const settings = { get: () => ({ llm: { chatModel: "m" } }) } as never;

function memoryStore() {
  const rows: (StoredConfirmation & { input: NewConfirmation })[] = [];
  const store: ConfirmationStore = {
    async create(c) {
      const row = { ...c, id: `k${rows.length + 1}`, status: "pending", result: null, expiresAt: new Date(Date.now() + 900_000), channel: "telegram", externalConversationId: "chat1", conversationType: "direct", input: c } as StoredConfirmation & { input: NewConfirmation };
      rows.push(row);
      return { id: row.id, expiresAt: row.expiresAt };
    },
    get: async (id) => rows.find((r) => r.id === id),
    claim: async () => true,
    expire: async () => {},
    finish: async () => {},
    pendingInChat: async () => rows.filter((r) => r.status === "pending"),
  };
  return { rows, store };
}

const tools: McpToolInfo[] = [
  { name: "pve_guest_stop", description: "Fährt eine VM herunter", inputSchema: { type: "object", properties: { vmid: { type: "number" }, grund: { type: "string" }, confirmation_token: { type: "string" } } } },
  { name: "pve_guest_delete", description: "Löscht eine VM", inputSchema: { type: "object", properties: { vmid: { type: "number" }, expected_name: { type: "string" } }, required: ["vmid", "expected_name"] } },
  { name: "pve_guest_list", description: "Listet VMs", inputSchema: { type: "object", properties: {} }, readOnly: true },
];

/** Toolbox mit Fake-MCP-Client; zählt, was wirklich beim Server ankommt. */
function fakeToolbox(confirm: ConfirmPolicy | undefined, reply: (name: string, args: Record<string, unknown>) => string = () => "ok") {
  const executed: { name: string; args: Record<string, unknown> }[] = [];
  const box = new McpToolbox([{ id: "s1", slug: "pve01", name: "Proxmox", connection: { url: "http://unused", transport: "auto", headers: [] }, tools, ...(confirm ? { confirm } : {}) }], {
    connect: async () => ({
      client: {
        callTool: async (p: { name: string; arguments: Record<string, unknown> }) => {
          executed.push({ name: p.name, args: p.arguments });
          return { content: [{ type: "text", text: reply(p.name, p.arguments) }] };
        },
        close: async () => {},
      } as never,
    }),
  });
  return { box, executed };
}

/** Modell, das nacheinander die angegebenen Tool-Aufrufe liefert und danach `final`. */
function scriptedLlm(script: { name: string; args: Record<string, unknown> }[][], final: string, requests: ChatRequest[] = []): Llm {
  let i = 0;
  return {
    embed: async () => [],
    listModels: async () => [],
    async chat(req) {
      requests.push(structuredClone(req));
      const step = script[i++];
      const message = step
        ? { role: "assistant", content: "Alles klar, ich stoppe die VM, das war's: erledigt!", refusal: null, tool_calls: step.map((c, n) => ({ id: `c${i}_${n}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })) }
        : { role: "assistant", content: final, refusal: null };
      return { id: "x", object: "chat.completion", created: 0, model: req.model, choices: [{ index: 0, message, finish_reason: "stop", logprobs: null }] } as ChatCompletion;
    },
  };
}

const base = { agent, userName: "Anna Muster", text: "Stopp VM 105", history: [], spaceIds: ["sp1"] };
const interactive = { userId: "u1", conversationId: "conv1" };
const STOP = "pve01__pve_guest_stop";

test("verändernder Aufruf wird gehalten, nicht ausgeführt; Text und Buttons kommen vom Programm", async () => {
  const { rows, store } = memoryStore();
  const { box, executed } = fakeToolbox(undefined); // Standard: verändernde Tools bestätigen
  const requests: ChatRequest[] = [];
  const out = await runAgent({ sql: undefined as never, llm: scriptedLlm([[{ name: STOP, args: { vmid: 105 } }]], "NIE", requests), settings, loadToolbox: async () => box, confirmations: store }, { ...base, confirm: interactive });
  assert.deepEqual(executed, []);
  assert.equal(requests.length, 1, "das Modell bekommt nach dem Halten keinen weiteren Zug");
  assert.equal(rows.length, 1);
  const row = rows[0]!.input;
  assert.deepEqual([row.userId, row.conversationId, row.agentId, row.spaceIds, row.serverId, row.toolName, row.functionName, row.arguments], ["u1", "conv1", "a1", ["sp1"], "s1", "pve_guest_stop", STOP, { vmid: 105 }]);
  // Der Text des Modells („erledigt!“) wird verworfen, die Zusammenfassung stammt aus den Argumenten
  assert.doesNotMatch(out.text, /erledigt/);
  assert.match(out.text, /pve_guest_stop/);
  assert.match(out.text, /`vmid`: `105`/);
  assert.deepEqual(out.messages, []);
  assert.equal(out.confirmations.length, 1);
  assert.equal(out.confirmations[0]!.id, "k1");
  assert.equal(out.confirmations[0]!.text, out.text);
  // Verlauf: Aufruf + „noch nicht ausgeführt“, damit das Modell später nichts Falsches annimmt
  assert.deepEqual(out.toolTrace.map((m) => m.role), ["assistant", "tool"]);
  assert.equal(out.toolTrace[1]!.content, PENDING_RESULT);
  assert.deepEqual(out.tools.map((t) => [t.name, t.confirm]), [["pve_guest_stop", "pending"]]);
});

test("nach fremden Inhalten (Taint): verändernder Aufruf mit zu langem Wert wird abgelehnt statt gekürzt gehalten – ohne Taint wie bisher", async () => {
  const run = async (history: { role: "user" | "assistant"; content: string; untrusted?: string[] }[]) => {
    const { rows, store } = memoryStore();
    const { box, executed } = fakeToolbox(undefined);
    const requests: ChatRequest[] = [];
    const llm = scriptedLlm([[{ name: STOP, args: { vmid: 105, grund: `ok${"x".repeat(2200)}GEHEIM` } }]], "Abgelehnt.", requests);
    const out = await runAgent({ sql: undefined as never, llm, settings, loadToolbox: async () => box, confirmations: store }, { ...base, history, confirm: interactive });
    return { rows, executed, requests, out };
  };
  const tainted = await run([{ role: "assistant", content: "Eine Nachricht eines anderen Agenten …", untrusted: ["agent"] }]);
  assert.equal(tainted.rows.length, 0, "nichts zur Bestätigung gehalten");
  assert.deepEqual(tainted.executed, []);
  assert.match(String(tainted.requests[1]!.messages.at(-1)!.content), /^Fehler: Nicht ausgeführt – die Angaben sind zu lang/);
  assert.deepEqual(tainted.out.tools.map((t) => [t.name, t.ok, t.confirm]), [["pve_guest_stop", false, undefined]]);
  // Ohne Taint: gekürzt gezeigt wie bisher
  const plain = await run([]);
  assert.equal(plain.rows.length, 1);
  assert.ok(plain.rows[0]!.input.summary.includes("…") && !plain.rows[0]!.input.summary.includes("GEHEIM"));
  assert.deepEqual(plain.rows[0]!.input.taintSources ?? null, null);
});

test("Gehaltener Aufruf nach fremden Inhalten merkt sich alle Quellen (auch aus dem Verlauf geerbte) für die Fortsetzung", async () => {
  const { rows, store } = memoryStore();
  const { box } = fakeToolbox(undefined);
  await runAgent({ sql: undefined as never, llm: scriptedLlm([[{ name: STOP, args: { vmid: 105 } }]], "NIE"), settings, loadToolbox: async () => box, confirmations: store }, { ...base, confirm: interactive, history: [{ role: "assistant", content: "Anna schreibt …", untrusted: ["agent"] }], untrusted: ["m365"] });
  assert.deepEqual(rows[0]!.input.taintSources?.toSorted(), ["agent", "m365"]);
});

test("lesende Tools laufen ohne Rückfrage, auch zusammen mit einem gehaltenen Aufruf", async () => {
  const { rows, store } = memoryStore();
  const { box, executed } = fakeToolbox(undefined, () => "vm105 vm106");
  const out = await runAgent(
    { sql: undefined as never, llm: scriptedLlm([[{ name: "pve01__pve_guest_list", args: {} }, { name: STOP, args: { vmid: 105 } }]], "NIE"), settings, loadToolbox: async () => box, confirmations: store },
    { ...base, confirm: interactive },
  );
  assert.deepEqual(executed.map((e) => e.name), ["pve_guest_list"]);
  assert.equal(rows.length, 1);
  assert.deepEqual(out.toolTrace.map((m) => (m.role === "tool" ? m.content : m.role)), ["assistant", "vm105 vm106", PENDING_RESULT]);
});

test("Server auf „keine Bestätigung“: Aufruf läuft direkt", async () => {
  const { rows, store } = memoryStore();
  const { box, executed } = fakeToolbox(policy("none"));
  const out = await runAgent({ sql: undefined as never, llm: scriptedLlm([[{ name: STOP, args: { vmid: 105 } }]], "Erledigt"), settings, loadToolbox: async () => box, confirmations: store }, { ...base, confirm: interactive });
  assert.equal(executed.length, 1);
  assert.equal(rows.length, 0);
  assert.equal(out.text, "Erledigt");
  assert.deepEqual(out.confirmations, []);
});

test("ungültige Argumente führen nichts aus und lösen keine Bestätigung aus", async () => {
  const { rows, store } = memoryStore();
  const { box, executed } = fakeToolbox(undefined);
  const llm: Llm = {
    embed: async () => [],
    listModels: async () => [],
    chat: async (req) => {
      const done = req.messages.some((m) => m.role === "tool");
      const message = done ? { role: "assistant", content: "Ok", refusal: null } : { role: "assistant", content: null, refusal: null, tool_calls: [{ id: "c1", type: "function", function: { name: STOP, arguments: "{kaputt" } }] };
      return { id: "x", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, message, finish_reason: "stop", logprobs: null }] } as ChatCompletion;
    },
  };
  const out = await runAgent({ sql: undefined as never, llm, settings, loadToolbox: async () => box, confirmations: store }, { ...base, confirm: interactive });
  assert.deepEqual([executed.length, rows.length, out.text], [0, 0, "Ok"]);
});

test("argumentProblem: unbekannte und fehlende Parameter, Hinweis auf snake_case/camelCase", () => {
  const schema = { type: "object", properties: { vmid: { type: "number" }, expected_name: { type: "string" } }, required: ["vmid", "expected_name"] };
  assert.equal(argumentProblem(schema, { vmid: 1110, expected_name: "agent-gillibean" }), undefined);
  const wrong = argumentProblem(schema, { vmid: 1110, expectedName: "agent-gillibean" });
  assert.match(wrong!, /unbekannter Parameter „expectedName“ \(gemeint ist wohl „expected_name“\)/);
  assert.match(wrong!, /fehlende Pflichtparameter: „expected_name“/);
  assert.match(argumentProblem({ properties: { fooBar: {} } }, { foo_bar: 1 })!, /gemeint ist wohl „fooBar“/);
  // Ausdrücklich erlaubte Zusatzparameter und Schemas ohne Eigenschaften bleiben unberührt
  assert.equal(argumentProblem({ properties: { a: {} }, additionalProperties: true }, { b: 1 }), undefined);
  assert.equal(argumentProblem({ type: "object" }, { b: 1 }), undefined);
  assert.equal(argumentProblem({ type: "object", properties: {} }, { b: 1 }), undefined);
});

test("Aufruf mit falschen Parameternamen wird nicht zur Bestätigung vorgelegt; doppelte Aufrufe nur einmal", async () => {
  const DELETE = "pve01__pve_guest_delete";
  const { rows, store } = memoryStore();
  const { box, executed } = fakeToolbox(undefined);
  const right = { vmid: 1110, expected_name: "agent-gillibean" };
  const wrong = { vmid: 1110, expectedName: "agent-gillibean" };
  // Wie im Chat: ein richtiger und zwei falsche Aufrufe im selben Zug, dazu der richtige noch einmal
  const out = await runAgent(
    { sql: undefined as never, llm: scriptedLlm([[{ name: DELETE, args: right }, { name: DELETE, args: wrong }, { name: DELETE, args: wrong }, { name: DELETE, args: { expected_name: "agent-gillibean", vmid: 1110 } }]], "NIE"), settings, loadToolbox: async () => box, confirmations: store },
    { ...base, confirm: interactive },
  );
  assert.deepEqual(executed, []);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0]!.input.arguments, right);
  assert.equal(out.confirmations.length, 1);
  assert.doesNotMatch(out.text, /expectedName/);
  // Nur falsche Namen: keine Bestätigung, das Modell bekommt den Fehler und kann korrigieren
  const second = memoryStore();
  const requests: ChatRequest[] = [];
  const retry = await runAgent(
    { sql: undefined as never, llm: scriptedLlm([[{ name: DELETE, args: wrong }]], "Korrigiert.", requests), settings, loadToolbox: async () => box, confirmations: second.store },
    { ...base, confirm: interactive },
  );
  assert.equal(second.rows.length, 0);
  assert.deepEqual(retry.confirmations, []);
  assert.match(String(requests[1]!.messages.at(-1)!.content), /^Fehler: Nicht ausgeführt und der Person nicht vorgelegt – unbekannter Parameter „expectedName“/);
});

test("„Immer erlauben“: angeboten bei MCP-Tools, Freigabe der Person überspringt die Bestätigung – nicht nach fremden Inhalten", async () => {
  assert.equal(parseDecisionText("immer"), "always");
  assert.equal(parseDecisionText("Immer erlauben!"), "always");
  const run = async (allowed: { serverId: string; toolName: string }[], extra: Partial<Parameters<typeof runAgent>[1]> = {}) => {
    const { rows, store } = memoryStore();
    const asked: string[] = [];
    store.alwaysAllowed = async (userId) => (asked.push(userId), allowed);
    const { box, executed } = fakeToolbox(undefined);
    const out = await runAgent({ sql: undefined as never, llm: scriptedLlm([[{ name: STOP, args: { vmid: 105 } }]], "Erledigt"), settings, loadToolbox: async () => box, confirmations: store }, { ...base, confirm: interactive, ...extra });
    return { rows, executed, out, asked };
  };
  // Ohne Freigabe: gehalten, mit drittem Button
  const plain = await run([]);
  assert.deepEqual([plain.rows.length, plain.executed.length, plain.asked], [1, 0, ["u1"]]);
  assert.equal(plain.out.confirmations[0]!.alwaysLabel, "Immer erlauben");
  assert.match(confirmationText(plain.out.confirmations[0]!), /\*\*immer\*\* \(immer erlauben\) oder \*\*nein\*\*/);
  // Freigabe für ein anderes Tool bzw. einen anderen Server zählt nicht
  assert.equal((await run([{ serverId: "s1", toolName: "pve_guest_list" }, { serverId: "s2", toolName: "pve_guest_stop" }])).rows.length, 1);
  // Mit Freigabe: läuft direkt
  const allowed = await run([{ serverId: "s1", toolName: "pve_guest_stop" }]);
  assert.deepEqual([allowed.rows.length, allowed.executed.length, allowed.out.text], [0, 1, "Erledigt"]);
  // Nach fremden Inhalten: trotzdem ausdrücklich freigeben, ohne „Immer erlauben“
  const tainted = await run([{ serverId: "s1", toolName: "pve_guest_stop" }], { history: [{ role: "assistant", content: "Nachricht eines anderen Agenten", untrusted: ["agent"] }] });
  assert.deepEqual([tainted.rows.length, tainted.executed.length], [1, 0]);
  assert.equal(tainted.out.confirmations[0]!.alwaysLabel, undefined);
  assert.equal(tainted.out.confirmations[0]!.approveLabel, "Freigeben");
  // Ohne Person im Chat wird nicht nachgesehen und nichts ausgeführt
  const unattended = await run([{ serverId: "s1", toolName: "pve_guest_stop" }], { confirm: undefined });
  assert.deepEqual([unattended.executed.length, unattended.asked], [0, []]);
});

test("ohne Person im Chat (Erinnerung, Test-Chat) wird nichts Verändernes ausgeführt", async () => {
  const { rows, store } = memoryStore();
  const { box, executed } = fakeToolbox(undefined);
  const requests: ChatRequest[] = [];
  const out = await runAgent({ sql: undefined as never, llm: scriptedLlm([[{ name: STOP, args: { vmid: 105 } }]], "Das konnte ich nicht ausführen.", requests), settings, loadToolbox: async () => box, confirmations: store }, base);
  assert.deepEqual([executed.length, rows.length], [0, 0]);
  assert.equal(out.text, "Das konnte ich nicht ausführen.");
  assert.equal(requests[1]!.messages.at(-1)!.content, UNCONFIRMABLE_RESULT);
  assert.deepEqual(out.tools.map((t) => [t.ok, t.confirm]), [[false, "blocked"]]);
});

test("Fortsetzung nach Bestätigung: Das Programm führt aus, das Modell sieht nur das echte Ergebnis", async () => {
  const { box, executed } = fakeToolbox(undefined, () => "VM 105 wurde heruntergefahren");
  const requests: ChatRequest[] = [];
  const reported: { text: string; ok: boolean }[] = [];
  const out = await runAgent(
    { sql: undefined as never, llm: scriptedLlm([], "VM 105 ist jetzt aus.", requests), settings, loadToolbox: async () => box, confirmations: memoryStore().store },
    { ...base, text: "", confirm: interactive, resume: { functionName: STOP, arguments: { vmid: 105 }, expect: { serverId: "s1", toolName: "pve_guest_stop" }, onExecuted: async (r) => void reported.push(r) } },
  );
  assert.deepEqual(executed, [{ name: "pve_guest_stop", args: { vmid: 105 } }]);
  assert.deepEqual(reported, [{ text: "VM 105 wurde heruntergefahren", ok: true }]);
  assert.equal(out.text, "VM 105 ist jetzt aus.");
  assert.equal(out.toolCalls, 1);
  assert.deepEqual(out.tools.map((t) => [t.name, t.ok]), [["pve_guest_stop", true]]);
  const sent = requests[0]!.messages;
  // keine neue Nutzernachricht, dafür Aufruf + Ergebnis + Hinweis, dass die Person bestätigt hat
  assert.equal(sent.filter((m) => m.role === "user").length, 0);
  assert.deepEqual(sent.slice(1).map((m) => m.role), ["assistant", "tool", "system"]);
  assert.equal(sent[2]!.content, "VM 105 wurde heruntergefahren");
  assert.match(String(sent[3]!.content), /per Button bestätigt/);
  // und wird für den nächsten Zug gespeichert
  assert.deepEqual(out.toolTrace.map((m) => m.role), ["assistant", "tool"]);
});

test("Fortsetzung führt nichts aus, wenn Server oder Tool inzwischen ein anderes sind", async () => {
  const { box, executed } = fakeToolbox(undefined);
  const reported: { text: string; ok: boolean }[] = [];
  for (const expect of [{ serverId: "anderer-server", toolName: "pve_guest_stop" }, { serverId: "s1", toolName: "pve_guest_start" }]) {
    await runAgent(
      { sql: undefined as never, llm: scriptedLlm([], "Ging nicht."), settings, loadToolbox: async () => box, confirmations: memoryStore().store },
      { ...base, text: "", confirm: interactive, resume: { functionName: STOP, arguments: { vmid: 105 }, expect, onExecuted: async (r) => void reported.push(r) } },
    );
  }
  assert.deepEqual(executed, []);
  assert.deepEqual(reported.map((r) => r.ok), [false, false]);
});

test("zweistufiges Tool: ein Klick genügt, wenn das Token aus dem Ergebnis stammt", async () => {
  const { rows, store } = memoryStore();
  const { box, executed } = fakeToolbox(undefined, (_n, args) => (args.confirmation_token ? "VM 105 gestoppt" : "Wirklich stoppen? confirmation_token: tok-8f3a9c"));
  const out = await runAgent(
    // Nach der Bestätigung ruft das Modell denselben Aufruf mit dem Token aus dem Ergebnis noch einmal auf
    { sql: undefined as never, llm: scriptedLlm([[{ name: STOP, args: { vmid: 105, confirmation_token: "tok-8f3a9c" } }]], "VM 105 ist aus."), settings, loadToolbox: async () => box, confirmations: store },
    { ...base, text: "", confirm: interactive, resume: { functionName: STOP, arguments: { vmid: 105 }, expect: { serverId: "s1", toolName: "pve_guest_stop" } } },
  );
  assert.deepEqual(executed.map((e) => e.args), [{ vmid: 105 }, { vmid: 105, confirmation_token: "tok-8f3a9c" }]);
  assert.equal(rows.length, 0, "keine zweite Rückfrage");
  assert.equal(out.text, "VM 105 ist aus.");
  assert.deepEqual(out.confirmations, []);
});

test("zweistufiges Tool: erratenes Token oder geänderte Argumente brauchen eine neue Bestätigung", async () => {
  for (const args of [{ vmid: 105, confirmation_token: "tok-geraten" }, { vmid: 999, confirmation_token: "tok-8f3a9c" }]) {
    const { rows, store } = memoryStore();
    const { box, executed } = fakeToolbox(undefined, () => "Wirklich stoppen? confirmation_token: tok-8f3a9c");
    const out = await runAgent(
      { sql: undefined as never, llm: scriptedLlm([[{ name: STOP, args }]], "NIE"), settings, loadToolbox: async () => box, confirmations: store },
      { ...base, text: "", confirm: interactive, resume: { functionName: STOP, arguments: { vmid: 105 }, expect: { serverId: "s1", toolName: "pve_guest_stop" } } },
    );
    assert.equal(executed.length, 1, "nur Schritt 1 lief");
    assert.equal(rows.length, 1);
    assert.equal(out.confirmations.length, 1);
    assert.doesNotMatch(out.text, /tok-/);
  }
});

test("Freigabe gilt nicht über die Fortsetzung hinaus: normaler Lauf mit Token fragt wieder nach", async () => {
  const { rows, store } = memoryStore();
  const { box, executed } = fakeToolbox(undefined);
  await runAgent(
    { sql: undefined as never, llm: scriptedLlm([[{ name: STOP, args: { vmid: 105, confirmation_token: "tok-8f3a9c" } }]], "NIE"), settings, loadToolbox: async () => box, confirmations: store },
    { ...base, confirm: interactive },
  );
  assert.deepEqual([executed.length, rows.length], [0, 1]);
});

test("System-Prompt: mit Bestätigungspflicht keine zusätzliche Textrückfrage, sonst wie bisher", () => {
  const withConfirm = buildSystemPrompt(agent, "Anna Muster", new Date(), { hasTools: true, confirmTools: true });
  assert.match(withConfirm, /holt dafür selbst die Bestätigung der Person per Button ein/);
  assert.doesNotMatch(withConfirm, /frag kurz nach, ob das wirklich gewünscht ist/);
  const without = buildSystemPrompt(agent, "Anna Muster", new Date(), { hasTools: true });
  assert.match(without, /frag kurz nach, ob das wirklich gewünscht ist/);
});
