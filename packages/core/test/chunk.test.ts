import { test } from "node:test";
import assert from "node:assert/strict";
import { chunkMarkdown } from "../src/knowledge/chunk.ts";

test("teilt nach Überschriften und behält den Überschriften-Pfad", () => {
  const md = "# Handbuch\nEinleitung.\n\n## VPN\nSo verbindest du dich.\n\n### Mac\nMac-Anleitung.\n\n## Drucker\nDrucker-Info.";
  const chunks = chunkMarkdown(md, { size: 1000, overlap: 0 });
  assert.deepEqual(
    chunks.map((c) => c.heading),
    ["Handbuch", "Handbuch › VPN", "Handbuch › VPN › Mac", "Handbuch › Drucker"],
  );
  assert.equal(chunks[2]!.content, "Mac-Anleitung.");
});

test("ignoriert Überschriften in Codeblöcken", () => {
  const md = "## Skript\n```bash\n# kein Heading\necho hi\n```";
  const chunks = chunkMarkdown(md, { size: 1000, overlap: 0 });
  assert.equal(chunks.length, 1);
  assert.match(chunks[0]!.content, /# kein Heading/);
});

test("hält die Größengrenze ein und überlappt", () => {
  const para = (n: number) => `Absatz ${n}. ` + "Wort ".repeat(40);
  const md = Array.from({ length: 10 }, (_, i) => para(i)).join("\n\n");
  const chunks = chunkMarkdown(md, { size: 500, overlap: 100 });
  assert.ok(chunks.length > 2);
  for (const c of chunks) assert.ok(c.content.length <= 500, `Chunk zu lang: ${c.content.length}`);
  // Überlappung: Ende von Chunk n taucht am Anfang von Chunk n+1 auf
  const tail = chunks[0]!.content.slice(-30);
  assert.ok(chunks[1]!.content.includes(tail.trim().split(" ").slice(-2).join(" ")));
});

test("zerlegt überlange Absätze", () => {
  const chunks = chunkMarkdown("x".repeat(2500), { size: 1000, overlap: 0 });
  assert.equal(chunks.length, 3);
});

test("leere Eingabe ergibt keine Chunks", () => {
  assert.deepEqual(chunkMarkdown("  \n\n ", { size: 1000, overlap: 0 }), []);
});
