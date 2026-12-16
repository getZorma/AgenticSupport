import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import {
  joinMp3,
  listSpeechModels,
  silentWav,
  speechFeatures,
  speechToPlainText,
  splitForSpeech,
  synthesizeSpeech,
  synthesizeWith,
  testSpeech,
  transcribeAudio,
  ttsCacheKey,
  SpeechNotConfiguredError,
  type SpeechConfig,
} from "../src/speech.ts";
import { llmSettingsSchema, speechSettingsSchema, type Settings, type SettingsStore } from "../src/settings.ts";

// ---- Markdown → Sprechtext ---------------------------------------------------------

test("Links werden zum Linktext, nackte URLs zu „Link“, Quellenmarker entfallen", () => {
  assert.equal(
    speechToPlainText("Der Server ist vpn.intern ([VPN-Zugang](https://wiki/vpn)). Mehr unter https://example.com/x [1, 2]."),
    "Der Server ist vpn.intern (VPN-Zugang). Mehr unter Link.",
  );
  assert.equal(speechToPlainText("Fußnote[^1] und Array a[7]"), "Fußnote und Array a[7]");
});

test("Code-Blöcke werden zu „(Codebeispiel)“, Inline-Code und Hervorhebungen verschwinden", () => {
  const md = "So geht's:\n\n```bash\nsudo apt update\nsudo apt upgrade\n```\n\nDann **neu starten** mit `reboot` – _fertig_.";
  assert.equal(speechToPlainText(md), "So geht's:\n\n(Codebeispiel)\n\nDann neu starten mit reboot – fertig.");
});

test("Überschriften und Listen werden zu Sätzen ohne Listenzeichen", () => {
  const md = "## Schritte\n\n- App öffnen\n- Verbinden!\n1. Erstens\n2) Zweitens\n> Zitat **wichtig**\n\n---\n\n![Logo](x.png)";
  assert.equal(speechToPlainText(md), "Schritte.\n\nApp öffnen.\nVerbinden!\n1. Erstens.\n2. Zweitens.\nZitat wichtig\n\nLogo");
});

test("Tabellen werden zeilenweise vorgelesen: „Spalte: Wert“", () => {
  const md = "Übersicht:\n\n| Dienst | Port |\n|---|:--:|\n| VPN | 51820 |\n| Mail | 25 |\n\nEnde.";
  assert.equal(speechToPlainText(md), "Übersicht:\n\nDienst: VPN, Port: 51820.\nDienst: Mail, Port: 25.\n\nEnde.");
});

// ---- Aufteilen langer Texte ----------------------------------------------------------

test("kurze Texte bleiben ein Stück", () => {
  assert.deepEqual(splitForSpeech("Hallo.\n\nWie geht's?"), ["Hallo.\n\nWie geht's?"]);
  assert.deepEqual(splitForSpeech("  \n\n "), []);
});

test("lange Texte werden an Satzgrenzen geteilt, kein Stück ist zu lang", () => {
  const text = Array.from({ length: 300 }, (_, i) => `Das ist Satz Nummer ${i}.`).join(" ");
  const chunks = splitForSpeech(text, 1000);
  assert.ok(chunks.length > 1);
  for (const c of chunks) {
    assert.ok(c.length <= 1000, `Stück zu lang: ${c.length}`);
    assert.match(c, /\.$/);
  }
  assert.equal(chunks.join(" ").replace(/\s+/g, " "), text);
});

test("überlange Sätze ohne Satzzeichen werden an Wortgrenzen geteilt", () => {
  const text = Array.from({ length: 500 }, () => "wort").join(" ");
  const chunks = splitForSpeech(text, 100);
  assert.ok(chunks.every((c) => c.length <= 100 && !c.startsWith(" ") && /^(wort ?)+$/.test(c)));
  assert.equal(chunks.join(" "), text);
});

// ---- Einstellungen und Feature-Erkennung -------------------------------------------------

const settings = (speech: Record<string, unknown> = {}, llm: Record<string, unknown> = {}): Settings =>
  ({ llm: llmSettingsSchema.parse(llm), speech: speechSettingsSchema.parse(speech) }) as Settings;

test("Standardwerte des Abschnitts speech", () => {
  const s = speechSettingsSchema.parse({});
  assert.deepEqual(s, {
    appEnabled: true, sttModel: "", sttLanguage: "de", ttsModel: "", ttsVoice: "alloy", ttsSpeed: 1, maxAudioMinutes: 60,
    baseUrl: "", apiKey: "", hostIp: "", ignoreTlsErrors: false,
  });
  assert.equal(speechSettingsSchema.safeParse({ ttsSpeed: 3 }).success, false);
  assert.equal(speechSettingsSchema.safeParse({ maxAudioMinutes: 181 }).success, false);
  assert.equal(speechSettingsSchema.safeParse({ sttLanguage: "deutsch" }).success, false);
});

test("Funktionen nur mit Modell und Endpunkt", () => {
  assert.deepEqual(speechFeatures(settings()), { speechToText: false, textToSpeech: false, maxAudioSeconds: 3600, maxAudioBytes: 25 * 1024 * 1024 });
  // Modell, aber kein Endpunkt
  assert.equal(speechFeatures(settings({ sttModel: "whisper-1" })).speechToText, false);
  // KI-Endpunkt reicht
  const viaLlm = speechFeatures(settings({ sttModel: "whisper-1", maxAudioMinutes: 10 }, { baseUrl: "http://llm/v1" }));
  assert.deepEqual([viaLlm.speechToText, viaLlm.textToSpeech, viaLlm.maxAudioSeconds], [true, false, 600]);
  // eigener Endpunkt
  assert.equal(speechFeatures(settings({ ttsModel: "tts-1", baseUrl: "http://kokoro/v1" })).textToSpeech, true);
});

test("Cache-Schlüssel ändert sich mit Stimme, Tempo, Modell und Endpunkt – nicht mit dem API-Key", () => {
  const base = settings({ ttsModel: "tts-1" }, { baseUrl: "http://llm/v1" });
  const key = ttsCacheKey(base);
  assert.equal(ttsCacheKey(settings({ ttsModel: "tts-1", apiKey: "x" }, { baseUrl: "http://llm/v1", apiKey: "y" })), key);
  for (const other of [
    settings({ ttsModel: "tts-1", ttsVoice: "nova" }, { baseUrl: "http://llm/v1" }),
    settings({ ttsModel: "tts-1", ttsSpeed: 1.25 }, { baseUrl: "http://llm/v1" }),
    settings({ ttsModel: "tts-1-hd" }, { baseUrl: "http://llm/v1" }),
    settings({ ttsModel: "tts-1", baseUrl: "http://kokoro/v1" }, { baseUrl: "http://llm/v1" }),
  ]) assert.notEqual(ttsCacheKey(other), key);
});

// ---- MP3 ------------------------------------------------------------------------------

/** MPEG-1 Layer III, 32 kbit/s, 44,1 kHz, mono: 104 Byte je Rahmen. */
const frame = (marker = "") => {
  const f = Buffer.alloc(104);
  f.set([0xff, 0xfb, 0x10, 0xc0]);
  f.write(marker, 21, "latin1");
  return f;
};
const id3 = () => Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 5]), Buffer.alloc(5)]);

test("MP3-Teile: ID3-Tags und Xing/Info-Rahmen werden beim Aneinanderhängen entfernt", () => {
  const part = new Uint8Array(Buffer.concat([id3(), frame("Info"), frame(), frame()]));
  assert.equal(joinMp3([part]), part); // ein Teil bleibt unverändert
  const joined = joinMp3([part, part]);
  assert.equal(joined.byteLength, 4 * 104);
  assert.deepEqual([...joined.subarray(0, 2)], [0xff, 0xfb]);
});

// ---- Transkription und Synthese gegen einen lokalen Fake-Endpunkt ----------------------------

type Seen = { url: string; auth?: string; contentType?: string; body: Buffer };
const seen: Seen[] = [];
const MP3 = Buffer.concat([id3(), frame("Xing"), frame(), frame()]);

const server = createServer(async (req: IncomingMessage, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = Buffer.concat(chunks);
  seen.push({ url: req.url ?? "", auth: req.headers.authorization, contentType: req.headers["content-type"], body });
  if (req.url === "/v1/audio/transcriptions") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ text: "  Das ist eine Testaufnahme. " }));
  }
  if (req.url?.startsWith("/v1/models")) {
    // wie LLM Hub: Audio-Modelle mit Operationen und Stimmen, dazu Einträge ohne media-Angaben
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(
      JSON.stringify({
        object: "list",
        data: [
          { id: "vorlesen", object: "model", media: { operations: ["audio.speech"], capabilities: { voices: ["alloy", "nova"] } } },
          { id: "zuhoeren", object: "model", media: { operations: ["audio.transcription", "audio.translation"], capabilities: { voices: null } } },
          { id: "Systran/faster-whisper-large-v3", object: "model" },
          { id: "kokoro", object: "model" },
          { id: "llama-3.3-70b", object: "model" },
        ],
      }),
    );
  }
  if (req.url === "/v1/audio/speech" && JSON.parse(body.toString()).model === "gibt-es-nicht") {
    res.writeHead(404, { "content-type": "application/json" });
    return res.end(JSON.stringify({ error: { message: "no deployment for model", type: "not_found_error", param: "model", code: "model_not_found" } }));
  }
  if (req.url === "/v1/audio/speech") {
    res.writeHead(200, { "content-type": "audio/mpeg" });
    return res.end(MP3);
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message: "not found" } }));
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
after(() => server.close());
const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
const storeOf = (s: Settings) => ({ get: () => s }) as unknown as SettingsStore;

test("transcribeAudio schickt Datei, Modell und Sprache an den eigenen Endpunkt", async () => {
  seen.length = 0;
  const s = settings({ sttModel: "whisper-1", baseUrl, apiKey: "geheim" }, { baseUrl: "http://nicht-genutzt/v1", apiKey: "llm" });
  const text = await transcribeAudio(storeOf(s), { data: silentWav(), filename: "aufnahme.m4a", mimeType: "audio/mp4" });
  assert.equal(text, "Das ist eine Testaufnahme.");
  const req = seen[0]!;
  assert.equal(req.url, "/v1/audio/transcriptions");
  assert.equal(req.auth, "Bearer geheim");
  assert.match(req.contentType ?? "", /^multipart\/form-data/);
  const form = req.body.toString("latin1");
  assert.match(form, /filename="aufnahme\.m4a"/);
  assert.match(form, /Content-Type: audio\/mp4/i);
  assert.match(form, /name="model"\r\n\r\nwhisper-1\r\n/);
  assert.match(form, /name="language"\r\n\r\nde\r\n/);
});

test("ohne Sprache wird keine mitgeschickt; ohne Modell gibt es SpeechNotConfiguredError", async () => {
  seen.length = 0;
  await transcribeAudio(storeOf(settings({ sttModel: "whisper-1", sttLanguage: "" }, { baseUrl })), { data: silentWav(), filename: "a.wav", mimeType: "audio/wav" });
  assert.doesNotMatch(seen[0]!.body.toString("latin1"), /name="language"/);
  await assert.rejects(transcribeAudio(storeOf(settings({}, { baseUrl })), { data: silentWav(), filename: "a.wav", mimeType: "audio/wav" }), SpeechNotConfiguredError);
  await assert.rejects(synthesizeSpeech(storeOf(settings({ ttsModel: "tts-1" })), "Hallo"), SpeechNotConfiguredError);
});

test("synthesizeSpeech nutzt den KI-Endpunkt, schickt Stimme/Tempo und hängt lange Texte aneinander", async () => {
  seen.length = 0;
  const s = settings({ ttsModel: "tts-1", ttsVoice: "nova", ttsSpeed: 1.5 }, { baseUrl, apiKey: "llm-key" });
  const short = await synthesizeSpeech(storeOf(s), "Hallo Welt.");
  assert.equal(short.mimeType, "audio/mpeg");
  assert.deepEqual(Buffer.from(short.audio), MP3);
  const req = JSON.parse(seen[0]!.body.toString());
  assert.deepEqual(req, { model: "tts-1", voice: "nova", input: "Hallo Welt.", speed: 1.5, response_format: "mp3" });
  assert.equal(seen[0]!.auth, "Bearer llm-key");

  seen.length = 0;
  const long = Array.from({ length: 400 }, (_, i) => `Das ist Satz Nummer ${i} in einem langen Text.`).join(" ");
  const res = await synthesizeWith(s, long);
  assert.equal(seen.length, splitForSpeech(long).length);
  assert.ok(seen.length >= 5);
  for (const r of seen) assert.ok(JSON.parse(r.body.toString()).input.length <= 4000);
  // je Teil bleiben die zwei Audio-Rahmen, ID3 und Xing fallen weg
  assert.equal(res.audio.byteLength, seen.length * 2 * 104);
});

test("Verbindungstest: TTS-Audio wird transkribiert, ohne Modell null, Fehler auf Deutsch", async () => {
  const cfg: SpeechConfig = settings({ sttModel: "whisper-1", ttsModel: "tts-1" }, { baseUrl });
  assert.deepEqual(await testSpeech(cfg), { tts: { ok: true, bytes: MP3.length }, stt: { ok: true, sample: "Das ist eine Testaufnahme." } });
  assert.deepEqual(await testSpeech(settings({}, { baseUrl })), { stt: null, tts: null });

  seen.length = 0;
  const sttOnly = await testSpeech(settings({ sttModel: "whisper-1" }, { baseUrl }));
  assert.deepEqual(sttOnly, { stt: { ok: true, sample: "Das ist eine Testaufnahme." }, tts: null });
  assert.match(seen[0]!.body.toString("latin1"), /filename="test\.wav"/);

  const notFound = await testSpeech(settings({ ttsModel: "tts-1", baseUrl: baseUrl.replace(/\/v1$/, "/falsch") }));
  assert.equal(notFound.tts?.ok, false);
  assert.match(notFound.tts?.error ?? "", /^Nicht gefunden/);

  const down = await testSpeech(settings({ sttModel: "whisper-1", baseUrl: "http://127.0.0.1:1/v1" }), 5000);
  assert.match(down.stt?.error ?? "", /nicht erreichbar/);
});

test("Sprachmodelle: LLM-Hub-Angaben (Operationen, Stimmen), sonst Einordnung nach dem Namen", async () => {
  seen.length = 0;
  const models = await listSpeechModels(settings({ baseUrl }));
  assert.match(seen[0]!.url, /^\/v1\/models\?output_modalities=audio$/);
  assert.deepEqual(models, {
    stt: ["Systran/faster-whisper-large-v3", "zuhoeren"],
    tts: ["kokoro", "vorlesen"],
    voices: { vorlesen: ["alloy", "nova"] },
  });
  await assert.rejects(listSpeechModels(settings()), /Kein Endpunkt/);
});

test("Unbekanntes Modell: Fehler nennt die Meldung des Servers", async () => {
  const res = await testSpeech(settings({ ttsModel: "gibt-es-nicht", baseUrl }));
  assert.equal(res.tts?.ok, false);
  assert.match(res.tts?.error ?? "", /^Nicht gefunden – das Modell gibt es auf dem Endpunkt nicht \(Server: „no deployment for model“\)/);
});
