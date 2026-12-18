import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import {
  buildSystemPrompt,
  claimsEmailSent,
  emailPrompt,
  emailSenderName,
  callEmailTool,
  createSmtpMailer,
  describeSmtpError,
  emailAddressSchema,
  EmailInputError,
  EmailSendError,
  EMAIL_TOOL,
  mailSettingsSchema,
  McpToolbox,
  MAX_EMAIL_BODY_CHARS,
  MAX_EMAIL_SUBJECT_CHARS,
  MAX_EMAILS_PER_RUN,
  optionalEmailSchema,
  optionalSenderNameSchema,
  parseEmailArgs,
  optionalEmailInputSchema,
  recipientAllowed,
  resolveAgentEmail,
  runAgent,
  sendAgentEmail,
  withFooter,
  type Agent,
  type ChatCompletion,
  type ChatRequest,
  type EmailContext,
  type Llm,
  type Mailer,
  type OutgoingEmail,
} from "../src/index.ts";

const mail = mailSettingsSchema.parse({});
const parse = (args: unknown, settings = mail) => parseEmailArgs(JSON.stringify(args), settings);

// ---- Adress-Schemas -------------------------------------------------------------------------

test("emailAddressSchema trimmt, schreibt klein und prüft", () => {
  assert.equal(emailAddressSchema.parse("  Max@Firma.DE "), "max@firma.de");
  for (const bad of ["kaputt", "a@b", "a b@firma.de", "", "x@".padEnd(260, "y") + ".de"]) {
    assert.equal(emailAddressSchema.safeParse(bad).success, false, bad);
  }
  assert.equal(emailAddressSchema.safeParse(42).success, false);
  const err = emailAddressSchema.safeParse("kaputt");
  assert.equal(err.error?.issues[0]?.message, "Ungültige E-Mail-Adresse");
});

test("optionalEmailSchema: leer wird null", () => {
  assert.equal(optionalEmailSchema.parse(""), null);
  assert.equal(optionalEmailSchema.parse("   "), null);
  assert.equal(optionalEmailSchema.parse(null), null);
  assert.equal(optionalEmailSchema.parse(" Max@Firma.DE "), "max@firma.de");
  assert.equal(optionalEmailSchema.safeParse("kaputt").success, false);
});

test("optionalEmailInputSchema: leer wird null, sonst klein geschrieben, ohne Adressprüfung", () => {
  assert.equal(optionalEmailInputSchema.parse(" "), null);
  assert.equal(optionalEmailInputSchema.parse(" It-Support "), "it-support");
  assert.equal(optionalEmailInputSchema.parse(null), null);
  assert.equal(optionalEmailInputSchema.safeParse(42).success, false);
});

test("resolveAgentEmail: ohne feste Domain muss es eine volle Adresse sein", () => {
  assert.equal(resolveAgentEmail(" Max@Firma.DE ", ""), "max@firma.de");
  assert.equal(resolveAgentEmail("", ""), null);
  assert.equal(resolveAgentEmail(null, "firma.de"), null);
  assert.throws(() => resolveAgentEmail("max", ""), EmailInputError);
});

test("resolveAgentEmail: mit fester Domain genügt der Teil vor dem @", () => {
  assert.equal(resolveAgentEmail("it-support", "firma.de"), "it-support@firma.de");
  assert.equal(resolveAgentEmail(" It.Support+x ", "Firma.de"), "it.support+x@firma.de");
  assert.equal(resolveAgentEmail("it-support@firma.de", "firma.de"), "it-support@firma.de");
  assert.throws(() => resolveAgentEmail("it-support@anders.de", "firma.de"), /muss auf @firma\.de enden/);
  for (const bad of ["a b", "-x", "x-", ".x", "ä", "a@b@firma.de"]) assert.throws(() => resolveAgentEmail(bad, "firma.de"), EmailInputError, bad);
});

test("mailSettingsSchema: senderDomain leer oder gültige Domain", () => {
  assert.equal(mailSettingsSchema.parse({}).senderDomain, "");
  assert.equal(mailSettingsSchema.parse({ senderDomain: " Agents.Firma.DE " }).senderDomain, "agents.firma.de");
  assert.equal(mailSettingsSchema.safeParse({ senderDomain: "@firma.de" }).success, false);
  assert.equal(mailSettingsSchema.safeParse({ senderDomain: "firma" }).success, false);
});

// ---- parseEmailArgs -------------------------------------------------------------------------

test("parseEmailArgs: String mit , ; getrennt, klein geschrieben, ohne Duplikate", () => {
  assert.deepEqual(parse({ to: "a@x.de; B@y.de", subject: "Hi", body: "Text" }).to, ["a@x.de", "b@y.de"]);
  assert.deepEqual(parse({ to: ["a@x.de", "A@X.de", " b@y.de "], subject: "Hi", body: "Text" }).to, ["a@x.de", "b@y.de"]);
  // cc ohne Adressen, die schon in to stehen
  const r = parse({ to: ["a@x.de"], cc: "a@x.de, c@z.de", subject: "Hi", body: "Text", reply_to: " Ich@Firma.de " });
  assert.deepEqual([r.to, r.cc, r.replyTo], [["a@x.de"], ["c@z.de"], "ich@firma.de"]);
});

test("parseEmailArgs wirft bei fehlerhaften Argumenten", () => {
  const ok = { to: ["a@x.de"], subject: "Hi", body: "Text" };
  const bad = (args: unknown, pattern: RegExp, settings = mail) =>
    assert.throws(() => parse(args, settings), (e) => e instanceof EmailInputError && pattern.test(e.message), JSON.stringify(args).slice(0, 80));
  assert.throws(() => parseEmailArgs("{kein json", mail), (e) => e instanceof EmailInputError && /JSON/.test(e.message));
  assert.throws(() => parseEmailArgs("[]", mail), EmailInputError);
  bad({ ...ok, to: [] }, /`to` fehlt/);
  bad({ subject: "Hi", body: "Text" }, /`to` fehlt/);
  bad({ ...ok, to: ["kein-mail"] }, /keine gültige E-Mail-Adresse/);
  bad({ ...ok, to: ["Anna <anna@x.de>"] }, /keine gültige E-Mail-Adresse/);
  bad({ ...ok, to: 42 }, /Liste/);
  bad({ ...ok, to: ["a@x.de", "b@x.de"], cc: ["c@x.de"] }, /Zu viele Empfänger/, { ...mail, maxRecipients: 2 });
  bad({ ...ok, subject: "" }, /`subject` fehlt/);
  bad({ to: ok.to, body: "Text" }, /`subject` fehlt/);
  bad({ ...ok, subject: "x".repeat(MAX_EMAIL_SUBJECT_CHARS + 1) }, /Betreff ist zu lang/);
  bad({ ...ok, body: "  " }, /`body` fehlt/);
  bad({ ...ok, body: "x".repeat(MAX_EMAIL_BODY_CHARS + 1) }, /Text ist zu lang/);
  bad({ ...ok, reply_to: "nope" }, /reply_to/);
  // Genau am Limit ist es noch gültig
  assert.equal(parse({ ...ok, subject: "x".repeat(MAX_EMAIL_SUBJECT_CHARS) }).subject.length, MAX_EMAIL_SUBJECT_CHARS);
  // Empfänger werden dedupliziert, bevor das Limit zählt
  assert.equal(parse({ ...ok, to: ["a@x.de", "A@x.de"] }, { ...mail, maxRecipients: 1 }).to.length, 1);
});

test("parseEmailArgs entfernt Zeilenumbrüche aus dem Betreff", () => {
  const r = parse({ to: ["a@x.de"], subject: "Hallo\r\nBcc: x@y.de", body: "Text" });
  assert.equal(r.subject, "Hallo Bcc: x@y.de");
  assert.doesNotMatch(r.subject, /[\r\n]/);
});

// ---- recipientAllowed / withFooter ------------------------------------------------------------

test("recipientAllowed", () => {
  assert.equal(recipientAllowed("a@irgendwo.de", []), true);
  const allowed = ["firma.de"];
  assert.equal(recipientAllowed("a@firma.de", allowed), true);
  assert.equal(recipientAllowed("A@Sub.Firma.de", allowed), true);
  assert.equal(recipientAllowed("a@evilfirma.de", allowed), false);
  assert.equal(recipientAllowed("a@firma.de.evil.com", allowed), false);
  assert.equal(recipientAllowed("a@firma.com", allowed), false);
});

test("withFooter ersetzt {name} und lässt leere Fußzeilen weg", () => {
  assert.equal(withFooter("Hallo", "--\nVon {name}", "IT-Support"), "Hallo\n\n--\nVon IT-Support");
  assert.equal(withFooter("Hallo\n\n", "-- {name} {name}", "X"), "Hallo\n\n-- X X");
  assert.equal(withFooter("Hallo", "", "X"), "Hallo");
  assert.equal(withFooter("Hallo", "  \n", "X"), "Hallo");
  assert.match(mail.footer, /\{name\}/);
});

// ---- Prompt ----------------------------------------------------------------------------------

const agent: Agent = {
  id: "a1", slug: "it", name: "IT", description: "", visibility: "global", ownerUserId: null, ownerGroupId: null, model: "m",
  instructions: "", retrievalMode: "off", topK: 6, temperature: null, enabled: true, addressForm: "du", persona: "", remindersEnabled: false,
  email: "it@firma.de", emailSenderName: null, computerId: null, webSearchEnabled: false, webFetchEnabled: false, requestsOutbound: false, requestsInbound: "off",
};

test("buildSystemPrompt nennt Adresse und Tool nur mit email-Option", () => {
  const without = buildSystemPrompt(agent, "Anna Muster");
  assert.doesNotMatch(without, /email_send/);
  assert.doesNotMatch(without, /it@firma\.de/);

  const withEmail = buildSystemPrompt(agent, "Anna Muster", new Date(), { email: { address: "it@firma.de", userEmail: null } });
  assert.match(withEmail, /it@firma\.de/);
  assert.match(withEmail, /email_send/);
  assert.doesNotMatch(withEmail, /Die E-Mail-Adresse von/);

  const withUser = buildSystemPrompt(agent, "Anna Muster", new Date(), { email: { address: "it@firma.de", userEmail: "anna@firma.de" } });
  assert.match(withUser, /Die E-Mail-Adresse von Anna Muster ist anna@firma\.de/);
});

// ---- runAgent mit Fake-LLM --------------------------------------------------------------------

/** LLM, das im ersten Schritt `email_send` aufruft und danach das Tool-Ergebnis zurückgibt. */
function emailLlm(args: string, requests: ChatRequest[] = [], calls = 1): Llm {
  return {
    embed: async () => [],
    listModels: async () => [],
    async chat(req) {
      requests.push(structuredClone(req));
      const results = req.messages.filter((m) => m.role === "tool");
      const message =
        results.length > 0
          ? { role: "assistant", content: `Ergebnis: ${results.map((m) => m.content).join(" | ")}`, refusal: null }
          : {
              role: "assistant",
              content: null,
              refusal: null,
              tool_calls: Array.from({ length: calls }, (_, i) => ({ id: `c${i}`, type: "function", function: { name: "email_send", arguments: args } })),
            };
      return { id: "x", object: "chat.completion", created: 0, model: req.model, choices: [{ index: 0, message, finish_reason: "stop", logprobs: null }] } as ChatCompletion;
    },
  };
}

type FakeSql = ReturnType<typeof fakeSql>;
function fakeSql(counts = { hour: 0, day: 0 }) {
  const queries: { text: string; values: unknown[] }[] = [];
  const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?");
    queries.push({ text, values });
    if (text.includes("count(")) return [counts];
    if (text.includes("insert into emails")) return [{ id: "e1" }];
    throw new Error(`Unerwartete Abfrage: ${text}`);
  }) as never;
  return { sql, queries };
}

function fakeMailer(): Mailer & { sent: OutgoingEmail[] } {
  const sent: OutgoingEmail[] = [];
  return { sent, send: async (m) => (sent.push(m), { messageId: "<m1@zorma.test>" }), verify: async () => {} };
}

const settings = { get: () => ({ llm: { chatModel: "m" }, mail }) } as never;
const noTools = async () => McpToolbox.empty();
const emailCtx: EmailContext = { userId: "u1", conversationId: "c1", userEmail: "anna@firma.de" };
const input = { userName: "Anna Muster", text: "Schreib dem Team", history: [], spaceIds: [] as string[], email: emailCtx };
const toolNames = (r: ChatRequest) => r.tools?.map((t) => t.type === "function" && t.function.name);

test("runAgent bietet email_send nur mit Adresse und Mailer an", async () => {
  const base = { settings, loadToolbox: noTools };
  const cases: [string, Agent, Mailer | undefined, boolean][] = [
    ["Adresse + Mailer", agent, fakeMailer(), true],
    ["ohne Mailer", agent, undefined, false],
    ["ohne Adresse", { ...agent, email: null }, fakeMailer(), false],
  ];
  for (const [label, a, mailer, offered] of cases) {
    const requests: ChatRequest[] = [];
    const llm: Llm = { ...emailLlm("{}", requests), chat: async (req) => (requests.push(structuredClone(req)), { id: "x", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok", refusal: null }, finish_reason: "stop", logprobs: null }] } as ChatCompletion) };
    await runAgent({ ...base, sql: undefined as never, llm, mailer }, { ...input, agent: a });
    assert.deepEqual(toolNames(requests[0]!) ?? [], offered ? ["email_send"] : [], label);
    assert.equal(/email_send/.test(String(requests[0]!.messages[0]!.content)), offered, `${label}: Prompt`);
  }
  assert.equal(EMAIL_TOOL.function.name, "email_send");
});

test("runAgent: ungültige Argumente → Fehler, Datenbank unberührt", async () => {
  const mailer = fakeMailer();
  const out = await runAgent(
    { sql: undefined as never, llm: emailLlm('{"to":["kaputt"],"subject":"Hi","body":"Text"}'), settings, mailer, loadToolbox: noTools },
    { ...input, agent },
  );
  assert.match(out.text, /^Ergebnis: Fehler: .*keine gültige E-Mail-Adresse/);
  assert.equal(mailer.sent.length, 0);
  assert.deepEqual(out.tools.map((t) => [t.name, t.server, t.ok]), [["email_send", "email", false]]);
});

test("runAgent: erfolgreicher Versand mit Fußzeile und Protokoll", async () => {
  const mailer = fakeMailer();
  const db = fakeSql();
  const requests: ChatRequest[] = [];
  const out = await runAgent(
    { sql: db.sql, llm: emailLlm(JSON.stringify({ to: ["Anna@Firma.de"], cc: ["chef@firma.de"], subject: "Drucker", body: "Hallo Anna,\n\nder Drucker läuft wieder.\n\nGruß" }), requests), settings, mailer, loadToolbox: noTools },
    { ...input, agent: { ...agent, name: "IT-Support" } },
  );
  assert.equal(mailer.sent.length, 1);
  const sent = mailer.sent[0]!;
  assert.deepEqual(sent.from, { name: "IT-Support", address: "it@firma.de" });
  assert.deepEqual([sent.to, sent.cc, sent.subject], [["anna@firma.de"], ["chef@firma.de"], "Drucker"]);
  assert.match(sent.text, /^Hallo Anna,/);
  assert.match(sent.text, /\n\n--\nDiese E-Mail hat IT-Support verschickt, ein KI-Assistent\.$/);

  assert.deepEqual(out.tools.map((t) => [t.name, t.server, t.ok]), [["email_send", "email", true]]);
  assert.equal(out.text, "Ergebnis: Verschickt an anna@firma.de (Kopie: chef@firma.de). Betreff: „Drucker“.");

  // Protokoll: erst Limit-Abfrage, dann Insert mit dem tatsächlich gesendeten Text
  assert.equal(db.queries.length, 2);
  assert.match(db.queries[0]!.text, /count\(/);
  const insert = db.queries[1]!;
  assert.match(insert.text, /insert into emails/);
  assert.ok(insert.values.includes("queued"));
  assert.ok(insert.values.includes("<m1@zorma.test>"));
  assert.ok(insert.values.includes(sent.text));
  assert.ok(insert.values.includes("u1") && insert.values.includes("c1"));
  // Der Prompt kennt die Adresse der Person für „schick mir das“
  assert.match(String(requests[0]!.messages[0]!.content), /anna@firma\.de/);
});

test(`runAgent: höchstens ${MAX_EMAILS_PER_RUN} E-Mails pro Anfrage`, async () => {
  const mailer = fakeMailer();
  const db = fakeSql();
  const out = await runAgent(
    { sql: db.sql, llm: emailLlm('{"to":["a@x.de"],"subject":"Hi","body":"Text"}', [], MAX_EMAILS_PER_RUN + 2), settings, mailer, loadToolbox: noTools },
    { ...input, agent },
  );
  assert.equal(mailer.sent.length, MAX_EMAILS_PER_RUN);
  assert.equal(out.tools.filter((t) => t.ok).length, MAX_EMAILS_PER_RUN);
  assert.equal((out.text.match(/Fehler: Pro Anfrage höchstens 5 E-Mails\./g) ?? []).length, 2);
});

test("claimsEmailSent erkennt Versandbehauptungen, aber keine Fragen, Verneinungen oder Entwürfe", () => {
  for (const yes of [
    "Die Mail ist raus.",
    "Ich habe die E-Mail an Anna verschickt.",
    "Erledigt! Die Nachricht wurde gerade versendet.",
    "Alles klar.\n\nMail an anna@firma.de ist unterwegs.",
    // Aus der Praxis: erfundenes Tool-Ergebnis und Zusage ohne das Wort „Mail“
    'Das Tool meldet "Verschickt an privat@robin-w.de" – mehr kann ich nicht tun. Wenn auch dieses Mal nichts ankommt, liegt es am Mailserver.',
    "Gut, dann gleich nochmal raus an privat@robin-w.de.",
    'Sorry, mehr als das Tool aufrufen und die Meldung "Verschickt an privat@robin-w.de" abwarten kann ich nicht.',
  ]) assert.equal(claimsEmailSent(yes), true, yes);
  for (const no of [
    "Soll die Mail so verschickt werden?",
    "Die Mail wurde nicht verschickt.",
    "Leider konnte ich die E-Mail nicht senden.",
    "Ich schicke die Mail, sobald du es bestätigst.",
    "Hier der Entwurf für die Mail an Anna:\n\nHallo Anna, …",
    "Der Drucker läuft wieder.",
    "Soll ich das an anna@firma.de schicken?",
    "Die Adresse von Anna ist anna@firma.de.",
  ]) assert.equal(claimsEmailSent(no), false, no);
});

/** LLM, das zuerst ohne Tool „Mail ist raus“ behauptet; `then` bestimmt, was es nach dem Korrekturhinweis tut. */
function bluffLlm(then: "sends" | "bluffs" | "retracts", requests: ChatRequest[] = []): Llm {
  const args = '{"to":["a@x.de"],"subject":"Hi","body":"Text"}';
  const reply = (message: object) => ({ id: "x", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, message, finish_reason: "stop", logprobs: null }] }) as ChatCompletion;
  return {
    embed: async () => [],
    listModels: async () => [],
    async chat(req) {
      requests.push(structuredClone(req));
      const warned = req.messages.some((m) => m.role === "system" && /keine E-Mail verschickt/.test(String(m.content)));
      const results = req.messages.filter((m) => m.role === "tool");
      if (results.length > 0) return reply({ role: "assistant", content: "Die Mail ist raus.", refusal: null });
      if (!warned || then === "bluffs") return reply({ role: "assistant", content: "Die Mail ist raus.", refusal: null });
      if (then === "retracts") return reply({ role: "assistant", content: "Entschuldigung, da ist nichts rausgegangen.", refusal: null });
      return reply({ role: "assistant", content: null, refusal: null, tool_calls: [{ id: "c0", type: "function", function: { name: "email_send", arguments: args } }] });
    },
  };
}

test("runAgent: behauptet das Modell einen Versand ohne email_send, bekommt es einen Hinweis und verschickt dann wirklich", async () => {
  const mailer = fakeMailer();
  const requests: ChatRequest[] = [];
  const out = await runAgent({ sql: fakeSql().sql, llm: bluffLlm("sends", requests), settings, mailer, loadToolbox: noTools }, { ...input, agent });
  assert.equal(mailer.sent.length, 1);
  assert.equal(out.text, "Die Mail ist raus.");
  assert.deepEqual(out.tools.map((t) => [t.name, t.ok]), [["email_send", true]]);
  assert.equal(requests.length, 3);
});

test("runAgent: Korrektur durch das Modell wird übernommen, bleibt die Behauptung, hängt ein Hinweis an", async () => {
  const retract = await runAgent({ sql: fakeSql().sql, llm: bluffLlm("retracts"), settings, mailer: fakeMailer(), loadToolbox: noTools }, { ...input, agent });
  assert.equal(retract.text, "Entschuldigung, da ist nichts rausgegangen.");

  const mailer = fakeMailer();
  const bluff = await runAgent({ sql: fakeSql().sql, llm: bluffLlm("bluffs"), settings, mailer, loadToolbox: noTools }, { ...input, agent });
  assert.equal(mailer.sent.length, 0);
  assert.match(bluff.text, /^Die Mail ist raus\.\n\n⚠️ Hinweis: Es wurde keine E-Mail verschickt\.$/);
});

test("runAgent: Fehler von email_send fließt in den Hinweis ein, wenn das Modell trotzdem Erfolg meldet", async () => {
  const llm: Llm = {
    embed: async () => [],
    listModels: async () => [],
    async chat(req) {
      const failed = req.messages.some((m) => m.role === "tool");
      const message = failed
        ? { role: "assistant", content: "Die Mail ist raus.", refusal: null }
        : { role: "assistant", content: null, refusal: null, tool_calls: [{ id: "c0", type: "function", function: { name: "email_send", arguments: '{"to":["kaputt"],"subject":"Hi","body":"Text"}' } }] };
      return { id: "x", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, message, finish_reason: "stop", logprobs: null }] } as ChatCompletion;
    },
  };
  const out = await runAgent({ sql: undefined as never, llm, settings, mailer: fakeMailer(), loadToolbox: noTools }, { ...input, agent });
  assert.match(out.text, /⚠️ Hinweis: Es wurde keine E-Mail verschickt \(.*keine gültige E-Mail-Adresse.*\)\.$/s);
});

test("optionalSenderNameSchema: leer wird null, sonst getrimmt, ohne Zeilenumbrüche und höchstens 100 Zeichen", () => {
  assert.equal(optionalSenderNameSchema.parse(""), null);
  assert.equal(optionalSenderNameSchema.parse("   "), null);
  assert.equal(optionalSenderNameSchema.parse(null), null);
  assert.equal(optionalSenderNameSchema.parse("  Anna Muster | IT  "), "Anna Muster | IT");
  assert.equal(optionalSenderNameSchema.safeParse("Anna\r\nBcc: x@evil.de").success, false);
  assert.equal(optionalSenderNameSchema.safeParse("x".repeat(101)).success, false);
  assert.equal(optionalSenderNameSchema.safeParse(42).success, false);
});

test("emailSenderName: eigener Absendername, sonst der Name des Agenten", () => {
  assert.equal(emailSenderName({ name: "IT-Support", emailSenderName: null }), "IT-Support");
  assert.equal(emailSenderName({ name: "IT-Support", emailSenderName: "  " }), "IT-Support");
  assert.equal(emailSenderName({ name: "IT-Support" }), "IT-Support");
  assert.equal(emailSenderName({ name: "IT-Support", emailSenderName: "Helpdesk Firma" }), "Helpdesk Firma");
});

test("runAgent: eigener Absendername steht im From, in der Fußzeile und im Prompt", async () => {
  const mailer = fakeMailer();
  const requests: ChatRequest[] = [];
  await runAgent(
    { sql: fakeSql().sql, llm: emailLlm('{"to":["a@x.de"],"subject":"Hi","body":"Text"}', requests), settings, mailer, loadToolbox: noTools },
    { ...input, agent: { ...agent, name: "IT-Support", emailSenderName: "Helpdesk Firma" } },
  );
  assert.deepEqual(mailer.sent[0]!.from, { name: "Helpdesk Firma", address: "it@firma.de" });
  assert.match(mailer.sent[0]!.text, /Diese E-Mail hat Helpdesk Firma verschickt/);
  assert.match(String(requests[0]!.messages[0]!.content), /erscheinst du als Absender „Helpdesk Firma“/);
  // Ohne eigenen Namen: Name des Agenten, kein Hinweis im Prompt
  const plain: ChatRequest[] = [];
  const mailer2 = fakeMailer();
  await runAgent({ sql: fakeSql().sql, llm: emailLlm('{"to":["a@x.de"],"subject":"Hi","body":"Text"}', plain), settings, mailer: mailer2, loadToolbox: noTools }, { ...input, agent: { ...agent, name: "IT-Support" } });
  assert.equal(mailer2.sent[0]!.from.name, "IT-Support");
  assert.doesNotMatch(String(plain[0]!.messages[0]!.content), /als Absender/);
});

test("runAgent ohne E-Mail-Kontext protokolliert ohne Nutzer", async () => {
  const mailer = fakeMailer();
  const db = fakeSql();
  const { email: _unused, ...withoutCtx } = input;
  await runAgent({ sql: db.sql, llm: emailLlm('{"to":["a@x.de"],"subject":"Hi","body":"Text"}'), settings, mailer, loadToolbox: noTools }, { ...withoutCtx, agent });
  assert.equal(mailer.sent.length, 1);
  assert.ok(!db.queries[1]!.values.includes("u1"));
});

// ---- sendAgentEmail: Blockaden und Fehler -------------------------------------------------------

const sender = { id: "a1", name: "IT", email: "it@firma.de" };
const sendInput = { to: ["a@firma.de"], cc: [], replyTo: null, subject: "Hi", body: "Text" };
const statusOf = (db: FakeSql) => db.queries.find((q) => q.text.includes("insert into emails"))?.values;

test("sendAgentEmail blockiert nicht erlaubte Domains und protokolliert", async () => {
  const mailer = fakeMailer();
  const db = fakeSql();
  const deps = { sql: db.sql, mailer, settings: { get: () => ({ mail: { ...mail, allowedRecipientDomains: ["firma.de"] } }) } as never };
  await assert.rejects(sendAgentEmail(deps, sender, { ...sendInput, to: ["a@firma.de"], cc: ["x@evilfirma.de"] }, emailCtx), (e) => e instanceof EmailInputError && /x@evilfirma\.de.*firma\.de/.test(e.message));
  assert.equal(mailer.sent.length, 0);
  assert.ok(statusOf(db)!.includes("blocked"));
  // Subdomains sind erlaubt
  await sendAgentEmail(deps, sender, { ...sendInput, to: ["a@sub.firma.de"] }, emailCtx);
  assert.equal(mailer.sent.length, 1);
});

test("sendAgentEmail: Stunden- und Tageslimit", async () => {
  const limited = (counts: { hour: number; day: number }) => {
    const db = fakeSql(counts);
    const mailer = fakeMailer();
    return { db, mailer, deps: { sql: db.sql, mailer, settings: { get: () => ({ mail: { ...mail, maxPerAgentPerHour: 3, maxPerAgentPerDay: 10 } }) } as never } };
  };
  for (const [counts, pattern] of [[{ hour: 3, day: 3 }, /3 E-Mails pro Stunde/], [{ hour: 1, day: 10 }, /10 E-Mails pro Tag/]] as const) {
    const t = limited(counts);
    await assert.rejects(sendAgentEmail(t.deps, sender, sendInput, emailCtx), (e) => e instanceof EmailInputError && pattern.test(e.message));
    assert.equal(t.mailer.sent.length, 0);
    assert.ok(statusOf(t.db)!.includes("blocked"));
  }
  const t = limited({ hour: 2, day: 9 });
  await sendAgentEmail(t.deps, sender, sendInput, emailCtx);
  assert.equal(t.mailer.sent.length, 1);
});

test("sendAgentEmail: SMTP-Fehler → failed + EmailSendError, callEmailTool formuliert es für das Modell", async () => {
  const db = fakeSql();
  const mailer: Mailer = { send: async () => Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNECTION", originalCode: "ECONNREFUSED" })), verify: async () => {} };
  const deps = { sql: db.sql, mailer, settings };
  await assert.rejects(sendAgentEmail(deps, sender, sendInput, emailCtx), (e) => e instanceof EmailSendError && /nicht erreichbar/.test(e.message));
  assert.ok(statusOf(db)!.includes("failed"));
  const text = await callEmailTool(deps, sender, emailCtx, JSON.stringify({ to: ["a@x.de"], subject: "Hi", body: "Text" }));
  assert.match(text, /^Fehler: Der Mail-Dienst ist nicht erreichbar.*Die Mail wurde nicht verschickt\.$/);
});

test("describeSmtpError", () => {
  assert.match(describeSmtpError(Object.assign(new Error("x"), { code: "ESOCKET", originalCode: "ENOTFOUND" })), /nicht erreichbar/);
  assert.match(describeSmtpError(Object.assign(new Error("x"), { code: "ETIMEDOUT" })), /Zeitüberschreitung/);
  assert.match(describeSmtpError(Object.assign(new Error("x"), { responseCode: 550, response: "550 5.7.1 Relay access denied" })), /abgelehnt \(SMTP 550\): 550 5\.7\.1 Relay access denied/);
  assert.match(describeSmtpError(Object.assign(new Error("x"), { responseCode: 451, response: "451 try later" })), /vorübergehend abgelehnt \(SMTP 451\)/);
  assert.equal(describeSmtpError(new Error("komisch")), "komisch");
  assert.equal(describeSmtpError("text"), "text");
});

// ---- createSmtpMailer gegen einen Mini-SMTP-Server -------------------------------------------------

type Received = { commands: string[]; data: string };

function startSmtpServer(received: Received[]): Promise<Server> {
  const server = createServer((socket: Socket) => {
    const current: Received = { commands: [], data: "" };
    received.push(current);
    let inData = false;
    let buffer = "";
    const reply = (line: string) => socket.write(`${line}\r\n`);
    reply("220 test ESMTP");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end < 0) return;
          current.data = buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          inData = false;
          reply("250 2.0.0 queued as TEST1");
          continue;
        }
        const nl = buffer.indexOf("\r\n");
        if (nl < 0) return;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        current.commands.push(line);
        const verb = line.split(/[\s:]/)[0]!.toUpperCase();
        if (verb === "EHLO") socket.write("250-test\r\n250 8BITMIME\r\n");
        else if (verb === "DATA") {
          inData = true;
          reply("354 go ahead");
        } else if (verb === "QUIT") {
          reply("221 bye");
          socket.end();
        } else reply("250 ok");
      }
    });
    socket.on("error", () => {});
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

test("createSmtpMailer liefert per SMTP aus", async () => {
  const received: Received[] = [];
  const server = await startSmtpServer(received);
  try {
    const mailer = createSmtpMailer(`smtp://127.0.0.1:${(server.address() as AddressInfo).port}`, "0.8.4");
    await mailer.verify();
    const { messageId } = await mailer.send({
      from: { name: "IT-Support", address: "it@firma.de" },
      to: ["anna@firma.de"],
      cc: ["chef@firma.de"],
      replyTo: "ich@firma.de",
      subject: "Größe: Ärger mit dem Drucker",
      text: "Hallo Anna,\n\n.einzelner Punkt am Zeilenanfang\n\nGruß",
    });
    assert.match(messageId, /^<.+@.+>$/);

    const mailSession = received.find((r) => r.data)!;
    assert.ok(mailSession.commands.includes("MAIL FROM:<it@firma.de>"), mailSession.commands.join(" | "));
    assert.ok(mailSession.commands.includes("RCPT TO:<anna@firma.de>"));
    assert.ok(mailSession.commands.includes("RCPT TO:<chef@firma.de>"));
    assert.match(mailSession.data, /^From: "IT-Support" <it@firma\.de>$/m);
    assert.match(mailSession.data, /^To: anna@firma\.de$/m);
    assert.match(mailSession.data, /^Cc: chef@firma\.de$/m);
    assert.match(mailSession.data, /^Reply-To: ich@firma\.de$/m);
    assert.match(mailSession.data, /^Auto-Submitted: auto-generated$/m);
    assert.match(mailSession.data, /^X-Mailer: AgentHelper by Zorma 0\.8\.4$/m);
    assert.match(mailSession.data, /^Subject: =\?UTF-8\?/m);
    assert.match(mailSession.data, /Content-Type: text\/plain/);
    assert.doesNotMatch(mailSession.data, /^Bcc:/mi);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("createSmtpMailer: nicht erreichbarer Dienst wird verständlich beschrieben", async () => {
  const mailer = createSmtpMailer("smtp://127.0.0.1:1");
  await assert.rejects(mailer.verify(), (e) => /nicht erreichbar/.test(describeSmtpError(e)));
});

test("sendAgentEmail: reply_to muss bei gesetzter Domain-Liste passen", async () => {
  const mailer = fakeMailer();
  const db = fakeSql();
  const deps = { sql: db.sql, mailer, settings: { get: () => ({ mail: { ...mail, allowedRecipientDomains: ["firma.de"] } }) } as never };
  await assert.rejects(sendAgentEmail(deps, sender, { ...sendInput, replyTo: "x@evil.com" }, emailCtx), (e) => e instanceof EmailInputError);
  assert.equal(mailer.sent.length, 0);
});

test("emailPrompt: Erinnerungsläufe fragen nicht nach, sondern verlangen einen ausdrücklichen Auftrag", () => {
  assert.match(emailPrompt("it@firma.de", "Anna", null), /frag, ob es so rausgehen soll/);
  const scheduled = emailPrompt("it@firma.de", "Anna", null, true);
  assert.doesNotMatch(scheduled, /frag, ob es so rausgehen soll/);
  assert.match(scheduled, /Text der Erinnerung ausdrücklich eine E-Mail verlangt/);
});
