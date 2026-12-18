import { PgBoss } from "pg-boss";
import type { AgentRequestJob } from "./agent-requests.ts";
import type { Env } from "./config.ts";

export const QUEUES = {
  ingestDocument: "document.ingest",
  syncSource: "source.sync",
  syncAllSources: "source.sync-all",
  /** Jede Minute: fällige Erinnerungen einsammeln (Worker). */
  reminderTick: "reminder.tick",
  /** Eine Erinnerung ausführen – Agent formuliert die Nachricht (Worker). */
  reminderFire: "reminder.fire",
  /** Jede Minute: Hinweise zu neuen Kanal-Verknüpfungen, abgelaufene Anmeldungen aufräumen (Worker). */
  housekeeping: "housekeeping.tick",
  /** Jede Minute: Agent-Anfragen ablaufen lassen und Liegengebliebenes erneut einreihen (Worker). */
  agentRequestTick: "agent.request-tick",
  /** Eine Agent-Anfrage bearbeiten bzw. vorlegen oder ihr Ergebnis zurückmelden (Worker). */
  agentRequest: "agent.request",
  /** Eine vom Bot ausgehende Nachricht zustellen (Gateway). */
  deliver: "channel.deliver",
} as const;

export type IngestDocumentJob = { documentId: string };
export type SyncSourceJob = { sourceId: string };

export async function createBoss(config: Pick<Env, "DATABASE_URL">, opts: { worker: boolean }): Promise<PgBoss> {
  const boss = new PgBoss({
    connectionString: config.DATABASE_URL,
    schema: "pgboss",
    // Nur der Worker übernimmt Wartung und Cron; der Server stellt lediglich Jobs ein.
    supervise: opts.worker,
    schedule: opts.worker,
  });
  boss.on("error", (err) => console.error("[pg-boss]", err));
  await boss.start();
  // "stately": je Schlüssel (Dokument bzw. Quelle) höchstens ein wartender und ein aktiver Job –
  // verhindert doppelte, parallele Indexierungen derselben Quelle.
  await boss.createQueue(QUEUES.ingestDocument, { policy: "stately" });
  await boss.createQueue(QUEUES.syncSource, { policy: "stately" });
  await boss.createQueue(QUEUES.syncAllSources, { policy: "stately" });
  await boss.createQueue(QUEUES.reminderTick, { policy: "stately" });
  await boss.createQueue(QUEUES.housekeeping, { policy: "stately" });
  await boss.createQueue(QUEUES.reminderFire, { retryLimit: 2, retryDelay: 30 });
  await boss.createQueue(QUEUES.agentRequestTick, { policy: "stately" });
  // "stately" mit Schlüssel (sendAgentRequestJob): Der Minuten-Tick reiht Liegengebliebenes immer wieder ein – je Anfrage
  // und Schritt wartet höchstens ein Auftrag. Die Policy einer Queue lässt sich nicht ändern; eine ältere Queue ohne sie
  // wird neu angelegt. Dabei geht nichts verloren: Was aussteht, steht in agent_requests und kommt mit dem nächsten Tick.
  const agentRequests = await boss.getQueue(QUEUES.agentRequest);
  if (agentRequests && agentRequests.policy !== "stately") await boss.deleteQueue(QUEUES.agentRequest);
  await boss.createQueue(QUEUES.agentRequest, { policy: "stately", retryLimit: 2, retryDelay: 30 });
  // Kanal kurz weg (Neustart, Token gewechselt)? Mit wachsendem Abstand rund eine Stunde lang erneut versuchen.
  await boss.createQueue(QUEUES.deliver, { retryLimit: 8, retryDelay: 15, retryBackoff: true });
  return boss;
}

/** Reiht die Verarbeitung einer Agent-Anfrage ein. Je Anfrage und Schritt wartet höchstens ein Auftrag (`null`: schon eingereiht). */
export function sendAgentRequestJob(boss: PgBoss, job: AgentRequestJob): Promise<string | null> {
  return boss.send(QUEUES.agentRequest, job, { singletonKey: `${job.requestId}:${job.step}` });
}

/** Stellt einen Job ein; der Schlüssel (Dokument-/Quellen-ID) sorgt für Deduplizierung. */
export function sendJob(boss: PgBoss, queue: string, data: Partial<IngestDocumentJob & SyncSourceJob>): Promise<string | null> {
  const key = data.documentId ?? data.sourceId;
  return boss.send(queue, data, key ? { singletonKey: key } : {});
}
