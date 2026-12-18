import { randomInt } from "node:crypto";
import { existsSync } from "node:fs";
import type { Server } from "node:http";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import {
  APP_VERSION,
  createBoss,
  createComputerDeps,
  createComputerIdleSweeper,
  createDeliveryTracker,
  createLlm,
  createSmtpMailer,
  createSql,
  createUpdateChecker,
  createUpdaterClient,
  loadEnv,
  migrate,
  QUEUES,
  sendAgentRequestJob,
  sendJob,
  SettingsStore,
} from "@zorma/core";
import { createApp } from "./app.ts";
import { setupRequired } from "./auth.ts";
import { importLegacyEnv } from "./legacy-env.ts";
import { attachVncProxy } from "./vnc-proxy.ts";

const env = loadEnv();
const sql = createSql(env);
await migrate(sql);
const settings = await SettingsStore.create(sql, env.SECRET_KEY, { watch: true });
await importLegacyEnv(sql, settings);
const boss = await createBoss(env, { worker: false });

// Einmal-Code für die Ersteinrichtung des ersten Admin-Kontos
let setupCode: string | null = null;
if (await setupRequired(sql)) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  setupCode = Array.from({ length: 8 }, () => alphabet[randomInt(alphabet.length)]).join("");
  console.log(`\n  Einrichtungs-Code: ${setupCode}\n  → Dashboard öffnen und das erste Admin-Konto anlegen.\n`);
}

// Zustellstatus der Mails: liest regelmäßig das Log des Mail-Dienstes (erkennt abgewiesene und verzögerte Mails)
const mailDelivery = createDeliveryTracker({
  sql,
  url: env.MAIL_LOG_URL,
  token: env.INTERNAL_API_TOKEN,
  onError: (err) => console.warn("[mail] Zustellstatus nicht abrufbar:", err instanceof Error ? err.message : err),
});
mailDelivery.start();

// Computer-Use: Manager der Desktop-Container (bzw. Fake-Computer in der Entwicklung)
const computers = createComputerDeps(env);

const dashboardDir = env.DASHBOARD_DIR ?? fileURLToPath(new URL("../../dashboard/dist/", import.meta.url));
const app = createApp({
  sql,
  env: { ...env, ...(existsSync(dashboardDir) ? { DASHBOARD_DIR: dashboardDir } : {}) },
  settings,
  llm: createLlm(settings),
  mailer: createSmtpMailer(env.SMTP_URL),
  mailDelivery,
  updates: {
    checker: createUpdateChecker({ current: APP_VERSION, releaseUrl: env.ZORMA_RELEASE_URL }),
    updater: createUpdaterClient({ url: env.UPDATER_URL, token: env.INTERNAL_API_TOKEN }),
  },
  computers,
  enqueue: (queue, data) => sendJob(boss, queue, data),
  // Agent-Anfragen bearbeitet der Worker; ohne diese Queue würde er sie erst beim nächsten Minuten-Tick abholen
  agentRequestQueue: (job) => sendAgentRequestJob(boss, job),
  setupCode: { get: () => setupCode, clear: () => void (setupCode = null) },
});

const server = serve({ fetch: app.fetch, port: env.PORT, hostname: "0.0.0.0" }, (info) =>
  console.log(`AgentHelper-Server lauscht auf Port ${info.port}${existsSync(dashboardDir) ? " (mit Dashboard)" : ""}`),
);

// Live-Ansicht der Computer (WebSocket) und Leerlauf-Stopp; Computer mit offener Live-Ansicht laufen weiter
const vnc = attachVncProxy(server as Server, { sql, settings, computers });
const computerSweeper = createComputerIdleSweeper({
  sql,
  manager: computers.manager,
  isViewed: (id) => vnc.viewers(id) > 0,
  onError: (err) => console.warn("[computer] Leerlauf-Prüfung fehlgeschlagen:", err instanceof Error ? err.message : err),
});
computerSweeper.start();

const shutdown = async () => {
  computerSweeper.stop();
  vnc.close();
  server.close();
  mailDelivery.stop();
  await boss.stop({ graceful: true });
  await sql.end({ timeout: 5 });
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
