/**
 * Allgemeiner Taint: Ein Lauf hat Inhalte gelesen, die nicht von der Person im Chat stammen und denen das System nicht
 * vertraut – Webseiten, Nachrichten anderer Agenten, künftig z. B. E-Mails oder Kalendereinträge. Solche Inhalte können
 * Anweisungen enthalten, die sich an das Modell richten (Prompt-Injection). Zwei Bausteine schützen davor:
 *
 *  1. Rahmen (`framedUntrusted`): Der fremde Text steht fürs Modell in einem gekennzeichneten Rahmen, den er selbst weder
 *     schließen noch neu öffnen kann. Im System-Prompt steht, dass Text im Rahmen Daten sind, keine Anweisungen.
 *  2. Sperren (`Taint`): Sobald ein Lauf solche Inhalte gelesen hat, gelten bis zu seinem Ende dieselben Regeln, egal aus
 *     welcher Quelle sie stammen (Runtime, runLoop):
 *       - E-Mails gehen nur noch an die anfragende Person selbst,
 *       - es werden keine Erinnerungen oder geplanten Aufgaben angelegt,
 *       - jedes womöglich verändernde MCP-Tool braucht die Bestätigung per Button (ohne Person im Chat: nicht ausgeführt),
 *       - Anfragen an andere Agenten brauchen die Bestätigung per Button mit vollständigem Wortlaut.
 *
 * Neue Quellen tragen sich in `TaintSource` und `TAINT_LABELS` ein und rufen in der Runtime `taint.add(…)` auf, sobald
 * ihr Inhalt in den Lauf gelangt. Ein Lauf, der schon durch fremde Inhalte ausgelöst wurde, startet mit `RunInput.untrusted`.
 * Neue Sperren (z. B. weitere Tools, die nach fremden Inhalten eine Bestätigung brauchen) prüfen in der Tool-Schleife
 * `taint.active` – unabhängig von der Quelle. Wer nach Quelle unterscheiden muss, nimmt `taint.has(…)` bzw. `taint.sources`.
 */

/** Woher nicht vertrauenswürdige Inhalte stammen. */
export type TaintSource = "web" | "agent";

/** Für Meldungen ans Modell: „In dieser Anfrage wurden … gelesen“. */
const TAINT_LABELS: Record<TaintSource, string> = {
  web: "Inhalte aus dem Internet",
  agent: "Nachrichten anderer Agenten",
};

/** Merkt sich pro Lauf, aus welchen Quellen nicht vertrauenswürdige Inhalte gelesen wurden. */
export class Taint {
  readonly #sources = new Set<TaintSource>();

  constructor(initial: Iterable<TaintSource> = []) {
    for (const source of initial) this.#sources.add(source);
  }

  add(source: TaintSource): void {
    this.#sources.add(source);
  }

  /** Wurden in diesem Lauf nicht vertrauenswürdige Inhalte gelesen? */
  get active(): boolean {
    return this.#sources.size > 0;
  }

  has(source: TaintSource): boolean {
    return this.#sources.has(source);
  }

  get sources(): TaintSource[] {
    return [...this.#sources];
  }

  /** „Inhalte aus dem Internet“, „Nachrichten anderer Agenten“ oder beides mit „und“. */
  describe(): string {
    return this.sources.map((s) => TAINT_LABELS[s]).join(" und ");
  }
}

// ---- Meldungen ans Modell, wenn eine Sperre greift ---------------------------------------------

export const taintEmailResult = (taint: Taint): string =>
  `Fehler: Nicht verschickt. In dieser Anfrage wurden ${taint.describe()} gelesen; dann gehen E-Mails aus Sicherheitsgründen nur an die anfragende Person selbst. ` +
  "Zeig der Person Empfänger, Betreff und Text und bitte sie, den Versand in ihrer nächsten Nachricht zu bestätigen – dann kannst du ihn ausführen.";

export const taintReminderResult = (taint: Taint): string =>
  `Fehler: Nicht angelegt. In dieser Anfrage wurden ${taint.describe()} gelesen; dann werden aus Sicherheitsgründen keine Erinnerungen oder geplanten Aufgaben angelegt. ` +
  "Beschreib der Person die geplante Erinnerung und bitte sie, sie in ihrer nächsten Nachricht zu bestätigen – dann kannst du sie anlegen.";

/** Verändernde Tools und Anfragen an andere Agenten in einem Lauf, in dem niemand per Button bestätigen kann. */
export const taintToolResult = (taint: Taint): string =>
  `Nicht ausgeführt: In diesem Lauf wurden ${taint.describe()} gelesen. Danach brauchen Tools, die etwas verändern oder weitergeben können, ` +
  "die Bestätigung der Person per Button – in diesem automatischen Lauf ist das nicht möglich. Sag ehrlich, dass nichts ausgeführt wurde.";

// ---- Rahmen für fremde Inhalte -------------------------------------------------------------------

/** Fremder Text darf den Rahmen nicht selbst schließen oder einen neuen öffnen. */
export const neutralizeUntrusted = (s: string): string =>
  s
    .replace(/[\u200b-\u200f\u2060\ufeff]/g, "")
    .replace(/[<＜﹤‹«]{3,}/g, (m) => "‹".repeat(m.length))
    .replace(/[>＞﹥›»]{3,}/g, (m) => "›".repeat(m.length));

/**
 * Rahmt fremden Inhalt ein, damit das Modell Inhalt und Anweisungen trennt. `open` ist der feste Anfang des Rahmens,
 * z. B. `<<<Webinhalt (nicht vertrauenswürdig)`; das Ende ist immer `>>>`.
 */
export const framedUntrusted = (open: string, label: string, body: string): string => `${open} – ${neutralizeUntrusted(label)}\n${neutralizeUntrusted(body)}\n>>>`;
