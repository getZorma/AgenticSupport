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
