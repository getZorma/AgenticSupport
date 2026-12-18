import { z } from "zod";
import type { Sql } from "./db.ts";
import { keepSecret, maskSecret, SecretBox } from "./secrets.ts";
import { isValidTimeZone } from "./reminders.ts";
import { hostIpSchema, ignoreTlsErrorsSchema } from "./net.ts";
import { m365SettingsSchema, personalM365SettingsSchema, type M365Settings, type PersonalM365Settings } from "./m365.ts";
import { webSettingsSchema, type WebSettings } from "./web-settings.ts";

/**
 * Laufzeit-Einstellungen – gepflegt im Dashboard, gespeichert in der Tabelle `settings`.
 * Änderungen werden per Postgres NOTIFY an alle Dienste verteilt und greifen ohne Neustart.
 */
export const llmSettingsSchema = z.object({
  baseUrl: z.string().trim().default(""),
  apiKey: z.string().default(""),
  chatModel: z.string().trim().default(""),
  embeddingModel: z.string().trim().default(""),
  embeddingBatchSize: z.number().int().min(1).max(512).default(32),
  /** Optionale feste IP für den Hostnamen der Endpunkt-URL (interner DNS). */
  hostIp: hostIpSchema,
  /** Zertifikat des Endpunkts nicht prüfen (selbstsignierte Zertifikate). */
  ignoreTlsErrors: ignoreTlsErrorsSchema,
});

export const knowledgeSettingsSchema = z.object({
  textSearchConfig: z.string().regex(/^[a-z_]+$/).default("german"),
  chunkSize: z.number().int().min(200).max(8000).default(1200),
  chunkOverlap: z.number().int().min(0).max(2000).default(200),
  maxUploadMb: z.number().min(1).max(1024).default(50),
  syncCron: z.string().min(9).default("*/30 * * * *"),
});

export const chatSettingsSchema = z.object({
  defaultAgent: z.string().default("assistent"),
  historyMessages: z.number().int().min(0).max(50).default(10),
  humanTyping: z.boolean().default(true),
  /** Zeitzone für Uhrzeiten im Prompt und für Erinnerungen. */
  timezone: z
    .string()
    .trim()
    .refine((tz) => isValidTimeZone(tz), "Unbekannte Zeitzone")
    .default("Europe/Berlin"),
});

export const telegramSettingsSchema = z.object({ enabled: z.boolean().default(false), botToken: z.string().default("") });
export const discordSettingsSchema = z.object({ enabled: z.boolean().default(false), botToken: z.string().default("") });
/** Zugangsdaten (App-ID, Secret, Tenant) kommen aus dem Abschnitt `m365`. */
export const teamsSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  socketMode: z.boolean().default(false),
  /** Öffentliche Adresse, unter der der Teams-Endpunkt erreichbar ist (nur zur Anzeige/Manifest). */
  publicUrl: z.string().trim().default(""),
});

export const mailSettingsSchema = z.object({
  /** Feste Domain der Agent-Adressen. Gesetzt: Agenten bekommen nur den Teil vor dem @ (Adresse = <name>@<Domain>). Leer = freie Adresse. */
  senderDomain: z
    .string()
    .trim()
    .toLowerCase()
    .refine((d) => d === "" || /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d), "Ungültige Domain")
    .default(""),
  /** Leer = an alle Domains; sonst nur an diese Domains (inkl. Subdomains). */
  allowedRecipientDomains: z.array(z.string().trim().toLowerCase().regex(/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "Ungültige Domain")).max(200).default([]),
  maxRecipients: z.number().int().min(1).max(50).default(10),
  maxPerAgentPerHour: z.number().int().min(1).max(1000).default(20),
  maxPerAgentPerDay: z.number().int().min(1).max(10_000).default(100),
  /** An jede Mail angehängt; {name} = Name des Agenten. Leer = keine Fußzeile. */
  footer: z.string().max(1000).default("--\nDiese E-Mail hat {name} verschickt, ein KI-Assistent."),
});

export const assistSettingsSchema = z.object({
  /** Modell für den Prompt-Assistenten (Anweisungen von Agenten erstellen/verbessern). Leer = Standard-Chat-Modell. */
  model: z.string().trim().default(""),
});

/**
 * Spracherkennung (STT) und Sprachausgabe (TTS) für die App – über OpenAI-kompatible Endpunkte
 * (`/v1/audio/transcriptions`, `/v1/audio/speech`). Ohne eigenen Endpunkt gilt der KI-Endpunkt aus `llm`.
 */
export const speechSettingsSchema = z.object({
  /** App-Kanal (Mobile-App) erlaubt. */
  appEnabled: z.boolean().default(true),
  /** Modell für die Spracherkennung, z. B. "whisper-1". Leer = Spracherkennung aus. */
  sttModel: z.string().trim().default(""),
  /** Sprache der Aufnahmen (ISO-639-1). Leer = automatisch erkennen. */
  sttLanguage: z
    .string()
    .trim()
    .toLowerCase()
    .refine((v) => v === "" || /^[a-z]{2}$/.test(v), "Bitte einen zweistelligen Sprachcode angeben, z. B. de")
    .default("de"),
  /** Modell für die Sprachausgabe, z. B. "tts-1". Leer = Sprachausgabe aus. */
  ttsModel: z.string().trim().default(""),
  ttsVoice: z.string().trim().default("alloy"),
  ttsSpeed: z.number().min(0.5, "Das Tempo muss zwischen 0,5 und 2 liegen").max(2, "Das Tempo muss zwischen 0,5 und 2 liegen").default(1),
  /** Höchstlänge einer Aufnahme. */
  maxAudioMinutes: z.number().int().min(1, "Mindestens 1 Minute").max(180, "Höchstens 180 Minuten").default(60),
  /** Eigener Endpunkt; leer = KI-Endpunkt aus „KI-Modelle“. */
  baseUrl: z.string().trim().default(""),
  apiKey: z.string().default(""),
  hostIp: hostIpSchema,
  ignoreTlsErrors: ignoreTlsErrorsSchema,
});

/** Zustand des aufgebauten Suchindex (vom System verwaltet, nicht direkt editierbar). */
export type IndexState = { model: string; dimensions: number; textSearch: string };

export type LlmSettings = z.infer<typeof llmSettingsSchema>;
export type KnowledgeSettings = z.infer<typeof knowledgeSettingsSchema>;
export type ChatSettings = z.infer<typeof chatSettingsSchema>;
export type TelegramSettings = z.infer<typeof telegramSettingsSchema>;
export type DiscordSettings = z.infer<typeof discordSettingsSchema>;
export type TeamsSettings = z.infer<typeof teamsSettingsSchema>;
export type MailSettings = z.infer<typeof mailSettingsSchema>;
export type AssistSettings = z.infer<typeof assistSettingsSchema>;
export type SpeechSettings = z.infer<typeof speechSettingsSchema>;

export type Settings = {
  llm: LlmSettings;
  knowledge: KnowledgeSettings;
  chat: ChatSettings;
  mail: MailSettings;
  assist: AssistSettings;
  m365: M365Settings;
  /** Persönliche Integrationen: Nutzer verbinden ihr eigenes Microsoft-365-Konto mit ihrem persönlichen Agenten. */
  personalM365: PersonalM365Settings;
  speech: SpeechSettings;
  web: WebSettings;
  channels: { telegram: TelegramSettings; discord: DiscordSettings; teams: TeamsSettings };
  index: IndexState | null;
};

/** Abschnitte, die über das Dashboard gespeichert werden – mit ihren Geheimnis-Feldern. */
const SECTIONS = {
  llm: { key: "llm", schema: llmSettingsSchema, secrets: ["apiKey"] },
  knowledge: { key: "knowledge", schema: knowledgeSettingsSchema, secrets: [] },
  chat: { key: "chat", schema: chatSettingsSchema, secrets: [] },
  mail: { key: "mail", schema: mailSettingsSchema, secrets: [] },
  assist: { key: "assist", schema: assistSettingsSchema, secrets: [] },
  m365: { key: "m365", schema: m365SettingsSchema, secrets: ["clientSecret"] },
  personalM365: { key: "integrations.m365", schema: personalM365SettingsSchema, secrets: [] },
  speech: { key: "speech", schema: speechSettingsSchema, secrets: ["apiKey"] },
  web: { key: "web", schema: webSettingsSchema, secrets: ["apiKey", "proxyPassword"] },
  telegram: { key: "channel.telegram", schema: telegramSettingsSchema, secrets: ["botToken"] },
  discord: { key: "channel.discord", schema: discordSettingsSchema, secrets: ["botToken"] },
  teams: { key: "channel.teams", schema: teamsSettingsSchema, secrets: [] },
} as const;

export type SettingsSection = keyof typeof SECTIONS;
type SectionValue<S extends SettingsSection> = z.infer<(typeof SECTIONS)[S]["schema"]>;

const NOTIFY_CHANNEL = "zorma_settings";
/** Schlüssel des Suchindex-Zustands (historischer Name). */
export const INDEX_STATE_KEY = "embedding";

export class SettingsStore {
  readonly #sql: Sql;
  readonly secrets: SecretBox;
  #current: Settings;
  #listeners = new Set<(s: Settings, prev: Settings) => void>();

  private constructor(sql: Sql, secrets: SecretBox, initial: Settings) {
    this.#sql = sql;
    this.secrets = secrets;
    this.#current = initial;
  }

  /** Lädt die Einstellungen; mit `watch` werden Änderungen anderer Dienste live übernommen. */
  static async create(sql: Sql, secretKey: string, opts: { watch?: boolean } = {}): Promise<SettingsStore> {
    const secrets = new SecretBox(secretKey);
    const store = new SettingsStore(sql, secrets, await readSettings(sql, secrets));
    if (opts.watch) {
      let timer: NodeJS.Timeout | undefined;
      const schedule = () => {
        clearTimeout(timer);
        timer = setTimeout(() => void store.reload().catch((err) => console.error("[settings] Neuladen fehlgeschlagen:", err)), 100);
      };
      // onlisten feuert auch nach einem Reconnect – dann sicherheitshalber neu laden
      await sql.listen(NOTIFY_CHANNEL, schedule, schedule);
    }
    return store;
  }

  get(): Settings {
    return this.#current;
  }

  onChange(fn: (s: Settings, prev: Settings) => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  async reload(): Promise<Settings> {
    const prev = this.#current;
    this.#current = await readSettings(this.#sql, this.secrets);
    if (JSON.stringify(prev) !== JSON.stringify(this.#current)) for (const fn of this.#listeners) fn(this.#current, prev);
    return this.#current;
  }

  /** Speichert einen Abschnitt. Maskierte Geheimnisse (••••••••) behalten ihren bisherigen Wert. */
  async save<S extends SettingsSection>(section: S, input: unknown): Promise<Settings> {
    const def = SECTIONS[section];
    const parsed = def.schema.parse(input) as Record<string, unknown>;
    const previous = sectionValue(this.#current, section) as Record<string, unknown>;
    const stored: Record<string, unknown> = { ...parsed };
    for (const field of def.secrets) {
      const value = keepSecret(parsed[field] as string | undefined, previous[field] as string);
      stored[field] = this.secrets.encrypt(value);
    }
    await this.#sql.begin(async (tx) => {
      await tx`insert into settings (key, value) values (${def.key}, ${tx.json(stored as never)})
               on conflict (key) do update set value = excluded.value`;
      await tx`select pg_notify(${NOTIFY_CHANNEL}, ${def.key})`;
    });
    return this.reload();
  }

  /** Ansicht für die API: Geheimnisse maskiert. */
  masked<S extends SettingsSection>(section: S): SectionValue<S> {
    const value = { ...(sectionValue(this.#current, section) as Record<string, unknown>) };
    for (const field of SECTIONS[section].secrets) value[field] = maskSecret(value[field] as string);
    return value as SectionValue<S>;
  }
}

/** Benachrichtigt alle Dienste über eine Einstellungsänderung, die außerhalb des Stores geschrieben wurde. */
export const notifySettingsChanged = (sql: Sql, key: string) => sql`select pg_notify(${NOTIFY_CHANNEL}, ${key})`;

function sectionValue(s: Settings, section: SettingsSection) {
  return section === "telegram" || section === "discord" || section === "teams" ? s.channels[section] : s[section];
}

async function readSettings(sql: Sql, secrets: SecretBox): Promise<Settings> {
  const rows = await sql<{ key: string; value: Record<string, unknown> }[]>`select key, value from settings`;
  const raw = new Map(rows.map((r) => [r.key, r.value]));
  const load = <S extends SettingsSection>(section: S): SectionValue<S> => {
    const def = SECTIONS[section];
    const result = def.schema.safeParse(raw.get(def.key) ?? {});
    const value = (result.success ? result.data : def.schema.parse({})) as Record<string, unknown>;
    for (const field of def.secrets) value[field] = secrets.decrypt(value[field] as string);
    return value as SectionValue<S>;
  };
  const index = raw.get(INDEX_STATE_KEY) as IndexState | undefined;
  return {
    llm: load("llm"),
    knowledge: load("knowledge"),
    chat: load("chat"),
    mail: load("mail"),
    assist: load("assist"),
    m365: load("m365"),
    personalM365: load("personalM365"),
    speech: load("speech"),
    web: load("web"),
    channels: { telegram: load("telegram"), discord: load("discord"), teams: load("teams") },
    index: index?.dimensions ? index : null,
  };
}

/** Ist der KI-Endpunkt vollständig eingerichtet? */
export const llmConfigured = (s: Settings): boolean =>
  Boolean(s.llm.baseUrl && s.llm.chatModel && s.llm.embeddingModel && s.index);
