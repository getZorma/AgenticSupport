import { test } from "node:test";
import assert from "node:assert/strict";
import { mentionsBundledFiles, parseSkillMd } from "../src/skill-md.ts";

test("SKILL.md: Kopf und Anleitung, auch mit BOM, CRLF und weiteren Feldern", () => {
  const md = "\uFEFF---\r\nname: urlaub-pruefen\r\ndescription: Prüft Anträge: Resturlaub und Vertretung.\r\nlicense: MIT\r\nmetadata:\r\n  name: falsch\r\n---\r\n\r\n# Ablauf\r\n\r\n---\r\n1. Fragen\r\n";
  assert.deepEqual(parseSkillMd(md), { name: "urlaub-pruefen", description: "Prüft Anträge: Resturlaub und Vertretung.", instructions: "# Ablauf\n\n---\n1. Fragen" });
});

test("SKILL.md: Schreibweisen der Beschreibung", () => {
  const description = (yaml: string) => parseSkillMd(`---\nname: x\ndescription: ${yaml}\nlicense: MIT\n---\nText`).description;
  assert.equal(description('"Sagt \\"Hallo\\" # laut"'), 'Sagt "Hallo" # laut');
  assert.equal(description("'Wie geht''s'"), "Wie geht's");
  assert.equal(description(">-\n  Erste Zeile\n  zweite Zeile\n\n  Absatz"), "Erste Zeile zweite Zeile\nAbsatz");
  assert.equal(description("|\n  Erste\n  Zweite"), "Erste\nZweite");
  assert.equal(description("Umbrochen\n  ohne Zeichen"), "Umbrochen ohne Zeichen");
  assert.equal(description("Text # Kommentar"), "Text");
});

test("ohne Kopf ist alles Anleitung", () => {
  assert.deepEqual(parseSkillMd("# Nur Text\n"), { name: "", description: "", instructions: "# Nur Text" });
});

test("Verweise auf mitgelieferte Dateien werden erkannt", () => {
  assert.equal(mentionsBundledFiles("Führe `scripts/check.py` aus"), true);
  assert.equal(mentionsBundledFiles("Siehe [Regeln](references/regeln.md)"), true);
  assert.equal(mentionsBundledFiles("Siehe https://firma.de/assets/logo.png"), false);
});
