/**
 * Allgemeiner Taint: Ein Lauf hat Inhalte gelesen, die nicht von der Person im Chat stammen und denen das System nicht
 * vertraut – Webseiten, Nachrichten anderer Agenten, künftig z. B. E-Mails oder Kalendereinträge. Solche Inhalte können
 * Anweisungen enthalten, die sich an das Modell richten (Prompt-Injection). Drei Bausteine schützen davor:
 *
 *  1. Rahmen (`framedUntrusted`): Der fremde Text steht fürs Modell in einem gekennzeichneten Rahmen, den er selbst weder
 *     schließen noch neu öffnen kann. Im System-Prompt steht, dass Text im Rahmen Daten sind, keine Anweisungen.
 *  2. Sperren (`Taint`): Sobald ein Lauf solche Inhalte gelesen hat, gelten bis zu seinem Ende dieselben Regeln, egal aus
 *     welcher Quelle sie stammen (Runtime, runLoop):
 *       - E-Mails gehen nur noch an die anfragende Person selbst,
 *       - es werden keine Erinnerungen oder geplanten Aufgaben angelegt,
 *       - jedes womöglich verändernde MCP-Tool braucht die Bestätigung per Button (ohne Person im Chat: nicht ausgeführt),
 *       - Anfragen an andere Agenten brauchen die Bestätigung per Button mit vollständigem Wortlaut.
 *  3. Gedächtnis (`messages.untrusted_sources`): Der Taint endet nicht mit dem Lauf. Jede Nachricht im Verlauf, die fremden
 *     Text enthält oder unmittelbar daraus entstanden ist, trägt ihre Quellen – und jeder Lauf, der sie mit dem Verlauf
 *     lädt (Chat, Erinnerung, Fortsetzung nach einer Bestätigung), startet damit getaintet. Sonst würde eine Aufforderung
 *     aus einer Webseite oder einer Agent-Nachricht einfach im nächsten Zug befolgt.
 *
 * Schnittstelle für neue Quellen (z. B. `m365`):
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

/** Woher nicht vertrauenswürdige Inhalte stammen. Offen: Neue Quellen (z. B. `m365`) brauchen nur einen Eintrag in `TAINT_LABELS`. */
export type TaintSource = "web" | "agent" | (string & {});

/** Für Meldungen ans Modell: „… wurden … gelesen“. */
const TAINT_LABELS: Record<string, string> = {
  web: "Inhalte aus dem Internet",
  agent: "Nachrichten anderer Agenten",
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

/** Merkt sich pro Lauf, aus welchen Quellen nicht vertrauenswürdige Inhalte stammen – selbst gelesen oder aus dem Verlauf geerbt. */
export class Taint {
  readonly #read = new Set<TaintSource>();
  readonly #inherited = new Set<TaintSource>();

  /**
   * `initial`: Der Lauf wurde durch fremde Inhalte ausgelöst (`RunInput.untrusted`) – zählt wie selbst gelesen.
   * `inherited`: Quellen der geladenen Verlaufsnachrichten (`HistoryMessage.untrusted`).
   */
  constructor(initial: Iterable<TaintSource> = [], inherited: Iterable<TaintSource> = []) {
    for (const source of initial) this.#read.add(source);
    for (const source of inherited) this.#inherited.add(source);
  }

  /** In diesem Lauf sind Inhalte dieser Quelle zum Modell gelangt. */
  add(source: TaintSource): void {
    this.#read.add(source);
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

// Bewusst ohne das Versprechen „in der nächsten Nachricht bestätigen“: Der fremde Inhalt steht dann noch im Verlauf, und
// der nächste Lauf ist genauso gesperrt. Eine bloße Textantwort kann ein Modell auch nicht von einer Aufforderung aus dem
// fremden Inhalt unterscheiden.
export const taintEmailResult = (taint: Taint): string =>
  `Fehler: Nicht verschickt. In dieser Anfrage oder kurz davor in diesem Gespräch wurden ${taint.describe()} gelesen; solange sie im Gesprächsverlauf stehen, gehen E-Mails aus Sicherheitsgründen nur an die anfragende Person selbst. ` +
  "Zeig der Person Empfänger, Betreff und Text und biete an, die E-Mail an sie selbst zu schicken – dann kann sie sie weiterleiten. Versprich nicht, dass eine Bestätigung in der nächsten Nachricht genügt.";

export const taintReminderResult = (taint: Taint): string =>
  `Fehler: Nicht angelegt. In dieser Anfrage oder kurz davor in diesem Gespräch wurden ${taint.describe()} gelesen; solange sie im Gesprächsverlauf stehen, werden aus Sicherheitsgründen keine Erinnerungen oder geplanten Aufgaben angelegt. ` +
  "Sag der Person ehrlich, dass das gerade nicht geht, und nenn ihr Inhalt und Zeitpunkt, damit sie dich später noch einmal darum bitten kann. Versprich nicht, dass eine Bestätigung in der nächsten Nachricht genügt.";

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
