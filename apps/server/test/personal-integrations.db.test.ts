/**
 * Persönliche Integrationen (Microsoft 365) gegen eine echte Postgres-Datenbank: Verbindungsseiten mit gefaktem Entra
 * (Token-Endpunkt, Signaturschlüssel, Graph /me), Identitätsabgleich, Einmaligkeit, Admin-API und Tenant-Wechsel.
 * Läuft nur mit ZORMA_TEST_DATABASE_URL (Wegwerf-Datenbank mit pgvector, siehe packages/core/test/confirmation-flow.db.test.ts).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import {
  createSql,
  m365SettingsSchema,
  mailSettingsSchema,
  migrate,
  personalM365SettingsSchema,
  SecretBox,
  sqlIntegrationStore,
  type Llm,
  type M365Settings,
  type PersonalM365Settings,
  type Sql,
} from "@zorma/core";
import { createApp } from "../src/app.ts";

const url = process.env.ZORMA_TEST_DATABASE_URL;
const skip = url ? false : "ZORMA_TEST_DATABASE_URL nicht gesetzt";

const tag = randomUUID().slice(0, 8);
const TENANT = randomUUID();
const CLIENT = randomUUID();
const ADMIN = "admin-token-integrations";
const DASH = "https://agenthelper.test";
const admin = { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" };
const llm: Llm = { embed: async () => [], listModels: async () => [], chat: async () => Promise.reject(new Error("nicht benutzt")) };
const box = new SecretBox("test-key-integrations-0123456789");

const state: { m365: M365Settings; personalM365: PersonalM365Settings } = {
  m365: m365SettingsSchema.parse({ tenantId: TENANT, clientId: CLIENT, clientSecret: "geheim", dashboardUrl: DASH }),
  personalM365: personalM365SettingsSchema.parse({ enabled: true, calendarRead: true, mailRead: true, mailSend: true }),
};
const settings = {
  get: () => ({
    llm: { chatModel: "m" },
    mail: mailSettingsSchema.parse({}),
    chat: { historyMessages: 20, timezone: "Europe/Berlin", defaultAgent: `x-${tag}`, humanTyping: false },
    channels: { teams: { enabled: false } },
    ...state,
  }),
  secrets: box,
  async save(section: "m365" | "personalM365", input: unknown) {
    if (section === "m365") state.m365 = m365SettingsSchema.parse(input);
    else state.personalM365 = personalM365SettingsSchema.parse(input);
  },
  masked: (section: "m365") => ({ ...state[section], clientSecret: state.m365.clientSecret ? "••••••••" : "" }),
} as never;

// ---- Gefaktes Entra ID ------------------------------------------------------------------------------------------

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const idToken = (payload: Record<string, unknown>) => {
  const input = `${b64({ alg: "RS256", kid: "k1", typ: "JWT" })}.${b64(payload)}`;
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url")}`;
};
/** Wer sich beim nächsten Code-Tausch „anmeldet“, und mit welcher nonce (aus der Authorize-URL). */
let login: { oid: string; email: string; nonce: string; graph?: Record<string, unknown> } = { oid: "", email: "", nonce: "" };
const tokenRequests: URLSearchParams[] = [];
const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const u = String(input);
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
  if (u.endsWith("/discovery/v2.0/keys")) return json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", use: "sig" }] });
  if (u.endsWith("/oauth2/v2.0/token")) {
    const params = init!.body as URLSearchParams;
    tokenRequests.push(params);
    const now = Math.floor(Date.now() / 1000);
    return json({
      access_token: `AT-${login.oid}`,
      refresh_token: `RT-${login.oid}-geheim`,
      expires_in: 3600,
      scope: "Calendars.Read Mail.Read Mail.Send User.Read openid profile email",
      id_token: idToken({ iss: `https://login.microsoftonline.com/${TENANT}/v2.0`, aud: CLIENT, tid: TENANT, oid: login.oid, nonce: login.nonce, name: "Microsoft-Person", preferred_username: login.email, iat: now, nbf: now, exp: now + 3600 }),
    });
  }
  if (u.includes("/me?")) return json(login.graph ?? { id: login.oid, userPrincipalName: login.email, mail: login.email, userType: "Member" });
  return json({ error: { message: `unerwartet: ${u}` } }, 404);
}) as typeof fetch;

let sql: Sql;
let app: ReturnType<typeof createApp>;
const ids = { anna: "", ben: "", carl: "", dora: "", eve: "", frank: "", gina: "", agent: "" };
const mail = (n: string) => `${n}-${tag}@firma.test`;

before(async () => {
  if (!url) return;
  sql = createSql({ DATABASE_URL: url }, { max: 4 });
  await migrate(sql, () => {});
  const user = async (name: string, email: string | null, oid: string | null) => {
    const [u] = await sql<{ id: string }[]>`insert into users (display_name, email, entra_oid) values (${name}, ${email}, ${oid}) returning id`;
    return u!.id;
  };
  ids.anna = await user("Anna Muster", mail("anna"), `oid-anna-${tag}`);
  ids.ben = await user("Ben Beispiel", mail("ben"), null);
  ids.carl = await user("Carl Ohnemail", null, null);
  ids.dora = await user("Dora Dritte", mail("dora"), null);
  ids.eve = await user("Eve Doppelt", mail("eve"), `oid-ben-${tag}`);
  ids.frank = await user("Frank Fremd", mail("frank"), null);
  ids.gina = await user("Gina Gast", mail("gina"), null);
  const [agent] = await sql<{ id: string }[]>`
    insert into agents (slug, name, visibility, owner_user_id, retrieval_mode, instructions) values (${`pi-${tag}`}, 'Annas Assistent', 'personal', ${ids.anna}, 'off', '') returning id`;
  ids.agent = agent!.id;
  app = createApp({ sql, llm, settings, m365: { fetch: fakeFetch }, env: { INTERNAL_API_TOKEN: "internal", ADMIN_API_TOKEN: ADMIN } as never, enqueue: async () => {}, setupCode: { get: () => null, clear: () => {} } });
});

after(async () => {
  if (!sql) return;
  await sql`delete from agents where slug like ${`pi-${tag}%`}`;
  await sql`delete from users where email like ${`%-${tag}@firma.test`} or display_name = 'Carl Ohnemail'`;
  await sql.end({ timeout: 2 });
});

const store = () => sqlIntegrationStore(sql, box);
const newLink = async (userId: string) => (await store().createLink(userId, ids.agent, "m365")).token;
const cookieOf = (res: Response) => /zorma_integration_state=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1];

/** Link öffnen, Start klicken, bei Microsoft als `who` anmelden, Rücksprung. */
async function connect(userId: string, who: { oid: string; email: string; graph?: Record<string, unknown> }, opts: { cookie?: string | null; origin?: { channel: string; externalId: string } } = {}) {
  const token = (await store().createLink(userId, ids.agent, "m365", undefined, opts.origin)).token;
  const start = await app.request(`/api/v1/integrations/m365/connect/${token}`, { method: "POST" });
  assert.equal(start.status, 302);
  const location = new URL(start.headers.get("location")!);
  const cookie = cookieOf(start)!;
  login = { ...who, nonce: location.searchParams.get("nonce")! };
  const callback = `/api/v1/integrations/m365/callback?state=${encodeURIComponent(location.searchParams.get("state")!)}&code=CODE`;
  const res = await app.request(callback, { headers: opts.cookie === null ? {} : { cookie: `zorma_integration_state=${opts.cookie ?? cookie}` } });
  return { token, location, cookie, callback, res, html: await res.text() };
}

const rowFor = async (userId: string) => (await sql<{ externalId: string; refreshToken: string; scopes: string[]; accountEmail: string }[]>`
  select external_id, refresh_token, scopes, account_email from user_integrations where user_id = ${userId} and provider = 'm365'`)[0];

test("Link-Seite: GET ist idempotent (Vorschau-Bots), Start per POST mit PKCE, offline_access und login_hint", { skip }, async () => {
  const token = await newLink(ids.anna);
  for (let i = 0; i < 2; i++) {
    const res = await app.request(`/api/v1/integrations/m365/connect/${token}`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Mit Microsoft verbinden/);
    assert.match(html, /Annas Assistent/);
    assert.match(res.headers.get("content-security-policy")!, /form-action 'self' https:\/\/login\.microsoftonline\.com/);
  }
  const start = await app.request(`/api/v1/integrations/m365/connect/${token}`, { method: "POST" });
  assert.equal(start.status, 302);
  const location = new URL(start.headers.get("location")!);
  assert.equal(location.origin + location.pathname, `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/authorize`);
  assert.equal(location.searchParams.get("redirect_uri"), `${DASH}/api/v1/integrations/m365/callback`);
  assert.match(location.searchParams.get("scope")!, /offline_access.*Calendars\.Read.*Mail\.Read.*Mail\.Send/);
  assert.equal(location.searchParams.get("login_hint"), mail("anna"));
  assert.equal(location.searchParams.get("code_challenge_method"), "S256");
  assert.equal(location.searchParams.get("prompt"), "select_account", "immer die Kontoauswahl");
  assert.match(start.headers.get("set-cookie")!, /zorma_integration_state=.*Path=\/api\/v1\/integrations\/m365.*HttpOnly.*Secure.*SameSite=Lax/i);
  // Der state liegt serverseitig als Hash, nicht im Klartext
  const [flow] = await sql<{ id: string; secret: string }[]>`select id, secret from integration_oauth_flows where user_id = ${ids.anna} order by created_at desc limit 1`;
  assert.notEqual(flow!.id, location.searchParams.get("state"));
  assert.ok(!flow!.secret.includes(location.searchParams.get("nonce")!));
  // Ungültiger Link
  assert.equal((await app.request("/api/v1/integrations/m365/connect/gibtsnicht")).status, 410);
});

test("Bekannte Identität (oid) passt: direkt verbunden, Token verschlüsselt und an die Zeile gebunden; Wiederholung abgelehnt", { skip }, async () => {
  const r = await connect(ids.anna, { oid: `oid-anna-${tag}`, email: mail("anna") });
  assert.equal(r.res.status, 200, r.html);
  assert.match(r.html, /Microsoft 365 ist verbunden/);
  const p = tokenRequests.at(-1)!;
  assert.equal(p.get("grant_type"), "authorization_code");
  assert.ok(p.get("code_verifier"));
  assert.match(p.get("scope")!, /offline_access/);
  const row = (await rowFor(ids.anna))!;
  assert.equal(row.externalId, `oid-anna-${tag}`);
  assert.equal(row.accountEmail, mail("anna"));
  assert.ok(row.refreshToken.startsWith("enc:v1b:") && !row.refreshToken.includes("geheim"));
  assert.deepEqual(row.scopes, ["Calendars.Read", "Mail.Read", "Mail.Send", "User.Read", "openid", "profile", "email"]);
  // Der Link ist verbraucht, der Rücksprung lässt sich nicht wiederholen
  assert.equal((await app.request(`/api/v1/integrations/m365/connect/${r.token}`)).status, 410);
  const replay = await app.request(r.callback, { headers: { cookie: `zorma_integration_state=${r.cookie}` } });
  assert.equal(replay.status, 400);
  assert.match(await replay.text(), /abgelaufen oder wurde schon abgeschlossen/);
  // Nie eine Dashboard-Sitzung
  assert.equal((await sql`select 1 from sessions where user_id = ${ids.anna}`).length, 0);
});

test("Kopierter Ciphertext: Annas Refresh-Token in einer anderen Zeile ist nicht entschlüsselbar", { skip }, async () => {
  const anna = (await rowFor(ids.anna))!;
  const [other] = await sql<{ id: string }[]>`
    insert into user_integrations (user_id, provider, external_id, refresh_token) values (${ids.dora}, 'm365', ${`oid-kopie-${tag}`}, ${anna.refreshToken}) returning id`;
  await assert.rejects(store().withRefreshToken(other!.id, async (rt) => ({ value: rt })), /falscher Kontext/);
  await sql`delete from user_integrations where id = ${other!.id}`;
});

test("Nur E-Mail passt: ausdrückliche Bestätigungsseite „Konto X wird mit Nutzer Y verbunden“, dann verbunden", { skip }, async () => {
  const r = await connect(ids.ben, { oid: `oid-ben-${tag}`, email: mail("ben") });
  assert.equal(r.res.status, 200, r.html);
  assert.match(r.html, /Verbindung bestätigen/);
  assert.ok(r.html.includes(mail("ben")) && r.html.includes("Ben Beispiel"));
  assert.equal(await rowFor(ids.ben), undefined, "vor der Bestätigung nichts gespeichert");
  const confirmToken = /name="token" value="([^"]+)"/.exec(r.html)![1]!;
  // Ohne Cookie (anderer Browser) bzw. mit falschem Code: abgelehnt
  const noCookie = await app.request("/api/v1/integrations/m365/confirm", { method: "POST", body: new URLSearchParams({ token: confirmToken, action: "confirm" }) });
  assert.equal(noCookie.status, 400);
  const wrong = await app.request("/api/v1/integrations/m365/confirm", { method: "POST", headers: { cookie: `zorma_integration_state=${r.cookie}` }, body: new URLSearchParams({ token: "falsch", action: "confirm" }) });
  assert.equal(wrong.status, 400);
  const ok = await app.request("/api/v1/integrations/m365/confirm", { method: "POST", headers: { cookie: `zorma_integration_state=${r.cookie}` }, body: new URLSearchParams({ token: confirmToken, action: "confirm" }) });
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /ist verbunden/);
  assert.equal((await rowFor(ids.ben))!.externalId, `oid-ben-${tag}`);
  const again = await app.request("/api/v1/integrations/m365/confirm", { method: "POST", headers: { cookie: `zorma_integration_state=${r.cookie}` }, body: new URLSearchParams({ token: confirmToken, action: "confirm" }) });
  assert.equal(again.status, 400);
});

test("Link-CSRF: Annas Link, angemeldet mit fremdem Konto → abgelehnt; ohne E-Mail → abgelehnt; ohne Cookie → abgelehnt", { skip }, async () => {
  const before = (await rowFor(ids.anna))!.externalId;
  const foreign = await connect(ids.anna, { oid: `oid-fremd-${tag}`, email: mail("anna") });
  assert.equal(foreign.res.status, 403);
  assert.match(foreign.html, /gehört nicht zu Anna Muster/);
  assert.equal((await rowFor(ids.anna))!.externalId, before);

  const mismatch = await connect(ids.dora, { oid: `oid-x-${tag}`, email: mail("ben") });
  assert.equal(mismatch.res.status, 403);
  assert.match(mismatch.html, /passt nicht zu Dora Dritte/);
  assert.equal(await rowFor(ids.dora), undefined);

  const noMail = await connect(ids.carl, { oid: `oid-carl-${tag}`, email: "carl@firma.test" });
  assert.equal(noMail.res.status, 403);
  assert.match(noMail.html, /keine E-Mail-Adresse hinterlegt/);

  const noCookie = await connect(ids.dora, { oid: `oid-y-${tag}`, email: mail("dora") }, { cookie: null });
  assert.equal(noCookie.res.status, 400);
  assert.match(noCookie.html, /anderen Browser/);
});

test("Dasselbe Microsoft-Konto für eine zweite Person → 409", { skip }, async () => {
  const dup = await connect(ids.eve, { oid: `oid-ben-${tag}`, email: mail("ben") });
  assert.equal(dup.res.status, 409);
  assert.match(dup.html, /bereits mit einer anderen Person verbunden/);
  assert.equal(await rowFor(ids.eve), undefined);
});

test("Admin-API: Einstellungen, Liste ohne Tokens, Trennen; nur mit Anmeldung", { skip }, async () => {
  assert.equal((await app.request("/api/v1/integrations/m365")).status, 401);
  const res = await app.request("/api/v1/integrations/m365", { headers: admin });
  assert.equal(res.status, 200);
  const view = (await res.json()) as { ready: boolean; redirectUri: string; permissions: string[]; connections: { id: string; userId: string; accountEmail: string; status: string }[] };
  assert.equal(view.ready, true);
  assert.equal(view.redirectUri, `${DASH}/api/v1/integrations/m365/callback`);
  assert.ok(view.permissions.includes("offline_access") && view.permissions.includes("Mail.Send"));
  const anna = view.connections.find((c) => c.userId === ids.anna)!;
  assert.equal(anna.accountEmail, mail("anna"));
  assert.equal(anna.status, "active");
  const raw = JSON.stringify(view);
  assert.ok(!raw.includes("enc:v1") && !raw.includes("RT-") && !raw.includes("refresh"), "keine Tokens in der API");

  // Einschalten ohne Adresse des Dashboards bzw. ohne Bereich → 400
  const prevUrl = state.m365.dashboardUrl;
  state.m365 = { ...state.m365, dashboardUrl: "" };
  const noUrl = await app.request("/api/v1/integrations/m365", { method: "PUT", headers: admin, body: JSON.stringify({ enabled: true, calendarRead: true }) });
  assert.equal(noUrl.status, 400);
  state.m365 = { ...state.m365, dashboardUrl: prevUrl };
  const noArea = await app.request("/api/v1/integrations/m365", { method: "PUT", headers: admin, body: JSON.stringify({ enabled: true, calendarRead: false }) });
  assert.equal(noArea.status, 400);
  const saved = await app.request("/api/v1/integrations/m365", { method: "PUT", headers: admin, body: JSON.stringify({ enabled: true, calendarRead: false, calendarWrite: true, mailRead: true, mailSend: true }) });
  assert.equal(saved.status, 200);
  assert.equal(state.personalM365.calendarRead, true, "Schreiben schließt Lesen ein");

  const del = await app.request(`/api/v1/integrations/m365/connections/${anna.id}`, { method: "DELETE", headers: admin });
  assert.equal(del.status, 204);
  assert.equal(await rowFor(ids.anna), undefined);
  assert.equal((await app.request(`/api/v1/integrations/m365/connections/${anna.id}`, { method: "DELETE", headers: admin })).status, 404);
});

test("Formulare nur von den Verbindungsseiten selbst: fremde Origin bzw. Sec-Fetch-Site → 403, eigene Adresse → weiter", { skip }, async () => {
  const token = await newLink(ids.dora);
  const post = (headers: Record<string, string>) => app.request(`/api/v1/integrations/m365/connect/${token}`, { method: "POST", headers });
  const foreign: Record<string, string>[] = [{ origin: "https://boese.example" }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site", origin: DASH }, { origin: "null" }];
  for (const headers of foreign) {
    const res = await post(headers);
    assert.equal(res.status, 403, JSON.stringify(headers));
    assert.match(await res.text(), /nicht von der Verbindungsseite/);
  }
  assert.equal((await sql`select 1 from integration_oauth_flows where link_token_hash = ${(await import("@zorma/core")).linkTokenHash(token)}`).length, 0, "nichts gestartet");
  const ok = await post({ origin: DASH, "sec-fetch-site": "same-origin" });
  assert.equal(ok.status, 302);
  // Die Seiten schicken die eigene Origin mit (sonst käme bei no-referrer „Origin: null“)
  const page = await app.request(`/api/v1/integrations/m365/connect/${await newLink(ids.dora)}`);
  assert.equal(page.headers.get("referrer-policy"), "same-origin");
  const confirm = await app.request("/api/v1/integrations/m365/confirm", { method: "POST", headers: { origin: "https://boese.example" }, body: new URLSearchParams({ token: "x" }) });
  assert.equal(confirm.status, 403);
});

test("Zuordnung über Graph /me statt ID-Token: passender preferred_username reicht nicht; Gastkonten abgelehnt", { skip }, async () => {
  // ID-Token behauptet Franks Adresse, Graph kennt das Konto aber als jemand anderen
  const spoofed = await connect(ids.frank, { oid: `oid-frank-${tag}`, email: mail("frank"), graph: { id: `oid-frank-${tag}`, userPrincipalName: `mallory-${tag}@firma.test`, mail: null, userType: "Member" } });
  assert.equal(spoofed.res.status, 403, spoofed.html);
  assert.match(spoofed.html, /passt nicht zu Frank Fremd/);
  assert.equal(await rowFor(ids.frank), undefined);

  // Umgekehrt: Graph-Postfach passt, preferred_username nicht → Bestätigungsseite mit der Adresse aus Graph
  const viaGraph = await connect(ids.frank, { oid: `oid-frank-${tag}`, email: `alias-${tag}@firma.test`, graph: { id: `oid-frank-${tag}`, userPrincipalName: `frank.f-${tag}@firma.test`, mail: mail("frank").toUpperCase(), userType: "Member" } });
  assert.equal(viaGraph.res.status, 200, viaGraph.html);
  assert.match(viaGraph.html, /Verbindung bestätigen/);
  assert.ok(viaGraph.html.includes(mail("frank")));

  const guest = await connect(ids.gina, { oid: `oid-gina-${tag}`, email: mail("gina"), graph: { id: `oid-gina-${tag}`, userPrincipalName: `gina_extern.example#EXT#@firma.test`, mail: mail("gina"), userType: "Guest" } });
  assert.equal(guest.res.status, 403);
  assert.match(guest.html, /Gastkonten/);
  assert.equal(await rowFor(ids.gina), undefined);

  const mismatch = await connect(ids.gina, { oid: `oid-gina-${tag}`, email: mail("gina"), graph: { id: `oid-anders-${tag}`, userPrincipalName: mail("gina"), mail: mail("gina") } });
  assert.equal(mismatch.res.status, 403);
  assert.match(mismatch.html, /widersprüchliche Angaben/);
});

test("Verbindung merkt sich das Chat-Konto, aus dem der Link angefordert wurde", { skip }, async () => {
  const r = await connect(ids.anna, { oid: `oid-anna-${tag}`, email: mail("anna") }, { origin: { channel: "telegram", externalId: `tg-anna-${tag}` } });
  assert.equal(r.res.status, 200, r.html);
  const [row] = await sql<{ connectedChannel: string; connectedExternalId: string }[]>`
    select connected_channel, connected_external_id from user_integrations where user_id = ${ids.anna} and provider = 'm365'`;
  assert.deepEqual({ ...row }, { connectedChannel: "telegram", connectedExternalId: `tg-anna-${tag}` });
});

test("Wechsel von Tenant oder App löscht alle persönlichen Microsoft-Verbindungen", { skip }, async () => {
  assert.ok(await rowFor(ids.ben));
  const res = await app.request("/api/v1/settings/m365", {
    method: "PUT",
    headers: admin,
    body: JSON.stringify({ tenantId: TENANT, clientId: randomUUID(), clientSecret: "••••••••", loginEnabled: false, dashboardUrl: DASH }),
  });
  assert.equal(res.status, 200, await res.text());
  assert.equal(await rowFor(ids.ben), undefined);
});
