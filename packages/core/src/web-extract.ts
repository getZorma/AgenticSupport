import type { FetchedResource } from "./web-fetch.ts";
import { WebFetchError } from "./web-fetch.ts";

/**
 * Macht abgerufene Webinhalte für das Modell lesbar: HTML → leichtes Markdown, JSON hübsch formatiert, XML/RSS als
 * Text, PDF über unpdf. Ohne zusätzliche Abhängigkeiten; Parser und Tokenizer arbeiten linear in der Eingabegröße.
 */

export type ExtractedPage = {
  title: string;
  /** Lesbarer Text, leichtes Markdown (Überschriften #, Listen -, Links [Text](URL) absolut, Tabellen als Zeilen). */
  text: string;
  description?: string; // meta description / og:description
  truncated: boolean; // auf maxChars gekürzt
};

type ExtractInput = Pick<FetchedResource, "url" | "contentType" | "charset" | "body">;
/** Zwischenergebnis; `cut`: Aufbereitung wurde wegen der Längengrenze vorzeitig beendet. */
type Page = { title: string; text: string; description?: string; cut?: boolean };

export async function extractContent(res: ExtractInput, opts: { maxChars: number }): Promise<ExtractedPage> {
  const { type, charset: typeCharset } = parseContentType(res.contentType);
  const charset = res.charset?.trim() || typeCharset;
  const kind = classify(type, res.body);
  // Ausgabe nur so weit aufbauen, wie sie gebraucht wird (Reserve für eine saubere Schnittstelle)
  const limit = Number.isFinite(opts.maxChars) ? Math.max(0, opts.maxChars) + 2000 : Number.POSITIVE_INFINITY;
  let page: Page;
  switch (kind) {
    case "html":
      page = extractHtml(decodeBody(res.body, charset, "html"), res.url, limit);
      break;
    case "xml":
      page = extractXml(decodeBody(res.body, charset, "xml"), res.url, limit);
      break;
    case "json":
      page = { title: titleFromUrl(res.url), text: formatJson(decodeBody(res.body, charset, "json")) };
      break;
    case "text":
      page = { title: titleFromUrl(res.url), text: normalizeLines(decodeBody(res.body, charset, "text")) };
      break;
    case "pdf":
      page = await extractPdf(res.body, res.url, limit);
      break;
    default:
      throw new WebFetchError(
        "unsupported_type",
        `Inhaltstyp ${type || "(unbekannt)"} kann nicht als Text gelesen werden (unterstützt: HTML, Text, JSON, XML/RSS, PDF)`,
      );
  }
  const { text, truncated } = truncateText(page.text, opts.maxChars);
  const out: ExtractedPage = { title: page.title || titleFromUrl(res.url), text, truncated: truncated || page.cut === true };
  if (page.description) out.description = page.description;
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Inhaltstyp

type Kind = "html" | "xml" | "json" | "text" | "pdf" | "unsupported";

function parseContentType(raw: string): { type: string; charset?: string } {
  const [head = "", ...params] = (raw ?? "").split(";");
  let charset: string | undefined;
  for (const p of params) {
    const eq = p.indexOf("=");
    if (eq > 0 && p.slice(0, eq).trim().toLowerCase() === "charset") {
      charset = p.slice(eq + 1).trim().replace(/^["']|["']$/g, "") || undefined;
    }
  }
  return { type: head.trim().toLowerCase(), charset };
}

function classify(type: string, body: Buffer): Kind {
  if (type === "text/html" || type === "application/xhtml+xml") return "html";
  if (type === "application/pdf" || type === "application/x-pdf") return "pdf";
  if (type === "application/json" || type === "text/json" || type.endsWith("+json")) return "json";
  if (type === "application/xml" || type === "text/xml" || (type.endsWith("+xml") && !type.startsWith("image/"))) return "xml";
  if (type.startsWith("text/")) return "text";
  // Ohne (brauchbaren) Typ: am Inhalt erkennen
  if (type === "" || type === "application/octet-stream" || type === "binary/octet-stream") return sniff(body);
  return "unsupported";
}

function sniff(body: Buffer): Kind {
  if (body.subarray(0, 5).toString("latin1") === "%PDF-") return "pdf";
  const head = body.subarray(0, 512).toString("latin1").replace(/^\xEF\xBB\xBF/, "").trimStart().toLowerCase();
  if (head.startsWith("<!doctype html") || head.startsWith("<html") || head.startsWith("<head") || head.startsWith("<body")) return "html";
  if (head.startsWith("<?xml")) return /<(rss|feed|rdf:rdf)[\s>]/.test(head) ? "xml" : head.includes("<html") ? "html" : "xml";
  if (head.startsWith("{") || head.startsWith("[")) return "json";
  // Steuerzeichen (außer Tab/Zeilenumbruch) deuten auf Binärdaten hin
  const sample = body.subarray(0, 1024);
  for (const b of sample) if (b === 0 || (b < 32 && b !== 9 && b !== 10 && b !== 13 && b !== 12 && b !== 27)) return "unsupported";
  // Leere Antwort (z. B. 204): als Text behandeln, der Aufrufer meldet dann „kein lesbarer Text“
  return "text";
}

// ---------------------------------------------------------------------------------------------------------------
// Zeichensatz

function decoderFor(label: string | undefined): TextDecoder | undefined {
  if (!label) return undefined;
  let l = label.trim().toLowerCase();
  // Wie Browser: als UTF-16 deklariertes ASCII-kompatibles Dokument ist in Wahrheit UTF-8
  if (l === "utf-16" || l === "utf-16le" || l === "utf-16be") l = "utf-8";
  try {
    return new TextDecoder(l);
  } catch {
    return undefined;
  }
}

/** Ein am Größenlimit abgeschnittenes letztes Zeichen wird verworfen statt „�“ (bzw. statt den UTF-8-Versuch scheitern zu lassen). */
const STREAM = { stream: true } as const;

function decodeBody(body: Buffer, headerCharset: string | undefined, kind: "html" | "xml" | "json" | "text"): string {
  // 1. BOM
  if (body.length >= 3 && body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) return new TextDecoder("utf-8").decode(body.subarray(3), STREAM);
  if (body.length >= 2 && body[0] === 0xfe && body[1] === 0xff) return new TextDecoder("utf-16be").decode(body.subarray(2), STREAM);
  if (body.length >= 2 && body[0] === 0xff && body[1] === 0xfe) return new TextDecoder("utf-16le").decode(body.subarray(2), STREAM);
  // 2. Header, 3. Angabe im Dokument
  let decoder = decoderFor(headerCharset);
  if (!decoder && kind === "html") decoder = decoderFor(sniffMetaCharset(body));
  if (!decoder && kind === "xml") decoder = decoderFor(sniffXmlEncoding(body));
  if (decoder) return decoder.decode(body, STREAM);
  // 4. Ohne Angabe: UTF-8, bei ungültigen Bytes windows-1252 (häufig bei alten Seiten)
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(body, STREAM);
  } catch {
    return kind === "json" ? new TextDecoder("utf-8").decode(body, STREAM) : new TextDecoder("windows-1252").decode(body, STREAM);
  }
}

/** Sucht `<meta charset>` bzw. `<meta http-equiv="content-type" content="…charset=…">` am Dokumentanfang. */
function sniffMetaCharset(body: Buffer): string | undefined {
  const head = body.subarray(0, 4096).toString("latin1");
  const lower = head.toLowerCase();
  let pos = 0;
  for (;;) {
    const i = lower.indexOf("<meta", pos);
    if (i === -1) return undefined;
    const tag = parseTagAt(head, i, false);
    if (!tag) return undefined;
    pos = tag.end;
    const attrs = tag.attrs;
    if (attrs.charset) return attrs.charset;
    if (attrs["http-equiv"]?.toLowerCase() === "content-type" && attrs.content) {
      const cs = parseContentType(attrs.content).charset;
      if (cs) return cs;
    }
  }
}

function sniffXmlEncoding(body: Buffer): string | undefined {
  const head = body.subarray(0, 200).toString("latin1");
  if (!head.startsWith("<?xml")) return undefined;
  const end = head.indexOf("?>");
  const decl = end === -1 ? head : head.slice(0, end);
  return /encoding\s*=\s*["']([^"']+)["']/.exec(decl)?.[1];
}

// ---------------------------------------------------------------------------------------------------------------
// Entities

// ISO-8859-1-Bereich 160–255 in Reihenfolge
const LATIN1_NAMES =
  "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml";

const OTHER_ENTITIES =
  "quot:34 amp:38 lt:60 gt:62 apos:39 QUOT:34 AMP:38 LT:60 GT:62 COPY:169 REG:174 " +
  "Tab:9 NewLine:10 excl:33 num:35 dollar:36 percent:37 lpar:40 rpar:41 ast:42 plus:43 comma:44 period:46 sol:47 colon:58 " +
  "semi:59 equals:61 quest:63 commat:64 lsqb:91 lbrack:91 bsol:92 rsqb:93 rbrack:93 Hat:94 lowbar:95 grave:96 lcub:123 " +
  "lbrace:123 verbar:124 vert:124 rcub:125 rbrace:125 " +
  "OElig:338 oelig:339 Scaron:352 scaron:353 Yuml:376 fnof:402 circ:710 tilde:732 ensp:8194 emsp:8195 thinsp:8201 " +
  "zwnj:8204 zwj:8205 lrm:8206 rlm:8207 hyphen:8208 dash:8208 ndash:8211 mdash:8212 lsquo:8216 rsquo:8217 sbquo:8218 " +
  "ldquo:8220 rdquo:8221 bdquo:8222 dagger:8224 Dagger:8225 bull:8226 bullet:8226 hellip:8230 mldr:8230 permil:8240 " +
  "prime:8242 Prime:8243 lsaquo:8249 rsaquo:8250 oline:8254 frasl:8260 euro:8364 image:8465 weierp:8472 real:8476 " +
  "trade:8482 TRADE:8482 alefsym:8501 larr:8592 uarr:8593 rarr:8594 darr:8595 harr:8596 crarr:8629 lArr:8656 uArr:8657 " +
  "rArr:8658 dArr:8659 hArr:8660 forall:8704 part:8706 exist:8707 empty:8709 nabla:8711 isin:8712 notin:8713 ni:8715 " +
  "prod:8719 sum:8721 minus:8722 lowast:8727 radic:8730 prop:8733 infin:8734 ang:8736 and:8743 or:8744 cap:8745 cup:8746 " +
  "int:8747 there4:8756 sim:8764 cong:8773 asymp:8776 ne:8800 equiv:8801 le:8804 ge:8805 sub:8834 sup:8835 nsub:8836 " +
  "sube:8838 supe:8839 oplus:8853 otimes:8855 perp:8869 sdot:8901 lceil:8968 rceil:8969 lfloor:8970 rfloor:8971 " +
  "lang:10216 rang:10217 loz:9674 spades:9824 clubs:9827 hearts:9829 diams:9830 starf:9733 star:9734 check:10003 " +
  "cross:10007 half:189 thetasym:977 upsih:978 piv:982 sigmaf:962 " +
  "Alpha:913 Beta:914 Gamma:915 Delta:916 Epsilon:917 Zeta:918 Eta:919 Theta:920 Iota:921 Kappa:922 Lambda:923 Mu:924 " +
  "Nu:925 Xi:926 Omicron:927 Pi:928 Rho:929 Sigma:931 Tau:932 Upsilon:933 Phi:934 Chi:935 Psi:936 Omega:937 " +
  "alpha:945 beta:946 gamma:947 delta:948 epsilon:949 zeta:950 eta:951 theta:952 iota:953 kappa:954 lambda:955 mu:956 " +
  "nu:957 xi:958 omicron:959 pi:960 rho:961 sigma:963 tau:964 upsilon:965 phi:966 chi:967 psi:968 omega:969";

const ENTITIES = new Map<string, string>();
LATIN1_NAMES.split(" ").forEach((name, i) => ENTITIES.set(name, String.fromCharCode(160 + i)));
for (const pair of OTHER_ENTITIES.split(" ")) {
  const [name = "", code = ""] = pair.split(":");
  ENTITIES.set(name, String.fromCodePoint(Number(code)));
}
/** Entities, die Browser aus historischen Gründen auch ohne Semikolon erkennen. */
const LEGACY_ENTITIES = new Set([...LATIN1_NAMES.split(" "), "amp", "lt", "gt", "quot", "AMP", "LT", "GT", "QUOT", "COPY", "REG"]);

// Numerische Referenzen 0x80–0x9F meinen in der Praxis windows-1252
const C1_MAP: Record<number, number> = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02c6,
  0x89: 0x2030, 0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c,
  0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a,
  0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
};

function isAlnum(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

/** Dekodiert benannte und numerische Zeichenreferenzen (linear, ohne Regex). */
export function decodeEntities(s: string, inAttribute = false): string {
  let amp = s.indexOf("&");
  if (amp === -1) return s;
  let out = "";
  let last = 0;
  while (amp !== -1) {
    let i = amp + 1;
    let replacement: string | undefined;
    if (s.charCodeAt(i) === 35 /* # */) {
      i++;
      const hex = s.charCodeAt(i) === 120 || s.charCodeAt(i) === 88;
      if (hex) i++;
      const start = i;
      let code = 0;
      while (i < s.length && i - start < 32) {
        const c = s.charCodeAt(i);
        const d = c >= 48 && c <= 57 ? c - 48 : hex && c >= 97 && c <= 102 ? c - 87 : hex && c >= 65 && c <= 70 ? c - 55 : -1;
        if (d < 0) break;
        code = Math.min(code * (hex ? 16 : 10) + d, 0x110000);
        i++;
      }
      if (i > start) {
        if (s.charCodeAt(i) === 59) i++;
        if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) code = 0xfffd;
        replacement = String.fromCodePoint(C1_MAP[code] ?? code);
      }
    } else {
      const start = i;
      while (i < s.length && i - start < 32 && isAlnum(s.charCodeAt(i))) i++;
      if (i > start) {
        const name = s.slice(start, i);
        if (s.charCodeAt(i) === 59 && ENTITIES.has(name)) {
          replacement = ENTITIES.get(name);
          i++;
        } else {
          // Historische Form ohne Semikolon, z. B. "&nbsp" oder "&copy2026" – längster passender Präfix
          i = start;
          for (let len = Math.min(6, name.length); len >= 2; len--) {
            const prefix = name.slice(0, len);
            if (!LEGACY_ENTITIES.has(prefix)) continue;
            const next = s.charCodeAt(start + len);
            // In Attributen (URLs!) nicht, wenn alphanumerisch oder "=" folgt
            if (inAttribute && (isAlnum(next) || next === 61)) break;
            replacement = ENTITIES.get(prefix);
            i = start + len;
            break;
          }
        }
      }
    }
    if (replacement !== undefined) {
      out += s.slice(last, amp) + replacement;
      last = i;
    }
    amp = s.indexOf("&", Math.max(i, amp + 1));
  }
  return out + s.slice(last);
}

// ---------------------------------------------------------------------------------------------------------------
// Tokenizer und Baum

type Element = { tag: string; attrs: Record<string, string>; children: Node[]; parent: Element | null };
type Node = Element | string;

const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr", "keygen",
]);
/** Inhalt wird roh gelesen; außer title wird er verworfen. */
const RAW_TEXT_TAGS = new Set(["script", "style", "noscript", "iframe", "noembed", "noframes", "xmp", "textarea", "title", "plaintext"]);
const MAX_DEPTH = 400;
/** Höchstens so viele main- bzw. article-Kandidaten werden gerendert. */
const MAX_CANDIDATES = 20;

function isNameStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}
function isSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 12;
}

/** Gemeinsames, unveränderliches Objekt für Elemente ohne Attribute (spart Speicher bei großen Seiten). */
const NO_ATTRS: Record<string, string> = Object.freeze({}) as Record<string, string>;
/** Kinderliste für Elemente, die nie Kinder bekommen (leere Elemente, Tiefenbegrenzung). */
const NO_CHILDREN: Node[] = Object.freeze([]) as unknown as Node[];

/** Liest einen Start-Tag ab Position `lt` (zeigt auf "<"). `null`, wenn das Dokument mitten im Tag endet. */
function parseTagAt(src: string, lt: number, xml: boolean): { name: string; attrs: Record<string, string>; selfClosing: boolean; end: number } | null {
  const n = src.length;
  let i = lt + 1;
  const nameStart = i;
  let upper = false;
  while (i < n) {
    const c = src.charCodeAt(i);
    if (isSpace(c) || c === 47 /* / */ || c === 62 /* > */) break;
    if (c >= 65 && c <= 90) upper = true;
    i++;
  }
  const name = upper ? src.slice(nameStart, i).toLowerCase() : src.slice(nameStart, i);
  let attrs = NO_ATTRS;
  let selfClosing = false;
  while (i < n) {
    let c = src.charCodeAt(i);
    if (isSpace(c)) {
      i++;
      continue;
    }
    if (c === 62) return { name, attrs, selfClosing, end: i + 1 };
    if (c === 47) {
      selfClosing = src.charCodeAt(i + 1) === 62;
      i++;
      continue;
    }
    // Attributname
    const aStart = i;
    i++;
    while (i < n) {
      c = src.charCodeAt(i);
      if (isSpace(c) || c === 47 || c === 62 || c === 61 /* = */) break;
      i++;
    }
    const aName = src.slice(aStart, i).toLowerCase();
    while (i < n && isSpace(src.charCodeAt(i))) i++;
    let value = "";
    if (src.charCodeAt(i) === 61) {
      i++;
      while (i < n && isSpace(src.charCodeAt(i))) i++;
      const q = src.charCodeAt(i);
      if (q === 34 || q === 39) {
        const close = src.indexOf(q === 34 ? '"' : "'", i + 1);
        if (close === -1) return null;
        value = src.slice(i + 1, close);
        i = close + 1;
      } else {
        const vStart = i;
        while (i < n && !isSpace(src.charCodeAt(i)) && src.charCodeAt(i) !== 62) i++;
        value = src.slice(vStart, i);
      }
    }
    if (attrs === NO_ATTRS) attrs = {};
    if (!Object.hasOwn(attrs, aName)) attrs[aName] = value.indexOf("&") === -1 ? value : decodeEntities(value, !xml);
  }
  return null;
}

/** Findet das schließende `</name` (ohne Beachtung der Groß-/Kleinschreibung) ab `from`. */
function findClosingTag(src: string, name: string, from: number): number {
  let pos = from;
  for (;;) {
    const j = src.indexOf("</", pos);
    if (j === -1) return -1;
    const after = src.charCodeAt(j + 2 + name.length);
    if (src.slice(j + 2, j + 2 + name.length).toLowerCase() === name && (Number.isNaN(after) || isSpace(after) || after === 62 || after === 47)) return j;
    pos = j + 2;
  }
}

// Vereinfachte Regeln für implizit geschlossene Elemente
const CLOSES_P = new Set([
  "address", "article", "aside", "blockquote", "center", "details", "dialog", "dir", "div", "dl", "fieldset", "figcaption",
  "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hgroup", "hr", "main", "menu", "nav", "ol", "p",
  "pre", "section", "summary", "table", "ul", "li", "dd", "dt",
]);
const SCOPE_BOUNDARY = new Set(["html", "body", "table", "td", "th", "caption", "button", "object", "template", "marquee"]);
const HEADINGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
const LI_SCOPE = new Set([...SCOPE_BOUNDARY, "ul", "ol", "menu"]);
const DL_SCOPE = new Set([...SCOPE_BOUNDARY, "dl"]);
const DT_DD = new Set(["dt", "dd"]);
const TR_SCOPE = new Set(["table", "thead", "tbody", "tfoot"]);
const CELLS = new Set(["td", "th"]);
const CELL_SCOPE = new Set(["tr", "table"]);
const SECTIONS = new Set(["thead", "tbody", "tfoot"]);
const TABLE_SCOPE = new Set(["table"]);
const SELECT_SCOPE = new Set(["select", "datalist", "optgroup"]);
const NO_SCOPE = new Set<string>();
const P_SET = new Set(["p"]);
const LI_SET = new Set(["li"]);
const TR_SET = new Set(["tr"]);
const A_SET = new Set(["a"]);
const OPTION_SET = new Set(["option"]);

class TreeBuilder {
  readonly root: Element = { tag: "#root", attrs: NO_ATTRS, children: [], parent: null };
  title: string | undefined;
  private stack: Element[] = [this.root];
  private current: Element = this.root;
  private open = new Map<string, number>();
  private svgDepth = 0;
  private readonly xml: boolean;

  constructor(xml: boolean) {
    this.xml = xml;
  }

  text(s: string): void {
    if (!s) return;
    const children = this.current.children;
    const last = children[children.length - 1];
    if (typeof last === "string") children[children.length - 1] = last + s;
    else children.push(s);
  }

  private pop(): void {
    if (this.stack.length <= 1) return;
    const el = this.stack.pop()!;
    this.current = this.stack[this.stack.length - 1] ?? this.root;
    this.open.set(el.tag, (this.open.get(el.tag) ?? 1) - 1);
    if (el.tag === "svg") this.svgDepth--;
  }

  /** Schließt das nächste offene Element aus `tags`, sofern es vor einem Element aus `stop` liegt. */
  private closeNearest(tags: Set<string>, stop: Set<string>): void {
    for (let k = this.stack.length - 1, steps = 0; k > 0 && steps < 48; k--, steps++) {
      const el = this.stack[k];
      if (!el) break;
      if (tags.has(el.tag)) {
        while (this.stack.length > k) this.pop();
        return;
      }
      if (stop.has(el.tag)) return;
    }
  }

  start(name: string, attrs: Record<string, string>, selfClosing: boolean): void {
    if (!this.xml) {
      if (CLOSES_P.has(name) && (this.open.get("p") ?? 0) > 0) this.closeNearest(P_SET, SCOPE_BOUNDARY);
      if (name === "li") this.closeNearest(LI_SET, LI_SCOPE);
      else if (name === "dt" || name === "dd") this.closeNearest(DT_DD, DL_SCOPE);
      else if (name === "tr") this.closeNearest(TR_SET, TR_SCOPE);
      else if (name === "td" || name === "th") this.closeNearest(CELLS, CELL_SCOPE);
      else if (SECTIONS.has(name)) this.closeNearest(SECTIONS, TABLE_SCOPE);
      else if (name === "option" || name === "optgroup") this.closeNearest(OPTION_SET, SELECT_SCOPE);
      else if (HEADINGS.has(name) && HEADINGS.has(this.current.tag)) this.pop();
      else if (name === "a" && (this.open.get("a") ?? 0) > 0) this.closeNearest(A_SET, NO_SCOPE);
    }
    const isVoid = this.xml ? selfClosing : VOID_TAGS.has(name) || (selfClosing && this.svgDepth > 0);
    const leaf = isVoid || this.stack.length >= MAX_DEPTH;
    const el: Element = { tag: name, attrs, children: leaf ? NO_CHILDREN : [], parent: this.current };
    this.current.children.push(el);
    if (leaf) return;
    this.stack.push(el);
    this.current = el;
    this.open.set(name, (this.open.get(name) ?? 0) + 1);
    if (name === "svg") this.svgDepth++;
  }

  end(name: string): void {
    if (!this.xml) {
      if (name === "br") return this.start("br", NO_ATTRS, true);
      if (name === "body" || name === "html") return;
    }
    if (this.current.tag === name) return this.pop();
    if ((this.open.get(name) ?? 0) <= 0) return;
    while (this.stack.length > 1) {
      const top = this.current;
      this.pop();
      if (top.tag === name) return;
    }
  }

  raw(name: string, content: string): void {
    if (name === "title" && this.title === undefined && this.svgDepth === 0) this.title = collapse(decodeEntities(content));
  }
}

/** Zerlegt HTML/XML in einen einfachen Elementbaum. Läuft in O(n); unvollständige Tags am Ende werden verworfen. */
function parseMarkup(src: string, xml: boolean): TreeBuilder {
  const b = new TreeBuilder(xml);
  const n = src.length;
  let i = 0;
  while (i < n) {
    const lt = src.indexOf("<", i);
    if (lt === -1) {
      b.text(decodeEntities(src.slice(i)));
      break;
    }
    if (lt > i) b.text(decodeEntities(src.slice(i, lt)));
    const c = src.charCodeAt(lt + 1);
    if (c === 33 /* ! */) {
      if (src.startsWith("<!--", lt)) {
        const end = src.indexOf("-->", lt + 4);
        i = end === -1 ? n : end + 3;
      } else if (src.startsWith("<![CDATA[", lt)) {
        const end = src.indexOf("]]>", lt + 9);
        if (xml) b.text(src.slice(lt + 9, end === -1 ? n : end));
        i = end === -1 ? n : end + 3;
      } else {
        const end = src.indexOf(">", lt + 2);
        i = end === -1 ? n : end + 1;
      }
      continue;
    }
    if (c === 63 /* ? */) {
      const end = src.indexOf(">", lt + 2);
      i = end === -1 ? n : end + 1;
      continue;
    }
    if (c === 47 /* / */) {
      if (isNameStart(src.charCodeAt(lt + 2))) {
        let j = lt + 2;
        while (j < n && !isSpace(src.charCodeAt(j)) && src.charCodeAt(j) !== 62 && src.charCodeAt(j) !== 47) j++;
        const name = src.slice(lt + 2, j).toLowerCase();
        const end = src.indexOf(">", j);
        if (end === -1) break;
        b.end(name);
        i = end + 1;
      } else {
        const end = src.indexOf(">", lt + 2);
        i = end === -1 ? n : end + 1;
      }
      continue;
    }
    if (!isNameStart(c)) {
      b.text("<");
      i = lt + 1;
      continue;
    }
    const tag = parseTagAt(src, lt, xml);
    if (!tag) break;
    i = tag.end;
    if (!xml && RAW_TEXT_TAGS.has(tag.name)) {
      if (tag.name === "plaintext") break;
      const close = findClosingTag(src, tag.name, i);
      b.raw(tag.name, src.slice(i, close === -1 ? n : close));
      if (close === -1) break;
      const end = src.indexOf(">", close);
      i = end === -1 ? n : end + 1;
      continue;
    }
    b.start(tag.name, tag.attrs, tag.selfClosing);
  }
  return b;
}

// ---------------------------------------------------------------------------------------------------------------
// Ausgabe

const WS = /\s+/g;
const INVISIBLE = /[\u200b\u2060\ufeff\u00ad]/g;
const HAS_INVISIBLE = /[\u200b\u2060\ufeff\u00ad]/;
const NEEDS_COLLAPSE = /\s\s|[^\S ]|^\s|\s$/;

function collapse(s: string): string {
  if (HAS_INVISIBLE.test(s)) s = s.replace(INVISIBLE, "");
  return NEEDS_COLLAPSE.test(s) ? s.replace(WS, " ").trim() : s;
}

/** Baut leichtes Markdown mit Blockabständen auf; Zeilenumbrüche werden erst beim nächsten Text geschrieben. */
class Out {
  private parts: string[] = [];
  private pending = 0;
  private space = false;
  private empty = true;
  private lineStart = true;
  /** Direkt nach einem Listenpunkt: Blockabstände entfallen, damit der Inhalt auf derselben Zeile beginnt. */
  private afterMarker = false;
  /** Ungefähre Länge der Ausgabe; ab `limit` bricht der Renderer ab (das Ergebnis wird ohnehin gekürzt). */
  private length = 0;
  private readonly limit: number;
  prefix = "";

  constructor(limit = Number.POSITIVE_INFINITY) {
    this.limit = limit;
  }

  get full(): boolean {
    return this.length > this.limit;
  }

  block(n: 1 | 2): void {
    if (!this.afterMarker && n > this.pending) this.pending = n;
  }

  br(): void {
    if (!this.empty && !this.afterMarker) this.pending = Math.min(2, this.pending + 1);
  }

  /** Fließtext; Leerraum wird zusammengefasst. */
  text(s: string): void {
    if (!s) return;
    const c = collapse(s);
    const lead = /^\s/.test(s);
    if (!c) {
      if (lead) this.space = true;
      return;
    }
    if (lead) this.space = true;
    this.write(c);
    if (/\s$/.test(s)) this.space = true;
  }

  /** Schreibt `s` unverändert (eine Zeile). `marker`: danach kein Leerzeichen einfügen (Listenpunkt, Überschrift). */
  write(s: string, marker = false): void {
    if (this.pending > 0 && !this.empty) {
      const blank = "\n" + this.prefix.trimEnd();
      const breaks = blank.repeat(this.pending - 1) + "\n" + this.prefix;
      this.parts.push(breaks);
      this.length += breaks.length;
      this.lineStart = true;
    } else if (this.empty) {
      this.parts.push(this.prefix);
      this.length += this.prefix.length;
      this.lineStart = true;
    } else if (this.space && !this.lineStart) {
      this.parts.push(" ");
      this.length++;
    }
    this.pending = 0;
    this.space = false;
    this.empty = false;
    this.parts.push(s);
    this.length += s.length;
    this.lineStart = marker;
    this.afterMarker = marker;
  }

  /** Mehrzeiliger Text, z. B. vorformatiert oder bereits gerendert; Zeilen bekommen das aktuelle Präfix. */
  lines(s: string): void {
    let blank = 0;
    let first = true;
    for (const line of s.split("\n")) {
      if (!line.trim()) {
        blank++;
        continue;
      }
      if (!first) this.block(blank > 0 ? 2 : 1);
      first = false;
      blank = 0;
      this.write(line.trimEnd());
    }
  }

  /** Erzwingt eine Zeile ohne Leerraum-Logik (für <pre>). */
  rawLine(s: string): void {
    if (this.empty) {
      this.write(s);
      return;
    }
    this.parts.push("\n" + this.prefix + s);
    this.length += 1 + this.prefix.length + s.length;
    this.pending = 0;
    this.space = false;
    this.lineStart = false;
    this.afterMarker = false;
  }

  toString(): string {
    return this.parts.join("");
  }
}

const BLOCK_TAGS = new Set([
  "address", "article", "aside", "blockquote", "center", "details", "dialog", "dir", "div", "dl", "dt", "dd", "fieldset",
  "figcaption", "figure", "footer", "form", "header", "hgroup", "legend", "main", "menu", "nav", "p", "section", "summary",
  "caption", "body", "html", "noscript", "search",
]);
const PARAGRAPH_TAGS = new Set(["p", "blockquote", "figure", "section", "article", "main", "details", "dl", "address", "fieldset"]);
/** Elemente ohne lesbaren Inhalt bzw. reine Bedienelemente. */
const DROP_TAGS = new Set([
  "head", "script", "style", "noscript", "template", "svg", "math", "iframe", "object", "embed", "canvas", "audio", "video",
  "picture", "map", "button", "select", "datalist", "input", "textarea", "dialog", "nav", "aside", "title", "meta", "link",
  "base", "frameset", "frame", "applet", "slot", "menu",
]);
const DROP_ROLES = new Set(["navigation", "complementary", "search", "dialog", "alertdialog", "menubar", "menu", "toolbar", "tooltip"]);
const DROP_CLASSES = /(?:^|\s)(?:sr-only|visually-?hidden|screen-reader-text|skip-links?|hidden|d-none|hide)(?:\s|$)/;
const BOILERPLATE_RE = /cookie|consent|gdpr|onetrust|cookiebot|usercentrics|newsletter-popup|modal-backdrop/;
const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

function isHidden(el: Element): boolean {
  const a = el.attrs;
  if ("hidden" in a) return true;
  if (a["aria-hidden"]?.trim().toLowerCase() === "true") return true;
  if (el.tag === "input" && a.type?.toLowerCase() === "hidden") return true;
  const style = a.style;
  if (style && /(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(style)) return true;
  return false;
}

function hasAncestor(el: Element, tags: Set<string>): boolean {
  for (let p = el.parent; p; p = p.parent) {
    if (tags.has(p.tag) || tags.has(`role:${p.attrs.role ?? ""}`)) return true;
  }
  return false;
}

const CONTENT_CONTAINERS = new Set(["article", "main", "section", "role:main", "role:article"]);

/** Navigation, Kopf-/Fußbereiche, Cookie-Banner und versteckte Elemente. */
function isBoilerplate(el: Element): boolean {
  if (DROP_TAGS.has(el.tag) || isHidden(el)) return true;
  const role = el.attrs.role?.trim().toLowerCase();
  if (role && DROP_ROLES.has(role)) return true;
  // Kopf-/Fußbereich der Seite; innerhalb von article/section sind header/footer Teil des Inhalts
  if (el.tag === "header" || el.tag === "footer" || role === "banner" || role === "contentinfo") {
    return !hasAncestor(el, CONTENT_CONTAINERS);
  }
  if (el.tag === "main" || el.tag === "article" || el.tag === "body" || el.tag === "html") return false;
  const cls = el.attrs.class;
  if (cls) {
    const lower = cls.toLowerCase();
    if (DROP_CLASSES.test(lower)) return true;
    if (BOILERPLATE_RE.test(lower)) return looksLikeBanner(el);
  }
  const id = el.attrs.id?.toLowerCase();
  if (id && BOILERPLATE_RE.test(id)) return looksLikeBanner(el);
  return false;
}

/** Schutz vor Fehltreffern (z. B. Seiten-Wrapper mit Klasse "cookie-consent-active"): Banner sind kurz und enthalten
 *  keinen Hauptinhalt. */
function looksLikeBanner(el: Element): boolean {
  let chars = 0;
  let banner = true;
  walk(el, (d) => {
    if (d.tag === "main" || d.tag === "article" || d.tag === "h1") return !(banner = false);
    for (const c of d.children) if (typeof c === "string" && (chars += c.length) > 3000) return !(banner = false);
  });
  return banner;
}

function safeUrl(href: string | undefined, base: URL | undefined): string | undefined {
  const h = href?.trim();
  if (!h || h.startsWith("#")) return undefined;
  try {
    const u = base ? new URL(h, base) : new URL(h);
    if (!ALLOWED_PROTOCOLS.has(u.protocol)) return undefined;
    return u.href.replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/ /g, "%20");
  } catch {
    return undefined;
  }
}

/** Reiner Textinhalt (für <pre>, Feeds); `<br>` wird zum Zeilenumbruch. Iterativ, ohne Rekursion. */
function textContent(el: Element, keepBreaks = false): string {
  const parts: string[] = [];
  const stack: Node[] = [el];
  while (stack.length) {
    const node = stack.pop()!;
    if (typeof node === "string") {
      parts.push(node);
      continue;
    }
    if (node !== el && (node.tag === "script" || node.tag === "style")) continue;
    if (keepBreaks && node.tag === "br") parts.push("\n");
    for (let k = node.children.length - 1; k >= 0; k--) stack.push(node.children[k]!);
  }
  return parts.join("");
}

/** Besucht alle Elemente in Dokumentreihenfolge (iterativ); `visit` gibt `true` zurück, um abzubrechen. */
function walk(root: Element, visit: (el: Element) => boolean | void): void {
  const stack: Element[] = [root];
  while (stack.length) {
    const el = stack.pop()!;
    if (visit(el) === true) return;
    for (let k = el.children.length - 1; k >= 0; k--) {
      const c = el.children[k]!;
      if (typeof c !== "string") stack.push(c);
    }
  }
}

type Ctx = { inLink: boolean; inline: boolean; inItem: boolean; tableDepth: number; ordered: { n: number } | null };

class HtmlRenderer {
  private readonly base: URL | undefined;
  private readonly limit: number;
  /** Zähler gerenderter Tabellen (erkennt verschachtelte Layout-Tabellen). */
  private tables = 0;
  private readonly urls = new Map<string, string | undefined>();

  /** Absolute, erlaubte URL für ein href (zwischengespeichert, Seiten wiederholen Links oft). */
  private resolve(href: string | undefined): string | undefined {
    if (!href) return undefined;
    if (this.urls.has(href)) return this.urls.get(href);
    const url = safeUrl(href, this.base);
    if (this.urls.size < 10_000) this.urls.set(href, url);
    return url;
  }

  constructor(base: URL | undefined, limit = Number.POSITIVE_INFINITY) {
    this.base = base;
    this.limit = limit;
  }

  /** Rendert `root`; `cut`, wenn die Ausgabe an der Längengrenze abgebrochen wurde. */
  render(root: Element): { text: string; cut: boolean } {
    const out = new Out(this.limit);
    this.children(root, out, { inLink: false, inline: false, inItem: false, tableDepth: 0, ordered: null });
    return { text: cleanup(out.toString()), cut: out.full };
  }

  private children(el: Element, out: Out, ctx: Ctx): void {
    for (const c of el.children) {
      if (out.full) return;
      if (typeof c === "string") out.text(c);
      else this.node(c, out, ctx);
    }
  }

  private sub(el: Element, ctx: Ctx): string {
    const out = new Out(this.limit);
    this.children(el, out, ctx);
    return out.toString();
  }

  private node(el: Element, out: Out, ctx: Ctx): void {
    if (isBoilerplate(el)) return;
    const tag = el.tag;
    if (HEADINGS.has(tag)) {
      if (ctx.inline) return this.children(el, out, ctx);
      const text = collapse(this.sub(el, { ...ctx, inline: true }));
      if (!text) return;
      out.block(2);
      out.write(`${"#".repeat(Number(tag[1]))} ${text}`);
      out.block(2);
      return;
    }
    switch (tag) {
      case "br":
        if (ctx.inline) out.text(" ");
        else out.br();
        return;
      case "hr":
        if (ctx.inline) return;
        out.block(2);
        out.write("---");
        out.block(2);
        return;
      case "img":
        return;
      case "a":
        return this.link(el, out, ctx);
      case "pre":
        return this.pre(el, out, ctx);
      case "code":
      case "kbd":
      case "samp": {
        const code = collapse(textContent(el));
        if (!code) return;
        const fence = code.includes("`") ? "``" : "`";
        out.write(`${fence}${code}${fence}`);
        return;
      }
      case "ul":
      case "ol":
        if (ctx.inline) return this.children(el, out, ctx);
        out.block(el.parent?.tag === "li" ? 1 : 2);
        this.children(el, out, { ...ctx, ordered: tag === "ol" ? { n: Number.parseInt(el.attrs.start ?? "1", 10) || 1 } : null });
        out.block(el.parent?.tag === "li" ? 1 : 2);
        return;
      case "li": {
        if (ctx.inline) {
          out.text(" ");
          this.children(el, out, ctx);
          out.text(" ");
          return;
        }
        const value = Number.parseInt(el.attrs.value ?? "", 10);
        if (ctx.ordered && Number.isFinite(value)) ctx.ordered.n = value;
        const marker = ctx.ordered ? `${ctx.ordered.n++}. ` : "- ";
        out.block(1);
        const saved = out.prefix;
        out.write(marker, true);
        out.prefix = saved + " ".repeat(marker.length);
        this.children(el, out, { ...ctx, ordered: null, inItem: true });
        out.prefix = saved;
        out.block(1);
        return;
      }
      case "dd": {
        if (ctx.inline) return this.children(el, out, ctx);
        out.block(1);
        const saved = out.prefix;
        out.prefix = saved + "  ";
        this.children(el, out, ctx);
        out.prefix = saved;
        out.block(1);
        return;
      }
      case "blockquote": {
        if (ctx.inline) return this.children(el, out, ctx);
        out.block(2);
        const saved = out.prefix;
        out.prefix = saved + "> ";
        this.children(el, out, ctx);
        out.prefix = saved;
        out.block(2);
        return;
      }
      case "table":
        return this.table(el, out, ctx);
      case "td":
      case "th":
      case "tr":
        // Außerhalb einer Tabelle (kaputtes Markup): wie Blöcke behandeln
        if (!ctx.inline) out.block(1);
        else out.text(" ");
        this.children(el, out, ctx);
        if (!ctx.inline) out.block(1);
        else out.text(" ");
        return;
    }
    if (BLOCK_TAGS.has(tag) && !ctx.inline) {
      const gap = PARAGRAPH_TAGS.has(tag) && !ctx.inItem ? 2 : 1;
      out.block(gap);
      this.children(el, out, ctx);
      out.block(gap);
      return;
    }
    if (BLOCK_TAGS.has(tag)) out.text(" ");
    this.children(el, out, ctx);
    if (BLOCK_TAGS.has(tag)) out.text(" ");
  }

  private link(el: Element, out: Out, ctx: Ctx): void {
    const url = ctx.inLink ? undefined : this.resolve(el.attrs.href);
    if (!url) return this.children(el, out, ctx);
    let label: string;
    let isBlock = false;
    if (el.children.every((c) => typeof c === "string")) {
      // Häufigster Fall: reiner Textlink
      label = collapse(el.children.join(""));
    } else {
      const rendered = this.sub(el, { ...ctx, inLink: true });
      isBlock = rendered.includes("\n");
      label = collapse(
        isBlock
          ? rendered
              .split("\n")
              .map((l) => l.replace(/^\s*(?:#{1,6}\s+|[-*]\s+|\d+\.\s+|>\s*)/, ""))
              .join(" ")
          : rendered,
      );
    }
    if (!label) label = collapse(el.attrs["aria-label"] ?? el.attrs.title ?? "");
    if (!label) {
      walk(el, (d) => d.tag === "img" && !!(label = collapse(d.attrs.alt ?? "")));
    }
    if (!label) return;
    if (isBlock && !ctx.inline) out.block(1);
    if (label === url || `mailto:${label}` === url) out.write(label);
    else out.write(`[${label.replace(/\]/g, "\\]").replace(/\[/g, "\\[")}](${url})`);
    if (isBlock && !ctx.inline) out.block(1);
  }

  private pre(el: Element, out: Out, ctx: Ctx): void {
    let text = textContent(el, true).replace(/\r\n?/g, "\n").replace(INVISIBLE, "");
    if (text.startsWith("\n")) text = text.slice(1);
    text = text.replace(/\s+$/, "");
    if (!text.trim()) return;
    if (ctx.inline) {
      out.text(` ${text} `);
      return;
    }
    const codeEl = el.children.find((c): c is Element => typeof c !== "string" && c.tag === "code");
    const lang = /(?:^|\s)(?:language|lang)-([\w+#-]+)/.exec(codeEl?.attrs.class ?? el.attrs.class ?? "")?.[1] ?? "";
    const fence = text.includes("```") ? "````" : "```";
    out.block(2);
    out.write(fence + lang);
    for (const line of text.split("\n")) out.rawLine(line.replace(/\s+$/, ""));
    out.rawLine(fence);
    out.block(2);
  }

  private table(el: Element, out: Out, ctx: Ctx): void {
    this.tables++;
    // Sehr tief verschachtelte Tabellen nicht mehr gesondert aufbereiten (begrenzt den Aufwand)
    if (ctx.tableDepth >= 3 || ctx.inline) {
      if (!ctx.inline) out.block(1);
      this.children(el, out, ctx);
      if (!ctx.inline) out.block(1);
      return;
    }
    const inner: Ctx = { ...ctx, tableDepth: ctx.tableDepth + 1, ordered: null, inItem: false };
    const rows: Element[] = [];
    let caption: Element | undefined;
    const collect = (parent: Element) => {
      for (const c of parent.children) {
        if (typeof c === "string" || isBoilerplate(c)) continue;
        if (c.tag === "tr") rows.push(c);
        else if (c.tag === "thead" || c.tag === "tbody" || c.tag === "tfoot") collect(c);
        else if (c.tag === "caption") caption ??= c;
      }
    };
    collect(el);
    const role = el.attrs.role?.toLowerCase();
    let layout = role === "presentation" || role === "none";
    const grid: { text: string; header: boolean }[][] = [];
    let chars = 0;
    for (const tr of rows) {
      if (chars > this.limit) break;
      const cells: { text: string; header: boolean }[] = [];
      for (const c of tr.children) {
        if (typeof c === "string" || (c.tag !== "td" && c.tag !== "th") || isHidden(c)) continue;
        const tablesBefore = this.tables;
        const text = this.sub(c, inner);
        if (this.tables > tablesBefore || text.includes("\n\n")) layout = true;
        cells.push({ text, header: c.tag === "th" });
        chars += text.length + 3;
      }
      if (cells.some((cell) => cell.text)) grid.push(cells);
    }
    if (!grid.length && !caption) return;
    out.block(2);
    if (caption) {
      const cap = collapse(this.sub(caption, { ...inner, inline: true }));
      if (cap) {
        out.write(cap);
        out.block(1);
      }
    }
    if (layout) {
      for (const cells of grid) {
        for (const cell of cells) {
          if (!cell.text) continue;
          out.block(2);
          out.lines(cell.text);
        }
      }
    } else {
      grid.forEach((cells, idx) => {
        out.block(1);
        out.write(cells.map((cell) => collapse(cell.text).replace(/\|/g, "\\|")).join(" | "));
        if (idx === 0 && grid.length > 1 && cells.every((cell) => cell.header)) {
          out.block(1);
          out.write(cells.map(() => "---").join(" | "));
        }
      });
    }
    out.block(2);
  }
}

/** Entfernt Leerraum am Zeilenende und begrenzt Leerzeilen auf eine. */
function cleanup(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let blank = false;
  for (const raw of lines) {
    const line = raw.replace(/[ \t]+$/, "");
    const isBlank = !line.replace(/^[> ]+$/, "").trim();
    if (isBlank) {
      blank = out.length > 0;
      continue;
    }
    if (blank) out.push("");
    blank = false;
    out.push(line);
  }
  return out.join("\n");
}

function normalizeLines(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let blanks = 0;
  for (const raw of lines) {
    const line = raw.replace(/[ \t]+$/, "");
    if (!line) {
      blanks++;
      continue;
    }
    if (blanks && out.length) out.push("");
    blanks = 0;
    out.push(line);
  }
  return out.join("\n");
}

// ---------------------------------------------------------------------------------------------------------------
// HTML

type DocumentInfo = {
  body?: Element;
  mains: Element[];
  articles: Element[];
  firstH1?: Element;
  description?: string;
  ogTitle?: string;
  base?: string;
};

/** Ein Durchlauf über den Baum: Metadaten und Kandidaten für den Hauptinhalt. */
function scanDocument(root: Element): DocumentInfo {
  const info: DocumentInfo = { mains: [], articles: [] };
  let description: string | undefined;
  let og: string | undefined;
  let twitter: string | undefined;
  // Nur äußerste main/article sind Kandidaten: Verschachtelte (z. B. 100.000 × <main>) würden sonst je mit ihrem ganzen
  // Unterbaum gerendert – quadratische Laufzeit, die den Server minutenlang blockiert
  const inCandidate = new Set<Element>();
  const candidate = (el: Element, list: Element[]) => {
    if (!inCandidate.has(el) && !isHidden(el) && list.length < MAX_CANDIDATES) list.push(el);
    inCandidate.add(el);
  };
  walk(root, (el) => {
    if (el.parent && inCandidate.has(el.parent)) inCandidate.add(el);
    switch (el.tag) {
      case "body":
        info.body ??= el;
        break;
      case "base":
        if (info.base === undefined && el.attrs.href) info.base = el.attrs.href;
        break;
      case "h1":
        info.firstH1 ??= el;
        break;
      case "main":
        candidate(el, info.mains);
        return;
      case "article":
        candidate(el, info.articles);
        return;
      case "meta": {
        const key = (el.attrs.name ?? el.attrs.property ?? "").trim().toLowerCase();
        const content = collapse(el.attrs.content ?? "");
        if (!content) return;
        if (key === "description") description ??= content;
        else if (key === "og:description") og ??= content;
        else if (key === "twitter:description") twitter ??= content;
        else if (key === "og:title") info.ogTitle ??= content;
        return;
      }
    }
    if (el.attrs.role === "main") candidate(el, info.mains);
  });
  info.description = description ?? og ?? twitter;
  return info;
}

function toUrl(href: string | undefined, base?: URL): URL | undefined {
  if (!href) return undefined;
  try {
    return base ? new URL(href, base) : new URL(href);
  } catch {
    return undefined;
  }
}

function extractHtml(html: string, url: string, limit: number): Page {
  const { root, title } = parseMarkup(html, false);
  const meta = scanDocument(root);
  const pageUrl = toUrl(url);
  const base = toUrl(meta.base, pageUrl) ?? pageUrl;
  const renderer = new HtmlRenderer(base, limit);
  const { mains, articles, firstH1 } = meta;
  const body = meta.body ?? root;

  let content: { text: string; cut: boolean } | undefined;
  const pick = (candidates: Element[]) => {
    const rendered = candidates.map((el) => renderer.render(el));
    let best = rendered[0]!;
    for (const r of rendered) if (r.text.length > best.text.length) best = r;
    return { best, total: rendered.reduce((sum, r) => sum + r.text.length, 0) };
  };
  if (mains.length) {
    content = pick(mains).best;
  } else if (articles.length) {
    // Ein dominanter Artikel (z. B. Blogbeitrag mit Teasern) – sonst Übersichtsseite: ganzer Body
    const { best, total } = pick(articles);
    if (best.text.length >= total * 0.6) content = best;
  }
  if (content && content.text.length < 200) {
    const full = renderer.render(body);
    if (full.text.length > content.text.length * 3) content = full;
  }
  content ??= renderer.render(body);

  const pageTitle = title || meta.ogTitle || (firstH1 ? collapse(textContent(firstH1)) : "");
  return { title: pageTitle, text: content.text, description: meta.description, cut: content.cut };
}

// ---------------------------------------------------------------------------------------------------------------
// XML, RSS, Atom

function localName(tag: string): string {
  const i = tag.indexOf(":");
  return i === -1 ? tag : tag.slice(i + 1);
}

function child(el: Element | undefined, name: string): Element | undefined {
  return el?.children.find((c): c is Element => typeof c !== "string" && c.tag === name);
}

function childrenNamed(el: Element | undefined, names: string[]): Element[] {
  return (el?.children ?? []).filter((c): c is Element => typeof c !== "string" && names.includes(c.tag));
}

function extractXml(xml: string, url: string, limit: number): Page {
  const { root } = parseMarkup(xml, true);
  const top = root.children.find((c): c is Element => typeof c !== "string");
  if (!top) return { title: "", text: "" };
  const name = localName(top.tag);
  if (name === "rss" || name === "rdf" || name === "feed") return extractFeed(top, url, limit);
  // Allgemeines XML: Text ohne Tags, jedes Element auf eigener Zeile
  const out = new Out(limit);
  const visit = (el: Element, depth: number) => {
    for (const c of el.children) {
      if (out.full) return;
      if (typeof c === "string") out.text(c);
      else if (depth < MAX_DEPTH) {
        out.block(1);
        visit(c, depth + 1);
        out.block(1);
      }
    }
  };
  visit(root, 0);
  return { title: "", text: cleanup(out.toString()), cut: out.full };
}

function extractFeed(top: Element, url: string, limit: number): Page {
  const atom = localName(top.tag) === "feed";
  const channel = atom ? top : (child(top, "channel") ?? top);
  const text = (el: Element | undefined) => (el ? collapse(textContent(el)) : "");
  const title = text(child(channel, "title"));
  const description = text(child(channel, "description")) || text(child(channel, "subtitle")) || undefined;
  const items = atom ? childrenNamed(top, ["entry"]) : [...childrenNamed(channel, ["item"]), ...(channel === top ? [] : childrenNamed(top, ["item"]))];
  const pageUrl = toUrl(url);
  const parts: string[] = [];
  let chars = 0;
  let cut = false;
  for (const item of items) {
    if (chars > limit) {
      cut = true;
      break;
    }
    const lines: string[] = [];
    const itemTitle = text(child(item, "title"));
    let link: string | undefined;
    if (atom) {
      const links = childrenNamed(item, ["link"]);
      const alt = links.find((l) => !l.attrs.rel || l.attrs.rel === "alternate") ?? links[0];
      link = safeUrl(alt?.attrs.href, pageUrl);
    } else {
      link = safeUrl(text(child(item, "link")) || undefined, pageUrl) ?? safeUrl(text(child(item, "guid")) || undefined, pageUrl);
    }
    const date = text(child(item, "pubdate")) || text(child(item, "published")) || text(child(item, "updated")) || text(child(item, "dc:date"));
    const bodyEl = child(item, "description") ?? child(item, "summary") ?? child(item, "content:encoded") ?? child(item, "content");
    lines.push(`## ${itemTitle || "(ohne Titel)"}`);
    if (date) lines.push(date);
    if (link) lines.push(link);
    if (bodyEl) {
      // Beschreibungen enthalten meist (escaptes) HTML
      const html = bodyEl.children.some((c) => typeof c !== "string") ? serializeChildren(bodyEl) : textContent(bodyEl);
      const body = new HtmlRenderer(toUrl(link) ?? pageUrl, limit).render(parseMarkup(html, false).root);
      if (body.cut) cut = true;
      if (body.text) lines.push("", body.text);
    }
    const entry = lines.join("\n");
    parts.push(entry);
    chars += entry.length + 2;
  }
  const head = description ? `${description}\n\n` : "";
  return { title, text: cleanup(head + parts.join("\n\n")), description, cut };
}

/** Einfache Rückumwandlung eingebetteter XHTML-Elemente (Atom type="xhtml") für den HTML-Renderer. */
function serializeChildren(el: Element): string {
  const parts: string[] = [];
  const stack: (Node | { close: string })[] = [...el.children].reverse();
  while (stack.length) {
    const node = stack.pop()!;
    if (typeof node === "string") parts.push(node.replace(/&/g, "&amp;").replace(/</g, "&lt;"));
    else if ("close" in node) parts.push(`</${node.close}>`);
    else {
      const tag = localName(node.tag);
      const attrs = Object.entries(node.attrs)
        .map(([k, v]) => ` ${k}="${v.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`)
        .join("");
      parts.push(`<${tag}${attrs}>`);
      stack.push({ close: tag });
      for (let k = node.children.length - 1; k >= 0; k--) stack.push(node.children[k]!);
    }
  }
  return parts.join("");
}

// ---------------------------------------------------------------------------------------------------------------
// JSON, PDF

function formatJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return normalizeLines(text);
  }
}

/** Grenzen für PDFs aus dem Internet: Zeit, Speicher und Seitenzahl des Worker-Threads. */
const PDF_TIMEOUT_MS = 20_000;
const PDF_MAX_PAGES = 100;
const PDF_MAX_HEAP_MB = 256;
/**
 * Entpackte Datenströme liegen außerhalb des JS-Heaps (ArrayBuffer) und zählen nicht zu resourceLimits. Deshalb wacht
 * der Haupt-Thread über den Speicher des ganzen Prozesses und beendet den Worker, wenn er um mehr als das wächst.
 */
const PDF_MAX_RSS_GROWTH_MB = 256;
const PDF_RSS_POLL_MS = 10;

async function extractPdf(body: Buffer, url: string, maxChars: number): Promise<{ title: string; text: string }> {
  const { Worker } = await import("node:worker_threads");
  const worker = new Worker(new URL("./web-pdf-worker.ts", import.meta.url), {
    workerData: { body: new Uint8Array(body), maxPages: PDF_MAX_PAGES, maxChars: Number.isFinite(maxChars) ? maxChars : Number.MAX_SAFE_INTEGER },
    resourceLimits: { maxOldGenerationSizeMb: PDF_MAX_HEAP_MB, maxYoungGenerationSizeMb: 32 },
    stdout: true,
    stderr: true,
  });
  type Result = { ok: true; title: string; pages: string[]; morePages: boolean } | { ok: false; error: string };
  let timer: NodeJS.Timeout | undefined;
  let watchdog: NodeJS.Timeout | undefined;
  const rssLimit = process.memoryUsage.rss() + PDF_MAX_RSS_GROWTH_MB * 1024 * 1024;
  const result = await new Promise<Result>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, error: `Zeitlimit von ${PDF_TIMEOUT_MS / 1000} s überschritten` }), PDF_TIMEOUT_MS);
    watchdog = setInterval(() => {
      if (process.memoryUsage.rss() <= rssLimit) return;
      // Sofort beenden statt erst beim Auflösen: Jede Millisekunde kann weitere Hunderte MB entpacken
      void worker.terminate();
      resolve({ ok: false, error: "zu viel Speicher benötigt" });
    }, PDF_RSS_POLL_MS);
    worker.once("message", (m: Result) => resolve(m));
    worker.once("error", (err: Error) => resolve({ ok: false, error: /memory|heap/i.test(err.message) ? "zu viel Speicher benötigt" : err.message }));
    worker.once("exit", (code) => resolve({ ok: false, error: `Worker beendet (${code})` }));
  }).finally(() => {
    clearTimeout(timer);
    clearInterval(watchdog);
    void worker.terminate();
  });
  if (!result.ok) throw new Error(`PDF konnte nicht gelesen werden: ${result.error}`);
  const text = result.pages.map((t) => normalizeLines(t.trim())).filter(Boolean).join("\n\n");
  const note = result.morePages ? `\n\n[Hinweis: Nur die ersten ${PDF_MAX_PAGES} Seiten wurden gelesen.]` : "";
  return { title: collapse(result.title) || titleFromUrl(url), text: text + note };
}

// ---------------------------------------------------------------------------------------------------------------
// Hilfen

function titleFromUrl(url: string): string {
  const u = toUrl(url);
  if (!u) return url;
  const segment = u.pathname.split("/").filter(Boolean).pop();
  if (!segment) return u.hostname;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Kürzt auf höchstens `maxChars` Zeichen, bevorzugt an Absatz-, Zeilen-, Satz- oder Wortgrenzen. */
export function truncateText(text: string, maxChars: number): { text: string; truncated: boolean } {
  const max = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : text.length;
  if (text.length <= max) return { text, truncated: false };
  let cut = max;
  // Keine halben Surrogatpaare
  const c = text.charCodeAt(cut - 1);
  if (c >= 0xd800 && c <= 0xdbff) cut--;
  const window = text.slice(0, cut);
  const minCut = Math.floor(cut * 0.7);
  const candidates = [window.lastIndexOf("\n\n"), window.lastIndexOf("\n")];
  let end = -1;
  for (const pos of candidates) {
    if (pos >= minCut) {
      end = pos;
      break;
    }
  }
  if (end === -1) {
    const sentence = Math.max(window.lastIndexOf(". "), window.lastIndexOf("! "), window.lastIndexOf("? "));
    if (sentence >= minCut) end = sentence + 1;
  }
  if (end === -1) {
    const space = window.lastIndexOf(" ");
    if (space >= minCut) end = space;
  }
  return { text: (end === -1 ? window : window.slice(0, end)).trimEnd(), truncated: true };
}
