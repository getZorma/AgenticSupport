import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeEntities, extractContent, truncateText } from "../src/web-extract.ts";
import { WebFetchError } from "../src/web-fetch.ts";

const URL_ = "https://www.example.de/ratgeber/artikel.html";

function html(body: string | Buffer, opts: { contentType?: string; charset?: string; url?: string; maxChars?: number } = {}) {
  return extractContent(
    {
      url: opts.url ?? URL_,
      contentType: opts.contentType ?? "text/html",
      charset: opts.charset,
      body: typeof body === "string" ? Buffer.from(body, "utf8") : body,
    },
    { maxChars: opts.maxChars ?? 100_000 },
  );
}

/** Erzeugt ein minimales, gültiges PDF mit einer Textzeile pro Seite. */
function makePdf(pages: string[], title: string): Buffer {
  const objects: string[] = [];
  const pageIds = pages.map((_, i) => 3 + i * 2);
  const fontId = 3 + pages.length * 2;
  const infoId = fontId + 1;
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  pages.forEach((text, i) => {
    const pageId = pageIds[i]!;
    const stream = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`;
    objects[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${pageId + 1} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> >>`;
    objects[pageId + 1] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  });
  objects[fontId] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  objects[infoId] = `<< /Title (${title}) >>`;
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = pdf.length;
    pdf += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id++) pdf += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R /Info ${infoId} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

const REALISTIC_PAGE = `<!DOCTYPE html>
<html lang="de">
<head>
  <meta charset="utf-8">
  <title>Heizkosten sparen: 7 Tipps | Ratgeber</title>
  <meta name="description" content="So senken Sie Ihre Heizkosten &ndash; einfache Ma&szlig;nahmen.">
  <meta property="og:description" content="OG-Beschreibung">
  <style>body { color: red } .x::before { content: "<p>kein Text</p>" }</style>
  <script>window.dataLayer = []; if (a < b && c > d) { document.write("<p>Skript</p>") }</script>
  <script type="application/ld+json">{"@type": "Article"}</script>
</head>
<body class="cookie-consent-active">
  <a class="skip-link" href="#content">Zum Inhalt springen</a>
  <header class="site-header">
    <a href="/"><img src="/logo.svg" alt="Firmenlogo"></a>
    <nav aria-label="Hauptmenü"><ul><li><a href="/produkte">Produkte</a></li><li><a href="/kontakt">Kontakt</a></li></ul></nav>
  </header>
  <div id="cookie-banner" class="cookie-consent">
    <p>Wir verwenden Cookies, um Ihr Erlebnis zu verbessern.</p>
    <button>Alle akzeptieren</button><button>Ablehnen</button>
  </div>
  <!-- <p>Auskommentierter Text</p> -->
  <main id="content">
    <article>
      <header><h1>Heizkosten sparen: 7&nbsp;Tipps</h1><p class="meta">Von Erika Muster &middot; 12.&#8239;Dezember 2026</p></header>
      <p>Mit wenigen Ma&szlig;nahmen lassen sich die <strong>Heizkosten</strong> deutlich senken.
         Mehr dazu im <a href="../energie/foerderung.html?jahr=2026&amp;typ=waerme">F&ouml;rderratgeber</a>.</p>
      <h2>Die Tipps</h2>
      <ol>
        <li>Raumtemperatur um 1&deg;C senken</li>
        <li>Heizkörper entlüften</li>
        <li><a href="javascript:void(0)">Rechner öffnen</a></li>
      </ol>
      <p hidden>Versteckter Absatz</p>
      <div style="display: none">Auch versteckt</div>
      <span aria-hidden="true">★★★</span>
      <noscript><p>Bitte JavaScript aktivieren</p></noscript>
      <template><p>Vorlage</p></template>
      <svg viewBox="0 0 10 10"><title>Icon</title><text>SVG-Text</text></svg>
      <iframe src="https://ads.example.com">Werbung</iframe>
      <h2>Kosten im Überblick</h2>
      <table>
        <thead><tr><th>Maßnahme</th><th>Ersparnis</th></tr></thead>
        <tbody>
          <tr><td>Temperatur senken</td><td>6&nbsp;%</td></tr>
          <tr><td>Entlüften</td><td>bis 15&nbsp;&euro;</td></tr>
        </tbody>
      </table>
      <p>Adresse:<br>Musterstraße 1<br>12345 Musterstadt</p>
      <footer><p>Quelle: Verbraucherzentrale</p></footer>
    </article>
    <aside><h3>Das könnte Sie auch interessieren</h3><a href="/andere">Anderer Artikel</a></aside>
  </main>
  <footer class="site-footer"><a href="/impressum">Impressum</a> &copy; 2026</footer>
  <script>tracking();</script>
</body>
</html>`;

test("realistische Seite: Hauptinhalt ohne Navigation, Banner, Skripte und Versteckte", async () => {
  const page = await html(REALISTIC_PAGE);
  assert.equal(page.title, "Heizkosten sparen: 7 Tipps | Ratgeber");
  assert.equal(page.description, "So senken Sie Ihre Heizkosten – einfache Maßnahmen.");
  assert.equal(page.truncated, false);
  const t = page.text;
  assert.match(t, /^# Heizkosten sparen: 7 Tipps$/m);
  assert.match(t, /Von Erika Muster · 12\. Dezember 2026/);
  assert.match(t, /Mit wenigen Maßnahmen lassen sich die Heizkosten deutlich senken\. Mehr dazu im \[Förderratgeber\]\(https:\/\/www\.example\.de\/energie\/foerderung\.html\?jahr=2026&typ=waerme\)\./);
  assert.match(t, /^## Die Tipps$/m);
  assert.match(t, /^1\. Raumtemperatur um 1°C senken\n2\. Heizkörper entlüften\n3\. Rechner öffnen$/m);
  assert.match(t, /^Maßnahme \| Ersparnis\n--- \| ---\nTemperatur senken \| 6 %\nEntlüften \| bis 15 €$/m);
  assert.match(t, /^Adresse:\nMusterstraße 1\n12345 Musterstadt$/m);
  assert.match(t, /Quelle: Verbraucherzentrale/, "footer innerhalb des Artikels bleibt");
  for (const unwanted of [
    "Cookies", "akzeptieren", "Produkte", "Kontakt", "Impressum", "Zum Inhalt", "Firmenlogo", "Auskommentiert", "Skript",
    "dataLayer", "color: red", "Versteckt", "Auch versteckt", "★", "JavaScript aktivieren", "Vorlage", "SVG-Text", "Icon",
    "Werbung", "interessieren", "Anderer Artikel", "javascript:", "tracking", "@type",
  ]) {
    assert.ok(!t.includes(unwanted), `unerwünscht: ${unwanted}\n---\n${t}`);
  }
  assert.doesNotMatch(t, /\n\n\n/);
  assert.doesNotMatch(t, /[ \t]$/m);
});

test("article wird bevorzugt, wenn es kein main gibt; mehrere Teaser → ganzer Body", async () => {
  const single = await html(`<body><div class="sidebar">Seitenleiste mit Werbung</div>
    <article><h1>Beitrag</h1><p>${"Inhalt des Beitrags. ".repeat(20)}</p></article></body>`);
  assert.match(single.text, /^# Beitrag/);
  assert.doesNotMatch(single.text, /Seitenleiste/);

  const listing = await html(`<body><h1>Blog</h1>
    <article><h2>Eins</h2><p>${"Teaser eins. ".repeat(10)}</p></article>
    <article><h2>Zwei</h2><p>${"Teaser zwei. ".repeat(10)}</p></article></body>`);
  assert.match(listing.text, /^# Blog/);
  assert.match(listing.text, /## Eins[\s\S]*## Zwei/);
});

test("sehr kurzes main fällt auf den Body zurück", async () => {
  const page = await html(`<body><main><p>Lädt …</p></main><div class="content"><h1>Echter Inhalt</h1><p>${"Text ".repeat(100)}</p></div></body>`);
  assert.match(page.text, /# Echter Inhalt/);
});

test("Body ohne Semantik: Überschriften, Listen, Code, Zitate, Definitionslisten", async () => {
  const page = await html(`<html><body>
    <h3>Titel <a href="/x">mit Link</a></h3>
    <div>Erste Zeile</div><div>Zweite Zeile</div>
    <ul><li>eins<ul><li>eins-a</li></ul></li><li><p>zwei</p><p>zwei weiter</p></li></ul>
    <p>Inline <code>npm i</code> und <kbd>Strg</kbd>.</p>
    <pre><code class="language-ts">const a = 1;

  if (a &lt; 2) {}</code></pre>
    <blockquote><p>Zitat eins</p><p>Zitat zwei</p></blockquote>
    <dl><dt>Begriff</dt><dd>Erklärung</dd></dl>
    <hr>
    <p>Ende</p>
  </body></html>`);
  const t = page.text;
  assert.match(t, /^### Titel \[mit Link\]\(https:\/\/www\.example\.de\/x\)$/m);
  assert.match(t, /^Erste Zeile\nZweite Zeile$/m);
  assert.match(t, /^- eins\n {2}- eins-a\n- zwei\n {2}zwei weiter$/m);
  assert.match(t, /Inline `npm i` und `Strg`\./);
  assert.match(t, /```ts\nconst a = 1;\n\n {2}if \(a < 2\) \{\}\n```/);
  assert.match(t, /^> Zitat eins\n\n> Zitat zwei$/m);
  assert.match(t, /^Begriff\n {2}Erklärung$/m);
  assert.match(t, /^---$/m);
  assert.equal(page.title, "artikel.html", "ohne <title>, og:title und h1: aus der URL");
  assert.equal((await html("<body><h1>Nur <i>H1</i></h1></body>")).title, "Nur H1");
  assert.equal((await html('<meta property="og:title" content="OG-Titel"><h1>H1</h1>')).title, "OG-Titel");
});

test("Links: relativ, <base>, Anker, javascript:/data:, mailto, Bildlinks, Karten", async () => {
  const page = await html(`<head><base href="https://cdn.example.org/docs/"></head><body><main>
    <p><a href="kapitel/2">Kapitel 2</a> <a href="//andere.example/x">Protokollrelativ</a>
    <a href="#abschnitt">Sprungmarke</a> <a href="JavaScript:alert(1)">Böse</a> <a href="data:text/html,hi">Daten</a>
    <a href="mailto:info@example.de">info@example.de</a> <a href="/wiki/Foo_(Bar)">Klammern</a>
    <a href="/bild"><img src="x.png" alt="Bildlink"></a> <a href="/leer"></a></p>
    <a href="/karte"><h3>Kartentitel</h3><p>Kartentext</p></a>
  </main></body>`);
  const t = page.text;
  assert.match(t, /\[Kapitel 2\]\(https:\/\/cdn\.example\.org\/docs\/kapitel\/2\)/);
  assert.match(t, /\[Protokollrelativ\]\(https:\/\/andere\.example\/x\)/);
  assert.match(t, /Sprungmarke Böse Daten/);
  assert.doesNotMatch(t, /javascript|data:|#abschnitt/i);
  assert.match(t, /info@example\.de/);
  assert.doesNotMatch(t, /\[info@example\.de\]/);
  assert.match(t, /\[Klammern\]\(https:\/\/cdn\.example\.org\/wiki\/Foo_%28Bar%29\)/);
  assert.match(t, /\[Bildlink\]\(https:\/\/cdn\.example\.org\/bild\)/);
  assert.doesNotMatch(t, /leer/);
  assert.match(t, /^\[Kartentitel Kartentext\]\(https:\/\/cdn\.example\.org\/karte\)$/m);
});

test("Layout-Tabellen werden als Blöcke ausgegeben", async () => {
  const page = await html(`<body><table role="presentation"><tr>
    <td><h2>Spalte links</h2><p>Absatz eins</p><p>Absatz zwei</p></td>
    <td><table><tr><td>innen</td><td>daten</td></tr></table></td>
  </tr></table></body>`);
  assert.match(page.text, /## Spalte links\n\nAbsatz eins\n\nAbsatz zwei/);
  assert.match(page.text, /innen \| daten/);
});

test("kaputtes Markup wird tolerant verarbeitet", async () => {
  const page = await html(`<body><p>Eins<p>Zwei <b>fett <i>kursiv</b> weiter</i><div>Block</div>
    <ul><li>a<li>b</ul> a < b und c <= d <table><tr><td>x<td>y<tr><td>z</table> <img src="x" alt="Bild ohne Link">
    <p>Ende <span title="unterminiert>Rest`);
  const t = page.text;
  assert.match(t, /^Eins\n\nZwei fett kursiv weiter\n\nBlock$/m);
  assert.match(t, /^- a\n- b$/m);
  assert.match(t, /a < b und c <= d/);
  assert.match(t, /^x \| y\nz$/m);
  assert.doesNotMatch(t, /Bild ohne Link|Rest/);
});

test("Entities: benannt, numerisch, historisch ohne Semikolon, in Attributen", async () => {
  assert.equal(decodeEntities("&amp;&lt;&gt;&quot;&apos;&nbsp;&auml;&ouml;&uuml;&Auml;&szlig;&euro;&mdash;&ndash;&hellip;&copy;&reg;&trade;"), '&<>"\' äöüÄß€—–…©®™');
  assert.equal(decodeEntities("&#65;&#x42;&#X43;&#128;&#150;&#0;&#xD800;&#99999999;&#x1F600;"), "ABC€–���😀");
  assert.equal(decodeEntities("&unbekannt; &amp &copy2026 & &; &#; &#x;"), "&unbekannt; & ©2026 & &; &#; &#x;");
  assert.equal(decodeEntities("?a=1&copy=2&amp;b=3", true), "?a=1&copy=2&b=3");
  assert.equal(decodeEntities("&AMP;&LT;&Uuml;"), "&<Ü");
  const page = await html(`<p title="x">5&nbsp;&lt;&nbsp;6 &amp;&amp; &#8222;Zitat&#8220; &shy;Trenn&shy;strich&#8203;</p>`);
  assert.equal(page.text, "5 < 6 && „Zitat“ Trennstrich");
});

test("Zeichensatz: Header, BOM, meta charset, http-equiv, Fallback", async () => {
  const latin = Buffer.from("<html><head><title>M\xfcnchen</title></head><body><p>Gr\xfc\xdfe f\xfcr \x80 5 \x96 Stra\xdfe</p></body></html>", "latin1");
  // Header
  assert.match((await html(latin, { charset: "windows-1252" })).text, /Grüße für € 5 – Straße/);
  assert.match((await html(latin, { contentType: "text/html; charset=ISO-8859-1" })).text, /Grüße für/);
  // <meta charset>
  const meta = Buffer.concat([Buffer.from('<meta charset="iso-8859-15">', "latin1"), Buffer.from("<p>\xa4 Euro, \xe4</p>", "latin1")]);
  assert.match((await html(meta)).text, /€ Euro, ä/);
  // <meta http-equiv>
  const equiv = Buffer.from('<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=windows-1252"><p>\x93Zitat\x94</p>', "latin1");
  assert.match((await html(equiv)).text, /“Zitat”/);
  // BOM schlägt Header
  const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("<p>Grüße</p>", "utf8")]);
  assert.equal((await html(bom, { charset: "windows-1252" })).text, "Grüße");
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("<p>Ünïcödé</p>", "utf16le")]);
  assert.equal((await html(utf16)).text, "Ünïcödé");
  // Ohne Angabe: UTF-8, bei ungültigem UTF-8 windows-1252
  assert.equal((await html(Buffer.from("<p>Grüße</p>", "utf8"))).text, "Grüße");
  assert.match((await html(latin)).title, /^München$/);
  // Unbekanntes Label → Fallback
  assert.equal((await html(Buffer.from("<p>Grüße</p>", "utf8"), { charset: "x-gibts-nicht" })).text, "Grüße");
  // Text mit Header-Zeichensatz
  const text = await extractContent({ url: "https://x.de/a.txt", contentType: "text/plain", charset: "iso-8859-1", body: Buffer.from("Gr\xfc\xdfe", "latin1") }, { maxChars: 100 });
  assert.equal(text.text, "Grüße");
});

test("JSON wird hübsch formatiert", async () => {
  const res = await extractContent(
    { url: "https://api.example.com/v1/items", contentType: "application/json", body: Buffer.from('{"a":1,"b":[true,null,"ü"]}') },
    { maxChars: 1000 },
  );
  assert.equal(res.text, '{\n  "a": 1,\n  "b": [\n    true,\n    null,\n    "ü"\n  ]\n}');
  assert.equal(res.title, "items");
  const ld = await extractContent({ url: "https://x.de/", contentType: "application/ld+json", body: Buffer.from("[1,2]") }, { maxChars: 100 });
  assert.equal(ld.text, "[\n  1,\n  2\n]");
  assert.equal(ld.title, "x.de");
  const broken = await extractContent({ url: "https://x.de/", contentType: "application/json", body: Buffer.from("{kaputt") }, { maxChars: 100 });
  assert.equal(broken.text, "{kaputt");
});

test("Text, Markdown und CSV bleiben Text", async () => {
  for (const contentType of ["text/plain", "text/markdown", "text/csv"]) {
    const res = await extractContent({ url: "https://x.de/datei.md", contentType, body: Buffer.from("# Titel\r\n\r\n\r\n\r\na;b  \r\n<p>kein html</p>") }, { maxChars: 1000 });
    assert.equal(res.text, "# Titel\n\na;b\n<p>kein html</p>");
    assert.equal(res.title, "datei.md");
  }
});

test("XML ohne Tags, RSS und Atom als Liste von Einträgen", async () => {
  const xml = await extractContent(
    { url: "https://x.de/data.xml", contentType: "application/xml", body: Buffer.from('<?xml version="1.0"?><root><a>Eins &amp; zwei</a><b x="1"><c>Drei</c><![CDATA[<roh>]]></b></root>') },
    { maxChars: 1000 },
  );
  assert.equal(xml.text, "Eins & zwei\nDrei\n<roh>");

  const rss = await extractContent(
    {
      url: "https://blog.example.de/feed",
      contentType: "application/rss+xml",
      body: Buffer.from(
        '<?xml version="1.0" encoding="ISO-8859-1"?><rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel>' +
          "<title>Beispiel-Blog</title><description>Neues aus M\xfcnchen</description><link>https://blog.example.de/</link>" +
          "<item><title>Erster Beitrag</title><link>/2026/erster</link><pubDate>Wed, 16 Dec 2026 10:00:00 GMT</pubDate>" +
          "<description>&lt;p&gt;Hallo &lt;b&gt;Welt&lt;/b&gt; &lt;a href=&quot;/mehr&quot;&gt;mehr&lt;/a&gt;&lt;/p&gt;</description></item>" +
          "<item><title>Zweiter</title><link>https://blog.example.de/2026/zweiter</link><description><![CDATA[<p>Text <i>zwei</i></p><script>x()</script>]]></description></item>" +
          "</channel></rss>",
        "latin1",
      ),
    },
    { maxChars: 10_000 },
  );
  assert.equal(rss.title, "Beispiel-Blog");
  assert.equal(rss.description, "Neues aus München");
  assert.match(rss.text, /## Erster Beitrag\nWed, 16 Dec 2026 10:00:00 GMT\nhttps:\/\/blog\.example\.de\/2026\/erster\n\nHallo Welt \[mehr\]\(https:\/\/blog\.example\.de\/mehr\)/);
  assert.match(rss.text, /## Zweiter\nhttps:\/\/blog\.example\.de\/2026\/zweiter\n\nText zwei$/);
  assert.doesNotMatch(rss.text, /x\(\)|<p>/);

  const atom = await extractContent(
    {
      url: "https://x.de/atom.xml",
      contentType: "application/atom+xml",
      body: Buffer.from(
        '<feed xmlns="http://www.w3.org/2005/Atom"><title type="text">Atom-Feed</title><subtitle>Untertitel</subtitle>' +
          '<entry><title>Eintrag</title><link rel="alternate" href="https://x.de/e1"/><updated>2026-12-01T00:00:00Z</updated>' +
          '<content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>XHTML <b>Inhalt</b></p></div></content></entry></feed>',
      ),
    },
    { maxChars: 10_000 },
  );
  assert.equal(atom.title, "Atom-Feed");
  assert.match(atom.text, /## Eintrag\n2026-12-01T00:00:00Z\nhttps:\/\/x\.de\/e1\n\nXHTML Inhalt/);
});

test("PDF über unpdf mit Titel aus den Metadaten", async () => {
  const res = await extractContent(
    { url: "https://x.de/docs/bericht.pdf", contentType: "application/pdf", body: makePdf(["Hallo PDF Seite eins", "Seite zwei"], "Jahresbericht") },
    { maxChars: 1000 },
  );
  assert.equal(res.title, "Jahresbericht");
  assert.match(res.text, /Hallo PDF Seite eins\n\nSeite zwei/);
  // Ohne Typ am Inhalt erkannt
  const sniffed = await extractContent({ url: "https://x.de/download", contentType: "application/octet-stream", body: makePdf(["Erkannt"], "T") }, { maxChars: 100 });
  assert.match(sniffed.text, /Erkannt/);
  await assert.rejects(
    extractContent({ url: "https://x.de/a.pdf", contentType: "application/pdf", body: Buffer.from("%PDF-1.4 kaputt") }, { maxChars: 100 }),
    /PDF konnte nicht gelesen werden/,
  );
});

test("nicht unterstützte Typen ergeben WebFetchError unsupported_type", async () => {
  for (const [contentType, body] of [
    ["image/png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0])],
    ["image/svg+xml", Buffer.from("<svg/>")],
    ["application/zip", Buffer.from("PK\x03\x04")],
    ["application/octet-stream", Buffer.from([0, 1, 2, 3, 4, 255])],
  ] as const) {
    await assert.rejects(
      extractContent({ url: "https://x.de/datei", contentType, body }, { maxChars: 100 }),
      (err: unknown) => err instanceof WebFetchError && err.code === "unsupported_type" && /nicht als Text/.test(err.message),
      contentType,
    );
  }
  // Ohne Typ, aber erkennbar
  const sniffed = await extractContent({ url: "https://x.de/", contentType: "", body: Buffer.from("<!DOCTYPE html><title>T</title><p>Hallo</p>") }, { maxChars: 100 });
  assert.equal(sniffed.text, "Hallo");
});

test("leere Antwort ohne Content-Type ergibt leeren Text statt Typfehler", async () => {
  const page = await extractContent({ url: "https://x.de/leer", contentType: "", body: Buffer.alloc(0) }, { maxChars: 100 });
  assert.equal(page.text, "");
});

test("Kürzen an sinnvoller Grenze", async () => {
  const paragraphs = Array.from({ length: 50 }, (_, i) => `<p>Absatz ${i} mit etwas Text, der den Absatz füllt.</p>`).join("");
  const page = await html(`<main>${paragraphs}</main>`, { maxChars: 500 });
  assert.equal(page.truncated, true);
  assert.ok(page.text.length <= 500);
  assert.match(page.text, /füllt\.$/);
  assert.equal((await html(`<p>kurz</p>`, { maxChars: 500 })).truncated, false);

  assert.deepEqual(truncateText("Eins zwei drei vier", 12), { text: "Eins zwei", truncated: true });
  assert.deepEqual(truncateText("Satz eins. Satz zwei ist lang", 22), { text: "Satz eins. Satz zwei", truncated: true });
  assert.deepEqual(truncateText("abcdefghij", 4), { text: "abcd", truncated: true });
  assert.deepEqual(truncateText("ab😀", 3), { text: "ab", truncated: true }, "kein halbes Surrogatpaar");
  assert.deepEqual(truncateText("abc", 0), { text: "", truncated: true });
});

test("große Eingaben (~3 MB) in unter einer Sekunde", async () => {
  const row = `<div class="item"><h3>Produkt &amp; Co</h3><p>Beschreibung mit <a href="/p/1">Link</a> und <b>fett</b> &euro; 12,99.</p><ul><li>a</li><li>b</li></ul><table><tr><td>x</td><td>y</td></tr></table></div>\n`;
  const big = `<html><body><main>${row.repeat(Math.ceil(3_000_000 / row.length))}</main></body></html>`;
  assert.ok(big.length >= 3_000_000);
  // Bester von zwei Durchläufen: der erste enthält den JIT-Kaltstart, die Testsuite läuft parallel
  let ms = Number.POSITIVE_INFINITY;
  let start = 0;
  let page: Awaited<ReturnType<typeof html>> | undefined;
  for (let run = 0; run < 2; run++) {
    start = performance.now();
    page = await html(big, { maxChars: 500_000 }); // wie web.ts (MAX_PAGE_CHARS)
    ms = Math.min(ms, performance.now() - start);
  }
  assert.ok(page);
  assert.ok(ms < 1000, `zu langsam: ${ms.toFixed(0)} ms`);
  assert.equal(page.truncated, true);
  assert.ok(page.text.length <= 500_000 && page.text.length > 450_000);
  assert.match(page.text, /^### Produkt & Co/);

  // Pathologische Eingaben: keine quadratische Laufzeit, kein Stack-Überlauf
  const nasty = [
    "<div>".repeat(200_000) + "tief" + "</span>".repeat(200_000),
    "<".repeat(1_000_000),
    "<a href='".repeat(100_000),
    "&".repeat(500_000) + "&#".repeat(200_000) + "&amp".repeat(200_000),
    "<!--".repeat(300_000),
    "<li>".repeat(100_000) + "<ul>" + "<div>".repeat(1000) + "<li>x".repeat(50_000),
    "<script>" + "</scrip".repeat(300_000),
    "<table>".repeat(50_000) + "<tr><td>".repeat(50_000),
    "<a href=/x>".repeat(100_000) + "<p>",
    "<p class='cookie'>".repeat(20_000) + "x",
  ];
  for (const input of nasty) {
    start = performance.now();
    await html(input, { maxChars: 10_000 });
    const t = performance.now() - start;
    assert.ok(t < 1500, `zu langsam (${t.toFixed(0)} ms) für ${input.slice(0, 30)}…`);
  }
});
