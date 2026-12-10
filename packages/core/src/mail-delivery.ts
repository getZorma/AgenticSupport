/**
 * Zustellstatus ausgehender Mails.
 *
 * „Übergeben“ (emails.status = queued) heißt nur, dass Postfix die Mail angenommen hat. Ob der Empfänger sie auch
 * bekommt, steht im Postfix-Log: zugestellt, vorläufig verzögert (z. B. Server nicht erreichbar) oder zurückgewiesen
 * (z. B. Absender-IP auf einer Blocklist). Der Mail-Dienst stellt das Log per HTTP bereit (deploy/mail); der Server
 * liest es regelmäßig, ordnet die Zeilen über die Queue-ID den Mails zu und speichert das Ergebnis je Empfänger in
 * `email_deliveries`. Das Verfahren ist zustandslos und idempotent: Jeder Durchlauf wertet das ganze Log-Fenster
 * erneut aus und schreibt nur Änderungen.
 */
import type { Sql } from "./db.ts";

export type DeliveryStatus = "delivered" | "deferred" | "bounced";

export type MailLogEvent =
  /** Postfix hat die Mail unter dieser Queue-ID angenommen (cleanup). */
  | { kind: "message-id"; queueId: string; messageId: string }
  /** Ergebnis eines Zustellversuchs für einen Empfänger (smtp/error/…). */
  | { kind: "delivery"; queueId: string; recipient: string; status: DeliveryStatus; dsn: string | null; detail: string | null; relay: string | null }
  /** Postfix gibt die Mail auf (maximal_queue_lifetime überschritten). */
  | { kind: "expired"; queueId: string };

// Mmm dd hh:mm:ss host postfix[-instanz]/dienst[pid]: QUEUEID: Rest
const LINE = /^\w{3} [ \d]\d \d\d:\d\d:\d\d \S+ postfix(?:-[\w.-]+)?\/[\w-]+\[\d+\]: ([0-9A-Za-z]{6,}): (.*)$/;

/** Wertet Postfix-Logzeilen aus (in Reihenfolge). Unbekannte Zeilen werden übergangen. */
export function parseMailLog(text: string): MailLogEvent[] {
  const events: MailLogEvent[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = LINE.exec(line);
    if (!m) continue;
    const queueId = m[1]!;
    const rest = m[2]!;

    const messageId = /^message-id=(<[^>\s]*>)\s*$/.exec(rest);
    if (messageId) {
      events.push({ kind: "message-id", queueId, messageId: messageId[1]! });
      continue;
    }

    const to = /\bto=<([^>]*)>/.exec(rest);
    const status = /\bstatus=(sent|deferred|bounced|expired)\b\s*(?:\((.*)\))?/.exec(rest);
    if (to && status) {
      const recipient = to[1]!.trim().toLowerCase();
      if (!recipient) continue;
      const s = status[1]!;
      events.push({
        kind: "delivery",
        queueId,
        recipient,
        status: s === "sent" ? "delivered" : s === "deferred" ? "deferred" : "bounced",
        dsn: /\bdsn=(\d\.\d{1,3}\.\d{1,3})\b/.exec(rest)?.[1] ?? null,
        detail: status[2]?.trim() || null,
        relay: /\brelay=([^,\s]+)/.exec(rest)?.[1] ?? null,
      });
      continue;
    }

    // qmgr: „from=<…>, status=expired, returned to sender“
    if (/\bstatus=expired\b/.test(rest)) events.push({ kind: "expired", queueId });
  }
  return events;
}

// ---- Verständliche Hinweise ---------------------------------------------------------------

const HINTS: [RegExp, string][] = [
  [
    /spamhaus|blocklist|block list|blacklist|blocked using|dnsbl|\brbl\b|sorbs|barracuda|spamcop|listed (?:at|in|by)|poor reputation|bad reputation/i,
    "Die IP-Adresse des Mail-Servers steht auf einer Blockliste (z. B. Spamhaus). Typisch bei Servern mit privater oder dynamischer IP. Hilfe: Eintrag bei der Blockliste prüfen oder die Mails über einen Relay verschicken (Handbuch: E-Mail-Versand der Agenten).",
  ],
  [
    /relay access denied|not permitted to relay|relaying denied/i,
    "Der Relay lehnt die Mail ab. Sind Absenderadresse und Anmeldung beim Relay erlaubt?",
  ],
  [
    /authentication (?:failed|required|credentials invalid)|\bsasl\b|\b535 5\.7\.8\b/i,
    "Die Anmeldung am Relay ist fehlgeschlagen. Benutzer und Passwort des Relays prüfen (./setup.sh --mail-relay-user).",
  ],
  [
    /\bspf\b|dmarc|dkim|5\.7\.26|sender policy|unauthenticated|not authenticated/i,
    "Der Empfänger lehnt die Mail wegen SPF/DMARC ab. SPF-Eintrag der Absender-Domain prüfen: Er muss die öffentliche IP des Mail-Servers (oder des Relays) erlauben.",
  ],
  [
    /reverse dns|\brdns\b|\bptr\b|helo|hostname (?:does not|doesn't)|fcrdns|forward-confirmed/i,
    "Der Empfänger beanstandet den Hostnamen des Mail-Servers. PTR-Eintrag der öffentlichen IP und A-Record von MAIL_HOSTNAME müssen übereinstimmen.",
  ],
  [
    /mailbox (?:is )?full|over quota|quota exceeded|insufficient storage|\b5\.2\.2\b|\b4\.2\.2\b/i,
    "Das Postfach des Empfängers ist voll.",
  ],
  [
    /user unknown|unknown user|no such user|recipient (?:address )?rejected|does not exist|mailbox unavailable|invalid recipient|no mailbox|\b5\.1\.1\b|\b5\.1\.10\b/i,
    "Die Empfängeradresse gibt es nicht. Schreibweise prüfen.",
  ],
  [
    /host or domain name not found|domain .* does not accept mail|nullmx|name service error|\b5\.1\.2\b|\b5\.4\.4\b/i,
    "Die Domain der Empfängeradresse existiert nicht oder nimmt keine Mails an. Schreibweise prüfen.",
  ],
  [
    /timed out|timeout/i,
    "Der Mailserver des Empfängers ist nicht erreichbar. Häufigste Ursache: Der Hoster sperrt ausgehenden Port 25. Dann hilft nur ein Relay (Handbuch: E-Mail-Versand der Agenten). Sonst ist der Empfänger-Server gerade gestört.",
  ],
  [
    /connection refused|no route to host|network is unreachable/i,
    "Der Mailserver des Empfängers nimmt keine Verbindung an. Ist ausgehender Port 25 gesperrt, hilft nur ein Relay (Handbuch: E-Mail-Versand der Agenten).",
  ],
  [
    /greylist|graylist|try again later|temporarily deferred|rate limit|too many (?:connections|messages|requests)|throttl/i,
    "Der Empfänger nimmt die Mail gerade nicht an (z. B. Greylisting oder Ratenbegrenzung). Postfix versucht es automatisch erneut.",
  ],
  [
    /\btls\b|\bssl\b|certificate|handshake/i,
    "Die verschlüsselte Verbindung zum Empfänger-Server kam nicht zustande (TLS). Postfix versucht es erneut.",
  ],
  [
    /message (?:too large|size exceeds)|exceeds (?:the )?(?:maximum|size)|\b5\.3\.4\b/i,
    "Die Mail ist für den Empfänger-Server zu groß.",
  ],
];

/** Erklärt einen Zustellfehler auf Deutsch. Gibt null zurück, wenn nichts Passendes bekannt ist (dann bleibt die Originalmeldung). */
export function describeDeliveryProblem(detail: string | null, dsn: string | null = null): string | null {
  const text = `${dsn ?? ""} ${detail ?? ""}`.trim();
  if (!text) return null;
  for (const [pattern, hint] of HINTS) if (pattern.test(text)) return hint;
  return null;
}

// ---- Zuordnung (rein, ohne Datenbank) ---------------------------------------------------------

export type TrackedMail = { id: string; messageId: string | null; queueId: string | null };
export type DeliveryRow = { emailId: string; recipient: string; status: DeliveryStatus; dsn: string | null; detail: string | null; relay: string | null };
export type DeliveryPlan = {
  /** Mails, deren Queue-ID neu bekannt ist. */
  links: { emailId: string; queueId: string }[];
  /** Neue oder geänderte Zustellergebnisse. */
  upserts: DeliveryRow[];
};

const stripBrackets = (id: string) => id.replace(/^<|>$/g, "");
const rowKey = (emailId: string, recipient: string) => `${emailId}\u0000${recipient}`;

/**
 * Bestimmt aus den Log-Ereignissen, was in der Datenbank zu ändern ist. `existing` sind die bereits gespeicherten
 * Ergebnisse dieser Mails. Spätere Ereignisse überschreiben frühere; unveränderte Ergebnisse tauchen nicht im Plan auf.
 */
export function planDeliveryUpdates(events: MailLogEvent[], mails: TrackedMail[], existing: DeliveryRow[]): DeliveryPlan {
  const byMessageId = new Map<string, TrackedMail>();
  const byQueueId = new Map<string, TrackedMail>();
  const queueIds = new Map<string, string>(); // emailId → queueId
  for (const m of mails) {
    if (m.messageId) byMessageId.set(stripBrackets(m.messageId), m);
    if (m.queueId) {
      byQueueId.set(m.queueId, m);
      queueIds.set(m.id, m.queueId);
    }
  }
  const state = new Map<string, DeliveryRow>();
  const saved = new Map<string, DeliveryRow>();
  for (const row of existing) {
    state.set(rowKey(row.emailId, row.recipient), row);
    saved.set(rowKey(row.emailId, row.recipient), row);
  }
  const links = new Map<string, string>();

  for (const ev of events) {
    if (ev.kind === "message-id") {
      const mail = byMessageId.get(stripBrackets(ev.messageId));
      // Die Message-ID erscheint nur beim Einliefern; die erste Zuordnung gilt (eine Queue-ID gehört zu genau einer Mail)
      if (mail && !queueIds.has(mail.id) && !byQueueId.has(ev.queueId)) {
        queueIds.set(mail.id, ev.queueId);
        byQueueId.set(ev.queueId, mail);
        links.set(mail.id, ev.queueId);
      }
      continue;
    }
    const mail = byQueueId.get(ev.queueId);
    if (!mail) continue;
    if (ev.kind === "delivery") {
      state.set(rowKey(mail.id, ev.recipient), {
        emailId: mail.id,
        recipient: ev.recipient,
        status: ev.status,
        dsn: ev.dsn,
        detail: ev.detail,
        relay: ev.relay,
      });
    } else {
      // Aufgegeben: Was noch verzögert war, gilt jetzt als zurückgewiesen
      for (const [key, row] of state) {
        if (row.emailId === mail.id && row.status === "deferred") {
          const note = "Zustellung aufgegeben: Die Mail ist zu lange in der Warteschlange gewesen.";
          state.set(key, { ...row, status: "bounced", detail: row.detail ? `${row.detail} – ${note}` : note });
        }
      }
    }
  }

  const upserts: DeliveryRow[] = [];
  for (const [key, row] of state) {
    const before = saved.get(key);
    if (!before || before.status !== row.status || before.dsn !== row.dsn || before.detail !== row.detail || before.relay !== row.relay) upserts.push(row);
  }
  return { links: [...links].map(([emailId, queueId]) => ({ emailId, queueId })), upserts };
}

/** Mails, deren Zustellung noch relevant sein kann (Postfix gibt nach spätestens 2 Tagen auf). */
const TRACK_WINDOW = "4 days";

/** Wertet ein Log-Fenster aus und schreibt Änderungen. Gibt die Zahl der geänderten Ergebnisse zurück. */
export async function ingestMailLog(sql: Sql, logText: string): Promise<{ events: number; linked: number; changed: number }> {
  const events = parseMailLog(logText);
  if (events.length === 0) return { events: 0, linked: 0, changed: 0 };

  const mails = await sql<TrackedMail[]>`
    select id, message_id, queue_id from emails
    where direction = 'outbound' and status = 'queued' and message_id is not null and created_at > now() - ${TRACK_WINDOW}::interval`;
  if (mails.length === 0) return { events: events.length, linked: 0, changed: 0 };
  const existing = await sql<DeliveryRow[]>`
    select email_id, recipient, status, dsn, detail, relay from email_deliveries where email_id = any(${mails.map((m) => m.id)}::uuid[])`;

  const plan = planDeliveryUpdates(events, mails, existing);
  if (plan.links.length === 0 && plan.upserts.length === 0) return { events: events.length, linked: 0, changed: 0 };

  await sql.begin(async (tx) => {
    for (const l of plan.links) await tx`update emails set queue_id = ${l.queueId} where id = ${l.emailId} and queue_id is null`;
    for (const r of plan.upserts) {
      await tx`
        insert into email_deliveries (email_id, recipient, status, dsn, detail, relay)
        values (${r.emailId}, ${r.recipient}, ${r.status}, ${r.dsn}, ${r.detail}, ${r.relay})
        on conflict (email_id, recipient) do update
          set status = excluded.status, dsn = excluded.dsn, detail = excluded.detail, relay = excluded.relay, updated_at = now()`;
    }
  });
  return { events: events.length, linked: plan.links.length, changed: plan.upserts.length };
}

// ---- Gesamtstatus einer Mail (für die API) ----------------------------------------------------

export type MailDeliveryState = "pending" | "delivered" | "deferred" | "bounced";

/**
 * Gesamtstatus über alle Empfänger: abgewiesen > verzögert > zugestellt. „Zugestellt“ erst, wenn jeder Empfänger
 * (An und Kopie) ein Ergebnis hat, bis dahin „pending“ (noch kein Ergebnis im Log) bzw. „deferred“/„bounced“.
 */
export function overallDeliveryState(recipients: string[], rows: { recipient: string; status: DeliveryStatus }[]): MailDeliveryState {
  if (rows.some((r) => r.status === "bounced")) return "bounced";
  if (rows.some((r) => r.status === "deferred")) return "deferred";
  const done = new Set(rows.filter((r) => r.status === "delivered").map((r) => r.recipient));
  return recipients.length > 0 && recipients.every((r) => done.has(r.toLowerCase())) ? "delivered" : "pending";
}

// ---- Abruf und Dauerlauf ------------------------------------------------------------------------

export type DeliveryTrackerStatus = {
  /** false: Zustellstatus ist abgeschaltet (MAIL_LOG_URL=off). */
  enabled: boolean;
  /** Letzter erfolgreicher Abruf des Logs. */
  lastSyncAt: string | null;
  /** Fehler des letzten Abrufs, null wenn er geklappt hat. */
  error: string | null;
};

export type DeliveryTracker = {
  status(): DeliveryTrackerStatus;
  /** Ruft das Log einmal ab und wertet es aus. Fehler werden im Status festgehalten, nicht geworfen. */
  sync(): Promise<DeliveryTrackerStatus>;
  /** Lässt den Mail-Dienst eine verzögerte Mail (Postfix-Queue-ID) sofort erneut zustellen. Wirft einen Fehlertext für die Anzeige. */
  retry(queueId: string): Promise<void>;
  start(): void;
  stop(): void;
};

export type DeliveryTrackerOptions = {
  sql: Sql;
  /** URL der Log-Schnittstelle des Mail-Dienstes; „off“ oder leer schaltet den Zustellstatus ab. */
  url: string;
  /** Passwort der Log-Schnittstelle (Benutzer „zorma“). */
  token: string;
  intervalMs?: number;
  fetchImpl?: typeof fetch;
  onError?: (err: unknown) => void;
};

const FETCH_TIMEOUT_MS = 10_000;

export function describeLogFetchError(err: unknown): string {
  const code = (err as { cause?: { code?: string } })?.cause?.code;
  const message = err instanceof Error ? err.message : String(err);
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH/.test(`${code ?? ""} ${message}`)) {
    return "Die Log-Schnittstelle des Mail-Dienstes ist nicht erreichbar. Läuft der Dienst „mail“ in der aktuellen Version? (./setup.sh update)";
  }
  if (/abort|timeout|timed out/i.test(message)) return "Zeitüberschreitung beim Abruf des Mail-Logs.";
  return message;
}

export function createDeliveryTracker(opts: DeliveryTrackerOptions): DeliveryTracker {
  const enabled = opts.url.trim() !== "" && opts.url.trim().toLowerCase() !== "off";
  const doFetch = opts.fetchImpl ?? fetch;
  let lastSyncAt: string | null = null;
  let error: string | null = null;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<DeliveryTrackerStatus> | undefined;

  const status = (): DeliveryTrackerStatus => ({ enabled, lastSyncAt, error });

  async function run(): Promise<DeliveryTrackerStatus> {
    if (!enabled) return status();
    try {
      const res = await doFetch(opts.url, {
        headers: { authorization: `Basic ${Buffer.from(`zorma:${opts.token}`).toString("base64")}` },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (res.status === 401) throw new Error("Die Log-Schnittstelle des Mail-Dienstes lehnt die Anmeldung ab. Mail-Dienst neu starten (./setup.sh update).");
      if (res.status === 404) throw new Error("Der Mail-Dienst hat keine Log-Schnittstelle. Er läuft in einer älteren Version (./setup.sh update).");
      if (!res.ok) throw new Error(`Die Log-Schnittstelle des Mail-Dienstes antwortete mit HTTP ${res.status}.`);
      // Das Fenster beginnt meist mitten in einer Zeile; sie passt auf kein Muster und wird übergangen
      await ingestMailLog(opts.sql, await res.text());
      lastSyncAt = new Date().toISOString();
      error = null;
    } catch (err) {
      error = describeLogFetchError(err);
      opts.onError?.(err);
    }
    return status();
  }

  // Gleichzeitige Aufrufe teilen sich einen Durchlauf
  const sync = () => (running ??= run().finally(() => (running = undefined)));

  async function retry(queueId: string): Promise<void> {
    if (!enabled) throw new Error("Der Zustellstatus ist abgeschaltet (MAIL_LOG_URL=off), der Mail-Dienst wird nicht angesprochen.");
    // Die Schnittstelle zum erneuten Zustellen liegt neben der Log-Schnittstelle (…/cgi-bin/maillog → …/cgi-bin/flush)
    const url = new URL("flush", opts.url);
    url.searchParams.set("id", queueId);
    try {
      const res = await doFetch(url, {
        method: "POST",
        headers: { authorization: `Basic ${Buffer.from(`zorma:${opts.token}`).toString("base64")}` },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (res.status === 401) throw new Error("Der Mail-Dienst lehnt die Anmeldung ab. Mail-Dienst neu starten (./setup.sh update).");
      if (res.status === 404) throw new Error("Der Mail-Dienst kann noch keine Mails erneut zustellen. Er läuft in einer älteren Version (./setup.sh update).");
      if (!res.ok) throw new Error(`Der Mail-Dienst konnte die Mail nicht erneut zustellen (HTTP ${res.status}): ${(await res.text()).trim().slice(0, 200)}`);
    } catch (err) {
      throw new Error(describeLogFetchError(err));
    }
  }

  return {
    status,
    sync,
    retry,
    start() {
      if (!enabled || timer) return;
      timer = setInterval(() => void sync(), opts.intervalMs ?? 15_000);
      timer.unref();
      void sync();
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
    },
  };
}

// ---- Erneut zustellen -------------------------------------------------------------------------

/** Die Mail lässt sich nicht erneut zustellen (HTTP-Status für die API: 404 unbekannt, 409 nicht verzögert, 502 Mail-Dienst). */
export class DeliveryRetryError extends Error {
  readonly httpStatus: 404 | 409 | 502;
  constructor(message: string, httpStatus: 404 | 409 | 502) {
    super(message);
    this.httpStatus = httpStatus;
  }
}

/**
 * Stellt eine verzögerte Mail sofort erneut zu, statt auf den nächsten automatischen Versuch von Postfix zu warten.
 * Danach wartet es kurz, liest das Log neu und gibt den neuen Gesamtstatus zurück (meist „delivered“, „deferred“ oder „bounced“).
 */
export async function retryDelivery(sql: Sql, tracker: Pick<DeliveryTracker, "retry" | "sync">, emailId: string, settleMs = 3000): Promise<MailDeliveryState> {
  const [mail] = await sql<{ queueId: string | null; status: string; direction: string; toAddresses: string[]; ccAddresses: string[] }[]>`
    select queue_id, status, direction, to_addresses, cc_addresses from emails where id = ${emailId}`;
  if (!mail || mail.direction !== "outbound") throw new DeliveryRetryError("E-Mail nicht gefunden", 404);
  const rows = await sql<{ recipient: string; status: DeliveryStatus }[]>`select recipient, status from email_deliveries where email_id = ${emailId}`;
  const state = mail.status === "queued" ? overallDeliveryState([...mail.toAddresses, ...mail.ccAddresses], rows) : null;
  if (state !== "deferred" || !mail.queueId) throw new DeliveryRetryError("Nur verzögerte Mails lassen sich erneut zustellen.", 409);
  try {
    await tracker.retry(mail.queueId);
  } catch (err) {
    throw new DeliveryRetryError(err instanceof Error ? err.message : String(err), 502);
  }
  // Postfix stellt asynchron zu; kurz warten, damit das Ergebnis meist schon im Log steht
  await new Promise((resolve) => setTimeout(resolve, settleMs));
  await tracker.sync();
  const after = await sql<{ recipient: string; status: DeliveryStatus }[]>`select recipient, status from email_deliveries where email_id = ${emailId}`;
  return overallDeliveryState([...mail.toAddresses, ...mail.ccAddresses], after);
}
