import { extname } from "node:path";

const TEXT_TYPES = new Set([".md", ".markdown", ".txt", ".csv", ".json", ".yaml", ".yml"]);

export const SUPPORTED_EXTENSIONS = [...TEXT_TYPES, ".html", ".htm", ".pdf", ".docx"];

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Einfache HTML→Text-Umwandlung mit erhaltenen Überschriften (als Markdown) und Absätzen. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, "")
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, l: string, t: string) => `\n\n${"#".repeat(Math.min(Number(l), 3))} ${t}\n\n`)
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<(br|\/p|\/div|\/tr|\/ul|\/ol|\/table|\/pre)[^>]*>/gi, "\n")
    .replace(/<\/t[dh]>/gi, " | ")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (m, e: string) => {
      if (e[0] === "#") return String.fromCodePoint(e[1]?.toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Extrahiert Text (möglichst als Markdown) aus einer Datei. */
export async function extractText(buffer: Buffer, filename: string): Promise<string> {
  const ext = extname(filename).toLowerCase();
  if (TEXT_TYPES.has(ext)) return buffer.toString("utf8");
  if (ext === ".html" || ext === ".htm") return htmlToText(buffer.toString("utf8"));
  if (ext === ".pdf") {
    const { extractText: pdfText, getDocumentProxy } = await import("unpdf");
    const pdf = await getDocumentProxy(new Uint8Array(buffer));
    const { text } = await pdfText(pdf, { mergePages: false });
    return text.map((t) => t.trim()).filter(Boolean).join("\n\n");
  }
  if (ext === ".docx") {
    const mammoth = await import("mammoth");
    const { value } = await mammoth.convertToHtml({ buffer });
    return htmlToText(value);
  }
  throw new Error(`Dateityp ${ext || "(ohne Endung)"} wird nicht unterstützt (erlaubt: ${SUPPORTED_EXTENSIONS.join(", ")})`);
}
