import { readFile } from "node:fs/promises";
import {
  APP_CHANNEL,
  claimDueReminders,
  cleanupIntegrationFlows,
  createBoss,
  createComputerDeps,
  createLlm,
  createSmtpMailer,
  createSql,
  extractText,
  fireReminder,
  indexDocumentText,
  LlmNotConfiguredError,
  llmConfigured,
  loadEnv,
  markDocumentFailed,
  migrate,
  processAgentRequestJob,
  processIdentityLinkEvents,
  QUEUES,
  sendAgentRequestJob,
  sendJob,
  SettingsStore,
  sweepAgentRequests,
  syncWikiJsSource,
  type AgentRequestJob,
  type DeliverJob,
  type FireReminderJob,
  type IngestDocumentJob,
  type SyncSourceJob,
} from "@zorma/core";

const env = loadEnv();
const sql = createSql(env);
await migrate(sql);
const settings = await SettingsStore.create(sql, env.SECRET_KEY, { watch: true });
// Läufe aus Erinnerungen dürfen den Computer des Agenten ebenfalls nutzen; den Leerlauf-Stopp macht nur der Server
const boss = await createBoss(env, { worker: true });
const deps = {
  sql,
  settings,
  llm: createLlm(settings),
  mailer: createSmtpMailer(env.SMTP_URL),
  computers: createComputerDeps(env),
  agentRequestQueue: (job: AgentRequestJob) => sendAgentRequestJob(boss, job),
};

/** Upload-Dokument: Datei lesen → Text extrahieren → indexieren. */
await boss.work<IngestDocumentJob>(QUEUES.ingestDocument, { batchSize: 1 }, async ([job]) => {
  const { documentId } = job!.data;
  const [doc] = await sql<{ filePath: string | null; externalId: string; sourceType: string }[]>`
    select d.file_path, d.external_id, s.type as source_type from documents d join sources s on s.id = d.source_id where d.id = ${documentId}`;
  if (!doc) return; // inzwischen gelöscht
  if (doc.sourceType === "wikijs") {
    // Wiki-Seiten werden über den Sync neu geholt
    const [src] = await sql<{ sourceId: string }[]>`select source_id from documents where id = ${documentId}`;
    if (src) await sendJob(boss, QUEUES.syncSource, { sourceId: src.sourceId });
    return;
  }
  try {
    if (!doc.filePath) throw new Error("Keine Datei hinterlegt");
    const text = await extractText(await readFile(doc.filePath), doc.externalId);
    if (!text.trim()) throw new Error("Kein Text gefunden (gescannte PDF? OCR ist noch nicht integriert)");
    const result = await indexDocumentText(deps, documentId, text);
    console.log(`Dokument ${documentId} indexiert: ${result.chunks} Chunks${result.skipped ? " (unverändert)" : ""}`);
  } catch (err) {
    if (err instanceof LlmNotConfiguredError) {
      // Bleibt "pending" und wird indexiert, sobald im Dashboard ein Embedding-Modell eingerichtet ist
      console.warn(`Dokument ${documentId} wartet: ${err.message}`);
      return;
    }
    console.error(`Indexierung von ${documentId} fehlgeschlagen:`, err);
    await markDocumentFailed(sql, documentId, err);
  }
});

/** Eine Quelle synchronisieren (aktuell Wiki.js). Die Queue-Policy verhindert parallele Syncs derselben Quelle. */
await boss.work<SyncSourceJob>(QUEUES.syncSource, { batchSize: 1 }, async ([job]) => {
  const { sourceId } = job!.data;
  if (!llmConfigured(settings.get())) {
    console.warn(`Quelle ${sourceId} wartet, bis im Dashboard ein KI-Endpunkt eingerichtet ist`);
    return;
  }
  const result = await syncWikiJsSource(deps, sourceId);
  console.log(`Quelle ${sourceId} synchronisiert:`, result);
});

/** Cron: alle Wiki.js-Quellen regelmäßig synchronisieren. */
await boss.work(QUEUES.syncAllSources, async () => {
  const sources = await sql<{ id: string }[]>`select id from sources where type = 'wikijs'`;
  for (const s of sources) await sendJob(boss, QUEUES.syncSource, { sourceId: s.id });
});
// Sync-Intervall kommt aus dem Dashboard und wird bei Änderungen neu geplant
let cron = settings.get().knowledge.syncCron;
await boss.schedule(QUEUES.syncAllSources, cron);
settings.onChange((s) => {
  if (s.knowledge.syncCron === cron) return;
  cron = s.knowledge.syncCron;
  boss.schedule(QUEUES.syncAllSources, cron).then(
    () => console.log(`Wiki.js-Sync neu geplant: ${cron}`),
    (err) => console.error("Ungültiges Sync-Intervall:", err),
  );
});

/** Jede Minute: fällige Erinnerungen einsammeln und weiterplanen. */
await boss.work(QUEUES.reminderTick, async () => {
  for (const due of await claimDueReminders(sql)) {
    if (due.late) {
      console.warn(`Erinnerung ${due.id} übersprungen – Termin ${due.scheduledFor.toISOString()} liegt zu lange zurück`);
      continue;
    }
    await boss.send(QUEUES.reminderFire, { reminderId: due.id, scheduledFor: due.scheduledFor.toISOString() } satisfies FireReminderJob, {
      singletonKey: `${due.id}:${due.scheduledFor.toISOString()}`,
    });
  }
});
await boss.schedule(QUEUES.reminderTick, "* * * * *");

/**
 * Erinnerung ausführen: Agent formuliert die Nachricht, das Gateway stellt sie zu. Ausnahme Kanal `app`: Die Nachricht
 * steht schon im Verlauf, die App holt sie selbst ab (`GET /api/app/v1/messages?after=…`) – ein Zustellauftrag bliebe
 * ohne Gateway liegen.
 */
await boss.work<FireReminderJob>(QUEUES.reminderFire, { batchSize: 1, localConcurrency: 4 }, async ([job]) => {
  const delivery = await fireReminder(deps, job!.data);
  if (!delivery) return;
  if (delivery.channel !== APP_CHANNEL) await boss.send(QUEUES.deliver, delivery satisfies DeliverJob);
  console.log(`Erinnerung ${job!.data.reminderId} ausgelöst (${delivery.channel})`);
});

/**
 * Jede Minute: Hinweise an die bisherigen Chats einer Person, wenn ein weiteres Kanal-Konto mit ihr verknüpft wurde
 * (Zustellung wie bei Erinnerungen), und abgelaufene Microsoft-Anmeldungen samt unbestätigtem Refresh-Token löschen.
 */
await boss.work(QUEUES.housekeeping, async () => {
  const notices = await processIdentityLinkEvents(sql, {
    timeZone: settings.get().chat.timezone,
    m365: settings.get().personalM365.enabled,
    onUnreachable: (e) => console.warn(`Neue Kanal-Verknüpfung (${e.channel}) für Nutzer ${e.userId}: kein bisheriger Chat erreichbar, Hinweis nur im Dashboard`),
  });
  for (const notice of notices) if (notice.channel !== APP_CHANNEL) await boss.send(QUEUES.deliver, notice satisfies DeliverJob);
  const flows = await cleanupIntegrationFlows(sql);
  if (flows > 0) console.log(`${flows} abgelaufene Microsoft-Anmeldung(en) gelöscht`);
});
await boss.schedule(QUEUES.housekeeping, "* * * * *");

/**
 * Agent-Anfragen (docs/agent-kommunikation.md): Ein Fachagent bearbeitet die Anfrage, oder sie wird der Besitzerin bzw. dem
 * Besitzer eines persönlichen Agenten vorgelegt; Ergebnisse gehen in den Chat der anfragenden Person zurück. Zustellung
 * wie bei Erinnerungen über das Gateway (Kanal `app`: Die Nachricht steht schon im Verlauf).
 * Als zugestellt gilt eine Nachricht erst, wenn sie hier eingereiht ist: Schlägt das fehl oder stürzt der Worker davor ab,
 * reicht der Minuten-Tick sie nach.
 */
const deliverAgentNotice = async (delivery: DeliverJob) => {
  if (delivery.channel !== APP_CHANNEL) await boss.send(QUEUES.deliver, delivery);
};
await boss.work<AgentRequestJob>(QUEUES.agentRequest, { batchSize: 1, localConcurrency: 4 }, async ([job]) => {
  await processAgentRequestJob(deps, job!.data, deliverAgentNotice);
});
/** Jede Minute: abgelaufene Anfragen schließen und alles einreihen, was noch nicht bearbeitet, vorgelegt bzw. zurückgemeldet ist. */
await boss.work(QUEUES.agentRequestTick, async () => {
  for (const job of await sweepAgentRequests(sql)) await sendAgentRequestJob(boss, job);
});
await boss.schedule(QUEUES.agentRequestTick, "* * * * *");

// Liegengebliebene Upload-Dokumente (z. B. nach Modellwechsel) erneut einreihen
const pending = await sql<{ id: string }[]>`
  select d.id from documents d join sources s on s.id = d.source_id where d.status = 'pending' and s.type = 'upload'`;
for (const d of pending) await sendJob(boss, QUEUES.ingestDocument, { documentId: d.id });
await boss.send(QUEUES.syncAllSources, {});

console.log("AgentHelper-Worker gestartet");

const shutdown = async () => {
  await boss.stop({ graceful: true, timeout: 30_000 });
  await sql.end({ timeout: 5 });
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
