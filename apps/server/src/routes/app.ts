/**
 * App-API (`/api/app/v1`): Schnittstelle der Mobile-App, Vertrag in docs/app-api.md.
 * Die App ist ein Kanal wie Telegram oder Teams – hier wird nur angemeldet, entgegengenommen und ausgeliefert;
 * die Verarbeitung liegt im Kern (`@zorma/core`, app-channel.ts und router.ts).
 */
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { Hono, type Context, type Next } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { FRIENDLY_ERROR } from "@zorma/channel-sdk";
import {
  APP_VERSION,
  appAudioDir,
  appAudioFile,
  appProfile,
  appTtsDir,
  appTtsFile,
  audioMimeType,
  createAppSession,
  decideAppConfirmation,
  ensureAppIdentity,
  findAppAudio,
  findAppMessage,
  findAppSession,
  listAppMessages,
  recordingMessage,
  removeSpeechCache,
  reportAppMessage,
  RequestInProgressError,
  resolveAppChat,
  revokeAppSessions,
  sendAppMessage,
  setAppAgent,
  SpeechNotConfiguredError,
  speechFeatures,
  speechToPlainText,
  synthesizeSpeech,
  toAppUser,
  transcribeAudio,
  ttsCacheKey,
  verifyAppLogin,
  withClientId,
  type AppSession,
  type MessageAudio,
  type SettingsStore,
  type SpeechFeatures,
  type TranscribeInput,
} from "@zorma/core";
import { body, clientKey, type AppDeps } from "../app.ts";
import { RateLimiter } from "../auth.ts";

/** Spracherkennung und Sprachausgabe – austauschbar, damit Tests ohne echten Endpunkt laufen. */
export type SpeechService = {
  features(): SpeechFeatures;
  transcribe(input: TranscribeInput): Promise<string>;
  synthesize(text: string): Promise<{ audio: Uint8Array; mimeType: "audio/mpeg" }>;
  /** Ändert sich mit allem, was die Sprachausgabe hörbar verändert (Modell, Stimme, Tempo). */
  cacheKey(): string;
};

export const settingsSpeech = (store: SettingsStore): SpeechService => ({
  features: () => speechFeatures(store.get()),
  transcribe: (input) => transcribeAudio(store, input),
  synthesize: (text) => synthesizeSpeech(store, text),
  cacheKey: () => ttsCacheKey(store.get()),
});

export type AppErrorCode =
  | "unauthorized"
  | "invalid_credentials"
  | "rate_limited"
  | "app_disabled"
  | "speech_not_configured"
  | "speech_failed"
  | "audio_too_large"
  | "audio_unsupported"
  | "empty_transcript"
  | "in_progress"
  | "not_found"
  | "bad_request"
  | "internal";

/** Fehler der App-API: HTTP-Status, deutscher Text zum Anzeigen und ein fester Code für die App. */
export class AppError extends Error {
  readonly status: ContentfulStatusCode;
  readonly code: AppErrorCode;
  constructor(status: ContentfulStatusCode, code: AppErrorCode, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const STATUS_CODES: Record<number, AppErrorCode> = { 401: "unauthorized", 404: "not_found", 429: "rate_limited" };

const notFound = (message: string) => new AppError(404, "not_found", message);
const speechMissing = (what: "Die Spracherkennung" | "Die Sprachausgabe") =>
  new AppError(409, "speech_not_configured", `${what} ist auf diesem Server noch nicht eingerichtet. Sag am besten deiner Administration Bescheid.`);

/**
 * Wertet den Header `Range` aus (ein einzelner Bereich; mehrere werden wie keiner behandelt).
 * `invalid`: Bereich liegt außerhalb der Datei (→ 416), `undefined`: ganze Datei ausliefern.
 */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | "invalid" | undefined {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
  if (!m || (m[1] === "" && m[2] === "")) return undefined;
  if (m[1] === "") {
    // „die letzten n Bytes“
    const n = Number(m[2]);
    return n === 0 || size === 0 ? "invalid" : { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  return start >= size || start > end ? "invalid" : { start, end };
}

/** Liefert eine Datei aus, auf Wunsch nur einen Bereich (iOS spielt Audio nur mit `Range`-Unterstützung zuverlässig ab). */
async function serveFile(c: Context, file: string, contentType: string, headers: Record<string, string> = {}): Promise<Response> {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) throw notFound("Die Datei gibt es nicht mehr.");
  const base = { "content-type": contentType, "accept-ranges": "bytes", ...headers };
  const range = parseRange(c.req.header("range"), info.size);
  if (range === "invalid") return c.body(null, 416, { ...base, "content-range": `bytes */${info.size}` });
  if (info.size === 0) return c.body(null, 200, { ...base, "content-length": "0" });
  const { start, end } = range ?? { start: 0, end: info.size - 1 };
  const stream = Readable.toWeb(createReadStream(file, { start, end })) as ReadableStream<Uint8Array>;
  return c.body(stream, range ? 206 : 200, {
    ...base,
    "content-length": String(end - start + 1),
    ...(range ? { "content-range": `bytes ${start}-${end}/${info.size}` } : {}),
  });
}

const JSON_LIMIT = 256 * 1024;
const TTS_CACHE_DAYS = 30;
const messageId = z.string().regex(/^\d{1,18}$/, "Ungültige ID");

type Vars = { Variables: { session: AppSession } };

export function registerAppRoutes(app: Hono, deps: AppDeps): void {
  const { sql, env } = deps;
  const speech = deps.speech ?? settingsSpeech(deps.settings);
  const limiter = new RateLimiter();
  /** Fehlversuche pro Konto über alle Adressen hinweg (gegen verteiltes Raten bzw. gefälschte X-Forwarded-For). */
  const accountLimiter = new RateLimiter(20, 15 * 60_000);
  /** Gleichzeitige Passwortprüfungen (scrypt belastet den Threadpool). */
  let loginsInFlight = 0;
  const MAX_PARALLEL_LOGINS = 8;
  const api = new Hono<Vars>();

  api.onError((err, c) => {
    if (err instanceof AppError) return c.json({ error: err.message, code: err.code }, err.status);
    if (err instanceof RequestInProgressError) return c.json({ error: err.message, code: "in_progress" }, 409);
    if (err instanceof SpeechNotConfiguredError) return c.json({ error: speechMissing("Die Spracherkennung").message, code: "speech_not_configured" }, 409);
    if (err instanceof HTTPException) return c.json({ error: err.message, code: STATUS_CODES[err.status] ?? "bad_request" }, err.status);
    if (err instanceof z.ZodError) return c.json({ error: z.prettifyError(err), code: "bad_request" }, 400);
    if ((err as { code?: string }).code === "22P02") return c.json({ error: "Ungültige ID", code: "bad_request" }, 400);
    console.error("[app]", err);
    return c.json({ error: FRIENDLY_ERROR, code: "internal" }, 500);
  });

  const appEnabled = () => deps.settings.get().speech.appEnabled;
  const disabled = () => new AppError(403, "app_disabled", "Der Zugang über die App ist auf diesem Server abgeschaltet.");
  const jsonLimit = bodyLimit({
    maxSize: JSON_LIMIT,
    onError: () => {
      throw new AppError(413, "bad_request", "Die Anfrage ist zu groß.");
    },
  });
  /** Uploads: höchstens die erlaubte Audiogröße plus etwas Luft für die übrigen Formularfelder. */
  const uploadLimit = (c: Context, next: Next) =>
    bodyLimit({
      maxSize: speech.features().maxAudioBytes + 1024 * 1024,
      onError: () => {
        throw tooLarge();
      },
    })(c, next);
  const tooLarge = () => new AppError(413, "audio_too_large", `Die Aufnahme ist zu groß (höchstens ${Math.floor(speech.features().maxAudioBytes / 1024 / 1024)} MB).`);

  // ---- Ohne Anmeldung ---------------------------------------------------------------------------
  api.get("/info", (c) =>
    c.json({ product: "AgentHelper", apiVersion: 1, serverVersion: APP_VERSION, appEnabled: appEnabled(), features: speech.features() }),
  );

  api.post("/auth/login", jsonLimit, async (c) => {
    if (!appEnabled()) throw disabled();
    const b = await body(
      c,
      z.object({
        username: z.string().trim().toLowerCase().min(1, "Benutzername fehlt").max(320),
        password: z.string().min(1, "Passwort fehlt").max(1000),
        deviceName: z.string().trim().max(200).default(""),
        platform: z.enum(["ios", "android", "web"]).optional(),
      }),
    );
    const key = `app-login:${clientKey(c)}:${b.username}`;
    const accountKey = `app-account:${b.username}`;
    limiter.check(key);
    accountLimiter.check(accountKey);
    if (loginsInFlight >= MAX_PARALLEL_LOGINS) throw new AppError(429, "rate_limited", "Gerade melden sich sehr viele an – bitte gleich noch einmal versuchen.");
    loginsInFlight++;
    let user: Awaited<ReturnType<typeof verifyAppLogin>>;
    try {
      user = await verifyAppLogin(sql, b.username, b.password);
    } finally {
      loginsInFlight--;
    }
    if (!user) {
      limiter.fail(key);
      accountLimiter.fail(accountKey);
      throw new AppError(401, "invalid_credentials", "Benutzername oder Passwort falsch.");
    }
    limiter.reset(key);
    await ensureAppIdentity(sql, user);
    const { token, expiresAt } = await createAppSession(sql, user.id, { deviceName: b.deviceName, ...(b.platform ? { platform: b.platform } : {}) });
    return c.json({ token, expiresAt: expiresAt.toISOString(), user: toAppUser(user) });
  });

  // ---- Alles Weitere nur mit gültigem Token -------------------------------------------------------
  api.use("*", async (c, next) => {
    if (!appEnabled()) throw disabled();
    const token = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
    const session = token ? await findAppSession(sql, token) : undefined;
    if (!session) throw new AppError(401, "unauthorized", "Bitte melde dich erneut an.");
    c.set("session", session);
    await next();
  });

  api.post("/auth/logout", async (c) => {
    const { id, user } = c.get("session");
    await revokeAppSessions(sql, user.id, id);
    return c.body(null, 204);
  });

  const me = async (userId: string) => {
    const profile = await appProfile(deps, userId);
    if (!profile) throw new AppError(401, "unauthorized", "Bitte melde dich erneut an.");
    return { ...profile, features: speech.features() };
  };
  api.get("/me", async (c) => c.json(await me(c.get("session").user.id)));

  api.post("/agent", jsonLimit, async (c) => {
    const { user } = c.get("session");
    const b = await body(c, z.object({ slug: z.string().trim().min(1).max(100).nullable() }));
    if (!(await setAppAgent(sql, user.id, b.slug))) throw notFound("Diesen Assistenten gibt es für dich nicht.");
    return c.json(await me(user.id));
  });

  // ---- Verlauf und Nachrichten ----------------------------------------------------------------------
  /** Agent des Chats (`slug`); ohne Angabe der aktuelle Agent der Person (ältere App-Versionen kennen nur einen Chat). */
  const agentSlug = z.string().trim().min(1).max(100).optional();
  const chatFor = async (user: AppSession["user"], slug: string | undefined) => {
    const chat = await resolveAppChat(deps, user, slug);
    if (!chat) throw notFound("Diesen Assistenten gibt es für dich nicht (mehr).");
    return chat;
  };

  api.get("/messages", async (c) => {
    const q = z
      .object({ agent: agentSlug, before: messageId.optional(), after: messageId.optional(), limit: z.coerce.number().int().min(1).optional() })
      .safeParse(c.req.query());
    if (!q.success) throw new AppError(400, "bad_request", z.prettifyError(q.error));
    const { user } = c.get("session");
    const { before, after, limit } = q.data;
    const { agentId } = await chatFor(user, q.data.agent);
    return c.json(
      await listAppMessages(sql, user.id, { ...(agentId ? { agentId } : {}), ...(before ? { before } : {}), ...(after ? { after } : {}), ...(limit ? { limit } : {}) }),
    );
  });

  const clientId = z.string().trim().min(1, "clientId fehlt").max(100);

  api.post("/messages", jsonLimit, async (c) => {
    const { user } = c.get("session");
    const b = await body(
      c,
      z.object({
        text: z.string().max(20_000, "Die Nachricht ist zu lang").refine((t) => t.trim().length > 0, "Die Nachricht ist leer"),
        clientId,
        agent: agentSlug,
      }),
    );
    return c.json(
      await withClientId(
        sql,
        user.id,
        b.clientId,
        async () => {
          const { agentId } = await chatFor(user, b.agent);
          return sendAppMessage(deps, user, { text: b.text, clientId: b.clientId, ...(agentId ? { agentId } : {}) });
        },
        { uploadDir: env.UPLOAD_DIR },
      ),
    );
  });

  // Antwort melden (anstößig oder falsch) – landet im Dashboard unter „Sprache & App“
  api.post("/messages/:id/report", jsonLimit, async (c) => {
    const id = messageId.safeParse(c.req.param("id"));
    const raw = c.req.header("content-type")?.includes("json") ? await body(c, z.object({ reason: z.string().trim().max(1000, "Der Grund ist zu lang").optional() })) : {};
    if (!id.success || !(await reportAppMessage(sql, c.get("session").user.id, id.data, raw.reason ?? ""))) throw notFound("Diese Antwort gibt es nicht.");
    return c.body(null, 204);
  });

  api.post("/confirmations/:id", jsonLimit, async (c) => {
    const id = z.uuid().safeParse(c.req.param("id"));
    if (!id.success) throw notFound("Diese Anfrage gibt es nicht (mehr).");
    const b = await body(c, z.object({ decision: z.enum(["approve", "deny", "always"]) }));
    return c.json(await decideAppConfirmation(deps, c.get("session").user, id.data, b.decision));
  });

  // ---- Audio: Sprachnachrichten, Aufnahmen, Diktat -----------------------------------------------------
  /** Prüft die hochgeladene Datei (Feld `file`) und liefert sie mit einheitlichem Medientyp. */
  async function readUpload(file: unknown): Promise<TranscribeInput> {
    if (!speech.features().speechToText) throw speechMissing("Die Spracherkennung");
    if (!(file instanceof File)) throw new AppError(400, "bad_request", "Feld 'file' (multipart/form-data) fehlt.");
    if (file.size > speech.features().maxAudioBytes) throw tooLarge();
    const mimeType = audioMimeType(file.type, file.name);
    if (!mimeType) throw new AppError(415, "audio_unsupported", "Dieses Audioformat wird nicht unterstützt.");
    if (file.size === 0) throw new AppError(400, "bad_request", "Die Aufnahme ist leer.");
    return { data: new Uint8Array(await file.arrayBuffer()), filename: file.name || "aufnahme", mimeType };
  }

  async function transcribe(input: TranscribeInput): Promise<string> {
    try {
      return (await speech.transcribe(input)).trim();
    } catch (err) {
      if (err instanceof SpeechNotConfiguredError) throw speechMissing("Die Spracherkennung");
      // Der Sprach-Endpunkt ist nicht erreichbar oder lehnt ab – das liegt nicht an der App (502 statt 500)
      console.error("[app] Spracherkennung fehlgeschlagen:", err);
      throw new AppError(502, "speech_failed", "Die Spracherkennung hat gerade nicht funktioniert. Bitte versuch es gleich noch einmal.");
    }
  }

  const audioFields = z.object({
    kind: z.enum(["voice", "recording"]),
    clientId,
    agent: agentSlug,
    durationMs: z.coerce.number().int().min(0),
    note: z.string().trim().max(2000).optional(),
  });

  api.post("/audio", uploadLimit, async (c) => {
    const { user } = c.get("session");
    const form = await c.req.parseBody();
    const fields = audioFields.safeParse({
      kind: form.kind,
      clientId: form.clientId,
      durationMs: form.durationMs,
      ...(typeof form.agent === "string" && form.agent !== "" ? { agent: form.agent } : {}),
      ...(typeof form.note === "string" ? { note: form.note } : {}),
    });
    if (!fields.success) throw new AppError(400, "bad_request", z.prettifyError(fields.error));
    const { kind, durationMs } = fields.data;
    const note = kind === "recording" ? fields.data.note || undefined : undefined;
    const upload = await readUpload(form.file);
    const { maxAudioSeconds } = speech.features();
    if (durationMs > (maxAudioSeconds + 5) * 1000) throw new AppError(413, "audio_too_large", `Die Aufnahme ist zu lang (höchstens ${Math.round(maxAudioSeconds / 60)} Minuten).`);

    const result = await withClientId(sql, user.id, fields.data.clientId, async () => {
      const { agentId } = await chatFor(user, fields.data.agent);
      const stored = { id: randomUUID(), kind, durationMs, mimeType: upload.mimeType, bytes: upload.data.byteLength };
      const file = appAudioFile(env.UPLOAD_DIR, stored);
      await mkdir(appAudioDir(env.UPLOAD_DIR), { recursive: true });
      await writeFile(file, upload.data);
      try {
        const transcript = await transcribe(upload);
        if (!transcript) throw new AppError(422, "empty_transcript", "Ich konnte in der Aufnahme nichts verstehen.");
        const audio: MessageAudio = { ...stored, transcript, ...(note ? { note } : {}) };
        return await sendAppMessage(deps, user, {
          clientId: fields.data.clientId,
          ...(agentId ? { agentId } : {}),
          audio,
          // Sprachnachricht: wie getippt. Aufnahme: gekennzeichnetes Transkript für den Agenten, in der App steht die Notiz bzw. das Transkript.
          ...(kind === "voice" ? { text: transcript } : { text: recordingMessage({ durationMs, transcript, ...(note ? { note } : {}) }), displayText: note ?? transcript }),
        });
      } catch (err) {
        await rm(file, { force: true });
        throw err;
      }
    }, { uploadDir: env.UPLOAD_DIR });
    return c.json(result);
  });

  api.post("/transcribe", uploadLimit, async (c) => {
    const form = await c.req.parseBody();
    return c.json({ text: await transcribe(await readUpload(form.file)) });
  });

  api.get("/audio/:id", async (c) => {
    const id = z.uuid().safeParse(c.req.param("id"));
    const audio = id.success ? await findAppAudio(sql, c.get("session").user.id, id.data) : undefined;
    if (!audio) throw notFound("Diese Aufnahme gibt es nicht.");
    return serveFile(c, appAudioFile(env.UPLOAD_DIR, audio), audio.mimeType, { "cache-control": "private, max-age=86400" });
  });

  // ---- Vorlesen (Sprachausgabe mit Datei-Cache) ---------------------------------------------------------
  const synthesizing = new Map<string, Promise<void>>();
  let lastSweep = 0;

  /** Erzeugt die Audiodatei zu einer Antwort – gleichzeitige Anfragen teilen sich einen Lauf. */
  function synthesizeOnce(file: string, markdown: string): Promise<void> {
    const running = synthesizing.get(file);
    if (running) return running;
    const job = (async () => {
      const text = speechToPlainText(markdown);
      if (!text) throw new AppError(400, "bad_request", "In dieser Nachricht gibt es nichts vorzulesen.");
      let audio: Uint8Array;
      try {
        ({ audio } = await speech.synthesize(text));
      } catch (err) {
        if (err instanceof SpeechNotConfiguredError) throw speechMissing("Die Sprachausgabe");
        console.error("[app] Sprachausgabe fehlgeschlagen:", err);
        throw new AppError(502, "speech_failed", "Das Vorlesen hat gerade nicht funktioniert. Bitte versuch es gleich noch einmal.");
      }
      await mkdir(appTtsDir(env.UPLOAD_DIR), { recursive: true });
      const tmp = `${file}.${randomUUID()}.tmp`;
      await writeFile(tmp, audio);
      await rename(tmp, file);
      if (Date.now() - lastSweep > 24 * 3600_000) {
        // Gelegentlich aufräumen: Was lange niemand mehr gehört hat, wird bei Bedarf neu erzeugt
        lastSweep = Date.now();
        void removeSpeechCache(env.UPLOAD_DIR, null, TTS_CACHE_DAYS * 24 * 3600_000).catch((err) => console.warn("[app] TTS-Cache nicht aufgeräumt:", err));
      }
    })().finally(() => synthesizing.delete(file));
    synthesizing.set(file, job);
    return job;
  }

  api.get("/messages/:id/speech", async (c) => {
    const id = messageId.safeParse(c.req.param("id"));
    const message = id.success ? await findAppMessage(sql, c.get("session").user.id, id.data) : undefined;
    if (!message || message.role !== "assistant") throw notFound("Diese Nachricht gibt es nicht.");
    if (!speech.features().textToSpeech) throw speechMissing("Die Sprachausgabe");
    const file = appTtsFile(env.UPLOAD_DIR, String(message.id), speech.cacheKey().replace(/[^\w-]/g, ""));
    if (!(await stat(file).catch(() => null))) await synthesizeOnce(file, message.content);
    return serveFile(c, file, "audio/mpeg", { "cache-control": "private, max-age=86400" });
  });

  api.all("*", () => {
    throw notFound("Nicht gefunden");
  });

  // Die Web-Variante der App (Tests) läuft unter einer anderen Herkunft. Unkritisch: Es gibt hier keine Cookie-Anmeldung.
  app.use(
    "/api/app/*",
    cors({
      origin: "*",
      allowHeaders: ["authorization", "content-type", "range"],
      allowMethods: ["GET", "POST", "DELETE", "OPTIONS"],
      exposeHeaders: ["content-range", "accept-ranges"],
      maxAge: 86400,
    }),
  );
  app.route("/api/app/v1", api);
}
