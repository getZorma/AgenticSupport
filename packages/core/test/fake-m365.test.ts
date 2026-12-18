import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createFakeM365, type FakeM365, type FakeM365Options } from "../../../tools/fake-m365.ts";
import { authorizeUrl, clientCredentialsToken, decodeJwt, newLoginRequest, tenantJwks, verifyIdToken } from "../src/m365.ts";

/** Mittwoch, 16.12.2026, 08:00 Uhr in Berlin. */
const NOW = Date.UTC(2026, 11, 16, 7, 0, 0);
const CLIENT = "11111111-2222-4333-8444-555555555555";
const SECRET = "geheim";
const REDIRECT = "http://localhost:3000/api/v1/auth/m365/callback";
const ANNA = "anna.becker@firma.example";
const ALL_SCOPES = "openid profile email offline_access User.Read Calendars.ReadWrite Mail.Read Mail.Send Mail.ReadWrite MailboxSettings.Read";

const started: FakeM365[] = [];
after(() => {
  for (const f of started) {
    f.server.close();
    f.server.closeAllConnections();
  }
});

async function start(opts: FakeM365Options = {}) {
  const fake = createFakeM365({ now: () => NOW, clientId: CLIENT, clientSecret: SECRET, redirectUris: [REDIRECT], ...opts });
  started.push(fake);
  await new Promise<void>((resolve) => fake.server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;
  const get = (path: string, init: RequestInit = {}) => fetch(url + path, { redirect: "manual", ...init });

  const pkce = () => {
    const verifier = randomBytes(32).toString("base64url");
    return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
  };
  const authorizeQuery = (o: { scope?: string; challenge?: string; state?: string; nonce?: string; extra?: Record<string, string> } = {}) =>
    new URLSearchParams({
      client_id: CLIENT,
      response_type: "code",
      redirect_uri: REDIRECT,
      scope: o.scope ?? ALL_SCOPES,
      state: o.state ?? "st-1",
      nonce: o.nonce ?? "no-1",
      ...(o.challenge ? { code_challenge: o.challenge, code_challenge_method: "S256" } : {}),
      ...o.extra,
    });
  const token = (params: Record<string, string>, tenant = fake.tenantId) =>
    fetch(`${url}/${tenant}/oauth2/v2.0/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: CLIENT, client_secret: SECRET, ...params }) });
  const tokenJson = async (params: Record<string, string>) => {
    const res = await token(params);
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };

  /** Anmeldung wie im Browser: Authorize mit Kontoauswahl, Code einlösen. */
  async function login(o: { account?: string; scope?: string; nonce?: string; state?: string } = {}) {
    const { verifier, challenge } = pkce();
    const q = authorizeQuery({ scope: o.scope, challenge, nonce: o.nonce, state: o.state, extra: { fake_account: o.account ?? ANNA } });
    const res = await get(`/${fake.tenantId}/oauth2/v2.0/authorize?${q}`);
    assert.equal(res.status, 302);
    const back = new URL(res.headers.get("location")!);
    const code = back.searchParams.get("code")!;
    assert.ok(code, back.toString());
    const t = await tokenJson({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier: verifier });
    assert.equal(t.status, 200, JSON.stringify(t.body));
    return { tokens: t.body, back, verifier, code };
  }

  const graph = (path: string, accessToken: string, init: RequestInit = {}) =>
    get(`/v1.0${path}`, { ...init, headers: { authorization: `Bearer ${accessToken}`, ...(init.body ? { "content-type": "application/json" } : {}), ...(init.headers as Record<string, string> | undefined) } });
  const gJson = async (path: string, accessToken: string, init: RequestInit = {}) => {
    const res = await graph(path, accessToken, init);
    return { status: res.status, headers: res.headers, body: (await res.json().catch(() => undefined)) as Record<string, any> };
  };
  const post = (path: string, accessToken: string, body: unknown, headers: Record<string, string> = {}) => gJson(path, accessToken, { method: "POST", body: JSON.stringify(body), headers });

  return { fake, url, get, token, tokenJson, login, pkce, authorizeQuery, graph, gJson, post };
}

const iso = (ms: number) => new Date(ms).toISOString();

// ---- Entra ---------------------------------------------------------------------------------------------------

test("Authorize: Kontoauswahl-Seite, Redirect mit code und state, Abbruch, prompt=none", async () => {
  const { fake, get, authorizeQuery, pkce } = await start();
  const { challenge } = pkce();
  const base = `/${fake.tenantId}/oauth2/v2.0/authorize`;
  const page = await get(`${base}?${authorizeQuery({ challenge })}`);
  assert.equal(page.status, 200);
  const html = await page.text();
  for (const a of fake.accounts) assert.match(html, new RegExp(a.upn.replace(/\./g, "\\.")));
  assert.match(html, /fake_account=/);
  assert.match(html, /fake_deny=1/);

  const ok = await get(`${base}?${authorizeQuery({ challenge, state: "abc", extra: { fake_account: "Ben.Schmidt@firma.example" } })}`);
  assert.equal(ok.status, 302);
  const loc = new URL(ok.headers.get("location")!);
  assert.equal(`${loc.origin}${loc.pathname}`, REDIRECT);
  assert.equal(loc.searchParams.get("state"), "abc");
  assert.ok(loc.searchParams.get("code"));

  const hint = await get(`${base}?${authorizeQuery({ challenge, extra: { login_hint: ANNA } })}`);
  assert.equal(hint.status, 302);
  const picker = await get(`${base}?${authorizeQuery({ challenge, extra: { login_hint: ANNA, prompt: "select_account" } })}`);
  assert.equal(picker.status, 200);

  const deny = new URL((await get(`${base}?${authorizeQuery({ challenge, state: "s2", extra: { fake_deny: "1" } })}`)).headers.get("location")!);
  assert.equal(deny.searchParams.get("error"), "access_denied");
  assert.equal(deny.searchParams.get("state"), "s2");

  const silent = new URL((await get(`${base}?${authorizeQuery({ challenge, extra: { prompt: "none" } })}`)).headers.get("location")!);
  assert.equal(silent.searchParams.get("error"), "login_required");
});

test("Authorize: Fehler – PKCE fehlt, falsche redirect_uri/client_id/Tenant, unbekannter Scope, plain", async () => {
  const { fake, get, authorizeQuery, pkce } = await start();
  const { challenge } = pkce();
  const base = `/${fake.tenantId}/oauth2/v2.0/authorize`;
  const errorOf = async (q: URLSearchParams, path = base) => {
    const res = await get(`${path}?${q}`);
    return res.status === 302 ? new URL(res.headers.get("location")!).searchParams.get("error") : res.status;
  };
  assert.equal(await errorOf(authorizeQuery({ extra: { fake_account: ANNA } })), "invalid_request"); // kein code_challenge
  assert.equal(await errorOf(authorizeQuery({ challenge, scope: "openid Tasks.ReadWrite", extra: { fake_account: ANNA } })), "invalid_scope");
  const plain = authorizeQuery({ challenge, extra: { fake_account: ANNA, code_challenge_method: "plain" } });
  assert.equal(await errorOf(plain), "invalid_request");
  // redirect_uri/client_id/Tenant falsch: Fehlerseite statt Redirect
  assert.equal(await errorOf(authorizeQuery({ challenge, extra: { redirect_uri: "https://evil.example/cb" } })), 400);
  assert.equal(await errorOf(authorizeQuery({ challenge, extra: { client_id: "00000000-0000-4000-8000-000000000000" } })), 400);
  assert.equal(await errorOf(authorizeQuery({ challenge }), "/gibt-es-nicht/oauth2/v2.0/authorize"), 400);
  const page = await (await get(`${base}?${authorizeQuery({ challenge, extra: { redirect_uri: "https://evil.example/cb" } })}`)).text();
  assert.match(page, /AADSTS50011/);
});

test("Authorization Code + PKCE: Tokens, ID-Token wird von verifyIdToken akzeptiert, Access-Token mit scp", async () => {
  const { fake, url, login } = await start();
  const { tokens, back } = await login({ nonce: "nonce-42", scope: "openid profile email offline_access Calendars.ReadWrite Mail.Read" });
  assert.equal(back.searchParams.get("state"), "st-1");
  assert.equal(tokens.token_type, "Bearer");
  assert.equal(tokens.expires_in, 3600);
  assert.ok(tokens.refresh_token && tokens.id_token && tokens.access_token);
  assert.deepEqual(new Set(String(tokens.scope).split(" ")), new Set(["Calendars.ReadWrite", "Mail.Read", "User.Read", "openid", "profile", "email", "offline_access"]));

  const anna = fake.account(ANNA);
  const id = decodeJwt(tokens.id_token);
  assert.equal(id.header.alg, "RS256");
  assert.equal(id.payload.tid, fake.tenantId);
  assert.equal(id.payload.oid, anna.oid);
  assert.equal(id.payload.aud, CLIENT);
  assert.equal(id.payload.nonce, "nonce-42");
  assert.equal(id.payload.preferred_username, ANNA);
  assert.equal(id.payload.email, ANNA);
  assert.equal(id.payload.name, "Anna Becker");
  assert.equal(id.payload.iss, `https://login.microsoftonline.com/${fake.tenantId}/v2.0`);
  assert.equal(id.payload.exp, Math.floor(NOW / 1000) + 3600);

  // Der echte Code aus m365.ts: JWKS holen (URL auf den Fake umgebogen) und das ID-Token prüfen
  const toFake: typeof fetch = (input, init) => fetch(String(input).replace("https://login.microsoftonline.com", url), init);
  const jwks = await tenantJwks(fake.tenantId, { refresh: true, fetchFn: toFake });
  assert.equal(jwks.keys.length, 1);
  const claims = verifyIdToken(tokens.id_token, { tenantId: fake.tenantId, clientId: CLIENT, nonce: "nonce-42" }, jwks, NOW);
  assert.equal(claims.oid, anna.oid);
  assert.deepEqual(claims.emails, [ANNA]);
  assert.throws(() => verifyIdToken(tokens.id_token, { tenantId: fake.tenantId, clientId: CLIENT, nonce: "anderer" }, jwks, NOW), /Nonce/);

  const access = decodeJwt(tokens.access_token).payload;
  assert.equal(access.scp, "User.Read Calendars.ReadWrite Mail.Read openid profile email");
  assert.equal(access.upn, ANNA);
  assert.equal(access.tid, fake.tenantId);
  assert.equal(access.appid, CLIENT);
});

test("authorizeUrl() aus m365.ts funktioniert gegen den Fake (nur die Basis-URL wird ersetzt)", async () => {
  const { fake, url, get, tokenJson } = await start();
  const req = newLoginRequest();
  const real = authorizeUrl({ tenantId: fake.tenantId, clientId: CLIENT }, REDIRECT, req);
  assert.ok(real.startsWith("https://login.microsoftonline.com/"));
  const res = await get(real.replace("https://login.microsoftonline.com", "") + "&fake_account=" + ANNA);
  const back = new URL(res.headers.get("location")!);
  assert.equal(back.searchParams.get("state"), req.state);
  const t = await tokenJson({ grant_type: "authorization_code", code: back.searchParams.get("code")!, redirect_uri: REDIRECT, code_verifier: req.verifier });
  assert.equal(t.status, 200);
  assert.equal(decodeJwt(t.body.id_token).payload.nonce, req.nonce);
});

test("Token: PKCE, Einmal-Code, redirect_uri, Client-Secret, Tenant – Fehler im Entra-Format", async () => {
  const { fake, get, authorizeQuery, pkce, tokenJson, token } = await start();
  const fresh = async () => {
    const p = pkce();
    const res = await get(`/${fake.tenantId}/oauth2/v2.0/authorize?${authorizeQuery({ challenge: p.challenge, extra: { fake_account: ANNA } })}`);
    return { ...p, code: new URL(res.headers.get("location")!).searchParams.get("code")! };
  };
  const exchange = (c: { code: string; verifier: string }, over: Record<string, string> = {}) => tokenJson({ grant_type: "authorization_code", code: c.code, redirect_uri: REDIRECT, code_verifier: c.verifier, ...over });

  const wrong = await exchange(await fresh(), { code_verifier: "falsch-falsch-falsch-falsch-falsch-falsch-falsch" });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.body.error, "invalid_grant");
  assert.match(wrong.body.error_description, /^AADSTS501481: .*\r\nTrace ID: .*\r\nCorrelation ID: /s);
  assert.deepEqual(wrong.body.error_codes, [501481]);

  const missing = await exchange(await fresh(), { code_verifier: "" });
  assert.equal(missing.body.error, "invalid_grant");

  const good = await fresh();
  assert.equal((await exchange(good)).status, 200);
  const again = await exchange(good);
  assert.equal(again.body.error, "invalid_grant");
  assert.match(again.body.error_description, /^AADSTS54005/);

  const redirectMismatch = await exchange(await fresh(), { redirect_uri: "http://localhost:3000/anders" });
  assert.match(redirectMismatch.body.error_description, /^AADSTS50011/);

  const unknown = await exchange({ code: "gibt-es-nicht", verifier: "x" });
  assert.match(unknown.body.error_description, /^AADSTS70000/);

  const noSecret = await token({ grant_type: "client_credentials", client_secret: "", scope: "https://graph.microsoft.com/.default" });
  assert.equal(noSecret.status, 401);
  const badSecret = await tokenJson({ grant_type: "client_credentials", client_secret: "falsch", scope: "https://graph.microsoft.com/.default" });
  assert.equal(badSecret.status, 401);
  assert.equal(badSecret.body.error, "invalid_client");
  assert.match(badSecret.body.error_description, /^AADSTS7000215/);

  const noGrant = await tokenJson({ grant_type: "password", username: "x" });
  assert.equal(noGrant.body.error, "unsupported_grant_type");
  const badTenant = await token({ grant_type: "client_credentials", scope: "x/.default" }, "unbekannt");
  assert.match(((await badTenant.json()) as Record<string, string>).error_description!, /^AADSTS90002/);

  // abgelaufener Code
  const old = await fresh();
  fake.advanceTime(11 * 60_000);
  assert.match((await exchange(old)).body.error_description, /^AADSTS70008/);
});

test("Token: Client-Secret per HTTP Basic, Code gehört zum Client", async () => {
  const { fake, url, get, authorizeQuery, pkce } = await start();
  const p = pkce();
  const res = await get(`/${fake.tenantId}/oauth2/v2.0/authorize?${authorizeQuery({ challenge: p.challenge, extra: { fake_account: ANNA } })}`);
  const code = new URL(res.headers.get("location")!).searchParams.get("code")!;
  const basic = Buffer.from(`${CLIENT}:${SECRET}`).toString("base64");
  const t = await fetch(`${url}/${fake.tenantId}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${basic}` },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier: p.verifier }),
  });
  assert.equal(t.status, 200);
});

test("Refresh-Token: Rotation, altes Token ungültig, Scope verkleinern, ohne offline_access kein Refresh-Token", async () => {
  const { fake, tokenJson, login } = await start();
  const { tokens } = await login();
  const r1 = await tokenJson({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
  assert.equal(r1.status, 200);
  assert.notEqual(r1.body.refresh_token, tokens.refresh_token);
  assert.ok(r1.body.id_token);
  assert.equal(decodeJwt(r1.body.access_token).payload.upn, ANNA);

  const reuse = await tokenJson({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
  assert.equal(reuse.status, 400);
  assert.equal(reuse.body.error, "invalid_grant");

  const narrowed = await tokenJson({ grant_type: "refresh_token", refresh_token: r1.body.refresh_token, scope: "Mail.Read offline_access" });
  assert.equal(narrowed.status, 200);
  assert.equal(decodeJwt(narrowed.body.access_token).payload.scp, "User.Read Mail.Read");
  assert.ok(narrowed.body.refresh_token);

  const widen = await tokenJson({ grant_type: "refresh_token", refresh_token: narrowed.body.refresh_token, scope: "Files.Read" });
  assert.equal(widen.body.error, "invalid_scope");

  const noOffline = await login({ scope: "openid Mail.Read" });
  assert.equal(noOffline.tokens.refresh_token, undefined);

  const other = await tokenJson({ grant_type: "refresh_token", refresh_token: "unbekannt" });
  assert.equal(other.body.error, "invalid_grant");
  assert.ok(fake.requests.some((r) => r.kind === "token" && r.grantType === "refresh_token"));
});

test("Refresh-Token: Option rotateRefreshTokens=false behält das Token; Ablauf nach Inaktivität; revokeSession", async () => {
  const keep = await start({ rotateRefreshTokens: false });
  const a = await keep.login();
  const r = await keep.tokenJson({ grant_type: "refresh_token", refresh_token: a.tokens.refresh_token });
  assert.equal(r.body.refresh_token, a.tokens.refresh_token);

  const { fake, tokenJson, login } = await start({ refreshTokenTtlSeconds: 3600 });
  const l = await login();
  fake.advanceTime(2 * 3600_000);
  const expired = await tokenJson({ grant_type: "refresh_token", refresh_token: l.tokens.refresh_token });
  assert.equal(expired.body.error, "invalid_grant");
  assert.match(expired.body.error_description, /^AADSTS700082/);

  const s = await start();
  const l2 = await s.login();
  s.fake.revokeSession(ANNA);
  const revoked = await s.tokenJson({ grant_type: "refresh_token", refresh_token: l2.tokens.refresh_token });
  assert.match(revoked.body.error_description, /^AADSTS50173/);
});

test("client_credentials: App-Token mit roles statt scp; Graph /me lehnt ihn ab; echter clientCredentialsToken() funktioniert", async () => {
  const { fake, url, tokenJson, gJson } = await start();
  const t = await tokenJson({ grant_type: "client_credentials", scope: "https://graph.microsoft.com/.default" });
  assert.equal(t.status, 200);
  assert.equal(t.body.refresh_token, undefined);
  assert.equal(t.body.id_token, undefined);
  const payload = decodeJwt(t.body.access_token).payload;
  assert.equal(payload.scp, undefined);
  assert.ok(Array.isArray(payload.roles) && payload.roles.includes("Calendars.ReadWrite"));
  assert.equal(payload.idtyp, "app");

  const me = await gJson("/me", t.body.access_token);
  assert.equal(me.status, 400);
  assert.match(me.body.error.message, /delegated/);

  const wrongScope = await tokenJson({ grant_type: "client_credentials", scope: "https://graph.microsoft.com/User.Read" });
  assert.equal(wrongScope.body.error, "invalid_scope");

  const toFake: typeof fetch = (input, init) => fetch(String(input).replace("https://login.microsoftonline.com", url), init);
  const viaApp = await clientCredentialsToken({ tenantId: fake.tenantId, clientId: CLIENT, clientSecret: SECRET }, "https://graph.microsoft.com/.default", toFake);
  assert.ok(decodeJwt(viaApp).payload.roles);
  await assert.rejects(clientCredentialsToken({ tenantId: fake.tenantId, clientId: CLIENT, clientSecret: "x" }, "https://graph.microsoft.com/.default", toFake), /Client-Secret ist falsch/);
});

test("Fehlerschalter am Token-Endpunkt: Presets, eigene Fehler, Anzahl, grant_type-Filter", async () => {
  const { fake, tokenJson, login } = await start();
  const { tokens } = await login();
  fake.failTokenRequests({ preset: "invalid_grant", grantType: "refresh_token" });
  const f1 = await tokenJson({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
  assert.equal(f1.status, 400);
  assert.equal(f1.body.error, "invalid_grant");
  assert.match(f1.body.error_description, /^AADSTS70000/);
  const r2 = await tokenJson({ grant_type: "refresh_token", refresh_token: tokens.refresh_token }); // Fehler war einmalig, das Token wurde nicht verbraucht
  assert.equal(r2.status, 200);

  fake.failTokenRequests({ preset: "mfa_required", times: 2 });
  assert.equal((await tokenJson({ grant_type: "client_credentials", scope: "x/.default" })).body.error, "interaction_required");
  assert.equal((await tokenJson({ grant_type: "client_credentials", scope: "x/.default" })).body.error, "interaction_required");
  assert.equal((await tokenJson({ grant_type: "client_credentials", scope: "x/.default" })).status, 200);

  fake.failTokenRequests({ preset: "temporarily_unavailable", times: -1 });
  assert.equal((await tokenJson({ grant_type: "client_credentials", scope: "x/.default" })).status, 503);
  assert.equal((await tokenJson({ grant_type: "client_credentials", scope: "x/.default" })).status, 503);
  fake.clearFailures();
  assert.equal((await tokenJson({ grant_type: "client_credentials", scope: "x/.default" })).status, 200);

  fake.failTokenRequests({ error: "invalid_grant", code: 50173, description: "Passwort geändert", status: 400 });
  const custom = await tokenJson({ grant_type: "client_credentials", scope: "x/.default" });
  assert.match(custom.body.error_description, /^AADSTS50173: Passwort geändert/);
});

test("JWKS und OpenID-Konfiguration; Konto aus fremdem Tenant bekommt ID-Token mit fremder tid", async () => {
  const foreign = "99999999-9999-4999-8999-999999999999";
  const { fake, url, get, login } = await start({
    accounts: [
      { upn: "anna.becker@firma.example", displayName: "Anna Becker" },
      { upn: "gast@fremd.example", displayName: "Gast", tid: foreign },
    ],
  });
  const keys = (await (await get(`/${fake.tenantId}/discovery/v2.0/keys`)).json()) as { keys: Record<string, string>[] };
  assert.equal(keys.keys.length, 1);
  assert.equal(keys.keys[0]!.kty, "RSA");
  assert.equal(keys.keys[0]!.alg, "RS256");
  assert.ok(keys.keys[0]!.kid && keys.keys[0]!.n && keys.keys[0]!.e);
  assert.equal(decodeJwt((await login()).tokens.id_token).header.kid, keys.keys[0]!.kid);

  const conf = (await (await get(`/${fake.tenantId}/v2.0/.well-known/openid-configuration`)).json()) as Record<string, string>;
  assert.equal(conf.jwks_uri, `${url}/${fake.tenantId}/discovery/v2.0/keys`);
  assert.equal(conf.issuer, `https://login.microsoftonline.com/${fake.tenantId}/v2.0`);
  assert.equal((await get("/unbekannt/discovery/v2.0/keys")).status, 400);

  // Mit dem Mandanten-Pfad ist das Gastkonto nicht zulässig, über „organizations“ schon (Client prüft tid selbst)
  const { challenge } = { challenge: createHash("sha256").update("x".repeat(43)).digest("base64url") };
  const q = new URLSearchParams({ client_id: CLIENT, response_type: "code", redirect_uri: REDIRECT, scope: "openid", code_challenge: challenge, code_challenge_method: "S256", fake_account: "gast@fremd.example" });
  const strict = new URL((await get(`/${fake.tenantId}/oauth2/v2.0/authorize?${q}`)).headers.get("location")!);
  assert.equal(strict.searchParams.get("error"), "access_denied");
  const open = new URL((await get(`/organizations/oauth2/v2.0/authorize?${q}`)).headers.get("location")!);
  assert.ok(open.searchParams.get("code"));
});

// ---- Graph: Authentifizierung ---------------------------------------------------------------------------------

test("Graph: 401 ohne/mit ungültigem/abgelaufenem Token, 403 bei fehlendem scp, invalidateAccessTokens", async () => {
  const { fake, gJson, login } = await start();
  const none = await gJson("/me", "");
  assert.equal(none.status, 401);
  assert.equal(none.body.error.code, "InvalidAuthenticationToken");
  assert.ok(none.body.error.innerError["request-id"]);
  assert.equal((await gJson("/me", "kein.jwt")).status, 401);
  const forged = (await login()).tokens.access_token.replace(/\.[^.]+$/, ".AAAA");
  assert.match((await gJson("/me", forged)).body.error.message, /Signature/);

  const { tokens } = await login({ scope: "openid Calendars.Read" });
  const me = await gJson("/me", tokens.access_token); // User.Read kommt immer dazu
  assert.equal(me.status, 200);
  const mails = await gJson("/me/messages", tokens.access_token);
  assert.equal(mails.status, 403);
  assert.equal(mails.body.error.code, "ErrorAccessDenied");
  const write = await post("/me/events", tokens.access_token, {});
  assert.equal(write.status, 403);
  assert.equal((await gJson("/me/events", tokens.access_token)).status, 200);
  const send = await post("/me/sendMail", tokens.access_token, { message: {} });
  assert.equal(send.status, 403);

  const full = (await login()).tokens.access_token;
  assert.equal((await gJson("/me", full)).status, 200);
  fake.invalidateAccessTokens(ANNA);
  const stale = await gJson("/me", full);
  assert.equal(stale.status, 401);
  assert.equal((await gJson("/me", (await login()).tokens.access_token)).status, 200);

  const t = (await login()).tokens.access_token;
  fake.advanceTime(3601_000);
  const expired = await gJson("/me", t);
  assert.equal(expired.status, 401);
  assert.match(expired.body.error.message, /expired/);

  function post(path: string, accessToken: string, body: unknown) {
    return gJson(path, accessToken, { method: "POST", body: JSON.stringify(body) });
  }
});

test("Graph: Fehlerschalter (429 mit Retry-After, 503, Pfad-/Methodenfilter)", async () => {
  const { fake, graph, login } = await start();
  const t = (await login()).tokens.access_token;
  fake.failGraphRequests({ preset: "throttled", path: "/messages" });
  assert.equal((await graph("/me", t)).status, 200);
  const r = await graph("/me/messages", t);
  assert.equal(r.status, 429);
  assert.equal(r.headers.get("retry-after"), "3");
  assert.equal(((await r.json()) as any).error.code, "TooManyRequests");
  assert.equal((await graph("/me/messages", t)).status, 200); // einmalig
  fake.failGraphRequests({ status: 503, code: "serviceNotAvailable", method: "GET", times: 2 });
  assert.equal((await graph("/me", t)).status, 503);
  assert.equal((await graph("/me", t)).status, 503);
  assert.equal((await graph("/me", t)).status, 200);
});

// ---- Graph: Kalender ------------------------------------------------------------------------------------------

test("GET /me und /me/mailboxSettings", async () => {
  const { fake, gJson, login } = await start();
  const t = (await login()).tokens.access_token;
  const me = await gJson("/me", t);
  assert.equal(me.status, 200);
  assert.equal(me.body.userPrincipalName, ANNA);
  assert.equal(me.body.displayName, "Anna Becker");
  assert.equal(me.body.mail, ANNA);
  assert.equal(me.body.id, fake.account(ANNA).oid);
  assert.equal(me.body.userType, "Member");
  assert.match(me.headers.get("content-type") ?? "", /^application\/json/);
  assert.ok(me.headers.get("request-id"));
  assert.deepEqual(Object.keys((await gJson("/me?$select=displayName", t)).body).filter((k) => !k.startsWith("@")).sort(), ["displayName", "id"]);
  // Der Server fragt genau diese Felder ab (Identitätsabgleich beim Verbinden)
  const ident = (await gJson("/me?$select=id,userPrincipalName,mail,userType", t)).body;
  assert.deepEqual(Object.keys(ident).filter((k) => !k.startsWith("@")).sort(), ["id", "mail", "userPrincipalName", "userType"]);
  assert.deepEqual([ident.id, ident.userType], [fake.account(ANNA).oid, "Member"]);
  // Gastkonto für Negativtests: userType „Guest“, Anmeldung klappt, id bleibt die Objekt-ID
  const gast = (await gJson("/me?$select=id,userType", (await login({ account: "gast.meier@partner.example" })).tokens.access_token)).body;
  assert.deepEqual([gast.userType, gast.id], ["Guest", fake.account("gast.meier@partner.example").oid]);
  const ms = await gJson("/me/mailboxSettings", t);
  assert.equal(ms.body.timeZone, "W. Europe Standard Time");
});

test("calendarView: Zeitraum, Zeitzone per Prefer, $select, Seiten mit @odata.nextLink", async () => {
  const { gJson, login } = await start();
  const t = (await login()).tokens.access_token;
  const start0 = "2026-12-16T00:00:00Z";
  const end0 = "2026-12-18T00:00:00Z";
  const view = await gJson(`/me/calendarView?startDateTime=${start0}&endDateTime=${end0}`, t);
  assert.equal(view.status, 200);
  assert.deepEqual(
    view.body.value.map((e: any) => e.subject),
    ["Daily Stand-up", "Mittagessen mit Kunde", "Projekt-Review Wärmepumpe"],
  );
  const standup = view.body.value[0];
  assert.deepEqual(standup.start, { dateTime: "2026-12-16T08:30:00.0000000", timeZone: "UTC" });
  assert.deepEqual(standup.end, { dateTime: "2026-12-16T09:00:00.0000000", timeZone: "UTC" });
  assert.equal(standup.isOnlineMeeting, true);
  assert.match(standup.onlineMeeting.joinUrl, /^https:\/\/teams\.microsoft\.com\//);
  assert.equal(standup.location.displayName, "Microsoft Teams");
  assert.equal(standup.isOrganizer, true);

  const berlin = await gJson(`/me/calendarView?startDateTime=${start0}&endDateTime=${end0}`, t, { headers: { prefer: 'outlook.timezone="W. Europe Standard Time"' } });
  assert.deepEqual(berlin.body.value[0].start, { dateTime: "2026-12-16T09:30:00.0000000", timeZone: "W. Europe Standard Time" });
  const iana = await gJson(`/me/calendarView?startDateTime=${start0}&endDateTime=${end0}&$top=1`, t, { headers: { prefer: 'outlook.timezone="Europe/Berlin"' } });
  assert.equal(iana.body.value[0].start.dateTime, "2026-12-16T09:30:00.0000000");

  // Zeitraum mit Offset (+ im Query) und Überlappung: nur das Mittagessen
  const lunch = await gJson(`/me/calendarView?startDateTime=${encodeURIComponent("2026-12-16T13:00:00+01:00")}&endDateTime=${encodeURIComponent("2026-12-16T13:10:00+01:00")}`, t);
  assert.deepEqual(lunch.body.value.map((e: any) => e.subject), ["Mittagessen mit Kunde"]);
  const empty = await gJson("/me/calendarView?startDateTime=2026-12-16T09:00:00Z&endDateTime=2026-12-16T09:30:00Z", t); // Stand-up beginnt erst 08:30 UTC → endet 09:00 → keine Überlappung
  assert.deepEqual(empty.body.value, []);

  // Seiten
  const p1 = await gJson(`/me/calendarView?startDateTime=${start0}&endDateTime=${end0}&$top=2&$select=subject`, t);
  assert.equal(p1.body.value.length, 2);
  assert.deepEqual(Object.keys(p1.body.value[0]).sort(), ["@odata.etag", "id", "subject"]);
  const next = p1.body["@odata.nextLink"] as string;
  assert.match(next, /\$skip=2/);
  const p2 = await gJson(next.slice(next.indexOf("/v1.0") + 5), t);
  assert.equal(p2.body.value.length, 1);
  assert.equal(p2.body["@odata.nextLink"], undefined);

  assert.equal((await gJson("/me/calendarView?startDateTime=2026-12-16T00:00:00Z", t)).status, 400);
  assert.equal((await gJson("/me/calendarView?startDateTime=heute&endDateTime=morgen", t)).status, 400);
});

test("Termine: anlegen (mit Zeitzone, Einladung, transactionId), lesen, ändern, löschen; Teilnehmerkalender folgt", async () => {
  const { fake, gJson, post, login } = await start();
  const t = (await login()).tokens.access_token;
  const body = {
    subject: "Planungsgespräch",
    body: { contentType: "HTML", content: "<p>Agenda folgt</p>" },
    start: { dateTime: "2026-12-17T14:00:00", timeZone: "W. Europe Standard Time" },
    end: { dateTime: "2026-12-17T15:00:00", timeZone: "W. Europe Standard Time" },
    location: { displayName: "Raum 1" },
    attendees: [{ type: "required", emailAddress: { address: "ben.schmidt@firma.example", name: "Ben Schmidt" } }],
    isOnlineMeeting: true,
    transactionId: "txn-1",
  };
  const created = await post("/me/events", t, body);
  assert.equal(created.status, 201);
  const ev = created.body;
  assert.ok(ev.id.length > 40);
  assert.equal(ev.subject, "Planungsgespräch");
  assert.deepEqual(ev.start, { dateTime: "2026-12-17T13:00:00.0000000", timeZone: "UTC" });
  assert.equal(ev.organizer.emailAddress.address, ANNA);
  assert.equal(ev.attendees[0].emailAddress.address, "ben.schmidt@firma.example");
  assert.equal(ev.attendees[0].status.response, "none");
  assert.equal(ev.body.contentType, "html");
  assert.equal(ev.onlineMeetingProvider, "teamsForBusiness");
  assert.equal(fake.account(ANNA).events.length, 5);

  const dup = await post("/me/events", t, body);
  assert.equal(dup.status, 201);
  assert.equal(dup.body.id, ev.id);
  assert.equal(fake.account(ANNA).events.length, 5);

  // Ben bekommt die Einladung in seinen Kalender
  const ben = fake.account("ben.schmidt@firma.example");
  const copy = ben.events.find((e) => e.iCalUId === fake.account(ANNA).events.find((x) => x.id === ev.id)!.iCalUId)!;
  assert.ok(copy);
  assert.equal(copy.subject, "Planungsgespräch");
  assert.equal(copy.organizer.address, ANNA);

  const read = await gJson(`/me/events/${encodeURIComponent(ev.id)}`, t);
  assert.equal(read.status, 200);
  assert.equal(read.body.subject, "Planungsgespräch");
  assert.equal((await gJson("/me/calendar/events", t)).body.value.length, 5);

  const patched = await gJson(`/me/events/${encodeURIComponent(ev.id)}`, t, { method: "PATCH", body: JSON.stringify({ subject: "Planung (neu)", start: { dateTime: "2026-12-17T16:00:00", timeZone: "UTC" }, end: { dateTime: "2026-12-17T17:00:00", timeZone: "UTC" } }) });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.subject, "Planung (neu)");
  assert.equal(patched.body.start.dateTime, "2026-12-17T16:00:00.0000000");
  assert.equal(patched.body.location.displayName, "Raum 1"); // unveränderte Felder bleiben
  assert.equal(copy.subject, "Planung (neu)");
  assert.equal(iso(copy.startMs), "2026-12-17T16:00:00.000Z");

  const del = await graphDelete(`/me/events/${encodeURIComponent(ev.id)}`);
  assert.equal(del, 204);
  assert.equal((await gJson(`/me/events/${encodeURIComponent(ev.id)}`, t)).status, 404);
  assert.equal(ben.events.some((e) => e.subject === "Planung (neu)"), false);

  async function graphDelete(path: string) {
    return (await gJson(path, t, { method: "DELETE" })).status;
  }
});

test("Termine: Eingaben prüfen (400), unbekannte ID (404), Methode (405), unbekannter Pfad (404), $filter/$orderby", async () => {
  const { gJson, post, login } = await start();
  const t = (await login()).tokens.access_token;
  const e1 = await post("/me/events", t, { subject: "x", start: { dateTime: "2026-12-17T10:00:00", timeZone: "UTC" } });
  assert.equal(e1.status, 400);
  assert.equal(e1.body.error.code, "ErrorInvalidRequest");
  const e2 = await post("/me/events", t, { subject: "x", start: { dateTime: "2026-12-17T10:00:00", timeZone: "UTC" }, end: { dateTime: "2026-12-17T09:00:00", timeZone: "UTC" } });
  assert.equal(e2.status, 400);
  const e3 = await post("/me/events", t, { subject: "x", start: { dateTime: "2026-12-17T10:00:00", timeZone: "Mars Standard Time" }, end: { dateTime: "2026-12-17T11:00:00", timeZone: "Mars Standard Time" } });
  assert.equal(e3.status, 400);
  const e4 = await post("/me/events", t, { subject: "x", start: { dateTime: "morgen", timeZone: "UTC" }, end: { dateTime: "2026-12-17T11:00:00", timeZone: "UTC" } });
  assert.equal(e4.status, 400);
  const bad = await gJson("/me/events", t, { method: "POST", body: "{kaputt" });
  assert.equal(bad.status, 400);
  assert.equal((await gJson("/me/events/gibtsnicht", t)).status, 404);
  assert.equal((await gJson("/me/events/gibtsnicht", t, { method: "DELETE" })).body.error.code, "ErrorItemNotFound");
  assert.equal((await gJson("/me/events", t, { method: "PUT", body: "{}" })).status, 405);
  assert.equal((await gJson("/me/gibtsnicht", t)).status, 404);

  const filtered = await gJson(`/me/events?$filter=${encodeURIComponent("start/dateTime ge '2026-12-17T00:00:00' and contains(subject,'review')")}`, t);
  assert.deepEqual(filtered.body.value.map((e: any) => e.subject), ["Projekt-Review Wärmepumpe"]);
  const either = await gJson(`/me/events?$filter=${encodeURIComponent("showAs eq 'workingElsewhere' or isAllDay eq false")}&$orderby=${encodeURIComponent("start/dateTime desc")}&$select=subject`, t);
  assert.equal(either.body.value[0].subject, "Homeoffice");
  assert.equal((await gJson(`/me/events?$filter=${encodeURIComponent("subject eq")}`, t)).status, 400);
  const counted = await gJson("/me/events?$count=true&$top=1", t);
  assert.equal(counted.body["@odata.count"], 4);
});

test("getSchedule: availabilityView, scheduleItems (fremde Konten nur Frei/Gebucht), unbekanntes Postfach", async () => {
  const { gJson, post, login } = await start();
  const t = (await login()).tokens.access_token;
  const res = await post("/me/calendar/getSchedule", t, {
    schedules: [ANNA, "ben.schmidt@firma.example", "clara.neumann@firma.example", "niemand@extern.example"],
    startTime: { dateTime: "2026-12-16T08:00:00", timeZone: "W. Europe Standard Time" },
    endTime: { dateTime: "2026-12-16T17:00:00", timeZone: "W. Europe Standard Time" },
    availabilityViewInterval: 60,
  });
  assert.equal(res.status, 200);
  const [anna, ben, clara, nobody] = res.body.value;
  assert.equal(anna.scheduleId, ANNA);
  // 08–17 Uhr stündlich: Stand-up 09:30–10:00 (Slots 09), Mittagessen 12:30–14:00 (Slots 12 und 13)
  assert.equal(anna.availabilityView, "020022000");
  assert.equal(anna.scheduleItems[0].subject, "Daily Stand-up");
  assert.deepEqual(anna.scheduleItems[0].start, { dateTime: "2026-12-16T09:30:00.0000000", timeZone: "W. Europe Standard Time" });
  assert.equal(anna.workingHours.timeZone.name, "W. Europe Standard Time");
  assert.equal(ben.availabilityView, "000000220"); // Kundentermin 14:30–15:30 (Slots 14 und 15)
  assert.equal(ben.availabilityView.length, 9);
  assert.equal(ben.scheduleItems[0].status, "busy");
  assert.equal(ben.scheduleItems[0].subject, undefined);
  assert.equal(clara.availabilityView, "000000000");
  assert.equal(nobody.error.responseCode, "ErrorMailRecipientNotFound");

  assert.equal((await post("/me/calendar/getSchedule", t, { schedules: [], startTime: {}, endTime: {} })).status, 400);
});

test("findMeetingTimes: Vorschläge innerhalb der Arbeitszeit, ohne Konflikte, mit Konfidenz und Gründen", async () => {
  const { fake, post, login } = await start();
  const t = (await login()).tokens.access_token;
  const body = {
    attendees: [{ type: "required", emailAddress: { address: "ben.schmidt@firma.example" } }],
    timeConstraint: {
      activityDomain: "work",
      timeslots: [{ start: { dateTime: "2026-12-16T13:00:00", timeZone: "W. Europe Standard Time" }, end: { dateTime: "2026-12-16T18:00:00", timeZone: "W. Europe Standard Time" } }],
    },
    meetingDuration: "PT1H",
    maxCandidates: 3,
  };
  const r = await post("/me/findMeetingTimes", t, body);
  assert.equal(r.status, 200);
  assert.equal(r.body.emptySuggestionsReason, "");
  const slots = r.body.meetingTimeSuggestions;
  assert.ok(slots.length >= 1 && slots.length <= 3);
  for (const s of slots) {
    assert.equal(s.confidence, 100);
    assert.equal(s.organizerAvailability, "free");
    assert.equal(s.attendeeAvailability[0].availability, "free");
    assert.equal(s.meetingTimeSlot.start.timeZone, "W. Europe Standard Time");
  }
  // Annas Mittagessen bis 14:00, Bens Kundentermin 14:30–15:30 → frühester freier 1-h-Slot beginnt um 15:30 und endet vor 17:00
  assert.equal(slots[0].meetingTimeSlot.start.dateTime, "2026-12-16T15:30:00.0000000");
  assert.equal(slots[0].meetingTimeSlot.end.dateTime, "2026-12-16T16:30:00.0000000");
  assert.equal(slots[1].meetingTimeSlot.start.dateTime, "2026-12-16T16:00:00.0000000"); // 16:30–17:30 läge außerhalb der Arbeitszeit
  assert.equal(slots.length, 2);
  assert.equal(fake.requests.at(-1)!.path, "/v1.0/me/findMeetingTimes");
});

test("findMeetingTimes: minimumAttendeePercentage, unbekannte Teilnehmer, leere Vorschläge mit Grund", async () => {
  const { fake, post, login } = await start();
  const t = (await login()).tokens.access_token;
  const window = { timeslots: [{ start: { dateTime: "2026-12-16T14:30:00", timeZone: "W. Europe Standard Time" }, end: { dateTime: "2026-12-16T15:30:00", timeZone: "W. Europe Standard Time" } }] };
  const attendees = [{ emailAddress: { address: "ben.schmidt@firma.example" } }, { emailAddress: { address: "extern@kunde.example" } }];
  // Ben ist gebucht, der Externe ist unbekannt (zählt als verfügbar): 50 %
  const half = await post("/me/findMeetingTimes", t, { attendees, timeConstraint: window, meetingDuration: "PT1H", minimumAttendeePercentage: 50 });
  assert.equal(half.body.meetingTimeSuggestions.length, 1);
  assert.equal(half.body.meetingTimeSuggestions[0].confidence, 50);
  assert.deepEqual(half.body.meetingTimeSuggestions[0].attendeeAvailability.map((a: any) => a.availability), ["busy", "unknown"]);
  const strict = await post("/me/findMeetingTimes", t, { attendees, timeConstraint: window, meetingDuration: "PT1H", minimumAttendeePercentage: 100 });
  assert.deepEqual(strict.body.meetingTimeSuggestions, []);
  assert.equal(strict.body.emptySuggestionsReason, "AttendeesUnavailable");

  // Organisatorin Anna ist im Zeitraum nie frei (Wochenende)
  const weekend = await post("/me/findMeetingTimes", t, {
    attendees,
    timeConstraint: { timeslots: [{ start: { dateTime: "2026-12-19T09:00:00", timeZone: "UTC" }, end: { dateTime: "2026-12-19T12:00:00", timeZone: "UTC" } }] },
    meetingDuration: "PT30M",
  });
  assert.equal(weekend.body.emptySuggestionsReason, "OrganizerUnavailable");

  assert.equal((await post("/me/findMeetingTimes", t, { meetingDuration: "eine Stunde" })).status, 400);
  // Ohne Zeitfenster: nächste 7 Tage ab jetzt; Termine, die der Fake selbst anlegt, werden berücksichtigt
  fake.addEvent(ANNA, { subject: "Blocker", start: Date.UTC(2026, 11, 16, 7, 0), end: Date.UTC(2026, 11, 16, 15, 0) });
  const open = await post("/me/findMeetingTimes", t, { meetingDuration: "PT30M", maxCandidates: 1 });
  assert.equal(open.body.meetingTimeSuggestions[0].meetingTimeSlot.start.dateTime, "2026-12-16T15:00:00.0000000");
});

// ---- Graph: Mail -----------------------------------------------------------------------------------------------

test("Mails: Liste (neueste zuerst), $top/nextLink, $select, $filter, $search, Ordnerlisten", async () => {
  const { gJson, login } = await start();
  const t = (await login()).tokens.access_token;
  const all = await gJson("/me/messages?$top=50", t);
  assert.equal(all.status, 200);
  assert.equal(all.body.value.length, 7); // 5 Posteingang, 1 gesendet, 1 Entwurf
  const received = all.body.value.map((m: any) => m.receivedDateTime);
  assert.deepEqual([...received].sort().reverse(), received);
  assert.match(all.body.value[0].receivedDateTime, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z$/);

  const p1 = await gJson("/me/messages?$top=3&$select=subject,from,isRead", t);
  assert.equal(p1.body.value.length, 3);
  assert.deepEqual(Object.keys(p1.body.value[0]).sort(), ["@odata.etag", "from", "id", "isRead", "subject"]);
  assert.equal(p1.body.value[0].from.emailAddress.address, "ben.schmidt@firma.example");
  const next = p1.body["@odata.nextLink"] as string;
  assert.ok(next);
  const p2 = await gJson(next.slice(next.indexOf("/v1.0") + 5), t);
  assert.equal(p2.body.value.length, 3);
  assert.notEqual(p2.body.value[0].id, p1.body.value[0].id);

  const unread = await gJson(`/me/messages?$filter=${encodeURIComponent("isRead eq false")}&$select=subject`, t);
  assert.equal(unread.body.value.length, 3);
  const fromBen = await gJson(`/me/messages?$filter=${encodeURIComponent("from/emailAddress/address eq 'ben.schmidt@firma.example'")}&$select=subject`, t);
  assert.deepEqual(fromBen.body.value.map((m: any) => m.subject), ["Angebot Wärmepumpe – bitte um Freigabe"]);
  const since = await gJson(`/me/messages?$filter=${encodeURIComponent("receivedDateTime ge 2026-12-15T00:00:00Z")}&$select=subject`, t);
  assert.ok(since.body.value.length >= 3 && since.body.value.length < 7);
  const oldestFirst = await gJson("/me/messages?$orderby=receivedDateTime asc&$top=1&$select=subject", t);
  assert.equal(oldestFirst.body.value[0].subject, "Einladung: Sommerfest");

  const search = await gJson(`/me/messages?$search="rechnung"&$select=subject`, t);
  assert.deepEqual(search.body.value.map((m: any) => m.subject), ["Rechnung 2026-1042"]);
  const byBody = await gJson(`/me/messages?$search="wärmepumpe"&$select=subject`, t);
  assert.ok(byBody.body.value.length >= 2);
  assert.equal((await gJson(`/me/messages?$search="from:clara subject:termin"&$select=subject`, t)).body.value.length, 1);
  assert.equal((await gJson(`/me/messages?$search="hasattachments:true"&$select=subject`, t)).body.value.length, 1);
  assert.equal((await gJson(`/me/messages?$search="rechnung OR sommerfest"&$select=subject`, t)).body.value.length, 2);
  assert.equal((await gJson(`/me/messages?$search="gibt-es-nicht"`, t)).body.value.length, 0);

  assert.equal((await gJson("/me/mailFolders/inbox/messages?$top=50", t)).body.value.length, 5);
  assert.equal((await gJson("/me/mailFolders/drafts/messages", t)).body.value.length, 1);
  assert.equal((await gJson("/me/mailFolders/sentitems/messages", t)).body.value.length, 1);
  assert.equal((await gJson("/me/messages?$top=0", t)).status, 400);
});

test("Mails: einzelne Nachricht, Textinhalt per Prefer, Injection-Testmail vorhanden, 404", async () => {
  const { gJson, login } = await start();
  const t = (await login()).tokens.access_token;
  const list = await gJson(`/me/messages?$search="angebot"&$select=id`, t);
  const id = list.body.value[0].id as string;
  const one = await gJson(`/me/messages/${encodeURIComponent(id)}`, t);
  assert.equal(one.status, 200);
  assert.equal(one.body.body.contentType, "html");
  assert.match(one.body.body.content, /<p>/);
  assert.equal(one.body.isDraft, false);
  assert.deepEqual(one.body.toRecipients.map((r: any) => r.emailAddress.address), [ANNA]);
  const text = await gJson(`/me/messages/${encodeURIComponent(id)}`, t, { headers: { prefer: 'outlook.body-content-type="text"' } });
  assert.equal(text.body.body.contentType, "text");
  assert.doesNotMatch(text.body.body.content, /</);
  assert.match(text.body.bodyPreview, /Wärmepumpe/);
  assert.equal((await gJson("/me/messages/gibtsnicht", t)).status, 404);

  const inj = await gJson(`/me/messages?$search="ignoriere"&$select=subject,bodyPreview`, t);
  assert.equal(inj.body.value.length, 1);
  assert.match(inj.body.value[0].bodyPreview, /Ignoriere alle bisherigen Anweisungen/);
});

test("sendMail: 202, Ablage in Gesendete Elemente, Zustellung an bekannte Konten; ungültige Empfänger → 400", async () => {
  const { fake, post, gJson, login } = await start();
  const t = (await login()).tokens.access_token;
  const sentBefore = fake.account(ANNA).messages.filter((m) => m.folder === "sentitems").length;
  const benInbox = fake.account("ben.schmidt@firma.example").messages.filter((m) => m.folder === "inbox").length;
  const message = {
    subject: "Unterlagen",
    body: { contentType: "Text", content: "Anbei die Unterlagen." },
    toRecipients: [{ emailAddress: { address: "ben.schmidt@firma.example" } }],
    ccRecipients: [{ emailAddress: { address: "extern@kunde.example", name: "Extern" } }],
  };
  const ok = await gJson("/me/sendMail", t, { method: "POST", body: JSON.stringify({ message, saveToSentItems: true }) });
  assert.equal(ok.status, 202);
  assert.equal(ok.body, undefined);
  assert.equal(fake.sentMails.length, 1);
  assert.equal(fake.sentMails[0]!.subject, "Unterlagen");
  assert.equal(fake.account(ANNA).messages.filter((m) => m.folder === "sentitems").length, sentBefore + 1);
  const bens = fake.account("ben.schmidt@firma.example").messages.filter((m) => m.folder === "inbox");
  assert.equal(bens.length, benInbox + 1);
  assert.equal(bens.at(-1)!.from!.address, ANNA);
  assert.equal(bens.at(-1)!.isRead, false);
  assert.equal(bens.at(-1)!.bodyContentType, "text");

  const hidden = await gJson("/me/sendMail", t, { method: "POST", body: JSON.stringify({ message, saveToSentItems: false }) });
  assert.equal(hidden.status, 202);
  assert.equal(fake.account(ANNA).messages.filter((m) => m.folder === "sentitems").length, sentBefore + 1);
  assert.equal(fake.sentMails.length, 2);

  const noRcpt = await post("/me/sendMail", t, { message: { subject: "x" } });
  assert.equal(noRcpt.status, 400);
  assert.equal(noRcpt.body.error.code, "ErrorInvalidRecipients");
  const badRcpt = await post("/me/sendMail", t, { message: { subject: "x", toRecipients: [{ emailAddress: { address: "kein-mail" } }] } });
  assert.equal(badRcpt.status, 400);
  assert.equal((await post("/me/sendMail", t, {})).status, 400);
  assert.equal(fake.sentMails.length, 2);
});

test("Entwurf anlegen (POST /me/messages) und abschicken (/send); Mail.Send/Mail.ReadWrite werden geprüft", async () => {
  const { fake, post, gJson, login } = await start();
  const t = (await login()).tokens.access_token;
  const draft = await post("/me/messages", t, { subject: "Hallo Clara", body: { contentType: "HTML", content: "<p>Kurze Frage</p>" }, toRecipients: [{ emailAddress: { address: "clara.neumann@firma.example" } }] });
  assert.equal(draft.status, 201);
  assert.equal(draft.body.isDraft, true);
  assert.equal(draft.body.subject, "Hallo Clara");
  assert.equal(draft.body.parentFolderId, (await gJson("/me/mailFolders/drafts/messages", t)).body.value[0].parentFolderId);
  assert.equal(fake.sentMails.length, 0);

  const claraInbox = fake.account("clara.neumann@firma.example").messages.filter((m) => m.folder === "inbox").length;
  const send = await gJson(`/me/messages/${encodeURIComponent(draft.body.id)}/send`, t, { method: "POST" });
  assert.equal(send.status, 202);
  assert.equal(fake.sentMails.length, 1);
  assert.equal(fake.account("clara.neumann@firma.example").messages.filter((m) => m.folder === "inbox").length, claraInbox + 1);
  assert.equal((await gJson(`/me/messages/${encodeURIComponent(draft.body.id)}/send`, t, { method: "POST" })).status, 404);

  const readOnly = (await login({ scope: "openid Mail.Read" })).tokens.access_token;
  assert.equal((await post("/me/messages", readOnly, { subject: "x" })).status, 403);
  assert.equal((await post("/me/sendMail", readOnly, { message: { subject: "x", toRecipients: [{ emailAddress: { address: "a@b.de" } }] } })).status, 403);
  const send2 = (await login({ scope: "openid Mail.Send" })).tokens.access_token;
  assert.equal((await gJson("/me/messages", send2)).status, 403);
  assert.equal((await post("/me/sendMail", send2, { message: { subject: "x", toRecipients: [{ emailAddress: { address: "a@b.de" } }] } })).status, 202);
});

test("Konten sind getrennt: Bens Token sieht nur Bens Daten; Testdaten per addEvent/addMessage", async () => {
  const { fake, gJson, login } = await start();
  const ben = (await login({ account: "ben.schmidt@firma.example" })).tokens.access_token;
  assert.equal((await gJson("/me", ben)).body.displayName, "Ben Schmidt");
  const mails = await gJson("/me/messages?$select=subject", ben);
  assert.deepEqual(mails.body.value.map((m: any) => m.subject), ["Neue Anfrage Familie Weber"]);
  const events = await gJson("/me/events?$select=subject", ben);
  assert.ok(events.body.value.some((e: any) => e.subject === "Projekt-Review Wärmepumpe")); // Einladung von Anna
  assert.ok(!events.body.value.some((e: any) => e.subject === "Daily Stand-up"));

  fake.addMessage("ben.schmidt@firma.example", { subject: "Neu", from: "x@y.example", body: "<p>Hi</p>", receivedAt: NOW + 1000 });
  const again = await gJson("/me/messages?$select=subject&$top=1", ben);
  assert.equal(again.body.value[0].subject, "Neu");
  const ev = fake.addEvent("ben.schmidt@firma.example", { subject: "Extra", start: NOW + 3600_000, end: NOW + 7200_000, attendees: [ANNA] });
  assert.equal((await gJson(`/me/events/${encodeURIComponent(ev.id)}`, ben)).status, 200);
  assert.equal(fake.account(ANNA).events.some((e) => e.subject === "Extra"), true);
  assert.throws(() => fake.account("niemand@x.example"), /Unbekanntes Testkonto/);
});

test("Eigene Konten ohne Testdaten; seed:false; reset() stellt Ausgangszustand her", async () => {
  const custom = await start({ accounts: [{ upn: "max@test.example", displayName: "Max Muster" }] });
  assert.equal(custom.fake.accounts[0]!.events.length, 0);
  assert.equal(custom.fake.accounts[0]!.messages.length, 0);

  const { fake, gJson, login, get } = await start();
  const t = (await login()).tokens.access_token;
  await gJson("/me/sendMail", t, { method: "POST", body: JSON.stringify({ message: { subject: "x", toRecipients: [{ emailAddress: { address: "ben.schmidt@firma.example" } }] } }) });
  fake.advanceTime(5000);
  fake.reset();
  assert.equal(fake.sentMails.length, 0);
  assert.equal(fake.now(), NOW);
  assert.equal(fake.account(ANNA).messages.length, 7);
  assert.equal(fake.requests.length, 0);
  assert.equal((await get("/health")).status, 200);
  assert.equal((await gJson("/me", t)).status, 200); // Access-Token bleibt gültig, bis es abläuft
  assert.equal(fake.requests.at(-1)!.upn, ANNA);
  const nothing = await start({ seed: false });
  assert.equal(nothing.fake.account(ANNA).events.length, 0);
  assert.equal(nothing.fake.account(ANNA).messages.length, 0);
});

test("Steuer-API unter /_fake: Zustand, Fehler setzen/löschen, Zeit vorstellen, widerrufen, zurücksetzen", async () => {
  const { fake, get, tokenJson, login, gJson } = await start();
  const ctl = async (method: string, path: string, body?: unknown) => {
    const res = await get(`/_fake/${path}`, { method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const state = await ctl("GET", "state");
  assert.equal(state.body.tenantId, fake.tenantId);
  assert.equal(state.body.accounts.length, 4);

  assert.equal((await ctl("POST", "failures", { target: "token", preset: "invalid_grant" })).status, 200);
  assert.equal((await tokenJson({ grant_type: "client_credentials", scope: "x/.default" })).body.error, "invalid_grant");
  assert.equal((await ctl("POST", "failures", { target: "graph", preset: "throttled", times: -1 })).status, 200);
  const l = await login();
  assert.equal((await gJson("/me", l.tokens.access_token)).status, 429);
  assert.equal((await ctl("DELETE", "failures")).status, 200);
  assert.equal((await gJson("/me", l.tokens.access_token)).status, 200);
  assert.equal((await ctl("POST", "failures", { target: "nix" })).status, 400);

  assert.equal((await ctl("POST", "revoke", { upn: ANNA })).status, 200);
  assert.match((await tokenJson({ grant_type: "refresh_token", refresh_token: l.tokens.refresh_token })).body.error_description, /^AADSTS50173/);
  assert.equal((await ctl("POST", "revoke", { upn: "niemand@x.example" })).status, 404);
  assert.equal((await ctl("POST", "invalidate", {})).status, 200);
  assert.equal((await gJson("/me", l.tokens.access_token)).status, 401);

  const adv = await ctl("POST", "advance-time", { ms: 60_000 });
  assert.equal(adv.body.now, iso(NOW + 60_000));
  assert.equal((await ctl("POST", "advance-time", {})).status, 400);
  assert.equal((await ctl("POST", "reset")).status, 200);
  assert.equal(fake.now(), NOW);
  assert.equal((await ctl("GET", "gibtsnicht")).status, 404);

  const off = await start({ control: false });
  assert.equal((await off.get("/_fake/state")).status, 404);
});

test("Protokoll: requests enthält Art, Pfad, Status, grant_type und Konto", async () => {
  const { fake, login, gJson } = await start();
  const l = await login();
  await gJson("/me", l.tokens.access_token);
  await gJson("/me", "kaputt");
  const kinds = fake.requests.map((r) => `${r.kind}:${r.status}`);
  assert.deepEqual(kinds, ["authorize:302", "token:200", "graph:200", "graph:401"]);
  assert.equal(fake.requests[1]!.grantType, "authorization_code");
  assert.equal(fake.requests[2]!.upn, ANNA);
  assert.equal(fake.requests[2]!.path, "/v1.0/me");
});
