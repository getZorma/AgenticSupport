import { createHash } from "node:crypto";
import OpenAI, { toFile } from "openai";
import { openaiClient } from "./llm.ts";
import type { NetOptions } from "./net.ts";
import type { Settings, SettingsStore } from "./settings.ts";

/**
 * Spracherkennung (STT) und Sprachausgabe (TTS) über OpenAI-kompatible Endpunkte
 * (`/v1/audio/transcriptions`, `/v1/audio/speech`) – z. B. OpenAI, Speaches/faster-whisper,
 * Kokoro-FastAPI oder LocalAI. Ohne eigenen Endpunkt im Abschnitt `speech` gilt der KI-Endpunkt aus `llm`.
 */

export class SpeechNotConfiguredError extends Error {
  constructor(what: "Die Spracherkennung" | "Die Sprachausgabe" = "Die Spracherkennung") {
    super(`${what} ist noch nicht eingerichtet (Dashboard › Sprache & App).`);
  }
}

export type SpeechFeatures = { speechToText: boolean; textToSpeech: boolean; maxAudioSeconds: number; maxAudioBytes: number };

/** Obergrenze der OpenAI-Transkriptions-API je Datei. */
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
/** Obergrenze je Sprachausgabe-Aufruf ist 4096 Zeichen – mit etwas Luft. */
export const TTS_CHUNK_CHARS = 4000;

export type SpeechConnection = { baseUrl: string; apiKey: string } & NetOptions;

/** Endpunkt für Sprache: eigener aus `speech`, sonst der KI-Endpunkt. `null` = keiner eingerichtet. */
export function speechConnection(s: Pick<Settings, "speech" | "llm">): SpeechConnection | null {
  const src = s.speech.baseUrl ? s.speech : s.llm;
  if (!src.baseUrl) return null;
  return { baseUrl: src.baseUrl, apiKey: src.apiKey, hostIp: src.hostIp, ignoreTlsErrors: src.ignoreTlsErrors };
}

export function speechFeatures(s: Settings): SpeechFeatures {
  const conn = speechConnection(s);
  return {
    speechToText: Boolean(conn && s.speech.sttModel),
    textToSpeech: Boolean(conn && s.speech.ttsModel),
    maxAudioSeconds: s.speech.maxAudioMinutes * 60,
    maxAudioBytes: MAX_AUDIO_BYTES,
  };
}

export type TranscribeInput = { data: Uint8Array; filename: string; mimeType: string };
type SpeechOpts = { signal?: AbortSignal };

/** Settings-Ausschnitt, den Transkription und Synthese brauchen (auch für den Verbindungstest ohne Speichern). */
export type SpeechConfig = Pick<Settings, "speech" | "llm">;

export function transcribeAudio(store: SettingsStore, input: TranscribeInput, opts: SpeechOpts = {}): Promise<string> {
  return transcribeWith(store.get(), input, opts);
}

export async function transcribeWith(s: SpeechConfig, input: TranscribeInput, opts: SpeechOpts = {}): Promise<string> {
  const conn = speechConnection(s);
  if (!conn || !s.speech.sttModel) throw new SpeechNotConfiguredError("Die Spracherkennung");
  if (input.data.byteLength > MAX_AUDIO_BYTES) throw new Error("Die Aufnahme ist zu groß für die Spracherkennung (höchstens 25 MB).");
  // Lange Aufnahmen brauchen auf CPU-Servern (faster-whisper) mehrere Minuten
  const client = openaiClient(conn, 15 * 60_000);
  const file = await toFile(input.data, input.filename, { type: input.mimeType });
  const res = await client.audio.transcriptions.create(
    { file, model: s.speech.sttModel, ...(s.speech.sttLanguage ? { language: s.speech.sttLanguage } : {}), response_format: "json" },
    { signal: opts.signal, maxRetries: 1 },
  );
  // Manche Server liefern trotz "json" Klartext
  const text = typeof res === "string" ? res : (res?.text ?? "");
  return text.trim();
}

export function synthesizeSpeech(store: SettingsStore, text: string, opts: SpeechOpts = {}): Promise<{ audio: Uint8Array; mimeType: "audio/mpeg" }> {
  return synthesizeWith(store.get(), text, opts);
}

export async function synthesizeWith(s: SpeechConfig, text: string, opts: SpeechOpts = {}): Promise<{ audio: Uint8Array; mimeType: "audio/mpeg" }> {
  const conn = speechConnection(s);
  if (!conn || !s.speech.ttsModel) throw new SpeechNotConfiguredError("Die Sprachausgabe");
  const chunks = splitForSpeech(text);
  if (chunks.length === 0) throw new Error("Kein Text zum Vorlesen.");
  const client = openaiClient(conn, 120_000);
  const parts: Uint8Array[] = [];
  for (const input of chunks) {
    const res = await client.audio.speech.create(
      { model: s.speech.ttsModel, voice: s.speech.ttsVoice || "alloy", input, speed: s.speech.ttsSpeed, response_format: "mp3" },
      { signal: opts.signal },
    );
    parts.push(new Uint8Array(await res.arrayBuffer()));
  }
  return { audio: joinMp3(parts), mimeType: "audio/mpeg" };
}

/** Hash über alles, was das erzeugte Audio verändert – für den Cache vorgelesener Antworten. */
export function ttsCacheKey(s: Settings): string {
  const conn = speechConnection(s);
  const { ttsModel, ttsVoice, ttsSpeed } = s.speech;
  return createHash("sha256")
    .update(JSON.stringify([conn?.baseUrl ?? "", conn?.hostIp ?? "", ttsModel, ttsVoice, ttsSpeed]))
    .digest("hex")
    .slice(0, 32);
}

/** Fehlertext für Dashboard und App – ohne Stacktraces, möglichst verständlich. */
export function describeSpeechError(err: unknown): string {
  if (err instanceof SpeechNotConfiguredError) return err.message;
  if (err instanceof OpenAI.APIUserAbortError) return "Abgebrochen.";
  if (err instanceof OpenAI.APIConnectionTimeoutError) return "Der Sprach-Endpunkt hat nicht rechtzeitig geantwortet.";
  if (err instanceof OpenAI.APIConnectionError) return "Der Sprach-Endpunkt ist nicht erreichbar. Stimmt die URL, und kann der Server sie erreichen?";
  if (err instanceof OpenAI.AuthenticationError) return "Der API-Key wurde abgelehnt.";
  if (err instanceof OpenAI.NotFoundError) {
    const detail = serverDetail(err);
    if (err.code === "model_not_found" || /\bmodel\b/i.test(detail)) {
      return `Nicht gefunden – das Modell gibt es auf dem Endpunkt nicht${detail ? ` (Server: „${detail}“)` : ""}. Über „Modelle abrufen“ siehst du, welche Namen der Endpunkt kennt.`;
    }
    return `Nicht gefunden${detail ? ` (Server: „${detail}“)` : ""} – stimmt der Modellname, ist die URL die Basisadresse der API (meist auf /v1, bei LLM Hub auf /api/v1), und bietet der Endpunkt /audio/transcriptions bzw. /audio/speech an?`;
  }
  if (err instanceof OpenAI.APIError) return `Der Sprach-Endpunkt meldet einen Fehler (${err.status ?? "?"}): ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

/** Kurze Fehlermeldung des Servers ohne vorangestellten Status; leer, wenn er keine (lesbare) mitschickt. */
function serverDetail(err: InstanceType<typeof OpenAI.APIError>): string {
  const msg = err.message.replace(/^\d{3}\s*/, "").trim();
  if (!msg || /status code \(no body\)/i.test(msg) || /<[a-z!]/i.test(msg)) return "";
  return msg.length > 200 ? `${msg.slice(0, 200)} …` : msg;
}

export type SpeechModels = {
  /** Modelle für die Spracherkennung */
  stt: string[];
  /** Modelle für die Sprachausgabe */
  tts: string[];
  /** Stimmen je Sprachausgabe-Modell, soweit der Endpunkt sie nennt (LLM Hub) */
  voices: Record<string, string[]>;
};

type ModelEntry = { id?: unknown; media?: { operations?: unknown; capabilities?: { voices?: unknown } } };

const STT_NAME = /whisper|transcri|stt|parakeet|canary/i;
const TTS_NAME = /tts|kokoro|piper|speech|orpheus|xtts|melo/i;
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/**
 * Sprachmodelle des Endpunkts. LLM Hub filtert mit `output_modalities=audio` auf Audio-Modelle und nennt
 * Operationen und Stimmen (`media`); andere Server ignorieren den Parameter – dort wird nach dem Namen sortiert.
 */
export async function listSpeechModels(s: SpeechConfig): Promise<SpeechModels> {
  const conn = speechConnection(s);
  if (!conn) throw new Error("Kein Endpunkt eingerichtet.");
  const stt = new Set<string>();
  const tts = new Set<string>();
  const voices: Record<string, string[]> = {};
  for await (const model of openaiClient(conn, 15_000).models.list({ query: { output_modalities: "audio" } })) {
    const entry = model as unknown as ModelEntry;
    if (typeof entry.id !== "string" || !entry.id) continue;
    const id = entry.id;
    const ops = strings(entry.media?.operations);
    if (ops.length > 0) {
      if (ops.includes("audio.transcription")) stt.add(id);
      if (ops.includes("audio.speech")) tts.add(id);
    } else if (STT_NAME.test(id)) stt.add(id);
    else if (TTS_NAME.test(id)) tts.add(id);
    const v = strings(entry.media?.capabilities?.voices);
    if (v.length > 0) voices[id] = v;
  }
  const sorted = (set: Set<string>) => [...set].sort((a, b) => a.localeCompare(b));
  return { stt: sorted(stt), tts: sorted(tts), voices };
}

export type SpeechTestResult = {
  stt: { ok: boolean; error?: string; sample?: string } | null;
  tts: { ok: boolean; error?: string; bytes?: number } | null;
};

const TEST_SENTENCE = "Hallo, das ist ein Test der Sprachausgabe.";

/**
 * Verbindungstest für das Dashboard: TTS synthetisiert einen kurzen Satz, STT transkribiert dieses Audio
 * (geht TTS nicht, eine kurze stille Test-Aufnahme). `null` = Modell nicht gesetzt.
 */
export async function testSpeech(s: SpeechConfig, timeoutMs = 60_000): Promise<SpeechTestResult> {
  const result: SpeechTestResult = { stt: null, tts: null };
  const noEndpoint = "Kein Endpunkt eingerichtet – trag hier einen eigenen ein oder richte unter „KI-Modelle“ den KI-Endpunkt ein.";
  const fail = (err: unknown, signal: AbortSignal) =>
    signal.aborted ? `Keine Antwort innerhalb von ${Math.round(timeoutMs / 1000)} Sekunden.` : describeSpeechError(err);
  const hasEndpoint = speechConnection(s) !== null;
  let audio: TranscribeInput | null = null;
  if (s.speech.ttsModel) {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      if (!hasEndpoint) throw new Error(noEndpoint);
      const res = await synthesizeWith(s, TEST_SENTENCE, { signal });
      if (res.audio.byteLength === 0) throw new Error("Der Endpunkt hat leeres Audio geliefert.");
      result.tts = { ok: true, bytes: res.audio.byteLength };
      audio = { data: res.audio, filename: "test.mp3", mimeType: res.mimeType };
    } catch (err) {
      result.tts = { ok: false, error: fail(err, signal) };
    }
  }
  if (s.speech.sttModel) {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      if (!hasEndpoint) throw new Error(noEndpoint);
      const sample = await transcribeWith(s, audio ?? { data: silentWav(), filename: "test.wav", mimeType: "audio/wav" }, { signal });
      result.stt = { ok: true, sample };
    } catch (err) {
      result.stt = { ok: false, error: fail(err, signal) };
    }
  }
  return result;
}

/** Eine Sekunde Stille als WAV (16 kHz, mono, 16 Bit). */
export function silentWav(seconds = 1, sampleRate = 16_000): Uint8Array {
  const dataLen = Math.round(seconds * sampleRate) * 2;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write("WAVEfmt ", 8, "ascii");
  buf.writeUInt32LE(16, 16); // Größe fmt-Block
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataLen, 40);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

// ---------------------------------------------------------------------------------------------
// Text für die Sprachausgabe

/**
 * Entschärft Markdown für die Sprachausgabe: Links → Linktext, Code-Blöcke → „(Codebeispiel)“,
 * Quellenmarker weg, Listen und Überschriften als Sätze, Tabellen zeilenweise „Spalte: Wert“.
 */
export function speechToPlainText(markdown: string): string {
  // Obergrenze: Mehr liest niemand vor, und die Regexe unten sollen nie auf riesigen Eingaben laufen
  const lines = markdown.slice(0, MAX_SPEECH_SOURCE_CHARS).replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // Code-Block: komplett überspringen
    const fence = /^\s*(```|~~~)/.exec(line);
    if (fence) {
      while (++i < lines.length && !lines[i]!.trim().startsWith(fence[1]!));
      out.push("(Codebeispiel)");
      continue;
    }
    // Tabelle: Kopfzeile + Trennzeile + Datenzeilen
    if (isTableRow(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1]!)) {
      const head = tableCells(line);
      i += 1;
      while (i + 1 < lines.length && isTableRow(lines[i + 1]!)) {
        const cells = tableCells(lines[++i]!);
        const parts = cells.map((c, n) => (head[n] && c ? `${head[n]}: ${c}` : c)).filter(Boolean);
        if (parts.length) out.push(sentence(parts.join(", ")));
      }
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) continue; // Trennlinie
    const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      out.push(sentence(inline(heading[1]!)));
      continue;
    }
    let text = line.replace(/^\s*(>\s*)+/, ""); // Zitat
    const item = /^\s*(?:[-*+•]|(\d+)[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(text);
    if (item) {
      text = inline(item[2]!);
      out.push(sentence(item[1] ? `${item[1]}. ${text}` : text));
      continue;
    }
    out.push(inline(text));
  }
  return out
    .join("\n")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Längste Markdown-Quelle für die Sprachausgabe (≈ 15–20 Minuten Sprache). */
const MAX_SPEECH_SOURCE_CHARS = 50_000;
/** Inline-Markdown wird in Stücken dieser Länge entschärft – einige Regexe sind sonst quadratisch in der Zeilenlänge. */
const INLINE_CHUNK_CHARS = 1500;

function inline(text: string): string {
  if (text.length <= INLINE_CHUNK_CHARS) return inlineChunk(text);
  const parts: string[] = [];
  for (let rest = text; rest; ) {
    let cut = rest.length <= INLINE_CHUNK_CHARS ? rest.length : rest.lastIndexOf(" ", INLINE_CHUNK_CHARS);
    if (cut < INLINE_CHUNK_CHARS / 2) cut = Math.min(rest.length, INLINE_CHUNK_CHARS);
    parts.push(inlineChunk(rest.slice(0, cut)));
    rest = rest.slice(cut);
  }
  return parts.join(" ").trim();
}

function inlineChunk(text: string): string {
  return (
    text
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1") // Bild → Alternativtext
      .replace(/\[([^\]]+)\]\((?:[^()]|\([^)]*\))*\)/g, "$1") // Link → Linktext
      .replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1") // Referenz-Link
      .replace(/(?<![\p{L}\p{N}\]])\[\d+(?:\s*,\s*\d+)*\]/gu, "") // Quellenmarker [1], [1, 2] – nicht a[7]
      .replace(/\[\^[^\]\s]+\]/g, "") // Fußnoten [^1]
      .replace(/<(https?:\/\/[^>]+)>/g, "Link")
      .replace(/https?:\/\/\S+/g, "Link")
      .replace(/<\/?[a-z][^>]*>/gi, "") // HTML-Tags
      .replace(/`([^`]*)`/g, "$1")
      .replace(/(\*\*|__)(.+?)\1/g, "$2")
      .replace(/(?<![\p{L}\p{N}])([*_])(?!\s)(.+?)(?<!\s)\1(?![\p{L}\p{N}])/gu, "$2")
      .replace(/~~(.+?)~~/g, "$1")
      .replace(/\s+([.,;:!?])/g, "$1")
      .trim()
  );
}

const isTableRow = (line: string) => /^\s*\|.*\|\s*$/.test(line) || (line.includes("|") && /\S\s*\|\s*\S/.test(line) && !/^\s*(```|~~~)/.test(line));
const tableCells = (line: string) =>
  line
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((c) => inline(c.trim()));

/** Schließt eine Zeile mit Satzzeichen ab, damit die Sprachausgabe eine Pause macht. */
const sentence = (text: string) => (text === "" || /[.!?:;…]$/.test(text) ? text : `${text}.`);

/** Teilt Text an Absatz- bzw. Satzgrenzen in Stücke von höchstens `max` Zeichen. */
export function splitForSpeech(text: string, max = TTS_CHUNK_CHARS): string[] {
  const units: string[] = [];
  for (const para of text.split(/\n\s*\n/)) {
    const p = para.replace(/\s*\n\s*/g, "\n").trim();
    if (!p) continue;
    if (p.length <= max) {
      units.push(p);
      continue;
    }
    for (const sent of p.split(/(?<=[.!?…:;])\s+|\n/)) {
      if (sent.length <= max) units.push(sent);
      else units.push(...splitHard(sent, max));
    }
  }
  const chunks: string[] = [];
  for (const unit of units) {
    const last = chunks.at(-1);
    if (last !== undefined && last.length + 2 + unit.length <= max) chunks[chunks.length - 1] = `${last}\n\n${unit}`;
    else chunks.push(unit);
  }
  return chunks.map((c) => c.trim()).filter(Boolean);
}

function splitHard(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    let cut = rest.lastIndexOf(" ", max);
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

// ---------------------------------------------------------------------------------------------
// MP3-Teile aneinanderhängen

/**
 * Hängt MP3-Dateien zu einer zusammen. Bei mehreren Teilen werden ID3-Tags und Xing/Info-Rahmen
 * entfernt – sonst melden Player die Länge des ersten Teils als Gesamtlänge.
 */
export function joinMp3(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  const cleaned = parts.map(stripMp3Metadata);
  const out = new Uint8Array(cleaned.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of cleaned) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

const BITRATES_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const BITRATES_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const SAMPLE_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] } as Record<number, number[]>;

function stripMp3Metadata(data: Uint8Array): Uint8Array {
  let start = 0;
  let end = data.byteLength;
  // ID3v2 am Anfang: 10 Byte Kopf + Größe (syncsafe) + ggf. 10 Byte Fußzeile
  if (end >= 10 && data[0] === 0x49 && data[1] === 0x44 && data[2] === 0x33) {
    const size = ((data[6]! & 0x7f) << 21) | ((data[7]! & 0x7f) << 14) | ((data[8]! & 0x7f) << 7) | (data[9]! & 0x7f);
    start = Math.min(end, 10 + size + (data[5]! & 0x10 ? 10 : 0));
  }
  // ID3v1 am Ende
  if (end - start >= 128 && data[end - 128] === 0x54 && data[end - 127] === 0x41 && data[end - 126] === 0x47) end -= 128;
  // Erster Rahmen ein Xing/Info/VBRI-Rahmen? Dann weglassen.
  const frameLen = mp3FrameLength(data, start);
  if (frameLen && start + frameLen <= end) {
    const head = new TextDecoder("latin1").decode(data.subarray(start + 4, start + Math.min(frameLen, 64)));
    if (/Xing|Info|VBRI/.test(head)) start += frameLen;
  }
  return data.subarray(start, end);
}

function mp3FrameLength(data: Uint8Array, at: number): number | null {
  if (at + 4 > data.byteLength || data[at] !== 0xff || (data[at + 1]! & 0xe0) !== 0xe0) return null;
  const version = (data[at + 1]! >> 3) & 0x03; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
  const layer = (data[at + 1]! >> 1) & 0x03; // 1 = Layer III
  if (version === 1 || layer !== 1) return null;
  const bitrate = (version === 3 ? BITRATES_V1 : BITRATES_V2)[data[at + 2]! >> 4];
  const sampleRate = SAMPLE_RATES[version]?.[(data[at + 2]! >> 2) & 0x03];
  if (!bitrate || !sampleRate) return null;
  const padding = (data[at + 2]! >> 1) & 0x01;
  return Math.floor(((version === 3 ? 144 : 72) * bitrate * 1000) / sampleRate) + padding;
}
