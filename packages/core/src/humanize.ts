import type { SourceRef } from "@zorma/channel-sdk";

/**
 * Bausteine, damit sich ein Agent im Chat wie ein Mensch anfühlt:
 * Quellen stehen im Satz statt als Liste, und längere Antworten werden in mehrere Nachrichten aufgeteilt.
 */

const sourceLabel = (s: SourceRef) => (s.uri ? `[${s.title}](${s.uri})` : s.title);

/**
 * Ersetzt Zitat-Marker wie [1] oder [1, 2] durch eine beiläufige Quellenangabe: "… Port 51820 ([VPN-Zugang](url))."
 * Jede Quelle wird nur beim ersten Vorkommen genannt, weitere Marker entfallen.
 */
export function inlineCitations(text: string, sources: Map<number, SourceRef>): { text: string; used: SourceRef[] } {
  const seen = new Set<number>();
  const used: SourceRef[] = [];
  const out = text.replace(/[ \t]*\[(\d+(?:\s*,\s*\d+)*)\]/g, (match, nums: string) => {
    const refs = nums
      .split(",")
      .map((n) => Number(n.trim()))
      .filter((n) => sources.has(n) && !seen.has(n));
    if (refs.length === 0) return nums.split(",").every((n) => sources.has(Number(n.trim()))) ? "" : match;
    for (const n of refs) {
      seen.add(n);
      used.push(sources.get(n)!);
    }
    return ` (${refs.map((n) => sourceLabel(sources.get(n)!)).join(", ")})`;
  });
  return { text: out.replace(/\s+([.,;:!?])/g, "$1").replace(/[ \t]+\n/g, "\n").trim(), used };
}

/**
 * Teilt eine Antwort wie ein Mensch in mehrere Chat-Nachrichten ("Bubbles") an Absatzgrenzen.
 * Codeblöcke und Listen bleiben zusammen, eine Liste bleibt beim einleitenden Satz.
 */
export function splitIntoBubbles(text: string, maxBubbles = 3): string[] {
  const blocks: string[] = [];
  let inFence = false;
  let current: string[] = [];
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (!inFence && line.trim() === "") {
      if (current.length) blocks.push(current.join("\n"));
      current = [];
    } else current.push(line);
  }
  if (current.length) blocks.push(current.join("\n"));

  const isList = (b: string) => /^\s*([-*•]|\d+[.)])\s/.test(b);
  const isCode = (b: string) => /^\s*(```|~~~)/.test(b);
  const merged: string[] = [];
  for (const block of blocks) {
    const prev = merged.at(-1);
    // Listen/Code gehören zum vorherigen Absatz, wenn der sie einleitet (endet mit ":") oder selbst Liste ist
    if (prev !== undefined && ((isList(block) || isCode(block)) && (/:\s*$/.test(prev) || isList(prev)))) {
      merged[merged.length - 1] = `${prev}\n${block}`;
    } else merged.push(block);
  }
  if (merged.length <= maxBubbles) return merged;
  return [...merged.slice(0, maxBubbles - 1), merged.slice(maxBubbles - 1).join("\n\n")];
}

/** Erkennt "IT-Support, …", "@IT-Support …" oder "Hey Assistent, …" und liefert Agent und Resttext. */
export function matchAgentByName<T extends { slug: string; name: string }>(text: string, agents: T[]): { agent: T; text: string } | undefined {
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // längste Namen zuerst, damit "IT-Support Team" vor "IT-Support" greift
  for (const agent of [...agents].sort((a, b) => b.name.length - a.name.length)) {
    const names = [agent.name, agent.slug].map(escape).join("|");
    const re = new RegExp(`^(?:(?:hey|hi|hallo|moin|servus)\\s+)?(?:@(?:${names})\\b[,:!]?|(?:${names})\\s*[,:!])\\s*([\\s\\S]*)$`, "i");
    const m = re.exec(text.trim());
    if (m) return { agent, text: m[1]!.trim() };
  }
  return undefined;
}

/** Sieht die Nachricht wie ein Verknüpfungs-Code aus? (8 Zeichen aus dem Code-Alphabet) */
export function looksLikeLinkCode(text: string): boolean {
  return /^[A-HJ-NP-Z2-9]{8}$/i.test(text.trim());
}
