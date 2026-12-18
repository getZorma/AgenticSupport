import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import {
  applySearchIndex,
  assistSettingsSchema,
  chatSettingsSchema,
  describeLlmError,
  describeWebSearchError,
  extractContent,
  getAgentBySlug,
  hostIpSchema,
  ignoreTlsErrorsSchema,
  keepSecret,
  SECRET_MASK,
  knowledgeSettingsSchema,
  listModels,
  llmConfigured,
  llmSettingsSchema,
  mailSettingsSchema,
  m365Configured,
  probeChat,
  probeEmbedding,
  QUEUES,
  safeFetch,
  WebFetchError,
  webSearch,
  webSearchConfigured,
  builtinSearxngUrl,
  webSettingsSchema,
  webFetchPolicy,
  type WebSettings,
  speechSettingsSchema,
  testSpeech,
  listSpeechModels,
  describeSpeechError,
  type Sql,
} from "@zorma/core";
import { body, type AppDeps, type Enqueue } from "../app.ts";
import type { AuthVars } from "../auth.ts";
import { createZip } from "../zip.ts";

const CHANNELS = ["telegram", "discord", "teams"] as const;
type ChannelName = (typeof CHANNELS)[number];

/** Alle Dokumente neu einreihen: Uploads direkt, Wiki.js über einen Sync der Quelle. */
export async function enqueueReindexAll(sql: Sql, enqueue: Enqueue): Promise<void> {
  const docs = await sql<{ id: string }[]>`
    select d.id from documents d join sources s on s.id = d.source_id where s.type = 'upload' and d.status = 'pending'`;
  for (const d of docs) await enqueue(QUEUES.ingestDocument, { documentId: d.id });
  const sources = await sql<{ id: string }[]>`select id from sources where type <> 'upload'`;
  for (const s of sources) await enqueue(QUEUES.syncSource, { sourceId: s.id });
}

export function registerSettingsRoutes(api: Hono<AuthVars>, deps: AppDeps): void {
  const { sql, settings: store } = deps;

  const view = () => {
    const s = store.get();
    return { llm: store.masked("llm"), knowledge: s.knowledge, chat: s.chat, mail: s.mail, assist: s.assist, speech: store.masked("speech"), web: store.masked("web"), webSearchConfigured: webSearchConfigured(s.web), searxngBuiltin: builtinSearxngUrl() !== "", index: s.index };
  };

  api.get("/settings", (c) => c.json(view()));

  // ---- KI-Endpunkt ----------------------------------------------------------------
  const connSchema = z.object({
    baseUrl: z.url("Bitte eine vollständige URL angeben, z. B. http://vllm:8000/v1"),
    apiKey: z.string().default(""),
    hostIp: hostIpSchema,
    ignoreTlsErrors: ignoreTlsErrorsSchema,
    chatModel: z.string().trim().optional(),
    embeddingModel: z.string().trim().optional(),
  });
  const resolveKey = (apiKey: string) => keepSecret(apiKey, store.get().llm.apiKey);

  api.post("/settings/llm/test", async (c) => {
    const b = await body(c, connSchema);
    const conn = { baseUrl: b.baseUrl, apiKey: resolveKey(b.apiKey), hostIp: b.hostIp, ignoreTlsErrors: b.ignoreTlsErrors };
    const result: Record<string, unknown> = { models: [] as string[] };
    try {
      result.models = await listModels(conn);
    } catch (err) {
      result.modelsError = describeLlmError(err);
    }
    if (b.chatModel) {
      const started = Date.now();
      try {
        await probeChat(conn, b.chatModel);
        result.chat = { ok: true, ms: Date.now() - started };
      } catch (err) {
        result.chat = { ok: false, ms: Date.now() - started, error: describeLlmError(err) };
      }
    }
    if (b.embeddingModel) {
      try {
        result.embedding = { ok: true, dimensions: await probeEmbedding(conn, b.embeddingModel) };
      } catch (err) {
        result.embedding = { ok: false, error: describeLlmError(err) };
      }
    }
    return c.json(result);
  });

  api.put("/settings/llm", async (c) => {
    const b = await body(c, llmSettingsSchema.extend({
      baseUrl: connSchema.shape.baseUrl,
      chatModel: z.string().trim().min(1, "Bitte ein Chat-Modell wählen"),
      embeddingModel: z.string().trim().min(1, "Bitte ein Embedding-Modell wählen"),
    }));
    const conn = { baseUrl: b.baseUrl, apiKey: resolveKey(b.apiKey), hostIp: b.hostIp, ignoreTlsErrors: b.ignoreTlsErrors };
    let dimensions: number;
    try {
      dimensions = await probeEmbedding(conn, b.embeddingModel);
    } catch (err) {
      throw new HTTPException(400, { message: `Embedding-Modell nicht nutzbar: ${describeLlmError(err)}` });
    }
    await store.save("llm", b);
    const { reindex } = await applySearchIndex(sql, {
      model: b.embeddingModel,
      dimensions,
      textSearch: store.get().knowledge.textSearchConfig,
    });
    await store.reload();
    if (reindex) await enqueueReindexAll(sql, deps.enqueue);
    return c.json({ settings: view(), reindex });
  });

  api.put("/settings/knowledge", async (c) => {
    const b = await body(c, knowledgeSettingsSchema);
    if (b.chunkOverlap >= b.chunkSize) throw new HTTPException(400, { message: "Die Überlappung muss kleiner als die Abschnittsgröße sein" });
    const prev = store.get().knowledge;
    await store.save("knowledge", b);
    let reindex = false;
    const index = store.get().index;
    if (index && index.textSearch !== b.textSearchConfig) {
      await applySearchIndex(sql, { ...index, textSearch: b.textSearchConfig });
      await store.reload();
    }
    if (prev.chunkSize !== b.chunkSize || prev.chunkOverlap !== b.chunkOverlap) {
      // Neue Abschnittsgröße wirkt erst nach Neuindexierung
      await sql`update documents set status = 'pending', content_hash = null`;
      if (index) await enqueueReindexAll(sql, deps.enqueue);
      reindex = true;
    }
    return c.json({ settings: view(), reindex });
  });

  api.put("/settings/chat", async (c) => {
    const b = await body(c, chatSettingsSchema);
    const agent = await getAgentBySlug(sql, b.defaultAgent);
    if (!agent || agent.visibility !== "global") throw new HTTPException(400, { message: "Der Standard-Agent muss ein globaler Agent sein" });
    await store.save("chat", b);
    return c.json({ settings: view() });
  });

  api.put("/settings/mail", async (c) => {
    const b = await body(c, mailSettingsSchema);
    await store.save("mail", b);
    return c.json({ settings: view() });
  });

  api.put("/settings/assist", async (c) => {
    const b = await body(c, assistSettingsSchema);
    await store.save("assist", b);
    return c.json({ settings: view() });
  });

  // ---- Sprache & App -------------------------------------------------------------------
  const speechSchema = speechSettingsSchema.extend({
    baseUrl: z.union([z.literal(""), z.url("Bitte eine vollständige URL angeben, z. B. http://speaches:8000/v1")]).default(""),
  });

  api.put("/settings/speech", async (c) => {
    const b = await body(c, speechSchema);
    await store.save("speech", b);
    return c.json({ settings: view() });
  });

  /** Testet die Formularwerte, ohne zu speichern; maskierter API-Key = bisheriger Wert. */
  api.post("/settings/speech/test", async (c) => {
    const b = await body(c, speechSchema);
    const s = store.get();
    return c.json(await testSpeech({ llm: s.llm, speech: { ...b, apiKey: keepSecret(b.apiKey, s.speech.apiKey) } }));
  });

  /** Sprachmodelle (und Stimmen) des Endpunkts aus dem Formular, ohne zu speichern. */
  api.post("/settings/speech/models", async (c) => {
    const b = await body(c, speechSchema);
    const s = store.get();
    try {
      return c.json(await listSpeechModels({ llm: s.llm, speech: { ...b, apiKey: keepSecret(b.apiKey, s.speech.apiKey) } }));
    } catch (err) {
      return c.json({ stt: [], tts: [], voices: {}, error: describeSpeechError(err) });
    }
  });

  // ---- Internet ----------------------------------------------------------------------------
  const webSchema = webSettingsSchema.superRefine((v, ctx) => {
    if (v.baseUrl && !/^https?:\/\/[^\s/]+/i.test(v.baseUrl)) {
      ctx.addIssue({ code: "custom", path: ["baseUrl"], message: "Bitte eine vollständige Adresse angeben, z. B. http://searxng:8080" });
    }
    if (v.provider === "searxng" && !v.baseUrl) ctx.addIssue({ code: "custom", path: ["baseUrl"], message: "Für SearXNG fehlt die Adresse der Instanz" });
    if (v.provider === "searxng-builtin" && !builtinSearxngUrl()) {
      ctx.addIssue({ code: "custom", path: ["provider"], message: "Das inkludierte SearXNG ist auf diesem Server nicht installiert (./setup.sh --searxng)" });
    }
  });
  /** Gespeicherte Einstellungen mit den (ungespeicherten) Formularwerten darüber; maskierter Schlüssel = gespeicherter Schlüssel. */
  const effectiveWeb = (input: Record<string, unknown> | undefined): WebSettings => {
    const stored = store.get().web;
    const merged = { ...stored, ...(input ?? {}) } as Record<string, unknown>;
    // Den gespeicherten Schlüssel nur für dasselbe Ziel verwenden – sonst ließe er sich an eine beliebige Adresse schicken
    const sameTarget = merged.provider === stored.provider && (merged.baseUrl ?? "") === stored.baseUrl && (merged.hostIp ?? "") === stored.hostIp && !!merged.ignoreTlsErrors === stored.ignoreTlsErrors;
    merged.apiKey = keepSecret(typeof merged.apiKey === "string" ? merged.apiKey : undefined, sameTarget ? stored.apiKey : "");
    // Ebenso das Proxy-Passwort nur für denselben Proxy und dieselbe Anmeldung
    const sameProxy = (merged.proxyUrl ?? "") === stored.proxyUrl && (merged.proxyUsername ?? "") === stored.proxyUsername;
    merged.proxyPassword = keepSecret(typeof merged.proxyPassword === "string" ? merged.proxyPassword : undefined, sameProxy ? stored.proxyPassword : "");
    const parsed = webSchema.safeParse(merged);
    if (!parsed.success) throw new HTTPException(400, { message: parsed.error.issues[0]?.message ?? "Ungültige Einstellungen" });
    return parsed.data;
  };

  api.put("/settings/web", async (c) => {
    const b = await body(c, webSchema);
    // Maskiertes Proxy-Passwort nur für denselben Proxy übernehmen – nicht an eine neue Adresse weitergeben
    const stored = store.get().web;
    if (b.proxyPassword === SECRET_MASK && (b.proxyUrl !== stored.proxyUrl || b.proxyUsername !== stored.proxyUsername)) b.proxyPassword = "";
    await store.save("web", b);
    return c.json({ settings: view() });
  });

  /** Testsuche mit den Formularwerten (ohne zu speichern). */
  api.post("/settings/web/test", async (c) => {
    const b = await body(c, z.object({ settings: z.record(z.string(), z.unknown()).optional(), query: z.string().trim().min(1).max(300).default("Zorma") }));
    const web = effectiveWeb(b.settings);
    if (!webSearchConfigured(web)) {
      return c.json({ ok: false, error: web.provider === "" ? "Es ist kein Suchanbieter gewählt" : web.provider === "searxng" ? "Die Adresse der SearXNG-Instanz fehlt" : web.provider === "searxng-builtin" ? "Das inkludierte SearXNG ist auf diesem Server nicht installiert (./setup.sh --searxng)" : "Der API-Schlüssel fehlt" });
    }
    try {
      return c.json({ ok: true, results: await webSearch(web, b.query, { signal: AbortSignal.timeout(20_000) }) });
    } catch (err) {
      return c.json({ ok: false, error: describeWebSearchError(err) });
    }
  });

  /** Testabruf einer Seite mit den gespeicherten Einstellungen (Sicherheitsregeln wie bei web_fetch). */
  api.post("/settings/web/fetch-test", async (c) => {
    const b = await body(c, z.object({ url: z.string().trim().min(1, "Bitte eine Adresse angeben").max(2000) }));
    const web = store.get().web;
    if (!web.fetchEnabled) return c.json({ ok: false, error: "Der Abruf von Webseiten ist abgeschaltet" });
    try {
      const res = await safeFetch(b.url, {
        timeoutMs: web.fetchTimeoutSeconds * 1000,
        maxBytes: web.fetchMaxKb * 1024,
        userAgent: web.userAgent,
        ...webFetchPolicy(web),
      });
      if (res.status >= 400) return c.json({ ok: false, status: res.status, finalUrl: res.url, error: `Die Seite antwortet mit HTTP ${res.status}` });
      const page = await extractContent(res, { maxChars: web.fetchMaxChars });
      return c.json({ ok: true, status: res.status, title: page.title, finalUrl: res.url, chars: page.text.length, excerpt: Array.from(page.text).slice(0, 500).join("") });
    } catch (err) {
      if (err instanceof WebFetchError) return c.json({ ok: false, error: err.message });
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  api.get("/models", async (c) => {
    try {
      return c.json({ models: await deps.llm.listModels() });
    } catch (err) {
      return c.json({ models: [], error: describeLlmError(err) });
    }
  });

  // ---- Kanäle ------------------------------------------------------------------------
  const channelStatus = async () => {
    const rows = await sql<{ channel: ChannelName; state: string; detail: string; account: string | null; updatedAt: Date }[]>`
      select channel, state, detail, account, updated_at from channel_status`;
    const s = store.get().channels;
    return CHANNELS.map((channel) => {
      const row = rows.find((r) => r.channel === channel);
      const enabled = s[channel].enabled;
      return {
        channel,
        enabled,
        state: row?.state ?? "off",
        detail: row?.detail ?? (enabled ? "Wird gestartet …" : ""),
        account: row?.account ?? null,
        updatedAt: row?.updatedAt ?? null,
      };
    });
  };

  const channelsView = async () => {
    const status = await channelStatus();
    const of = (ch: ChannelName) => status.find((s) => s.channel === ch)!;
    return {
      telegram: { ...store.masked("telegram"), status: of("telegram") },
      discord: { ...store.masked("discord"), status: of("discord") },
      teams: {
        ...store.masked("teams"),
        status: of("teams"),
        // Zugangsdaten kommen aus Einstellungen › Microsoft 365
        m365: { configured: m365Configured(store.get().m365), clientId: store.get().m365.clientId },
      },
    };
  };

  api.get("/channels", async (c) => c.json(await channelsView()));

  api.put("/channels/:channel", async (c) => {
    const channel = c.req.param("channel");
    if (!CHANNELS.includes(channel as ChannelName)) throw new HTTPException(404, { message: "Unbekannter Kanal" });
    const input = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    if (channel === "teams" && typeof input.publicUrl === "string" && input.publicUrl) {
      if (!/^https:\/\//.test(input.publicUrl)) throw new HTTPException(400, { message: "Die öffentliche Adresse muss mit https:// beginnen" });
      input.publicUrl = input.publicUrl.replace(/\/+$/, "").replace(/\/api\/messages$/, "");
    }
    if (channel === "teams" && input.enabled === true && !m365Configured(store.get().m365)) {
      throw new HTTPException(400, { message: "Zuerst unter Einstellungen › Microsoft 365 die App-Registrierung eintragen" });
    }
    await store.save(channel as ChannelName, input);
    const s = store.get().channels;
    // Status sofort auf „startet“ setzen; das Gateway meldet sich in wenigen Sekunden
    const enabled = s[channel as ChannelName].enabled;
    await sql`
      insert into channel_status (channel, state, detail) values (${channel}, ${enabled ? "starting" : "off"}, ${enabled ? "Verbindung wird aufgebaut …" : ""})
      on conflict (channel) do update set state = excluded.state, detail = excluded.detail, updated_at = now()`;
    return c.json(await channelsView());
  });

  api.get("/channels/teams/app-package", async (c) => {
    const teams = { ...store.get().channels.teams, clientId: store.get().m365.clientId };
    if (!teams.clientId) throw new HTTPException(400, { message: "Zuerst unter Einstellungen › Microsoft 365 die Client-ID (App-ID) eintragen" });
    const dir = fileURLToPath(new URL("../../../../deploy/teams-app/", import.meta.url));
    const domain = teams.publicUrl ? new URL(teams.publicUrl).host : "example.com";
    const manifest = (await readFile(`${dir}manifest.json`, "utf8"))
      .replaceAll("{{CLIENT_ID}}", teams.clientId)
      .replaceAll("{{FIRMENNAME}}", "Zorma")
      .replaceAll("{{DOMAIN}}", domain)
      .replace('"validDomains": []', `"validDomains": ${JSON.stringify(teams.publicUrl ? [domain] : [])}`);
    const zip = createZip([
      { name: "manifest.json", data: Buffer.from(manifest) },
      { name: "color.png", data: await readFile(`${dir}color.png`) },
      { name: "outline.png", data: await readFile(`${dir}outline.png`) },
    ]);
    return c.body(new Uint8Array(zip), 200, {
      "content-type": "application/zip",
      "content-disposition": 'attachment; filename="agenthelper-teams-app.zip"',
    });
  });

  // ---- Übersicht -----------------------------------------------------------------------
  api.get("/overview", async (c) => {
    const s = store.get();
    const [counts] = await sql<Record<string, number>[]>`
      select
        (select count(*)::int from users) as users,
        (select count(distinct user_id)::int from channel_identities) as linked_users,
        (select count(*)::int from agents) as agents,
        (select count(*)::int from knowledge_spaces) as spaces,
        (select count(*)::int from documents) as documents,
        (select count(*)::int from documents where status = 'pending') as documents_pending,
        (select count(*)::int from documents where status = 'failed') as documents_failed,
        (select count(*)::int from runs where created_at > now() - interval '24 hours') as runs24h,
        (select count(*)::int from runs where created_at > now() - interval '24 hours' and error is not null) as errors24h`;
    const channels = await channelStatus();
    return c.json({
      checklist: {
        llm: llmConfigured(s),
        knowledge: (counts!.documents ?? 0) > 0,
        channels: channels.some((ch) => ch.state === "running"),
        users: (counts!.linkedUsers ?? 0) > 0,
      },
      llm: { configured: llmConfigured(s), chatModel: s.llm.chatModel, embeddingModel: s.llm.embeddingModel, dimensions: s.index?.dimensions ?? null },
      web: { searchConfigured: webSearchConfigured(s.web), provider: s.web.provider, fetchEnabled: s.web.fetchEnabled },
      channels,
      counts,
      recentRuns: await sql`
        select r.id, r.created_at, a.slug as agent_slug, u.display_name as user_name, r.model, r.prompt_tokens, r.completion_tokens,
               r.duration_ms, r.tool_calls, r.tools, r.sources, r.error
        from runs r left join agents a on a.id = r.agent_id left join users u on u.id = r.user_id
        order by r.created_at desc limit 10`,
    });
  });
}
