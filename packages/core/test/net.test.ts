import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { fetchFor, hostIpSchema, pinnedLookup } from "../src/net.ts";

test("fetchFor: interner Name wird auf die feste IP aufgelöst, Host-Header bleibt erhalten", async () => {
  const server = createServer((req, res) => res.end(req.headers.host));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const url = `http://mcp.intern.invalid:${port}/mcp`;
    const res = await fetchFor(url, { hostIp: "127.0.0.1" })(url);
    assert.equal(await res.text(), `mcp.intern.invalid:${port}`);
    // ohne IP scheitert die Auflösung (.invalid existiert nie)
    await assert.rejects(fetchFor(url, { hostIp: "" })(url));
  } finally {
    server.close();
  }
});

test("fetchFor: ohne Optionen oder bei IP-URL das normale fetch", () => {
  assert.equal(fetchFor("https://mcp.firma.de/mcp"), fetch);
  assert.equal(fetchFor("https://mcp.firma.de/mcp", { hostIp: "  ", ignoreTlsErrors: false }), fetch);
  assert.equal(fetchFor("http://10.0.0.5/mcp", { hostIp: "10.0.0.6" }), fetch);
});

test("fetchFor: selbstsigniertes Zertifikat nur mit ignoreTlsErrors", async () => {
  // Fixture: selbstsigniert für wiki.intern.invalid, 100 Jahre gültig (nur für Tests)
  const fixture = (f: string) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url));
  const server = createHttpsServer({ key: fixture("selfsigned.key"), cert: fixture("selfsigned.crt") }, (req, res) => res.end(req.headers.host));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const url = `https://wiki.intern.invalid:${port}/graphql`;
    await assert.rejects(fetchFor(url, { hostIp: "127.0.0.1" })(url), (err: Error & { cause?: { code?: string } }) => {
      assert.equal(err.cause?.code, "DEPTH_ZERO_SELF_SIGNED_CERT");
      return true;
    });
    const res = await fetchFor(url, { hostIp: "127.0.0.1", ignoreTlsErrors: true })(url);
    assert.equal(await res.text(), `wiki.intern.invalid:${port}`);
    // auch ohne feste IP (URL mit IP)
    const direct = `https://127.0.0.1:${port}/`;
    assert.equal((await fetchFor(direct, { ignoreTlsErrors: true })(direct)).status, 200);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("pinnedLookup: nur der eigene Hostname wird festgelegt", async () => {
  const lookup = pinnedLookup("Wiki.Intern", "fd00::5");
  const single = await new Promise((resolve) => lookup("wiki.intern", {}, (_e, address, family) => resolve({ address, family })));
  assert.deepEqual(single, { address: "fd00::5", family: 6 });
  const all = await new Promise((resolve) => lookup("WIKI.intern", { all: true }, (_e, address) => resolve(address)));
  assert.deepEqual(all, [{ address: "fd00::5", family: 6 }]);
  const other = await new Promise((resolve) => lookup("localhost", { family: 4 }, (_e, address) => resolve(address)));
  assert.equal(other, "127.0.0.1");
});

test("hostIpSchema", () => {
  assert.equal(hostIpSchema.parse(undefined), "");
  assert.equal(hostIpSchema.parse(" 10.0.5.20 "), "10.0.5.20");
  assert.equal(hostIpSchema.parse("fd00::1"), "fd00::1");
  assert.equal(hostIpSchema.safeParse("intern.firma.de").success, false);
  assert.equal(hostIpSchema.safeParse("10.0.5.300").success, false);
});
