import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from "node:crypto";

/** Platzhalter, den die API statt gesetzter Geheimnisse ausliefert. Kommt er zurück, bleibt der alte Wert. */
export const SECRET_MASK = "••••••••";

const PREFIX = "enc:v1:";
/** Wie PREFIX, aber an einen Kontext gebunden (AES-GCM mit Zusatzdaten). */
const BOUND_PREFIX = "enc:v1b:";

/** AES-256-GCM-Verschlüsselung für Geheimnisse in der Datenbank. */
export class SecretBox {
  readonly #key: Buffer;

  constructor(secretKey: string) {
    this.#key = createHash("sha256").update(`zorma-secrets:${secretKey}`).digest();
  }

  encrypt(plain: string): string {
    if (!plain || plain.startsWith(PREFIX)) return plain;
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, iv);
    const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
  }

  /**
   * Verschlüsselt und bindet den Wert an `context` (z. B. Tabelle, Zeile, Nutzer). Entschlüsseln klappt nur mit demselben
   * Kontext – ein in eine andere Zeile kopierter Wert ist dort wertlos.
   */
  encryptBound(plain: string, context: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, iv);
    cipher.setAAD(Buffer.from(context, "utf8"));
    const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return BOUND_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
  }

  /** Gegenstück zu `encryptBound`. Wirft bei anderem Kontext, anderem Schlüssel oder ungebundenem Wert. */
  decryptBound(value: string, context: string): string {
    if (!value?.startsWith(BOUND_PREFIX)) throw new Error("Gespeichertes Geheimnis hat ein unerwartetes Format");
    const raw = Buffer.from(value.slice(BOUND_PREFIX.length), "base64");
    const decipher = createDecipheriv("aes-256-gcm", this.#key, raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(context, "utf8"));
    decipher.setAuthTag(raw.subarray(12, 28));
    try {
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
    } catch {
      throw new Error("Gespeichertes Geheimnis lässt sich nicht entschlüsseln – falscher Kontext oder SECRET_KEY geändert?");
    }
  }

  /** Unverschlüsselte Altwerte werden unverändert zurückgegeben. */
  decrypt(value: string): string {
    if (!value?.startsWith(PREFIX)) return value;
    const raw = Buffer.from(value.slice(PREFIX.length), "base64");
    const decipher = createDecipheriv("aes-256-gcm", this.#key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    try {
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
    } catch {
      throw new Error("Gespeichertes Geheimnis lässt sich nicht entschlüsseln – wurde SECRET_KEY geändert?");
    }
  }
}

/** Ersetzt den Masken-Platzhalter durch den bisherigen Wert. */
export const keepSecret = (incoming: string | undefined, previous: string): string =>
  incoming === undefined || incoming === SECRET_MASK ? previous : incoming;

export const maskSecret = (value: string): string => (value ? SECRET_MASK : "");

// ---- Passwörter ---------------------------------------------------------------

const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

const scrypt = (password: string, salt: Buffer, keylen: number, opts: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) => scryptCb(password, salt, keylen, opts, (err, key) => (err ? reject(err) : resolve(key))));

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, 32, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  const parts = stored?.split("$");
  if (!parts || parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, N, r, p, salt, hash] = parts as [string, string, string, string, string, string];
  const expected = Buffer.from(hash, "base64");
  const actual = await scrypt(password, Buffer.from(salt, "base64"), expected.length, { N: +N, r: +r, p: +p, maxmem: SCRYPT.maxmem });
  return timingSafeEqual(actual, expected);
}

export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
