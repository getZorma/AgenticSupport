import { applySearchIndex, type Settings, type SettingsStore, type Sql } from "@zorma/core";

/**
 * Übernimmt einmalig Einstellungen aus einer alten .env (vor dem Dashboard), damit bestehende
 * Installationen nach dem Update ohne Neueinrichtung weiterlaufen. Danach gilt nur noch das Dashboard.
 */
export async function importLegacyEnv(sql: Sql, store: SettingsStore, env = process.env): Promise<void> {
  const [done] = await sql`select 1 from settings where key = 'llm'`;
  if (done || !env.LLM_BASE_URL) return;
  const n = (v: string | undefined, d: number) => (v ? Number(v) : d);
  await store.save("llm", {
    baseUrl: env.LLM_BASE_URL,
    apiKey: env.LLM_API_KEY ?? "",
    chatModel: env.LLM_DEFAULT_MODEL ?? "",
    embeddingModel: env.EMBEDDING_MODEL ?? "",
    embeddingBatchSize: n(env.EMBEDDING_BATCH_SIZE, 32),
    hostIp: "",
    ignoreTlsErrors: false,
  } satisfies Settings["llm"]);
  await store.save("knowledge", {
    textSearchConfig: env.TEXT_SEARCH_CONFIG || "german",
    chunkSize: n(env.CHUNK_SIZE, 1200),
    chunkOverlap: n(env.CHUNK_OVERLAP, 200),
    maxUploadMb: n(env.MAX_UPLOAD_MB, 50),
    syncCron: env.WIKIJS_SYNC_CRON || "*/30 * * * *",
  });
  await store.save("chat", {
    defaultAgent: env.DEFAULT_AGENT || "assistent",
    historyMessages: n(env.HISTORY_MESSAGES, 10),
    humanTyping: env.HUMAN_TYPING !== "false",
  });
  if (env.TELEGRAM_BOT_TOKEN) await store.save("telegram", { enabled: true, botToken: env.TELEGRAM_BOT_TOKEN });
  if (env.DISCORD_BOT_TOKEN) await store.save("discord", { enabled: true, botToken: env.DISCORD_BOT_TOKEN });
  if (env.CLIENT_ID) {
    await store.save("teams", {
      enabled: true,
      clientId: env.CLIENT_ID,
      clientSecret: env.CLIENT_SECRET ?? "",
      tenantId: env.TENANT_ID ?? "",
      socketMode: env.TEAMS_SOCKET_MODE === "true",
    });
  }
  // Alter Index-Zustand bleibt gültig; fehlt er, wird er aus der .env übernommen
  if (!store.get().index && env.EMBEDDING_MODEL && env.EMBEDDING_DIMENSIONS) {
    await applySearchIndex(sql, { model: env.EMBEDDING_MODEL, dimensions: Number(env.EMBEDDING_DIMENSIONS), textSearch: env.TEXT_SEARCH_CONFIG || "german" });
    await store.reload();
  }
  console.log("Einstellungen aus der bisherigen .env übernommen – ab jetzt bitte im Dashboard pflegen.");
}
