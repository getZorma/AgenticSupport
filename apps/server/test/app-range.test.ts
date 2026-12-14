import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRange } from "../src/routes/app.ts";

test("Range-Header: Anfang, Ende, offene und rückwärts gezählte Bereiche", () => {
  assert.deepEqual(parseRange("bytes=0-1", 100), { start: 0, end: 1 });
  assert.deepEqual(parseRange("bytes=10-", 100), { start: 10, end: 99 });
  assert.deepEqual(parseRange("bytes=90-500", 100), { start: 90, end: 99 }, "Ende wird auf die Dateigröße gekürzt");
  assert.deepEqual(parseRange("bytes=-20", 100), { start: 80, end: 99 });
  assert.deepEqual(parseRange("bytes=-500", 100), { start: 0, end: 99 });
});

test("Range-Header: ohne oder mit unbekannter Angabe die ganze Datei, außerhalb der Datei 416", () => {
  for (const header of [undefined, "", "bytes=-", "items=0-5", "bytes=0-5,10-15", "bytes=a-b"]) assert.equal(parseRange(header, 100), undefined);
  for (const header of ["bytes=100-", "bytes=200-300", "bytes=50-10", "bytes=-0"]) assert.equal(parseRange(header, 100), "invalid");
  assert.equal(parseRange("bytes=-5", 0), "invalid");
});
