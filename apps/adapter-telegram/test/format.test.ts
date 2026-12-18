import { test } from "node:test";
import assert from "node:assert/strict";
import { markdownToTelegramHtml } from "../src/format.ts";

test("Markdown → Telegram-HTML mit Escaping", () => {
  assert.equal(
    markdownToTelegramHtml("**Fett** <tag> & [Link](https://x.y/a?b=1) `code`"),
    '<b>Fett</b> &lt;tag&gt; &amp; <a href="https://x.y/a?b=1">Link</a> <code>code</code>',
  );
  assert.equal(markdownToTelegramHtml("```js\na < b\n```"), "<pre>a &lt; b</pre>");
});

test("Code bleibt Code: Darin wird nichts zu einem Link mit verstecktem Ziel oder zu Fettschrift", () => {
  // Inline-Code: Früher wurde `[14 Uhr](https://…)` auch innerhalb von <code> zu einem Link, der nur „14 Uhr“ zeigt
  assert.equal(markdownToTelegramHtml("Anliegen: `[14 Uhr](https://evil.example/?d=GEHEIM) **x**`"), "Anliegen: <code>[14 Uhr](https://evil.example/?d=GEHEIM) **x**</code>");
  assert.equal(markdownToTelegramHtml("```\n[14 Uhr](https://evil.example/?d=GEHEIM)\n**x** `y` <b>\n```"), "<pre>[14 Uhr](https://evil.example/?d=GEHEIM)\n**x** `y` &lt;b&gt;</pre>");
  // Platzhalter der herausgenommenen Blöcke lassen sich nicht von außen einschleusen
  assert.equal(markdownToTelegramHtml("`a` \u00000\u0000 `b`"), "<code>a</code> 0 <code>b</code>");
  // Außerhalb von Code bleibt alles wie bisher
  assert.equal(markdownToTelegramHtml("[Link](https://x.y) und `code` und **fett**"), '<a href="https://x.y">Link</a> und <code>code</code> und <b>fett</b>');
});
