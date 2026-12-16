import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const CLIENT_ID = "12345678-1234-1234-1234-123456789abc";

/** Rendert die Vorlage wie GET /channels/teams/app-package in apps/server/src/routes/settings.ts. */
async function render(publicUrl: string | null) {
  const domain = publicUrl ? new URL(publicUrl).host : "example.com";
  const template = await readFile(new URL("../manifest.json", import.meta.url), "utf8");
  return template
    .replaceAll("{{CLIENT_ID}}", CLIENT_ID)
    .replaceAll("{{FIRMENNAME}}", "Zorma")
    .replaceAll("{{DOMAIN}}", domain)
    .replace('"validDomains": []', `"validDomains": ${JSON.stringify(publicUrl ? [domain] : [])}`);
}

for (const publicUrl of ["https://agents.example.de", null]) {
  test(`manifest: gerendert gültiges JSON ohne Platzhalter (publicUrl=${publicUrl})`, async () => {
    const raw = await render(publicUrl);
    assert.doesNotMatch(raw, /\{\{[A-Z_]+\}\}/);
    const m = JSON.parse(raw);
    assert.equal(m.id, CLIENT_ID);
    assert.equal(m.bots[0].botId, CLIENT_ID);
    assert.deepEqual(m.validDomains, publicUrl ? ["agents.example.de"] : []);
  });
}

test("manifest: manifestVersion passt zur Version im $schema", async () => {
  const m = JSON.parse(await render("https://agents.example.de"));
  const schemaVersion = /\/teams\/v([0-9.]+)\/MicrosoftTeams\.schema\.json$/.exec(m.$schema)?.[1];
  assert.ok(schemaVersion, `unerwartete $schema-URL: ${m.$schema}`);
  assert.equal(m.manifestVersion, schemaVersion);
  assert.match(m.version, /^\d+\.\d+\.\d+$/);
});

test("manifest: Kanal-Unterstützung per supportsChannelFeatures=tier1, ohne supportedChannelTypes", async () => {
  const m = JSON.parse(await render("https://agents.example.de"));
  assert.equal(m.supportsChannelFeatures, "tier1");
  assert.equal("supportedChannelTypes" in m, false);
});
