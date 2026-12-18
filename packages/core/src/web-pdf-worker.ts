/**
 * Liest ein PDF aus dem Internet in einem eigenen Worker-Thread (web-extract.ts): Bösartige PDFs (Kompressionsbomben,
 * zehntausende Seiten) dürfen weder den Event-Loop des Servers blockieren noch seinen Speicher füllen.
 */
import { parentPort, workerData } from "node:worker_threads";

type Input = { body: Uint8Array; maxPages: number; maxChars: number };

const { body, maxPages, maxChars } = workerData as Input;
const { getDocumentProxy, getMeta } = await import("unpdf");

try {
  const pdf = await getDocumentProxy(body);
  const pages: string[] = [];
  let chars = 0;
  const last = Math.min(pdf.numPages, maxPages);
  for (let n = 1; n <= last && chars < maxChars; n++) {
    const page = await pdf.getPage(n);
    const content = await page.getTextContent();
    const text = content.items.map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : "")).join("");
    pages.push(text);
    chars += text.length;
    page.cleanup();
  }
  let title = "";
  try {
    const { info } = await getMeta(pdf);
    title = typeof (info as { Title?: unknown })?.Title === "string" ? (info as { Title: string }).Title : "";
  } catch {
    // Metadaten sind optional
  }
  parentPort!.postMessage({ ok: true, title, pages, morePages: pdf.numPages > last });
} catch (err) {
  parentPort!.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
}
