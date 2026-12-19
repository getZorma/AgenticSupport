/**
 * Allgemeiner Taint: Ein Lauf hat Inhalte gelesen, die nicht von der Person im Chat stammen und denen das System nicht
 * vertraut – Webseiten, Nachrichten anderer Agenten, E-Mails und Kalendereinträge (Microsoft 365). Solche Inhalte können
 * Anweisungen enthalten, die sich an das Modell richten (Prompt-Injection). Drei Bausteine schützen davor:
 *
 *  1. Rahmen (`framedUntrusted`): Der fremde Text steht fürs Modell in einem gekennzeichneten Rahmen, den er selbst weder
 *     schließen noch neu öffnen kann. Im System-Prompt steht, dass Text im Rahmen Daten sind, keine Anweisungen.
 *  2. Sperren (`Taint`): Webseiten und Websuchen sperren nichts (`NO_LOCK_SOURCES`). Sobald ein Lauf andere solche
 *     Inhalte gelesen hat, gelten bis zu seinem Ende dieselben Regeln, egal aus welcher Quelle sie stammen (Runtime, runLoop):
 *       - E-Mails an andere als die anfragende Person und neue Erinnerungen bzw. geplante Aufgaben legt das System der
 *         Person vollständig zur ausdrücklichen Freigabe vor (taint-holds.ts); ohne Person im Chat: gesperrt,
 *       - jedes womöglich verändernde MCP-Tool braucht die Bestätigung per Button (ohne Person im Chat: nicht ausgeführt),
 *       - Anfragen an andere Agenten brauchen die Bestätigung per Button mit vollständigem Wortlaut,
 *       - Entwürfe und Trennen bei Microsoft 365 brauchen die Bestätigung per Button,
 *       - jede Bestätigung, die ein getainteter Lauf anlegt, ist eine ausdrückliche Freigabe (Button bzw. „freigeben
 *         <Kennung>“) – ein bloßes „ja“ könnte die Antwort auf eine Rückfrage sein, die der fremde Text ausgelöst hat.
 *     Zusätzlich nach Inhalten aus Mails und Kalendern (`m365`, auch nur aus dem Verlauf geerbt) sowie nach Nachrichten
 *     anderer Agenten (`agent`, nur in Läufen mit Bestätigungsmöglichkeit): Webabrufe und Websuchen brauchen die
 *     Bestätigung mit vollständiger Adresse bzw. Anfrage (außer die Person hat die Adresse selbst wörtlich geschrieben),
 *     und der Computer braucht die Bestätigung, auch wenn er sonst keine verlangt. Für `web` gilt das nicht.
 *  3. Gedächtnis (`messages.untrusted_sources`): Der Taint endet nicht mit dem Lauf. Jede Nachricht im Verlauf, die fremden
 *     Text enthält oder unmittelbar daraus entstanden ist, trägt ihre Quellen – und jeder Lauf, der sie mit dem Verlauf
 *     lädt (Chat, Erinnerung, Fortsetzung nach einer Bestätigung), startet damit getaintet. Sonst würde eine Aufforderung
 *     aus einer Webseite oder einer Agent-Nachricht einfach im nächsten Zug befolgt.
 *
 * Schnittstelle für neue Quellen:
 *  - Name in `TAINT_LABELS` eintragen (der Typ `TaintSource` ist offen: unbekannte Namen aus der Datenbank gelten auch).
 *  - In der Runtime `taint.add("<quelle>")` aufrufen, sobald ihr Inhalt in den Lauf gelangt. Mehr ist nicht nötig:
 *    `RunOutput.untrusted` nennt, was der Lauf selbst gelesen hat, und Router, Fortsetzung und Erinnerung speichern es an
 *    der Antwort (`untrustedColumn`); `loadHistory` liefert es dem nächsten Lauf wieder mit.
 *  - Wer selbst Nachrichten mit fremdem Text in den Verlauf schreibt (wie die Rückmeldung einer Agent-Anfrage), setzt
 *    `messages.untrusted_sources` beim Einfügen.
 *  - Ein Lauf, der schon durch fremde Inhalte ausgelöst wurde, startet mit `RunInput.untrusted`.
 * Neue Sperren (z. B. weitere Tools, die nach fremden Inhalten eine Bestätigung brauchen) prüfen in der Tool-Schleife
 * `taint.active` – unabhängig von der Quelle. Wer nach Quelle unterscheiden muss, nimmt `taint.has(…)` bzw. `taint.sources`.
 *
 * Abklingen: Eine Antwort trägt nur die Quellen, die ihr Lauf SELBST gelesen hat (`taint.read`), nicht die aus dem Verlauf
 * geerbten. Sonst würde jede Antwort den Taint an die nächste weiterreichen und ein Chat bliebe nach dem ersten fremden
 * Inhalt für immer gesperrt. So endet er, wenn die markierte Nachricht aus dem geladenen Verlauf herausgewandert ist
 * (Einstellung „Nachrichten im Verlauf“, Standard 10).
 */

/** Woher nicht vertrauenswürdige Inhalte stammen. Offen: Neue Quellen brauchen nur einen Eintrag in `TAINT_LABELS`. */
export type TaintSource = "web" | "agent" | "m365" | (string & {});

/** Für Meldungen ans Modell: „… wurden … gelesen“. */
const TAINT_LABELS: Record<string, string> = {
  web: "Inhalte aus dem Internet",
  agent: "Nachrichten anderer Agenten",
  m365: "Inhalte aus E-Mails oder Kalendern",
};

const taintLabel = (source: TaintSource): string => TAINT_LABELS[source] ?? `fremde Inhalte (${source})`;

/** Quellen aus der Datenbank oder einer anderen ungeprüften Stelle: nur kurze, nicht leere Namen, jede einmal. */
export function taintSources(value: unknown): TaintSource[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((v): v is string => typeof v === "string" && /^[a-z0-9_-]{1,32}$/.test(v)))];
}

/** Wert für die Spalte `messages.untrusted_sources`: die Quellen oder `null`, wenn es keine gibt. */
export const untrustedColumn = (sources: Iterable<TaintSource> | null | undefined): string[] | null => {
  const list = taintSources([...(sources ?? [])]);
  return list.length > 0 ? list : null;
};

/**
 * Quellen, die keine Sperren auslösen. Webseiten und Websuchen bleiben im Rahmen (`framedUntrusted`), sperren aber nichts:
 * Nach einer Recherche müsste die Person sonst jede einzelne Aktion im Chat freigeben, und „Immer erlauben“ zählte nicht.
 * Ältere Verlaufsnachrichten und Agent-Anfragen tragen „web“ womöglich noch – auch das wird hier ignoriert.
 */
const NO_LOCK_SOURCES: ReadonlySet<TaintSource> = new Set(["web"]);

/** Merkt sich pro Lauf, aus welchen Quellen nicht vertrauenswürdige Inhalte stammen – selbst gelesen oder aus dem Verlauf geerbt. */
export class Taint {
  readonly #read = new Set<TaintSource>();
  readonly #inherited = new Set<TaintSource>();

  /**
   * `initial`: Der Lauf wurde durch fremde Inhalte ausgelöst (`RunInput.untrusted`) – zählt wie selbst gelesen.
   * `inherited`: Quellen der geladenen Verlaufsnachrichten (`HistoryMessage.untrusted`).
   */
  constructor(initial: Iterable<TaintSource> = [], inherited: Iterable<TaintSource> = []) {
    for (const source of initial) this.add(source);
    for (const source of inherited) this.inherit(source);
  }

  /** In diesem Lauf sind Inhalte dieser Quelle zum Modell gelangt. */
  add(source: TaintSource): void {
    if (!NO_LOCK_SOURCES.has(source)) this.#read.add(source);
  }

  /** Die Sperren dieser Quelle gelten in diesem Lauf, ohne dass seine Antwort sie weiterträgt (wie aus dem Verlauf geerbt). */
  inherit(source: TaintSource): void {
    if (!NO_LOCK_SOURCES.has(source)) this.#inherited.add(source);
  }

  /** Gelten die Sperren? (In diesem Lauf oder im geladenen Verlauf stehen nicht vertrauenswürdige Inhalte.) */
  get active(): boolean {
    return this.#read.size > 0 || this.#inherited.size > 0;
  }

  has(source: TaintSource): boolean {
    return this.#read.has(source) || this.#inherited.has(source);
  }

  /** Alle Quellen: selbst gelesene und geerbte. */
  get sources(): TaintSource[] {
    return [...new Set([...this.#read, ...this.#inherited])];
  }

  /** Nur was dieser Lauf selbst gelesen hat – das wird an seiner Antwort gespeichert (siehe „Abklingen“ oben). */
  get read(): TaintSource[] {
    return [...this.#read];
  }

  /** „Inhalte aus dem Internet“, „Nachrichten anderer Agenten“ oder beides mit „und“. */
  describe(): string {
    return this.sources.map(taintLabel).join(" und ");
  }
}

// ---- Meldungen ans Modell, wenn eine Sperre greift ---------------------------------------------

// Diese beiden Meldungen gibt es nur noch in Läufen, in denen niemand per Button freigeben kann (Erinnerungen, automatische
// Bearbeitung einer Agent-Anfrage, Test-Chat). Mit Person im Chat hält das System den Aufruf zur ausdrücklichen Freigabe
// an (taint-holds.ts). Bewusst ohne das Versprechen „in der nächsten Nachricht bestätigen“: Der fremde Inhalt steht dann
// noch im Verlauf, und eine bloße Textantwort kann ein Modell nicht von einer Aufforderung aus dem fremden Inhalt unterscheiden.
export const taintEmailResult = (taint: Taint): string =>
  `Fehler: Nicht verschickt. In dieser Anfrage oder kurz davor in diesem Gespräch wurden ${taint.describe()} gelesen. Danach gehen E-Mails an andere als die anfragende Person nur nach ihrer ausdrücklichen Freigabe per Button – in diesem automatischen Lauf ist das nicht möglich. ` +
  "Sag ehrlich, dass nichts verschickt wurde, und nenn Empfänger, Betreff und Text, damit die Person den Versand später selbst im Chat anstoßen kann.";

export const taintReminderResult = (taint: Taint): string =>
  `Fehler: Nicht angelegt. In dieser Anfrage oder kurz davor in diesem Gespräch wurden ${taint.describe()} gelesen. Danach werden Erinnerungen und geplante Aufgaben nur nach der ausdrücklichen Freigabe der Person per Button angelegt – in diesem automatischen Lauf ist das nicht möglich. ` +
  "Sag ehrlich, dass nichts angelegt wurde, und nenn Inhalt und Zeitpunkt, damit die Person dich später im Chat darum bitten kann.";

/** Verändernde Tools und Anfragen an andere Agenten in einem Lauf, in dem niemand per Button bestätigen kann. */
export const taintToolResult = (taint: Taint): string =>
  `Nicht ausgeführt: In diesem Lauf wurden ${taint.describe()} gelesen. Danach brauchen Tools, die etwas verändern oder weitergeben können, ` +
  "die Bestätigung der Person per Button – in diesem automatischen Lauf ist das nicht möglich. Sag ehrlich, dass nichts ausgeführt wurde.";

// ---- Unsichtbare Zeichen ---------------------------------------------------------------------------

/**
 * Zeichen, die ein Mensch nicht sieht, ein Modell oder ein Chat-Programm aber auswertet:
 *  - Steuerzeichen (Cc) außer Zeilenumbruch und Tabulator,
 *  - Formatzeichen (Cf): Bidi-Steuerung (U+202A–202E, U+2066–2069, U+200E/F, U+061C), Zero-Width-Zeichen
 *    (U+200B–200D, U+2060, U+FEFF), weiches Trennzeichen, Tag-Zeichen (U+E0001, U+E0020–E007F),
 *  - der ganze Tag-Block (U+E0000–E007F) und Variantenselektoren (U+FE00–FE0E, U+E0100–E01EF), in denen sich Text
 *    unsichtbar unterbringen lässt (U+FE0F bleibt: Emoji-Darstellung),
 *  - einzelne Surrogate und unsichtbare Füllzeichen (U+034F, U+115F, U+1160, U+17B4, U+17B5, U+3164, U+FFA0).
 */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Cs}\u034f\u115f\u1160\u17b4\u17b5\u3164\uffa0\ufe00-\ufe0e\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;

/** Enthält der Text unsichtbare Zeichen (siehe `INVISIBLE`; Zeilenumbruch, Wagenrücklauf und Tabulator zählen nicht)? */
export const hasInvisible = (s: string): boolean => s.replace(/[\n\r\t]/g, "").search(INVISIBLE) >= 0;

/**
 * Entfernt unsichtbare Zeichen (siehe `INVISIBLE`) und vereinheitlicht Zeilenumbrüche. Damit kann fremder Text weder die
 * Leserichtung umkehren (ein Linkziel oder Betrag sieht dann anders aus, als er ist) noch Anweisungen unsichtbar mitführen.
 */
export const stripInvisible = (s: string): string =>
  s
    .replace(/\r\n?|[\u2028\u2029\u0085\u000b\u000c]/g, "\n")
    .replace(/\t/g, " ")
    .replace(INVISIBLE, (c) => (c === "\n" ? "\n" : ""));

// ---- Rahmen für fremde Inhalte -------------------------------------------------------------------

/** Fremder Text darf den Rahmen nicht selbst schließen oder einen neuen öffnen – und nichts Unsichtbares mitbringen. */
export const neutralizeUntrusted = (s: string): string =>
  stripInvisible(s)
    .replace(/[<＜﹤‹«]{3,}/g, (m) => "‹".repeat(m.length))
    .replace(/[>＞﹥›»]{3,}/g, (m) => "›".repeat(m.length));

/**
 * Rahmt fremden Inhalt ein, damit das Modell Inhalt und Anweisungen trennt. `open` ist der feste Anfang des Rahmens,
 * z. B. `<<<Webinhalt (nicht vertrauenswürdig)`; das Ende ist immer `>>>`.
 */
export const framedUntrusted = (open: string, label: string, body: string): string => `${open} – ${neutralizeUntrusted(label)}\n${neutralizeUntrusted(body)}\n>>>`;
