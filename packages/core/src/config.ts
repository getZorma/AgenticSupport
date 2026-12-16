import { z } from "zod";

/**
 * Bootstrap-Konfiguration aus der Umgebung – nur, was vor dem ersten Datenbankzugriff feststehen muss.
 * Alles andere (KI-Endpunkt, Kanäle, Feineinstellungen) wird im Dashboard gepflegt, siehe settings.ts.
 * setup.sh erzeugt diese Werte automatisch; niemand muss die .env von Hand bearbeiten.
 */
const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  /** Schlüssel für die Verschlüsselung von Geheimnissen (API-Keys, Bot-Tokens) in der Datenbank. */
  SECRET_KEY: z.string().min(32, "SECRET_KEY muss mindestens 32 Zeichen lang sein"),
  /** Token zwischen Gateway (Kanal-Adapter) und Server. */
  INTERNAL_API_TOKEN: z.string().min(16),
  /** Optional: Bearer-Token für Skripte/Automatisierung zusätzlich zur Dashboard-Anmeldung. */
  ADMIN_API_TOKEN: z.string().min(16).optional(),
  UPLOAD_DIR: z.string().default("/data/uploads"),
  PORT: z.coerce.number().int().positive().default(8080),
  /** Gebautes Dashboard (statische Dateien). */
  DASHBOARD_DIR: z.string().optional(),
  ZORMA_SERVER_URL: z.string().default("http://server:8080"),
  /** Postfix-Dienst für ausgehende E-Mails der Agenten (Compose-Dienst `mail`). */
  SMTP_URL: z.string().default("smtp://mail:25"),
  /** Nur zur Anzeige im Dashboard; der Wert gehört zum Postfix-Dienst. */
  MAIL_HOSTNAME: z.string().optional(),
  /** Log-Schnittstelle des Mail-Dienstes (Zustellstatus der Mails). „off“ schaltet den Zustellstatus ab. */
  MAIL_LOG_URL: z.string().default("http://mail:8026/cgi-bin/maillog"),
  /** Release-Adresse des Installers (von setup.sh in die .env geschrieben); daran erkennt das Dashboard neue Versionen. */
  ZORMA_RELEASE_URL: z.string().optional(),
  /** Dienst `updater`, der Updates aus dem Dashboard ausführt. */
  UPDATER_URL: z.string().default("http://updater:8090"),
  /** Dienst `computers` (Manager der Desktop-Container für Computer-Use). */
  COMPUTERS_URL: z.string().default("http://computers:8091"),
  /** Feste Steuer-API eines Fake-Computers (Entwicklung); dann wird der Manager nicht benutzt. */
  COMPUTER_DEV_URL: z.string().optional(),
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(env: NodeJS.ProcessEnv = process.env): Env {
  // Leere Werte (z. B. "ADMIN_API_TOKEN=" in .env) wie nicht gesetzt behandeln, damit Standardwerte greifen.
  const parsed = envSchema.safeParse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== "")));
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Ungültige Konfiguration in .env:\n${issues}\n(Tipp: setup.sh erzeugt eine gültige .env)`);
  }
  return parsed.data;
}

/**
 * pgvector-HNSW-Indizes unterstützen bis 2000 Dimensionen (vector) bzw. 4000 (halfvec).
 * Größere Embeddings werden ohne Index (exakte Suche) gespeichert.
 */
export type VectorIndexMode = "vector" | "halfvec" | "none";

export function vectorIndexMode(dimensions: number): VectorIndexMode {
  if (dimensions <= 2000) return "vector";
  if (dimensions <= 4000) return "halfvec";
  return "none";
}
