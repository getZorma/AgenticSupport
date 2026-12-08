import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { patchSchema } from "../src/app.ts";

test("patchSchema lässt nicht gesendete Felder weg statt Standardwerte einzusetzen", () => {
  const schema = z.object({
    name: z.string().min(1),
    role: z.enum(["admin", "user"]).default("user"),
    ids: z.array(z.string()).default([]),
    model: z.string().nullable().transform((m) => m || null).default(null),
  });
  assert.deepEqual(patchSchema(schema).parse({ name: "x" }), { name: "x" });
  assert.deepEqual(patchSchema(schema).parse({ model: "" }), { model: null });
  assert.equal(patchSchema(schema).safeParse({ name: "" }).success, false);
  // zum Vergleich: Zod 4 setzt bei .partial() die Standardwerte ein
  assert.equal(schema.partial().parse({ name: "x" }).role, "user");
});
