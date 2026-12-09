import { test } from "node:test";
import assert from "node:assert/strict";
import { extractText, htmlToText } from "../src/knowledge/parse.ts";
import { renderMigration } from "../src/migrate.ts";
import { SecretBox, SECRET_MASK, hashPassword, keepSecret, verifyPassword } from "../src/secrets.ts";
import { WikiJsClient, pageToMarkdown } from "../src/knowledge/wikijs.ts";

test("HTML wird zu Text mit Markdown-Überschriften", () => {
  const out = htmlToText("<h2>Titel</h2><p>A &amp; B</p><script>x()</script><ul><li>eins</li><li>zwei</li></ul>");
  assert.match(out, /^## Titel/);
  assert.match(out, /A & B/);
  assert.match(out, /- eins\n- zwei/);
  assert.doesNotMatch(out, /x\(\)/);
});

test("unbekannte Dateitypen werden abgelehnt", async () => {
  await assert.rejects(extractText(Buffer.from(""), "x.exe"), /nicht unterstützt/);
  assert.equal(await extractText(Buffer.from("# Hi"), "a.md"), "# Hi");
});

test("Migration: Vektorspalte startet ohne feste Dimension", () => {
  const src = "vector({{EMBEDDING_DIMENSIONS}}) '{{TEXT_SEARCH_CONFIG}}' {{EMBEDDING_INDEX}}";
  assert.match(renderMigration(src), /^vector 'german' --/);
});

test("Geheimnisse: Verschlüsselung und Masken-Platzhalter", async () => {
  const box = new SecretBox("x".repeat(40));
  const enc = box.encrypt("geheim");
  assert.match(enc, /^enc:v1:/);
  assert.equal(box.decrypt(enc), "geheim");
  assert.equal(box.decrypt("altwert"), "altwert");
  assert.throws(() => new SecretBox("y".repeat(40)).decrypt(enc), /SECRET_KEY/);
  assert.equal(keepSecret(SECRET_MASK, "alt"), "alt");
  assert.equal(keepSecret("neu", "alt"), "neu");
  const hash = await hashPassword("richtig-langes-pw");
  assert.equal(await verifyPassword("richtig-langes-pw", hash), true);
  assert.equal(await verifyPassword("falsch", hash), false);
});

test("Wiki.js-Client filtert nach Pfad, Sprache und Veröffentlichung", async () => {
  const calls: { auth: string | null; body: { query: string } }[] = [];
  const fakeFetch = (async (_url: URL, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    calls.push({ auth: new Headers(init.headers).get("authorization"), body });
    return Response.json({
      data: {
        pages: {
          list: [
            { id: 1, path: "it/vpn", locale: "de", title: "VPN", updatedAt: "2026-12-01T00:00:00Z", isPublished: true },
            { id: 2, path: "it/entwurf", locale: "de", title: "Entwurf", updatedAt: "2026-12-01T00:00:00Z", isPublished: false },
            { id: 3, path: "hr/urlaub", locale: "de", title: "Urlaub", updatedAt: "2026-12-01T00:00:00Z", isPublished: true },
            { id: 4, path: "it/vpn", locale: "en", title: "VPN", updatedAt: "2026-12-01T00:00:00Z", isPublished: true },
          ],
        },
      },
    });
  }) as unknown as typeof fetch;
  const client = new WikiJsClient({ baseUrl: "https://wiki.example", apiKey: "k", pathPrefix: "it/", locale: "de", hostIp: "", ignoreTlsErrors: false }, fakeFetch);
  const pages = await client.listPages();
  assert.deepEqual(pages.map((p) => p.id), [1]);
  assert.equal(calls[0]!.auth, "Bearer k");
  assert.equal(client.pageUrl(pages[0]!), "https://wiki.example/de/it/vpn");
});

test("Wiki.js-HTML-Seiten werden in Text umgewandelt", () => {
  const md = pageToMarkdown({ id: 1, path: "a", locale: "de", title: "A", description: "Kurz", content: "<h1>X</h1><p>Y</p>", contentType: "html", updatedAt: "" });
  assert.match(md, /^Kurz\n\n# X\n\nY/);
});
