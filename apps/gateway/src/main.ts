/**
 * Gateway: betreibt alle Kanal-Adapter (Telegram, Discord, Teams) in einem Prozess.
 * Welche Kanäle laufen und mit welchen Zugangsdaten, kommt aus dem Dashboard. Änderungen werden
 * per Postgres NOTIFY empfangen; betroffene Kanäle werden ohne Neustart neu verbunden.
 * Der Zustand jedes Kanals wird in `channel_status` gemeldet und im Dashboard angezeigt.
 * Nachrichten, die der Bot von sich aus schickt (Erinnerungen), kommen über die Queue `channel.deliver`.
 */
import { startDiscord } from "@zorma/adapter-discord";
import { startTeams } from "@zorma/adapter-teams";
import { startTelegram } from "@zorma/adapter-telegram";
import { ZormaClient, type AdapterContext, type RunningAdapter } from "@zorma/channel-sdk";
import { createBoss, createSql, loadEnv, QUEUES, SettingsStore, type DeliverJob, type Settings } from "@zorma/core";

const env = loadEnv();
const sql = createSql(env, { max: 3 });
const settings = await SettingsStore.create(sql, env.SECRET_KEY, { watch: true });
const zorma = new ZormaClient({ baseUrl: env.ZORMA_SERVER_URL, token: env.INTERNAL_API_TOKEN });
const TEAMS_PORT = Number(process.env.TEAMS_PORT ?? 3978);

type ChannelName = keyof Settings["channels"];
const CHANNELS: ChannelName[] = ["telegram", "discord", "teams"];

const starters: Record<ChannelName, (s: Settings, ctx: AdapterContext) => Promise<RunningAdapter>> = {
  telegram: (s, ctx) => startTelegram(s.channels.telegram, ctx),
  discord: (s, ctx) => startDiscord(s.channels.discord, ctx),
  teams: (s, ctx) => startTeams(teamsConfig(s), ctx),
};

/** Teams nutzt die zentrale Microsoft-365-App aus den Einstellungen. */
const teamsConfig = (s: Settings) => ({
  ...s.channels.teams,
  tenantId: s.m365.tenantId,
  clientId: s.m365.clientId,
  clientSecret: s.m365.clientSecret,
  port: TEAMS_PORT,
});

/** Alles, was einen Neustart des Kanals auslöst. */
const channelConfig = (channel: ChannelName, s: Settings) => (channel === "teams" ? teamsConfig(s) : s.channels[channel]);

type Slot = { key: string; generation: number; running?: RunningAdapter; retry?: NodeJS.Timeout; attempt: number; queue: Promise<void> };
const slots = Object.fromEntries(CHANNELS.map((c) => [c, { key: "", generation: 0, attempt: 0, queue: Promise.resolve() }])) as Record<ChannelName, Slot>;

async function report(channel: ChannelName, state: "off" | "starting" | "running" | "error", detail = "", account: string | null = null) {
  await sql`
    insert into channel_status (channel, state, detail, account) values (${channel}, ${state}, ${detail}, ${account})
    on conflict (channel) do update set state = excluded.state, detail = excluded.detail, account = excluded.account, updated_at = now()`.catch(
    (err) => console.error("[gateway] Status konnte nicht gespeichert werden:", err),
  );
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const retryDelay = (attempt: number) => Math.min(15_000 * 2 ** attempt, 10 * 60_000);

/** Bringt einen Kanal auf den Stand der Einstellungen. Läuft pro Kanal streng nacheinander. */
function reconcile(channel: ChannelName): Promise<void> {
  const slot = slots[channel];
  slot.queue = slot.queue.then(async () => {
    const cfg = settings.get().channels[channel];
    const key = JSON.stringify(channelConfig(channel, settings.get()));
    if (key === slot.key) return;
    slot.key = key;
    const generation = ++slot.generation;
    slot.attempt = 0;
    clearTimeout(slot.retry);
    await stopRunning(channel);
    if (!cfg.enabled) {
      console.log(`[${channel}] deaktiviert`);
      await report(channel, "off");
      return;
    }
    await start(channel, generation);
  });
  return slot.queue;
}

async function stopRunning(channel: ChannelName) {
  const slot = slots[channel];
  const running = slot.running;
  slot.running = undefined;
  if (running) await running.stop().catch((err) => console.error(`[${channel}] Stoppen fehlgeschlagen:`, err));
}

async function start(channel: ChannelName, generation: number): Promise<void> {
  const slot = slots[channel];
  if (generation !== slot.generation) return;
  await report(channel, "starting", "Verbindung wird aufgebaut …");
  const ctx: AdapterContext = {
    zorma,
    humanTyping: () => settings.get().chat.humanTyping,
    onError: (err) => {
      if (generation !== slot.generation) return;
      console.error(`[${channel}] Verbindung verloren:`, err);
      void stopRunning(channel).then(() => fail(channel, generation, err));
    },
  };
  try {
    const running = await starters[channel](settings.get(), ctx);
    if (generation !== slot.generation) {
      await running.stop();
      return;
    }
    slot.running = running;
    slot.attempt = 0;
    console.log(`[${channel}] verbunden${running.account ? ` als ${running.account}` : ""}`);
    await report(channel, "running", running.detail ?? "Verbunden", running.account);
  } catch (err) {
    console.error(`[${channel}] Start fehlgeschlagen:`, message(err));
    await fail(channel, generation, err);
  }
}

async function fail(channel: ChannelName, generation: number, err: unknown) {
  const slot = slots[channel];
  if (generation !== slot.generation) return;
  const delay = retryDelay(slot.attempt++);
  await report(channel, "error", `${message(err)} – neuer Versuch in ${Math.round(delay / 1000)} s`);
  clearTimeout(slot.retry);
  slot.retry = setTimeout(() => {
    slots[channel].queue = slots[channel].queue.then(() => start(channel, generation));
  }, delay);
}

settings.onChange(() => {
  for (const channel of CHANNELS) void reconcile(channel);
});
await Promise.all(CHANNELS.map(reconcile));

/** Vom Bot ausgehende Nachrichten zustellen. Ist der Kanal gerade nicht verbunden, versucht pg-boss es später erneut. */
const boss = await createBoss(env, { worker: false });
await boss.work<DeliverJob>(QUEUES.deliver, { batchSize: 1 }, async ([job]) => {
  const { channel, reminderId, agentRequestId } = job!.data;
  // App: Die Nachricht steht bereits im Verlauf (`messages`), die App holt sie beim nächsten Abruf selbst ab
  if (channel === "app") return;
  try {
    if (channel === "web") throw new Error("Im Web-Chat kann der Bot nicht von sich aus schreiben");
    const running = slots[channel]?.running;
    if (!running) throw new Error(`${channel} ist gerade nicht verbunden`);
    await running.send(job!.data);
    if (reminderId) await sql`update reminders set last_error = null where id = ${reminderId} and last_error like 'Zustellung%'`;
    if (agentRequestId) await sql`update agent_requests set note = null where id = ${agentRequestId} and note like 'Zustellung%'`;
  } catch (err) {
    console.error(`[${channel}] Zustellung fehlgeschlagen (Versuch ${job!.retryCount + 1}):`, message(err));
    if (reminderId) {
      await sql`update reminders set last_error = ${`Zustellung fehlgeschlagen: ${message(err)}`} where id = ${reminderId}`.catch(() => {});
    }
    if (agentRequestId) {
      await sql`update agent_requests set note = ${`Zustellung fehlgeschlagen: ${message(err)}`} where id = ${agentRequestId}`.catch(() => {});
    }
    throw err;
  }
});
console.log("AgentHelper-Gateway gestartet");

const shutdown = async () => {
  await boss.stop({ graceful: true, timeout: 15_000 });
  for (const channel of CHANNELS) {
    slots[channel].generation++;
    clearTimeout(slots[channel].retry);
    await stopRunning(channel);
  }
  await sql.end({ timeout: 5 });
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
