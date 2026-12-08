export type Chunk = { heading: string | null; content: string };

export type ChunkOptions = { size: number; overlap: number };

type Section = { heading: string | null; body: string };

/** Zerlegt Markdown in Abschnitte entlang der Überschriften (# bis ###) und merkt sich den Überschriften-Pfad. */
function splitSections(markdown: string): Section[] {
  const sections: Section[] = [];
  const path: string[] = [];
  let current: string[] = [];
  let inFence = false;

  const flush = () => {
    const body = current.join("\n").trim();
    if (body) sections.push({ heading: path.length ? path.join(" › ") : null, body });
    current = [];
  };

  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const m = !inFence ? /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line) : null;
    if (m) {
      flush();
      const level = m[1]!.length;
      path.length = level - 1;
      path[level - 1] = m[2]!;
      // Lücken (z. B. ### direkt nach #) entfernen
      for (let i = 0; i < path.length; i++) if (path[i] === undefined) path.splice(i--, 1);
      continue;
    }
    current.push(line);
  }
  flush();
  return sections;
}

/** Teilt einen zu langen Absatz an Satzgrenzen, notfalls hart. */
function splitLong(text: string, size: number): string[] {
  if (text.length <= size) return [text];
  const sentences = text.match(/[^.!?\n]+[.!?]*\s*/g) ?? [text];
  const out: string[] = [];
  let buf = "";
  for (const s of sentences) {
    if (s.length > size) {
      if (buf) out.push(buf.trim()), (buf = "");
      for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size).trim());
      continue;
    }
    if ((buf + s).length > size) out.push(buf.trim()), (buf = "");
    buf += s;
  }
  if (buf.trim()) out.push(buf.trim());
  return out.filter(Boolean);
}

function tail(text: string, overlap: number): string {
  if (overlap <= 0 || text.length <= overlap) return overlap > 0 ? text : "";
  const cut = text.slice(-overlap);
  const space = cut.indexOf(" ");
  return space > 0 ? cut.slice(space + 1) : cut;
}

/**
 * Markdown-bewusstes Chunking: erst nach Überschriften, dann Absätze bis `size` Zeichen bündeln,
 * mit `overlap` Zeichen Überlappung innerhalb eines Abschnitts.
 */
export function chunkMarkdown(markdown: string, opts: ChunkOptions): Chunk[] {
  const chunks: Chunk[] = [];
  for (const section of splitSections(markdown)) {
    const paragraphs = section.body
      .split(/\n\s*\n/)
      .map((p) => p.trim())
      .filter(Boolean)
      .flatMap((p) => splitLong(p, opts.size));
    let buf = "";
    for (const p of paragraphs) {
      if (buf && buf.length + p.length + 2 > opts.size) {
        chunks.push({ heading: section.heading, content: buf });
        const prefix = tail(buf, opts.overlap);
        buf = prefix && prefix.length + p.length + 2 <= opts.size ? `${prefix}\n\n${p}` : p;
      } else {
        buf = buf ? `${buf}\n\n${p}` : p;
      }
    }
    if (buf) chunks.push({ heading: section.heading, content: buf });
  }
  return chunks;
}
