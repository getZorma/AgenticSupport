import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { getConnInfo } from "@hono/node-server/conninfo";
import { z } from "zod";
import type { ConfirmationAnswer, InboundMessage } from "@zorma/channel-sdk";
import { hashPassword, verifyPassword, type DeliveryTracker, type Env, type RuntimeDeps, type UpdateChecker, type UpdaterClient } from "@zorma/core";
import { bearer, createSession, destroySession, m365LoginActive, RateLimiter, requireAdmin, sessionUser, setupRequired, type AuthVars } from "./auth.ts";
import { decideConfirmation, handleInbound } from "@zorma/core";
import { registerAdminRoutes } from "./routes/admin.ts";
import { registerSettingsRoutes } from "./routes/settings.ts";
import { registerMcpRoutes } from "./routes/mcp.ts";
import { registerSkillRoutes } from "./routes/skills.ts";
import { registerComputerRoutes } from "./routes/computers.ts";
import { registerMailRoutes } from "./routes/mail.ts";
import { registerUpdateRoutes } from "./routes/update.ts";
import { registerM365AuthRoutes, registerM365SettingsRoutes } from "./routes/m365.ts";
import { registerAppRoutes, type SpeechService } from "./routes/app.ts";
import { registerIntegrationAdminRoutes, registerIntegrationPublicRoutes } from "./routes/integrations.ts";

export type Enqueue = (queue: string, data: { documentId?: string; sourceId?: string }) => Promise<unknown>;

export type AppDeps = RuntimeDeps & {
  env: Env;
  enqueue: Enqueue;
  /** Zustellstatus der Mails aus dem Log des Mail-Dienstes (fehlt in Tests). */
  mailDelivery?: DeliveryTracker;
  /** Prüfung auf neue Versionen und Client für den Dienst `updater` (fehlen in Tests). */
  updates?: { checker: UpdateChecker; updater: UpdaterClient };
  /** Einmal-Code für die Ersteinrichtung (wird beim Start erzeugt und geloggt). */
  setupCode: { get(): string | null; clear(): void };
  /** Spracherkennung und Sprachausgabe der App-API. Standard: die Endpunkte aus den Einstellungen; Tests setzen einen Ersatz ein. */
  speech?: SpeechService;
};

/**
 * Schlüssel des Aufrufers für die Bremse gegen Passwort-Raten. Hinter einem Reverse Proxy zählt der letzte Eintrag
 * von X-Forwarded-For (den hat der Proxy angehängt); die vorderen Einträge kann der Client frei setzen.
 * Die Bremse pro Konto (unabhängig von der Adresse) fängt den Rest ab.
 */
export const clientKey = (c: Context): string => {
  try {
    return c.req.header("x-forwarded-for")?.split(",").at(-1)?.trim() || getConnInfo(c).remote.address || "?";
  } catch {
    return "?";
  }
};

export async function body<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  const parsed = schema.safeParse(await c.req.json().catch(() => undefined));
  if (!parsed.success) throw new HTTPException(400, { message: z.prettifyError(parsed.error) });
  return parsed.data;
}

type WithoutDefault<T> = T extends z.ZodDefault<infer Inner> ? Inner : T;

/**
 * Wie `schema.partial()`, aber ohne Standardwerte: Fehlende Felder bleiben `undefined`.
 * (Zod 4 wendet `.default()` auch innerhalb von `.partial()` an – ein PATCH würde sonst nicht gesendete Felder zurücksetzen.)
 */
export function patchSchema<T extends z.ZodRawShape>(schema: z.ZodObject<T>) {
  const shape = Object.fromEntries(Object.entries(schema.shape as unknown as Record<string, z.ZodType>).map(([key, field]) => [key, (field instanceof z.ZodDefault ? (field.unwrap() as z.ZodType) : field).optional()]));
  return z.object(shape) as unknown as z.ZodObject<{ [K in keyof T]: z.ZodOptional<WithoutDefault<T[K]>> }>;
}

export function createApp(deps: AppDeps): Hono {
  const { sql, env } = deps;
  const app = new Hono();

  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    if (err instanceof z.ZodError) return c.json({ error: z.prettifyError(err) }, 400);
    const pgCode = (err as { code?: string }).code;
    if (pgCode === "23505") return c.json({ error: "Existiert bereits" }, 409);
    if (pgCode === "23503") return c.json({ error: "Verweis auf unbekannten Datensatz" }, 400);
    if (pgCode === "23514") return c.json({ error: "Ungültige Kombination von Werten" }, 400);
    if (pgCode === "22P02") return c.json({ error: "Ungültige ID" }, 400);
    console.error(err);
    return c.json({ error: "Interner Fehler" }, 500);
  });

  app.get("/health", async (c) => {
    await sql`select 1`;
    return c.json({ status: "ok" });
  });

  // ---- Gateway → Kern ------------------------------------------------------------
  const inboundSchema = z.object({
    channel: z.enum(["teams", "discord", "telegram", "web", "app"]),
    channelUserId: z.string().min(1),
    channelUserName: z.string().optional(),
    conversationId: z.string().min(1),
    conversationType: z.enum(["direct", "group"]),
    conversationName: z.string().max(300).optional(),
    text: z.string().max(20_000),
    delivery: z.record(z.string().max(100), z.string().max(2000)).optional(),
  });
  app.use("/internal/*", bearer(env.INTERNAL_API_TOKEN));
  app.post("/internal/v1/messages", async (c) => {
    const msg = (await body(c, inboundSchema)) as InboundMessage;
    return c.json(await handleInbound(deps, msg));
  });

  /** Klick auf „Bestätigen“/„Abbrechen“ unter einer Tool-Anfrage. Der Server prüft Person und Chat und führt den gehaltenen Aufruf selbst aus. */
  app.post("/internal/v1/confirmations/:id", async (c) => {
    const b = await body(
      c,
      z.object({
        channel: z.enum(["teams", "discord", "telegram", "web", "app"]),
        channelUserId: z.string().min(1),
        conversationId: z.string().min(1),
        decision: z.enum(["approve", "deny", "always"]),
      }),
    );
    return c.json(await decideConfirmation(deps, { ...b, confirmationId: c.req.param("id") } as ConfirmationAnswer));
  });

  // ---- Mobile-App (Kanal „app“) -------------------------------------------------------
  registerAppRoutes(app, deps);

  // ---- Persönliche Integrationen: Verbindungsseiten (Einmal-Link, ohne Dashboard-Anmeldung) ----
  registerIntegrationPublicRoutes(app, deps);

  // ---- Anmeldung -------------------------------------------------------------------
  const api = new Hono<AuthVars>();
  const limiter = new RateLimiter();

  api.get("/auth/state", async (c) =>
    c.json({ setupRequired: await setupRequired(sql), user: await sessionUser(c, sql, deps.settings), m365Login: m365LoginActive(deps.settings) }),
  );
  registerM365AuthRoutes(api, deps);

  api.post("/auth/setup", async (c) => {
    const key = `setup:${clientKey(c)}`;
    limiter.check(key);
    const b = await body(c, z.object({
      setupCode: z.string().trim(),
      displayName: z.string().trim().min(1, "Name fehlt"),
      email: z.email("Ungültige E-Mail-Adresse").transform((e) => e.toLowerCase()),
      password: z.string().min(10, "Das Passwort braucht mindestens 10 Zeichen"),
    }));
    if (!(await setupRequired(sql))) throw new HTTPException(409, { message: "Die Ersteinrichtung ist bereits abgeschlossen" });
    const expected = deps.setupCode.get();
    if (!expected || b.setupCode.toUpperCase().replace(/[\s-]/g, "") !== expected) {
      limiter.fail(key);
      throw new HTTPException(403, { message: "Der Einrichtungs-Code stimmt nicht. Er steht im Server-Log bzw. wurde von setup.sh ausgegeben." });
    }
    const hash = await hashPassword(b.password);
    const [user] = await sql<{ id: string }[]>`
      insert into users (display_name, email, role, password_hash) values (${b.displayName}, ${b.email}, 'admin', ${hash})
      on conflict (email) do update set role = 'admin', password_hash = excluded.password_hash, display_name = excluded.display_name
      returning id`;
    deps.setupCode.clear();
    await createSession(c, sql, user!.id);
    return c.json({ id: user!.id, displayName: b.displayName, email: b.email });
  });

  api.post("/auth/login", async (c) => {
    const b = await body(c, z.object({ email: z.string().trim().toLowerCase(), password: z.string() }));
    const key = `login:${clientKey(c)}:${b.email}`;
    limiter.check(key);
    const [user] = await sql<{ id: string; displayName: string; email: string; passwordHash: string | null }[]>`
      select id, display_name, email, password_hash from users where lower(email) = ${b.email} and role = 'admin'`;
    if (!user || !(await verifyPassword(b.password, user.passwordHash))) {
      limiter.fail(key);
      throw new HTTPException(401, { message: "E-Mail oder Passwort falsch" });
    }
    limiter.reset(key);
    await createSession(c, sql, user.id);
    return c.json({ id: user.id, displayName: user.displayName, email: user.email });
  });

  api.post("/auth/logout", async (c) => {
    await destroySession(c, sql);
    return c.body(null, 204);
  });

  // ---- Alles Weitere nur für Admins --------------------------------------------------
  api.use("*", async (c, next) => (c.req.path.includes("/auth/") ? next() : requireAdmin(sql, deps.settings, env.ADMIN_API_TOKEN)(c, next)));
  registerSettingsRoutes(api, deps);
  registerM365SettingsRoutes(api, deps);
  registerIntegrationAdminRoutes(api, deps);
  registerAdminRoutes(api, deps);
  registerMcpRoutes(api, deps);
  registerSkillRoutes(api, deps);
  registerComputerRoutes(api, deps);
  registerMailRoutes(api, deps);
  registerUpdateRoutes(api, deps);
  api.all("*", (c) => c.json({ error: "Nicht gefunden" }, 404));

  app.route("/api/v1", api);

  // ---- Dashboard (statische Dateien, SPA) ----------------------------------------------
  if (env.DASHBOARD_DIR) {
    const dir = env.DASHBOARD_DIR;
    const types: Record<string, string> = {
      ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
      ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2", ".json": "application/json", ".webp": "image/webp",
    };
    app.get("*", async (c) => {
      const path = decodeURIComponent(new URL(c.req.url).pathname);
      if (path.includes("..") || path.startsWith("/internal") || path.startsWith("/api")) return c.notFound();
      const ext = /\.[a-z0-9]+$/i.exec(path)?.[0]?.toLowerCase();
      const file = ext ? join(dir, path) : join(dir, "index.html"); // SPA: Routen ohne Endung → index.html
      const data = await readFile(file).catch(() => null);
      if (!data) return c.notFound();
      const cache = path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache";
      return c.body(new Uint8Array(data), 200, { "content-type": types[ext ?? ".html"] ?? "application/octet-stream", "cache-control": cache });
    });
  }

  return app;
}

/** Löscht die Upload-Dateien eines Wissensbereichs. */
export const removeSpaceFiles = (env: Env, spaceId: string) => rm(join(env.UPLOAD_DIR, spaceId), { recursive: true, force: true });
