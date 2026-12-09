import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { optionalEmailSchema } from "@zorma/core";
import { patchSchema } from "../src/app.ts";

const schema = z.object({ name: z.string().min(1), email: optionalEmailSchema.default(null) });

test("Agent-E-Mail: ohne Feld bleibt sie im PATCH undefined, im POST wird sie null", () => {
  assert.deepEqual(patchSchema(schema).parse({ name: "x" }), { name: "x" });
  assert.deepEqual(schema.parse({ name: "x" }), { name: "x", email: null });
});

test("Agent-E-Mail: leer wird null, Adresse getrimmt und klein geschrieben", () => {
  assert.deepEqual(patchSchema(schema).parse({ email: "" }), { email: null });
  assert.deepEqual(patchSchema(schema).parse({ email: "   " }), { email: null });
  assert.deepEqual(patchSchema(schema).parse({ email: null }), { email: null });
  assert.deepEqual(patchSchema(schema).parse({ email: " Max@Firma.DE " }), { email: "max@firma.de" });
});

test("Agent-E-Mail: ungültige Adresse scheitert", () => {
  assert.equal(patchSchema(schema).safeParse({ email: "kaputt" }).success, false);
  assert.equal(schema.safeParse({ name: "x", email: "a@b" }).success, false);
});
