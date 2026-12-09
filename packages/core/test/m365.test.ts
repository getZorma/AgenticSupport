import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  authorizeUrl,
  BOT_FRAMEWORK_SCOPE,
  describeAadError,
  GRAPH_SCOPE,
  inspectDelegatedToken,
  m365Configured,
  m365InputSchema,
  m365SettingsSchema,
  newLoginRequest,
  redeemCode,
  testM365,
  verifyIdToken,
  type Jwks,
} from "../src/index.ts";

const TENANT = "11111111-2222-3333-4444-555555555555";
const CLIENT = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const creds = { tenantId: TENANT, clientId: CLIENT, clientSecret: "geheim" };

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwks = (kid = "k1"): Jwks => ({ keys: [{ ...publicKey.export({ format: "jwk" }), kid, use: "sig" }] });

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
function jwt(payload: Record<string, unknown>, { kid = "k1", alg = "RS256", key = privateKey } = {}) {
  const input = `${b64({ alg, kid, typ: "JWT" })}.${b64(payload)}`;
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), key).toString("base64url")}`;
}
const now = Math.floor(Date.now() / 1000);
const claims = (over: Record<string, unknown> = {}) => ({
  iss: `https://login.microsoftonline.com/${TENANT}/v2.0`,
  aud: CLIENT,
  tid: TENANT,
  oid: "oid-123",
  nonce: "n1",
  name: "Alex Schmidt",
  preferred_username: "Alex.Schmidt@Firma.de",
  iat: now,
  nbf: now,
  exp: now + 3600,
  ...over,
});
const expected = { tenantId: TENANT, clientId: CLIENT, nonce: "n1" };

// ---- ID-Token ------------------------------------------------------------------------------

test("verifyIdToken akzeptiert ein gültiges Token und sammelt E-Mail-Kandidaten", () => {
  const c = verifyIdToken(jwt(claims({ email: "alex@firma.de", upn: "kein-at" })), expected, jwks());
  assert.equal(c.oid, "oid-123");
  assert.equal(c.name, "Alex Schmidt");
  assert.deepEqual(c.emails, ["alex@firma.de", "alex.schmidt@firma.de"]);
});

test("verifyIdToken lehnt falsche Signatur, App, Tenant, Nonce und Ablauf ab", () => {
  const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const cases: [string, string, RegExp][] = [
    ["Signatur", jwt(claims(), { key: other }), /Signatur/],
    ["kid", jwt(claims(), { kid: "unbekannt" }), /Signaturschlüssel/],
    ["alg", jwt(claims(), { alg: "HS256" }), /Signaturalgorithmus/],
    ["aud", jwt(claims({ aud: "andere-app" })), /andere App/],
    ["tid", jwt(claims({ tid: "99999999-2222-3333-4444-555555555555", iss: "https://login.microsoftonline.com/99999999-2222-3333-4444-555555555555/v2.0" })), /Tenant/],
    ["iss", jwt(claims({ iss: "https://evil.example/v2.0" })), /Aussteller/],
    ["nonce", jwt(claims({ nonce: "anders" })), /Nonce/],
    ["exp", jwt(claims({ exp: now - 3600 })), /abgelaufen/],
    ["oid", jwt(claims({ oid: undefined })), /oid/],
  ];
  for (const [name, token, re] of cases) assert.throws(() => verifyIdToken(token, expected, jwks()), re, name);
});

test("verifyIdToken vergleicht die Tenant-ID ohne Groß-/Kleinschreibung", () => {
  assert.equal(verifyIdToken(jwt(claims()), { ...expected, tenantId: TENANT.toUpperCase() }, jwks()).tid, TENANT);
});

// ---- Anmeldung -----------------------------------------------------------------------------

test("authorizeUrl nutzt Code-Flow mit PKCE (S256), state und nonce", () => {
  const req = newLoginRequest();
  const url = new URL(authorizeUrl(creds, "https://dash.firma.de/api/v1/auth/m365/callback", req));
  assert.equal(url.origin + url.pathname, `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/authorize`);
  const p = url.searchParams;
  assert.equal(p.get("response_type"), "code");
  assert.equal(p.get("client_id"), CLIENT);
  assert.equal(p.get("state"), req.state);
  assert.equal(p.get("nonce"), req.nonce);
  assert.equal(p.get("code_challenge_method"), "S256");
  assert.equal(p.get("code_challenge"), createHash("sha256").update(req.verifier).digest("base64url"));
  assert.match(p.get("scope")!, /openid/);
  assert.equal(url.toString().includes("client_secret"), false);
});

type Call = { url: string; body: URLSearchParams | null };
function fakeFetch(handler: (call: Call) => { status?: number; json: unknown }) {
  const calls: Call[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(input), body: init?.body instanceof URLSearchParams ? init.body : null };
    calls.push(call);
    const { status = 200, json } = handler(call);
    return new Response(JSON.stringify(json), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fn, calls };
}

test("redeemCode tauscht den Code (mit Verifier) und lädt bei Schlüsselwechsel die Schlüssel neu", async () => {
  const req = { state: "s", nonce: "n1", verifier: "v" };
  let keyFetches = 0;
  // Erster Abruf liefert einen veralteten Schlüsselsatz → kid unbekannt → Neuladen
  const tenant = "22222222-2222-3333-4444-555555555555";
  const idToken = jwt(claims({ tid: tenant, iss: `https://login.microsoftonline.com/${tenant}/v2.0` }), { kid: "neu" });
  const { fn, calls } = fakeFetch((call) => {
    if (call.url.endsWith("/discovery/v2.0/keys")) return { json: keyFetches++ === 0 ? jwks("alt") : jwks("neu") };
    return { json: { access_token: "at", id_token: idToken } };
  });
  const { claims: c, accessToken } = await redeemCode({ ...creds, tenantId: tenant }, "https://x/cb", "CODE", req, fn);
  assert.equal(c.oid, "oid-123");
  assert.equal(accessToken, "at");
  const token = calls.find((x) => x.url.endsWith("/oauth2/v2.0/token"))!;
  assert.equal(token.body!.get("grant_type"), "authorization_code");
  assert.equal(token.body!.get("code_verifier"), "v");
  assert.equal(token.body!.get("redirect_uri"), "https://x/cb");
  assert.equal(keyFetches, 2);
});

// ---- Verbindungstest -------------------------------------------------------------------------

test("testM365 meldet Anwendungsberechtigungen und Bot-Framework-Token", async () => {
  const graphToken = jwt({ roles: ["User.Read.All", "Mail.Send"], app_displayname: "AgentHelper" });
  const { fn, calls } = fakeFetch((call) => ({ json: { access_token: call.body!.get("scope") === GRAPH_SCOPE ? graphToken : "bot" } }));
  const r = await testM365(creds, fn);
  assert.deepEqual(r.credentials, { ok: true, appName: "AgentHelper" });
  assert.deepEqual(r.applicationPermissions, ["Mail.Send", "User.Read.All"]);
  assert.deepEqual(r.botFramework, { ok: true });
  assert.deepEqual(calls.map((c) => c.body!.get("scope")), [GRAPH_SCOPE, BOT_FRAMEWORK_SCOPE]);
  assert.equal(calls[0]!.body!.get("client_secret"), "geheim");
});

test("testM365 übersetzt AADSTS-Fehler", async () => {
  const { fn } = fakeFetch(() => ({
    status: 401,
    json: { error: "invalid_client", error_description: "AADSTS7000215: Invalid client secret provided.\r\nTrace ID: x" },
  }));
  const r = await testM365(creds, fn);
  assert.equal(r.credentials.ok, false);
  assert.match(r.credentials.error!, /Client-Secret ist falsch.*AADSTS7000215/);
  assert.equal(r.botFramework.ok, false);
});

test("describeAadError fällt auf die erste Zeile ohne Trace-ID zurück", () => {
  assert.equal(describeAadError("x", "AADSTS1234: Etwas ging schief.\r\nTrace ID: abc"), "AADSTS1234: Etwas ging schief.");
  assert.equal(describeAadError("access_denied", undefined), "access_denied");
});

test("inspectDelegatedToken liest scp und ruft /me auf", async () => {
  const token = jwt({ scp: "User.Read openid profile email" });
  const { fn, calls } = fakeFetch(() => ({ json: { userPrincipalName: "alex@firma.de", mail: null } }));
  const r = await inspectDelegatedToken(token, fn);
  assert.deepEqual(r.delegatedPermissions, ["User.Read", "email", "openid", "profile"]);
  assert.deepEqual(r.graphMe, { ok: true, userPrincipalName: "alex@firma.de", mail: null });
  assert.match(calls[0]!.url, /graph\.microsoft\.com\/v1\.0\/me/);
});

// ---- Einstellungen ---------------------------------------------------------------------------

test("M365-Einstellungen: Standardwerte, GUID-Prüfung nur bei der Eingabe", () => {
  const d = m365SettingsSchema.parse({});
  assert.equal(d.loginEnabled, false);
  assert.equal(m365Configured(d), false);
  assert.equal(m365Configured(creds), true);
  // Gespeicherte Altwerte (z. B. Domain statt GUID) gehen nicht verloren
  assert.equal(m365SettingsSchema.parse({ tenantId: "firma.onmicrosoft.com" }).tenantId, "firma.onmicrosoft.com");
  assert.equal(m365InputSchema.safeParse({ ...creds, tenantId: "firma.onmicrosoft.com" }).success, false);
  assert.equal(m365InputSchema.parse({ ...creds, dashboardUrl: "https://dash.firma.de/" }).dashboardUrl, "https://dash.firma.de");
  assert.equal(m365InputSchema.safeParse({ ...creds, dashboardUrl: "https://dash.firma.de/pfad" }).success, false);
});
