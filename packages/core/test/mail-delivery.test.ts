import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createDeliveryTracker,
  DeliveryRetryError,
  describeDeliveryProblem,
  overallDeliveryState,
  parseMailLog,
  planDeliveryUpdates,
  retryDelivery,
  type DeliveryRow,
  type TrackedMail,
} from "../src/index.ts";
import type { Sql } from "../src/index.ts";

// Auszug aus einem echten Log: Der Empfänger-Server weist die IP wegen Spamhaus ab.
const LOG = `
postfix/postlog: starting the Postfix mail system
Dec 10 20:01:10 agentichelp postfix/master[1]: daemon started -- version 3.10.15, configuration /etc/postfix
Dec 10 20:03:23 agentichelp postfix/smtpd[390]: connect from zorma-server-1.zorma_default[172.18.0.4]
Dec 10 20:03:24 agentichelp postfix/smtpd[390]: 128E480627: client=zorma-server-1.zorma_default[172.18.0.4]
Dec 10 20:03:24 agentichelp postfix/cleanup[413]: 128E480627: message-id=<784d8af4-24ef-0776-9307-9b6f953cde4b@agents.wasserdurstig.de>
Dec 10 20:03:24 agentichelp postfix/qmgr[374]: 128E480627: from=<robin@agents.wasserdurstig.de>, size=858, nrcpt=1 (queue active)
Dec 10 20:03:27 agentichelp postfix/smtp[414]: Trusted TLS connection established to mail.bergische-woelffe.de[5.253.244.132]:25: TLSv1.3 with cipher TLS_AES_256_GCM_SHA384 (256/256 bits)
Dec 10 20:03:27 agentichelp postfix/smtp[414]: 128E480627: to=<privat@robin-w.de>, relay=mail.bergische-woelffe.de[5.253.244.132]:25, delay=4, delays=0.08/0.07/3.8/0.03, dsn=5.7.1, status=bounced (host mail.bergische-woelffe.de[5.253.244.132] said: 550 5.7.1 Service unavailable; client [87.169.83.161] blocked using zen.spamhaus.org (in reply to RCPT TO command))
Dec 10 20:03:27 agentichelp postfix/cleanup[413]: F32108062B: message-id=<20261210200327.F32108062B@agentichelp.wasserdurstig.de>
Dec 10 20:03:27 agentichelp postfix/qmgr[374]: F32108062B: from=<>, size=3130, nrcpt=1 (queue active)
Dec 10 20:03:27 agentichelp postfix/bounce[416]: 128E480627: sender non-delivery notification: F32108062B
Dec 10 20:03:28 agentichelp postfix/qmgr[374]: 128E480627: removed
Dec 10 20:03:58 agentichelp postfix/smtp[414]: connect to agents.wasserdurstig.de[5.180.255.141]:25: Operation timed out
Dec 10 20:03:58 agentichelp postfix/smtp[414]: F32108062B: to=<robin@agents.wasserdurstig.de>, relay=none, delay=30, delays=0/0/30/0, dsn=4.4.1, status=deferred (connect to agents.wasserdurstig.de[5.180.255.141]:25: Operation timed out)
`;

const MID = "<784d8af4-24ef-0776-9307-9b6f953cde4b@agents.wasserdurstig.de>";

test("parseMailLog: erkennt Einlieferung, Abweisung und Verzögerung", () => {
  const events = parseMailLog(LOG);
  assert.deepEqual(events[0], { kind: "message-id", queueId: "128E480627", messageId: MID });
  const bounced = events.find((e) => e.kind === "delivery" && e.queueId === "128E480627");
  assert.ok(bounced && bounced.kind === "delivery");
  assert.equal(bounced.recipient, "privat@robin-w.de");
  assert.equal(bounced.status, "bounced");
  assert.equal(bounced.dsn, "5.7.1");
  assert.equal(bounced.relay, "mail.bergische-woelffe.de[5.253.244.132]:25");
  assert.match(bounced.detail ?? "", /blocked using zen\.spamhaus\.org/);
  const deferred = events.find((e) => e.kind === "delivery" && e.queueId === "F32108062B");
  assert.ok(deferred && deferred.kind === "delivery");
  assert.equal(deferred.status, "deferred");
  assert.equal(deferred.dsn, "4.4.1");
  assert.equal(deferred.relay, "none");
  // Zeilen ohne Queue-ID (connect, TLS, daemon started) und qmgr/bounce erzeugen nichts
  assert.equal(events.length, 4);
});

test("parseMailLog: zugestellt, orig_to, abgelaufen, angeschnittene erste Zeile", () => {
  const events = parseMailLog(
    [
      "ter=1.0/0.5, relay=x",
      "Dec 10 20:00:00 h postfix/smtp[1]: AB12CD34EF: to=<Anna@Firma.de>, orig_to=<alias@firma.de>, relay=mx.firma.de[1.2.3.4]:25, delay=1, delays=1/0/0/0, dsn=2.0.0, status=sent (250 2.0.0 Ok: queued as 99)",
      "Dec 10 20:00:01 h postfix/qmgr[1]: AB12CD34EF: from=<a@b.de>, status=expired, returned to sender",
      "Dec 10 20:00:02 h postfix-mail/smtp[1]: 4dRxyz0Pq5z1abc: to=<x@y.de>, relay=none, delay=0, dsn=5.1.1, status=bounced (User unknown)",
    ].join("\n"),
  );
  assert.equal(events.length, 3);
  assert.deepEqual(events[0], { kind: "delivery", queueId: "AB12CD34EF", recipient: "anna@firma.de", status: "delivered", dsn: "2.0.0", detail: "250 2.0.0 Ok: queued as 99", relay: "mx.firma.de[1.2.3.4]:25" });
  assert.deepEqual(events[1], { kind: "expired", queueId: "AB12CD34EF" });
  assert.equal(events[2]?.kind === "delivery" && events[2].queueId, "4dRxyz0Pq5z1abc");
});

const mail = (over: Partial<TrackedMail> = {}): TrackedMail => ({ id: "m1", messageId: MID, queueId: null, ...over });

test("planDeliveryUpdates: ordnet über die Message-ID zu und speichert das Ergebnis", () => {
  const plan = planDeliveryUpdates(parseMailLog(LOG), [mail()], []);
  assert.deepEqual(plan.links, [{ emailId: "m1", queueId: "128E480627" }]);
  assert.equal(plan.upserts.length, 1);
  assert.equal(plan.upserts[0]?.recipient, "privat@robin-w.de");
  assert.equal(plan.upserts[0]?.status, "bounced");
});

test("planDeliveryUpdates: idempotent – zweiter Durchlauf ändert nichts", () => {
  const events = parseMailLog(LOG);
  const first = planDeliveryUpdates(events, [mail()], []);
  const second = planDeliveryUpdates(events, [mail({ queueId: "128E480627" })], first.upserts);
  assert.deepEqual(second, { links: [], upserts: [] });
});

test("planDeliveryUpdates: bekannte Queue-ID genügt, die Einlieferungszeile darf fehlen", () => {
  const log = LOG.split("\n").filter((l) => !l.includes("cleanup[413]: 128E480627")).join("\n");
  const plan = planDeliveryUpdates(parseMailLog(log), [mail({ queueId: "128E480627" })], []);
  assert.equal(plan.links.length, 0);
  assert.equal(plan.upserts[0]?.status, "bounced");
});

test("planDeliveryUpdates: verzögert → zugestellt; Mails ohne Zuordnung werden ignoriert", () => {
  const log = [
    "Dec 10 20:00:00 h postfix/cleanup[1]: AAAAAAAAAA: message-id=<a@x>",
    "Dec 10 20:00:01 h postfix/smtp[1]: AAAAAAAAAA: to=<p@q.de>, relay=none, delay=1, dsn=4.4.1, status=deferred (connect to q.de[1.1.1.1]:25: Connection timed out)",
    "Dec 10 20:05:00 h postfix/smtp[1]: AAAAAAAAAA: to=<p@q.de>, relay=mx.q.de[1.1.1.1]:25, delay=300, dsn=2.0.0, status=sent (250 Ok)",
    "Dec 10 20:05:01 h postfix/smtp[1]: BBBBBBBBBB: to=<fremd@q.de>, relay=none, delay=1, dsn=2.0.0, status=sent (250 Ok)",
  ].join("\n");
  const events = parseMailLog(log);
  const plan = planDeliveryUpdates(events, [mail({ id: "m2", messageId: "<a@x>" })], []);
  assert.deepEqual(plan.upserts.map((r) => [r.recipient, r.status]), [["p@q.de", "delivered"]]);

  // Zwischenstand wird überschrieben, wenn der Fall später ausgeht
  const deferredOnly = planDeliveryUpdates(events.slice(0, 2), [mail({ id: "m2", messageId: "<a@x>" })], []);
  assert.equal(deferredOnly.upserts[0]?.status, "deferred");
  const final = planDeliveryUpdates(events, [mail({ id: "m2", messageId: "<a@x>", queueId: "AAAAAAAAAA" })], deferredOnly.upserts);
  assert.equal(final.upserts[0]?.status, "delivered");
});

test("planDeliveryUpdates: abgelaufene verzögerte Zustellung gilt als zurückgewiesen", () => {
  const existing: DeliveryRow[] = [{ emailId: "m1", recipient: "a@b.de", status: "deferred", dsn: "4.4.1", detail: "timed out", relay: "none" }];
  const plan = planDeliveryUpdates([{ kind: "expired", queueId: "Q1" }], [mail({ queueId: "Q1" })], existing);
  assert.equal(plan.upserts[0]?.status, "bounced");
  assert.match(plan.upserts[0]?.detail ?? "", /timed out – Zustellung aufgegeben/);
});

test("overallDeliveryState", () => {
  const row = (recipient: string, status: "delivered" | "deferred" | "bounced") => ({ recipient, status });
  assert.equal(overallDeliveryState(["a@b.de"], []), "pending");
  assert.equal(overallDeliveryState(["a@b.de"], [row("a@b.de", "delivered")]), "delivered");
  assert.equal(overallDeliveryState(["a@b.de", "c@d.de"], [row("a@b.de", "delivered")]), "pending");
  assert.equal(overallDeliveryState(["a@b.de", "c@d.de"], [row("a@b.de", "delivered"), row("c@d.de", "deferred")]), "deferred");
  assert.equal(overallDeliveryState(["a@b.de", "c@d.de"], [row("a@b.de", "bounced"), row("c@d.de", "deferred")]), "bounced");
});

test("describeDeliveryProblem: bekannte Ursachen", () => {
  const spam = describeDeliveryProblem("host mx[1.2.3.4]:25 said: 550 5.7.1 Service unavailable; client [87.169.83.161] blocked using zen.spamhaus.org", "5.7.1");
  assert.match(spam ?? "", /Blockliste/);
  assert.match(describeDeliveryProblem("connect to x.de[1.1.1.1]:25: Operation timed out", "4.4.1") ?? "", /Port 25/);
  assert.match(describeDeliveryProblem("host mx said: 550 5.1.1 <a@b.de>: Recipient address rejected: User unknown", "5.1.1") ?? "", /gibt es nicht/);
  assert.match(describeDeliveryProblem("Host or domain name not found. Name service error for name=x type=A", "5.4.4") ?? "", /Domain/);
  assert.match(describeDeliveryProblem("550 5.7.26 This mail is unauthenticated, SPF fail", "5.7.26") ?? "", /SPF/);
  assert.equal(describeDeliveryProblem("250 2.0.0 Ok: queued as 99", "2.0.0"), null);
  assert.equal(describeDeliveryProblem(null, null), null);
});

// ---- Abruf --------------------------------------------------------------------------------------

const noSql = (() => {
  throw new Error("kein Datenbankzugriff erwartet");
}) as unknown as Sql;

test("createDeliveryTracker: ruft das Log mit Anmeldung ab und merkt sich den Erfolg", async () => {
  const seen: { url: string; auth: string | null }[] = [];
  const tracker = createDeliveryTracker({
    sql: noSql,
    url: "http://mail:8026/cgi-bin/maillog",
    token: "geheim",
    fetchImpl: (async (url: string, init: RequestInit) => {
      seen.push({ url, auth: new Headers(init.headers).get("authorization") });
      return new Response("nichts Auswertbares\n", { status: 200 });
    }) as unknown as typeof fetch,
  });
  const status = await tracker.sync();
  assert.equal(status.enabled, true);
  assert.equal(status.error, null);
  assert.ok(status.lastSyncAt);
  assert.deepEqual(seen, [{ url: "http://mail:8026/cgi-bin/maillog", auth: `Basic ${Buffer.from("zorma:geheim").toString("base64")}` }]);
});

test("createDeliveryTracker: Fehler landen im Status, ohne zu werfen", async () => {
  const make = (fetchImpl: typeof fetch) => createDeliveryTracker({ sql: noSql, url: "http://mail:8026/x", token: "t", fetchImpl });
  assert.match((await make((async () => new Response("", { status: 401 })) as unknown as typeof fetch).sync()).error ?? "", /lehnt die Anmeldung ab/);
  assert.match((await make((async () => new Response("", { status: 404 })) as unknown as typeof fetch).sync()).error ?? "", /älteren Version/);
  const refused = make((async () => {
    throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  }) as unknown as typeof fetch);
  const status = await refused.sync();
  assert.match(status.error ?? "", /nicht erreichbar/);
  assert.equal(status.lastSyncAt, null);
});

test("createDeliveryTracker: „off“ schaltet ab", async () => {
  const tracker = createDeliveryTracker({ sql: noSql, url: "off", token: "t", fetchImpl: (async () => assert.fail("kein Abruf erwartet")) as unknown as typeof fetch });
  tracker.start();
  assert.deepEqual(await tracker.sync(), { enabled: false, lastSyncAt: null, error: null });
  tracker.stop();
});

// ---- Erneut zustellen -----------------------------------------------------------------------

test("createDeliveryTracker.retry: POST an die flush-Schnittstelle neben dem Log, mit Anmeldung", async () => {
  const seen: { url: string; method: string | undefined; auth: string | null }[] = [];
  const tracker = createDeliveryTracker({
    sql: noSql,
    url: "http://mail:8026/cgi-bin/maillog",
    token: "geheim",
    fetchImpl: (async (url: URL, init: RequestInit) => {
      seen.push({ url: String(url), method: init.method, auth: new Headers(init.headers).get("authorization") });
      return new Response("ok\n", { status: 200 });
    }) as unknown as typeof fetch,
  });
  await tracker.retry("B025638B455");
  assert.deepEqual(seen, [{ url: "http://mail:8026/cgi-bin/flush?id=B025638B455", method: "POST", auth: `Basic ${Buffer.from("zorma:geheim").toString("base64")}` }]);
});

test("createDeliveryTracker.retry: Fehler werden verständlich gemeldet", async () => {
  const make = (fetchImpl: typeof fetch, url = "http://mail:8026/cgi-bin/maillog") => createDeliveryTracker({ sql: noSql, url, token: "t", fetchImpl });
  const respond = (status: number, text = "") => make((async () => new Response(text, { status })) as unknown as typeof fetch);
  await assert.rejects(respond(401).retry("ABC123"), /lehnt die Anmeldung ab/);
  await assert.rejects(respond(404).retry("ABC123"), /älteren Version/);
  await assert.rejects(respond(500, "postqueue: fatal").retry("ABC123"), /HTTP 500.*postqueue: fatal/);
  const refused = make((async () => {
    throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  }) as unknown as typeof fetch);
  await assert.rejects(refused.retry("ABC123"), /nicht erreichbar/);
  await assert.rejects(make((async () => assert.fail("kein Abruf erwartet")) as unknown as typeof fetch, "off").retry("ABC123"), /abgeschaltet/);
});

/** Fake-Datenbank: Mail und gespeicherte Zustellergebnisse (vor und nach dem Abgleich mit dem Log). */
function retrySql(mail: object | undefined, before: { recipient: string; status: string }[], after = before) {
  let deliveries = 0;
  return (async (strings: TemplateStringsArray) => {
    const text = strings.join("?");
    if (text.includes("from emails")) return mail ? [mail] : [];
    if (text.includes("from email_deliveries")) return deliveries++ === 0 ? before : after;
    throw new Error(`Unerwartete Abfrage: ${text}`);
  }) as unknown as Sql;
}
const queued = { queueId: "B025638B455", status: "queued", direction: "outbound", toAddresses: ["anna@firma.de"], ccAddresses: [] };

test("retryDelivery: verzögerte Mail wird erneut zugestellt, danach gilt der neue Status", async () => {
  const calls: string[] = [];
  const tracker = { retry: async (id: string) => void calls.push(`retry ${id}`), sync: async () => (calls.push("sync"), { enabled: true, lastSyncAt: null, error: null }) };
  const sql = retrySql(queued, [{ recipient: "anna@firma.de", status: "deferred" }], [{ recipient: "anna@firma.de", status: "delivered" }]);
  assert.equal(await retryDelivery(sql, tracker, "e1", 0), "delivered");
  assert.deepEqual(calls, ["retry B025638B455", "sync"]);
});

test("retryDelivery: nur verzögerte Mails, unbekannte Mails und Fehler des Mail-Dienstes", async () => {
  const tracker = { retry: async () => assert.fail("kein Aufruf erwartet"), sync: async () => assert.fail("kein Sync erwartet") };
  const reject = (sql: Sql, status: number, pattern: RegExp, t: Pick<typeof tracker, "retry" | "sync"> = tracker) =>
    assert.rejects(retryDelivery(sql, t as never, "e1", 0), (e) => e instanceof DeliveryRetryError && e.httpStatus === status && pattern.test(e.message));
  await reject(retrySql(undefined, []), 404, /nicht gefunden/);
  await reject(retrySql(queued, []), 409, /Nur verzögerte/); // noch keine Rückmeldung
  await reject(retrySql(queued, [{ recipient: "anna@firma.de", status: "delivered" }]), 409, /Nur verzögerte/);
  await reject(retrySql({ ...queued, status: "failed" }, []), 409, /Nur verzögerte/);
  await reject(retrySql({ ...queued, queueId: null }, [{ recipient: "anna@firma.de", status: "deferred" }]), 409, /Nur verzögerte/);
  const broken = { retry: async () => Promise.reject(new Error("Der Mail-Dienst ist nicht erreichbar.")), sync: tracker.sync };
  await reject(retrySql(queued, [{ recipient: "anna@firma.de", status: "deferred" }]), 502, /nicht erreichbar/, broken);
});
