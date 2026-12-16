import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Context, Next } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { m365Configured, sha256, type SettingsStore, type Sql } from "@zorma/core";

export const SESSION_COOKIE = "zorma_session";
const SESSION_DAYS = 14;

export type Me = { id: string; displayName: string; email: string | null };
export type AuthVars = { Variables: { me: Me | null } };

/** Ein Admin mit Passwort existiert noch nicht → Ersteinrichtung nötig. */
export async function setupRequired(sql: Sql): Promise<boolean> {
  const [row] = await sql`select 1 from users where role = 'admin' and password_hash is not null limit 1`;
  return !row;
}

export type LoginMethod = "password" | "m365";

/** Ist die Anmeldung mit Microsoft gerade erlaubt (eingeschaltet und vollständig eingerichtet)? */
export const m365LoginActive = (store: SettingsStore): boolean => {
  const m = store.get().m365;
  return m.loginEnabled && m365Configured(m);
};

export async function createSession(c: Context, sql: Sql, userId: string, method: LoginMethod = "password"): Promise<void> {
  const token = randomBytes(32).toString("base64url");
  await sql`insert into sessions (token_hash, user_id, expires_at, method) values (${sha256(token)}, ${userId}, now() + ${`${SESSION_DAYS} days`}::interval, ${method})`;
  await sql`update users set last_login_at = now() where id = ${userId}`;
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "Strict",
    secure: isHttps(c),
    path: "/",
    maxAge: SESSION_DAYS * 86400,
  });
}

export async function destroySession(c: Context, sql: Sql): Promise<void> {
  const token = getCookie(c, SESSION_COOKIE);
  if (token) await sql`delete from sessions where token_hash = ${sha256(token)}`;
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
}

/**
 * Angemeldeter Admin laut Sitzungs-Cookie. Passwort-Sitzungen verlangen ein gesetztes Passwort,
 * Microsoft-Sitzungen eine eingeschaltete Microsoft-Anmeldung.
 */
export async function sessionUser(c: Context, sql: Sql, store: SettingsStore): Promise<Me | null> {
  return sessionUserByToken(sql, store, getCookie(c, SESSION_COOKIE));
}

/** Wie `sessionUser`, aber ohne Hono-Kontext (z. B. beim WebSocket-Upgrade der Live-Ansicht). */
export async function sessionUserByToken(sql: Sql, store: SettingsStore, token: string | undefined): Promise<Me | null> {
  if (!token) return null;
  const [row] = await sql<(Me & { lastSeenAt: Date; method: LoginMethod })[]>`
    select u.id, u.display_name, u.email, s.last_seen_at, s.method from sessions s join users u on u.id = s.user_id
    where s.token_hash = ${sha256(token)} and s.expires_at > now() and u.role = 'admin'
      and (u.password_hash is not null or s.method = 'm365')`;
  if (!row) return null;
  if (row.method === "m365" && !m365LoginActive(store)) return null;
  // Gleitendes Ablaufdatum, höchstens einmal pro Stunde schreiben
  if (Date.now() - row.lastSeenAt.getTime() > 3600_000) {
    await sql`update sessions set last_seen_at = now(), expires_at = now() + ${`${SESSION_DAYS} days`}::interval where token_hash = ${sha256(token)}`;
  }
  return { id: row.id, displayName: row.displayName, email: row.email };
}

export const isHttps = (c: Context) => c.req.header("x-forwarded-proto") === "https" || new URL(c.req.url).protocol === "https:";

function bearerMatches(c: Context, token: string | undefined): boolean {
  if (!token) return false;
  const given = Buffer.from((c.req.header("authorization") ?? "").replace(/^Bearer\s+/i, ""));
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function bearer(token: string) {
  return async (c: Context, next: Next) => {
    if (!bearerMatches(c, token)) throw new HTTPException(401, { message: "Nicht autorisiert" });
    await next();
  };
}

/**
 * Admin-API: Dashboard-Sitzung (Cookie) oder – für Skripte – Bearer-Token.
 * CSRF-Schutz bei Cookie-Anmeldung: SameSite=Strict, Origin-Prüfung und nur JSON/Multipart für schreibende Requests.
 */
export function requireAdmin(sql: Sql, store: SettingsStore, adminToken: string | undefined) {
  return async (c: Context<AuthVars>, next: Next) => {
    if (bearerMatches(c, adminToken)) {
      c.set("me", null);
      return next();
    }
    const me = await sessionUser(c, sql, store);
    if (!me) throw new HTTPException(401, { message: "Bitte anmelden" });
    if (!["GET", "HEAD"].includes(c.req.method)) {
      const type = c.req.header("content-type") ?? "";
      const origin = c.req.header("origin");
      const host = c.req.header("x-forwarded-host") ?? c.req.header("host");
      if (origin && host && new URL(origin).host !== host) throw new HTTPException(403, { message: "Ungültige Herkunft" });
      const hasBody = c.req.header("content-length") !== "0" && c.req.header("content-length") !== undefined;
      if (hasBody && !/^(application\/json|multipart\/form-data)/.test(type)) throw new HTTPException(415, { message: "Nur JSON erlaubt" });
    }
    c.set("me", me);
    return next();
  };
}

/** Einfache Bremse gegen Passwort-Raten: höchstens `max` Fehlversuche pro Schlüssel und Zeitfenster. */
export class RateLimiter {
  static readonly MAX_KEYS = 10_000;
  #hits = new Map<string, { count: number; until: number }>();
  readonly max: number;
  readonly windowMs: number;
  constructor(max = 10, windowMs = 15 * 60_000) {
    this.max = max;
    this.windowMs = windowMs;
  }

  check(key: string): void {
    const entry = this.#hits.get(key);
    if (entry && entry.until > Date.now() && entry.count >= this.max) {
      throw new HTTPException(429, { message: "Zu viele Fehlversuche – bitte in ein paar Minuten erneut versuchen." });
    }
  }

  fail(key: string): void {
    const now = Date.now();
    const entry = this.#hits.get(key);
    if (!entry || entry.until < now) {
      // Abgelaufene Einträge entfernen und die Größe begrenzen – wechselnde Schlüssel dürfen den Speicher nicht füllen
      if (this.#hits.size >= RateLimiter.MAX_KEYS) {
        for (const [k, e] of this.#hits) if (e.until < now) this.#hits.delete(k);
        if (this.#hits.size >= RateLimiter.MAX_KEYS) this.#hits.delete(this.#hits.keys().next().value!);
      }
      this.#hits.set(key, { count: 1, until: now + this.windowMs });
    } else entry.count++;
  }

  reset(key: string): void {
    this.#hits.delete(key);
  }
}
