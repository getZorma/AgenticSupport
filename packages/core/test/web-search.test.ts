import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { cleanSnippet, describeWebSearchError, webSearch, WebSearchError } from "../src/web-search.ts";
import { webSearchConfigured, webSettingsSchema, type WebSettings } from "../src/web-settings.ts";

const settings = (s: Partial<WebSettings>): WebSettings => webSettingsSchema.parse(s);

type Captured = { url: string; init: RequestInit };

/** fetch-Ersatz: merkt sich die Anfrage und antwortet mit `body` (Objekt → JSON). */
function fakeFetch(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}) {
  const calls: Captured[] = [];
  const impl = (async (input: RequestInfo | URL, reqInit?: RequestInit) => {
    calls.push({ url: String(input), init: reqInit ?? {} });
    const text = typeof body === "string" ? body : JSON.stringify(body);
    return new Response(text, {
      status: init.status ?? 200,
      headers: { "content-type": typeof body === "string" ? "text/plain" : "application/json", ...init.headers },
    });
  }) as typeof fetch;
  return { impl, calls };
}

const headersOf = (c: Captured) => new Headers(c.init.headers);

async function withServer(handler: (req: IncomingMessage, res: ServerResponse) => void, fn: (base: string) => Promise<void>) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function rejectsWith(p: Promise<unknown>, code: string, pattern: RegExp, status?: number) {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof WebSearchError, `kein WebSearchError: ${String(err)}`);
    assert.equal(err.code, code);
    assert.match(err.message, pattern);
    if (status !== undefined) assert.equal(err.status, status);
    assert.equal(describeWebSearchError(err), err.message);
    return true;
  });
}

// ---- Brave --------------------------------------------------------------------------------

const braveBody = {
  type: "search",
  web: {
    type: "search",
    results: [
      {
        title: "Die <strong>Zorma</strong> &amp; Co. – Startseite",
        url: "https://zorma.example/",
        description: "Alles über <strong>Zorma</strong>&nbsp;Agenten &#8211; schnell &#x26; einfach.\n\n  Mehr…",
        page_age: "2025-03-14T08:00:00",
        age: "March 14, 2025",
      },
      { title: "Zweiter Treffer", url: "https://docs.example.org/a", description: "Text", age: "2 days ago" },
    ],
  },
};

test("Brave: GET mit Schlüssel im Header, Sprache, SafeSearch und Trefferzahl", async () => {
  const { impl, calls } = fakeFetch(braveBody);
  const s = settings({ provider: "brave", apiKey: "BSA-geheim", language: "de", safeSearch: "strict", maxResults: 7 });
  await webSearch(s, "  zorma\n agenten  ", { fetchImpl: impl });
  assert.equal(calls.length, 1);
  const url = new URL(calls[0]!.url);
  assert.equal(`${url.origin}${url.pathname}`, "https://api.search.brave.com/res/v1/web/search");
  assert.equal(url.searchParams.get("q"), "zorma agenten");
  assert.equal(url.searchParams.get("count"), "7");
  assert.equal(url.searchParams.get("search_lang"), "de");
  assert.equal(url.searchParams.get("safesearch"), "strict");
  assert.equal(calls[0]!.init.method, "GET");
  assert.equal(calls[0]!.init.redirect, "manual");
  assert.ok(calls[0]!.init.signal instanceof AbortSignal);
  const h = headersOf(calls[0]!);
  assert.equal(h.get("x-subscription-token"), "BSA-geheim");
  assert.equal(h.get("accept"), "application/json");
  assert.match(h.get("user-agent") ?? "", /ZormaAgent/);
  assert.equal(h.get("authorization"), null);
});

test("Brave: Treffer werden bereinigt, Datum aus page_age, sonst age", async () => {
  const { impl } = fakeFetch(braveBody);
  const results = await webSearch(settings({ provider: "brave", apiKey: "k" }), "zorma", { fetchImpl: impl });
  assert.deepEqual(results, [
    {
      title: "Die Zorma & Co. – Startseite",
      url: "https://zorma.example/",
      snippet: "Alles über Zorma Agenten – schnell & einfach. Mehr…",
      published: "2025-03-14",
    },
    { title: "Zweiter Treffer", url: "https://docs.example.org/a", snippet: "Text", published: "2 days ago" },
  ]);
});

test("Brave: Sprachcodes werden angepasst bzw. weggelassen, wenn Brave sie nicht kennt", async () => {
  const lang = async (language: string) => {
    const { impl, calls } = fakeFetch(braveBody);
    await webSearch(settings({ provider: "brave", apiKey: "k", language }), "x", { fetchImpl: impl });
    return new URL(calls[0]!.url).searchParams.get("search_lang");
  };
  assert.equal(await lang("ja"), "jp");
  assert.equal(await lang("zh"), "zh-hans");
  assert.equal(await lang("en"), "en");
  assert.equal(await lang("xx"), null);
  assert.equal(await lang(""), null);
});

test("Brave: Antwort ohne „web“ heißt keine Treffer", async () => {
  const { impl } = fakeFetch({ type: "search", query: { original: "x" } });
  assert.deepEqual(await webSearch(settings({ provider: "brave", apiKey: "k" }), "x", { fetchImpl: impl }), []);
});

// ---- Tavily -------------------------------------------------------------------------------

test("Tavily: POST mit Bearer-Schlüssel und JSON-Body, Treffer mit published_date", async () => {
  const { impl, calls } = fakeFetch({
    query: "x",
    response_time: 0.8,
    results: [
      { title: "Tavily-Treffer", url: "https://news.example/artikel", content: "Inhalt <b>fett</b>", score: 0.9, published_date: "Fri, 14 Mar 2025 10:00:00 GMT" },
      { title: "ohne Datum", url: "https://news.example/zwei", content: "Zwei", score: 0.5 },
    ],
  });
  const s = settings({ provider: "tavily", apiKey: "tvly-geheim", maxResults: 3 });
  const results = await webSearch(s, "neuigkeiten", { fetchImpl: impl });
  assert.equal(calls[0]!.url, "https://api.tavily.com/search");
  assert.equal(calls[0]!.init.method, "POST");
  const h = headersOf(calls[0]!);
  assert.equal(h.get("authorization"), "Bearer tvly-geheim");
  assert.equal(h.get("content-type"), "application/json");
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), { query: "neuigkeiten", max_results: 3, search_depth: "basic" });
  assert.deepEqual(results, [
    { title: "Tavily-Treffer", url: "https://news.example/artikel", snippet: "Inhalt fett", published: "Fri, 14 Mar 2025 10:00:00 GMT" },
    { title: "ohne Datum", url: "https://news.example/zwei", snippet: "Zwei" },
  ]);
});

test("Tavily: Domainlisten gehen als include/exclude_domains mit, mehr Treffer werden angefragt", async () => {
  const { impl, calls } = fakeFetch({ results: [] });
  const s = settings({ provider: "tavily", apiKey: "k", allowedDomains: ["*.example.com", "firma.de"], blockedDomains: ["spam.example.com"] });
  await webSearch(s, "x", { fetchImpl: impl, count: 2 });
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
    query: "x",
    max_results: 20,
    search_depth: "basic",
    include_domains: ["example.com", "firma.de"],
    exclude_domains: ["spam.example.com"],
  });
});

// ---- SearXNG (echter lokaler Server) -------------------------------------------------------

test("SearXNG: GET <baseUrl>/search mit format=json, Sprache, SafeSearch und optionalem Schlüssel", async () => {
  const seen: { url: string; headers: IncomingMessage["headers"] }[] = [];
  await withServer(
    (req, res) => {
      seen.push({ url: req.url ?? "", headers: req.headers });
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          query: "x",
          number_of_results: 0,
          results: [
            { url: "https://a.example/1", title: "A", content: "Erster &quot;Treffer&quot;", engine: "duckduckgo", publishedDate: "2024-12-01T00:00:00" },
            { url: "https://b.example/2", title: "B", content: "", engine: "bing", publishedDate: null },
            { url: "https://c.example/3", title: "C", content: "drei", engine: "bing" },
          ],
          answers: [],
        }),
      );
    },
    async (base) => {
      const results = await webSearch(settings({ provider: "searxng", baseUrl: `${base}/`, language: "de", safeSearch: "off", maxResults: 2 }), "suche");
      assert.deepEqual(results, [
        { title: "A", url: "https://a.example/1", snippet: 'Erster "Treffer"', published: "2024-12-01" },
        { title: "B", url: "https://b.example/2", snippet: "" },
      ]);
      const url = new URL(seen[0]!.url, base);
      assert.equal(url.pathname, "/search");
      assert.equal(url.searchParams.get("q"), "suche");
      assert.equal(url.searchParams.get("format"), "json");
      assert.equal(url.searchParams.get("language"), "de");
      assert.equal(url.searchParams.get("safesearch"), "0");
      assert.equal(seen[0]!.headers.authorization, undefined);
      assert.match(seen[0]!.headers["accept-language"] ?? "", /^de/);

      // Instanz unter einem Pfad, SafeSearch streng, mit Schlüssel, ohne Sprache
      await webSearch(settings({ provider: "searxng", baseUrl: `${base}/searxng`, apiKey: "tok", language: "", safeSearch: "strict" }), "x");
      const url2 = new URL(seen[1]!.url, base);
      assert.equal(url2.pathname, "/searxng/search");
      assert.equal(url2.searchParams.get("safesearch"), "2");
      assert.equal(url2.searchParams.has("language"), false);
      assert.equal(seen[1]!.headers.authorization, "Bearer tok");

      // „/search“ in der Adresse wird nicht doppelt angehängt; moderate = 1
      await webSearch(settings({ provider: "searxng", baseUrl: `${base}/search`, safeSearch: "moderate" }), "x");
      const url3 = new URL(seen[2]!.url, base);
      assert.equal(url3.pathname, "/search");
      assert.equal(url3.searchParams.get("safesearch"), "1");
    },
  );
});

test("SearXNG: 403 (JSON-Format nicht freigegeben) und HTML-Antwort geben Hinweise auf settings.yml", async () => {
  await withServer(
    (req, res) => {
      if (req.url?.startsWith("/forbidden")) {
        res.statusCode = 403;
        res.end("Forbidden");
      } else {
        res.setHeader("content-type", "text/html");
        res.end("<!doctype html><html><body>SearXNG</body></html>");
      }
    },
    async (base) => {
      await rejectsWith(webSearch(settings({ provider: "searxng", baseUrl: `${base}/forbidden` }), "x"), "auth", /search\.formats/, 403);
      await rejectsWith(webSearch(settings({ provider: "searxng", baseUrl: base }), "x"), "invalid_response", /HTML statt JSON.*settings\.yml/);
    },
  );
});

test("SearXNG: Weiterleitung wird nicht verfolgt, sondern gemeldet", async () => {
  await withServer(
    (_req, res) => {
      res.statusCode = 301;
      res.setHeader("location", "https://searx.example/search?q=x");
      res.end();
    },
    async (base) => {
      await rejectsWith(webSearch(settings({ provider: "searxng", baseUrl: base }), "x"), "redirect", /weiter nach https:\/\/searx\.example\/search \(HTTP 301\)/, 301);
    },
  );
});

test("SearXNG: Verbindung abgelehnt wird verständlich gemeldet", async () => {
  let port = 0;
  await withServer((_req, res) => res.end(), async (base) => {
    port = Number(new URL(base).port);
  });
  await rejectsWith(webSearch(settings({ provider: "searxng", baseUrl: `http://127.0.0.1:${port}` }), "x"), "network", /lehnt die Verbindung ab/);
});

test("SearXNG: unbekannter Hostname → DNS-Hinweis", async () => {
  await rejectsWith(webSearch(settings({ provider: "searxng", baseUrl: "http://searxng.intern.invalid" }), "x"), "network", /lässt sich nicht auflösen \(DNS\)/);
});

// ---- Ergebnisaufbereitung -----------------------------------------------------------------

test("nur http(s), keine Duplikate, Domainfilter, Begrenzung auf count", async () => {
  const results = [
    { url: "javascript:alert(1)", title: "js" },
    { url: "ftp://files.example/x", title: "ftp" },
    { url: "kein url", title: "kaputt" },
    { url: 42, title: "Zahl" },
    { url: "https://user:pw@login.example/", title: "Zugangsdaten" },
    { url: "https://a.example/seite#teil", title: "A" },
    { url: "http://a.example/seite/", title: "A doppelt" },
    { url: "https://A.EXAMPLE./seite", title: "A dreifach" },
    { url: "https://spam.example.com/x", title: "gesperrt" },
    { url: "https://sub.spam.example.com/x", title: "gesperrt (Subdomain)" },
    { url: "https://b.example/1?x=1", title: "B1" },
    { url: "https://b.example/1?x=2", title: "B2" },
    { url: "https://c.example/", title: "" },
    "kein Objekt",
    { url: "https://d.example/", title: "D" },
  ];
  const { impl } = fakeFetch({ results });
  const s = settings({ provider: "tavily", apiKey: "k", blockedDomains: ["spam.example.com"] });
  const out = await webSearch(s, "x", { fetchImpl: impl, count: 4 });
  assert.deepEqual(
    out.map((r) => [r.title, r.url]),
    [
      ["A", "https://a.example/seite#teil"],
      ["B1", "https://b.example/1?x=1"],
      ["B2", "https://b.example/1?x=2"],
      ["c.example", "https://c.example/"],
    ],
  );

  const allowed = await webSearch(settings({ provider: "tavily", apiKey: "k", allowedDomains: ["b.example", "*.d.example"] }), "x", {
    fetchImpl: fakeFetch({ results: [...results, { url: "https://www.d.example/", title: "www.D" }] }).impl,
  });
  assert.deepEqual(
    allowed.map((r) => r.title),
    ["B1", "B2", "www.D"],
  );
});

test("Trefferzahl: Standard maxResults, opts.count nie mehr als maxResults, mindestens 1", async () => {
  const many = { results: Array.from({ length: 30 }, (_, i) => ({ url: `https://e.example/${i}`, title: `T${i}`, content: "" })) };
  const s = settings({ provider: "tavily", apiKey: "k", maxResults: 3 });
  const run = async (count?: number) => {
    const { impl, calls } = fakeFetch(many);
    const out = await webSearch(s, "x", { fetchImpl: impl, ...(count === undefined ? {} : { count }) });
    return [out.length, JSON.parse(String(calls[0]!.init.body)).max_results];
  };
  assert.deepEqual(await run(), [3, 3]);
  assert.deepEqual(await run(2), [2, 2]);
  assert.deepEqual(await run(8), [3, 3]);
  assert.deepEqual(await run(0), [1, 1]);
  assert.deepEqual(await run(99), [3, 3]);
});

test("Snippets: Tags, Kommentare, Skripte und Entities weg, Leerraum normalisiert, Länge begrenzt", () => {
  assert.equal(cleanSnippet("<p>Absatz</p><p>zwei</p>"), "Absatz zwei");
  assert.equal(cleanSnippet("Wort<strong>teil</strong> &lt;b&gt; &auml;&ouml;&uuml; &#xE9;&#233; &bogus; a < b"), "Wortteil <b> äöü éé &bogus; a < b");
  assert.equal(cleanSnippet("vor<!-- Kommentar -->nach<script>alert(1)</script><style>x{}</style>"), "vor nach");
  assert.equal(cleanSnippet("a\u0000​ b\t\n\r c&#0;&#xD800;"), "a b c");
  const long = cleanSnippet("wort ".repeat(300));
  assert.ok(long.length <= 500, `zu lang: ${long.length}`);
  assert.match(long, /wort…$/);
  assert.equal(cleanSnippet("x".repeat(600)).length, 500);
  // große Eingaben bleiben schnell
  const start = Date.now();
  cleanSnippet("<a ".repeat(200_000) + "<!--" + "&amp".repeat(100_000));
  assert.ok(Date.now() - start < 500);
});

// ---- Fehler -------------------------------------------------------------------------------

test("fehlende Konfiguration und leere Anfrage", async () => {
  const { impl, calls } = fakeFetch({ results: [] });
  await rejectsWith(webSearch(settings({ provider: "" }), "x", { fetchImpl: impl }), "not_configured", /kein Suchanbieter/);
  await rejectsWith(webSearch(settings({ provider: "brave" }), "x", { fetchImpl: impl }), "not_configured", /Brave Search fehlt der API-Schlüssel/);
  await rejectsWith(webSearch(settings({ provider: "tavily" }), "x", { fetchImpl: impl }), "not_configured", /Tavily fehlt der API-Schlüssel/);
  await rejectsWith(webSearch(settings({ provider: "searxng" }), "x", { fetchImpl: impl }), "not_configured", /SearXNG fehlt die Adresse/);
  await rejectsWith(webSearch(settings({ provider: "searxng", baseUrl: "searxng:8080" }), "x", { fetchImpl: impl }), "not_configured", /http:\/\/ oder https:\/\//);
  await rejectsWith(webSearch(settings({ provider: "searxng", baseUrl: "kaputt" }), "x", { fetchImpl: impl }), "not_configured", /ungültig/);
  await rejectsWith(webSearch(settings({ provider: "tavily", apiKey: "k" }), "  \n ", { fetchImpl: impl }), "invalid_query", /leer/);
  assert.equal(calls.length, 0);
});

test("HTTP-Fehler: Schlüssel, Kontingent, Rate-Limit, Störung, sonstige mit Server-Meldung", async () => {
  const brave = settings({ provider: "brave", apiKey: "BSA-geheim" });
  const tavily = settings({ provider: "tavily", apiKey: "tvly-geheim" });
  const run = (s: WebSettings, status: number, body: unknown) => webSearch(s, "x", { fetchImpl: fakeFetch(body, { status }).impl });

  await rejectsWith(run(brave, 401, { error: { detail: "Unauthorized" } }), "auth", /Brave Search hat den API-Schlüssel abgelehnt \(HTTP 401\)/, 401);
  await rejectsWith(
    run(brave, 422, { type: "ErrorResponse", error: { id: "1", status: 422, code: "SUBSCRIPTION_TOKEN_INVALID", detail: "The provided subscription token is invalid." } }),
    "auth",
    /API-Schlüssel abgelehnt \(HTTP 422\).*token is invalid/,
    422,
  );
  await rejectsWith(run(tavily, 403, { detail: { error: "Forbidden" } }), "auth", /Tavily hat den API-Schlüssel abgelehnt/, 403);
  await rejectsWith(run(tavily, 432, { detail: { error: "Plan limit exceeded" } }), "quota", /Kontingent bei Tavily ist erschöpft/, 432);
  await rejectsWith(run(brave, 402, {}), "quota", /Kontingent bei Brave Search/, 402);
  await rejectsWith(run(brave, 429, { error: { code: "RATE_LIMITED", detail: "Request rate limit exceeded" } }), "rate_limit", /zu viele Anfragen.*HTTP 429/, 429);
  await rejectsWith(run(tavily, 503, "<html>Service Unavailable</html>"), "server", /Tavily ist gerade gestört \(HTTP 503\)/, 503);
  await rejectsWith(run(tavily, 400, { detail: { error: "Query is too long. Max query length is 400 characters." } }), "http", /HTTP 400\) \(Tavily: „Query is too long/, 400);
  // Der Schlüssel taucht in Meldungen nie auf
  await assert.rejects(run(tavily, 400, { detail: { error: "Invalid key tvly-geheim" } }), (err: Error) => {
    assert.doesNotMatch(err.message, /tvly-geheim/);
    assert.match(err.message, /\*\*\*/);
    return true;
  });
});

test("ungültige Antworten: kein JSON, falsches Format", async () => {
  const s = settings({ provider: "tavily", apiKey: "k" });
  await rejectsWith(webSearch(s, "x", { fetchImpl: fakeFetch("kein json").impl }), "invalid_response", /ungültige Antwort geliefert \(kein JSON\)/);
  await rejectsWith(webSearch(s, "x", { fetchImpl: fakeFetch({ results: "nein" }).impl }), "invalid_response", /unerwartetes Format/);
  await rejectsWith(webSearch(s, "x", { fetchImpl: fakeFetch([1, 2]).impl }), "invalid_response", /unerwartetes Format/);
  const b = settings({ provider: "brave", apiKey: "k" });
  await rejectsWith(webSearch(b, "x", { fetchImpl: fakeFetch({ web: { results: {} } }).impl }), "invalid_response", /Brave Search/);
});

test("Abbruch über opts.signal und Netzwerkfehler aus fetchImpl", async () => {
  const s = settings({ provider: "tavily", apiKey: "k" });
  const hanging = ((_: unknown, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
    })) as typeof fetch;
  const ctrl = new AbortController();
  const p = webSearch(s, "x", { fetchImpl: hanging, signal: ctrl.signal });
  setTimeout(() => ctrl.abort(), 10);
  await rejectsWith(p, "aborted", /abgebrochen/);
  await rejectsWith(webSearch(s, "x", { fetchImpl: hanging, signal: AbortSignal.abort() }), "aborted", /abgebrochen/);

  const failing = (code: string) =>
    (async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });
    }) as typeof fetch;
  await rejectsWith(webSearch(s, "x", { fetchImpl: failing("ENOTFOUND") }), "network", /api\.tavily\.com.*DNS/);
  await rejectsWith(webSearch(s, "x", { fetchImpl: failing("CERT_HAS_EXPIRED") }), "tls", /Zertifikat.*CERT_HAS_EXPIRED.*Zertifikatsfehler ignorieren/);
  await rejectsWith(webSearch(s, "x", { fetchImpl: failing("ECONNRESET") }), "network", /unterbrochen/);
  await rejectsWith(webSearch(s, "x", { fetchImpl: failing("UND_ERR_CONNECT_TIMEOUT") }), "network", /nicht erreichbar/);
});

test("describeWebSearchError: auch für fremde Fehler eine lesbare Meldung", () => {
  assert.equal(describeWebSearchError(new WebSearchError("quota", "Kontingent weg", { status: 432 })), "Kontingent weg");
  assert.match(
    describeWebSearchError(new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "EAI_AGAIN" }) })),
    /Der Suchanbieter ist nicht erreichbar.*DNS/,
  );
  assert.match(describeWebSearchError(new DOMException("x", "TimeoutError")), /nicht rechtzeitig/);
  assert.match(describeWebSearchError(new DOMException("x", "AbortError")), /abgebrochen/);
  assert.equal(describeWebSearchError(new Error("anders")), "anders");
  assert.equal(describeWebSearchError("text"), "text");
});

test("Inkludiertes SearXNG: Adresse aus ZORMA_SEARXNG_URL, ohne Schlüssel; nicht installiert → verständlicher Fehler", async () => {
  const before = process.env.ZORMA_SEARXNG_URL;
  try {
    delete process.env.ZORMA_SEARXNG_URL;
    assert.equal(webSearchConfigured(settings({ provider: "searxng-builtin" })), false);
    await rejectsWith(webSearch(settings({ provider: "searxng-builtin" }), "x"), "not_configured", /nicht installiert.*setup\.sh --searxng/);

    process.env.ZORMA_SEARXNG_URL = "http://searxng:8080";
    assert.equal(webSearchConfigured(settings({ provider: "searxng-builtin" })), true);
    const { impl, calls } = fakeFetch({ results: [{ url: "https://a.example/", title: "A", content: "eins" }] });
    const results = await webSearch(settings({ provider: "searxng-builtin", baseUrl: "http://fremd.example", apiKey: "geheim" }), "suche", { fetchImpl: impl });
    assert.deepEqual(results, [{ title: "A", url: "https://a.example/", snippet: "eins" }]);
    const url = new URL(calls[0]!.url);
    assert.equal(url.origin, "http://searxng:8080");
    assert.equal(url.pathname, "/search");
    assert.equal(url.searchParams.get("format"), "json");
    assert.equal(headersOf(calls[0]!).get("authorization"), null);

    // Fehlermeldungen nennen den inkludierten Dienst
    const failing = (async () => Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }))) as typeof fetch;
    await rejectsWith(webSearch(settings({ provider: "searxng-builtin" }), "x", { fetchImpl: failing }), "network", /SearXNG \(inkludiert\).*lehnt die Verbindung ab/);
  } finally {
    if (before === undefined) delete process.env.ZORMA_SEARXNG_URL;
    else process.env.ZORMA_SEARXNG_URL = before;
  }
});
