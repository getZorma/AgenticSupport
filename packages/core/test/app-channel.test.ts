import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { appAudioFile, appTtsFile, audioMimeType, recordingMessage, toAppMessage, toAppUser, type AppMessageRow } from "../src/app-channel.ts";

const row = (patch: Partial<AppMessageRow> = {}): AppMessageRow => ({
  id: "1234",
  role: "assistant",
  content: "Hallo **Anna**",
  displayText: null,
  createdAt: new Date("2026-12-14T09:30:00.000Z"),
  clientId: null,
  agentSlug: "assistent",
  agentName: "Assistent",
  sources: null,
  audio: null,
  confirmations: null,
  ...patch,
});

test("Nachricht für die App: Form laut Vertrag", () => {
  assert.deepEqual(toAppMessage(row()), {
    id: "1234",
    role: "assistant",
    text: "Hallo **Anna**",
    createdAt: "2026-12-14T09:30:00.000Z",
    clientId: null,
    agent: { slug: "assistent", name: "Assistent" },
    sources: [],
    audio: null,
    confirmations: [],
  });
  const sources = [{ title: "VPN-Anleitung", uri: "https://wiki/vpn", space: "IT" }];
  assert.deepEqual(toAppMessage(row({ sources })).sources, sources);
  // Antwort ohne Agentenlauf (Befehl) bzw. Agent inzwischen gelöscht
  assert.equal(toAppMessage(row({ agentSlug: null, agentName: null })).agent, null);
});

test("Nutzernachricht: angezeigter Text, kein Agent, Audio ohne interne Angaben", () => {
  const audio = { id: "7f4df3d5-58a4-4c1a-9d5e-6a3b3a1f0c11", kind: "recording" as const, durationMs: 65_000, transcript: "Erstens …", mimeType: "audio/mp4", bytes: 1234, note: "Fass zusammen" };
  const m = toAppMessage(row({ role: "user", content: "[Audioaufnahme, 01:05, automatisch transkribiert]\n…", displayText: "Fass zusammen", audio, clientId: "c-1" }));
  assert.deepEqual([m.text, m.agent, m.clientId], ["Fass zusammen", null, "c-1"]);
  // Die clientId gehört nur an Nutzernachrichten
  assert.equal(toAppMessage(row({ clientId: "c-1" })).clientId, null);
  assert.deepEqual(m.audio, { id: audio.id, durationMs: 65_000, kind: "recording", transcript: "Erstens …" });
});

test("offene Bestätigungen bekommen die festen Button-Texte und einen ISO-Zeitpunkt", () => {
  const m = toAppMessage(row({ confirmations: [{ id: "c1", text: "🔐 **Bitte bestätigen:** stop", expiresAt: "2026-12-14T10:45:00.123456+01:00" }] }));
  assert.deepEqual(m.confirmations, [{ id: "c1", text: "🔐 **Bitte bestätigen:** stop", approveLabel: "Bestätigen", denyLabel: "Abbrechen", expiresAt: "2026-12-14T09:45:00.123Z" }]);
  // Ausdrückliche Freigabe (Antworten und Anfragen an andere Agenten): „Freigeben“ wie in den anderen Kanälen, samt Kennung
  const explicit = toAppMessage(row({ confirmations: [{ id: "3fa9c1d2-0000-4000-8000-000000000000", text: "🔐 **Bitte freigeben:** Antwort an Anna", expiresAt: "2026-12-14T09:45:00.000Z", explicit: true }] }));
  assert.deepEqual(explicit.confirmations, [
    { id: "3fa9c1d2-0000-4000-8000-000000000000", text: "🔐 **Bitte freigeben:** Antwort an Anna", approveLabel: "Freigeben", denyLabel: "Abbrechen", expiresAt: "2026-12-14T09:45:00.000Z", approveText: "freigeben 3fa9c1" },
  ]);
  assert.equal(toAppMessage(row({ confirmations: [{ id: "c2", text: "x", expiresAt: "2026-12-14T09:45:00.000Z", explicit: false }] })).confirmations[0]!.approveLabel, "Bestätigen");
});

test("Nutzer ohne E-Mail bekommt einen leeren String", () => {
  assert.deepEqual(toAppUser({ id: "u1", displayName: "Anna", email: null }), { id: "u1", displayName: "Anna", email: "" });
});

test("Audioformate: Vertragstypen, gängige Varianten, Dateiendung als Rückfall", () => {
  assert.equal(audioMimeType("audio/mp4", "a.m4a"), "audio/mp4");
  assert.equal(audioMimeType("audio/x-m4a", "a.m4a"), "audio/mp4");
  assert.equal(audioMimeType("Audio/WebM; codecs=opus", "a"), "audio/webm");
  assert.equal(audioMimeType("audio/mp3", "a.mp3"), "audio/mpeg");
  assert.equal(audioMimeType("audio/x-wav", "a.wav"), "audio/wav");
  assert.equal(audioMimeType("audio/ogg", "a.ogg"), "audio/ogg");
  assert.equal(audioMimeType("", "aufnahme.M4A"), "audio/mp4");
  assert.equal(audioMimeType("application/octet-stream", "a.ogg"), "audio/ogg");
  assert.equal(audioMimeType("application/octet-stream", "a.exe"), undefined);
  assert.equal(audioMimeType("video/quicktime", "a.m4a"), undefined, "ein ausdrücklich anderer Typ wird nicht über die Endung gerettet");
  assert.equal(audioMimeType("audio/flac", "a.flac"), undefined);
});

test("Dateiablage unter dem Upload-Verzeichnis", () => {
  assert.equal(appAudioFile("/data/uploads", { id: "abc", mimeType: "audio/mp4" }), join("/data/uploads", "app-audio", "abc.m4a"));
  assert.equal(appAudioFile("/data/uploads", { id: "abc", mimeType: "audio/webm" }), join("/data/uploads", "app-audio", "abc.webm"));
  assert.equal(appTtsFile("/data/uploads", "1234", "k1"), join("/data/uploads", "app-tts", "1234-k1.mp3"));
});

test("Aufnahme für den Agenten: Kennzeichnung, Notiz oder Standardbitte, Transkript", () => {
  assert.equal(
    recordingMessage({ durationMs: 65_400, transcript: "Erstens das Budget.", note: "  Fass das bitte zusammen " }),
    "[Audioaufnahme, 01:05, automatisch transkribiert]\nFass das bitte zusammen\n\nTranskript:\nErstens das Budget.",
  );
  const plain = recordingMessage({ durationMs: 75 * 60_000 + 12_000, transcript: "Lang." });
  assert.match(plain, /^\[Audioaufnahme, 75:12, automatisch transkribiert\]\nBitte verarbeite die Aufnahme sinnvoll: .+\n\nTranskript:\nLang\.$/);
  assert.match(recordingMessage({ durationMs: 0, transcript: "x", note: "   " }), /Bitte verarbeite/);
});
