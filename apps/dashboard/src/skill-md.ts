/**
 * Liest eine SKILL.md (offenes Format „Agent Skills“): YAML-Kopf mit `name` und `description`, danach die Anleitung.
 * Vom YAML werden nur Textfelder der obersten Ebene gelesen: einfach, in Anführungszeichen, als Block (`>`, `|`) oder umbrochen.
 */
export type SkillMd = { name: string; description: string; instructions: string };

export function parseSkillMd(source: string): SkillMd {
  const text = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
  if (!match) return { name: "", description: "", instructions: text.trim() };
  const fields = frontmatter(match[1]!);
  return { name: fields.name ?? "", description: fields.description ?? "", instructions: text.slice(match[0].length).trim() };
}

function frontmatter(yaml: string): Record<string, string> {
  const fields: Record<string, string> = {};
  const lines = yaml.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^([\w-]+):(?:[ \t]+(.*))?$/.exec(lines[i]!);
    if (!m) continue;
    const first = (m[2] ?? "").trim();
    // Eingerückte Folgezeilen gehören zum Wert
    const rest: string[] = [];
    while (i + 1 < lines.length && (/^[ \t]/.test(lines[i + 1]!) || !lines[i + 1]!.trim())) rest.push(lines[++i]!.trim());
    if (/^[|>][+-]?\d?$/.test(first)) fields[m[1]!] = first.startsWith("|") ? rest.join("\n").trim() : fold(rest);
    else fields[m[1]!] = unquote(fold([first, ...rest]));
  }
  return fields;
}

/** Zeilen zu Fließtext verbinden; Leerzeilen bleiben als Umbruch. */
const fold = (lines: string[]): string => lines.map((l) => l || "\n").join(" ").replace(/ *\n */g, "\n").trim();

function unquote(value: string): string {
  const double = /^"((?:[^"\\]|\\.)*)"(?:\s+#.*)?$/s.exec(value);
  if (double) return double[1]!.replace(/\\(.)/gs, (_, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c));
  const single = /^'((?:[^']|'')*)'(?:\s+#.*)?$/s.exec(value);
  if (single) return single[1]!.replaceAll("''", "'");
  return value.replace(/\s+#.*$/s, "");
}

/** Verweist die Anleitung auf mitgelieferte Dateien des Skill-Ordners? Die werden nicht importiert. */
export const mentionsBundledFiles = (instructions: string): boolean => /(?:^|[\s(`"'[])(?:\.\/)?(?:scripts|references|assets)\/[\w.-]/m.test(instructions);
