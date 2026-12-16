import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { Button } from "@heroui/react";
import { Check, CheckCircle2, Flag, ListRestart, Mic, PlugZap, Volume2, XCircle } from "lucide-react";
import { api, errorMessage, SECRET_MASK, type MessageReport, type Settings, type SpeechModels, type SpeechSettings, type SpeechTestResult } from "../api.ts";
import { ComboField, ConfirmButton, ConnectionOptions, CopyButton, ErrorBox, Field, formatDate, Hint, hostIpError, Loading, NumberInput, PageHeader, SecretField, Section, SwitchField, tryToast, withToast } from "../ui.tsx";

const STT_MODELS = ["whisper-1", "gpt-4o-transcribe", "gpt-4o-mini-transcribe", "Systran/faster-whisper-large-v3"];
const TTS_MODELS = ["tts-1", "tts-1-hd", "gpt-4o-mini-tts", "kokoro"];
const TTS_VOICES = ["alloy", "ash", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "af_heart"];
const LANGUAGES = ["de", "en", "fr", "es", "it", "nl", "pl", "tr"];

const EMPTY: SpeechSettings = {
  appEnabled: true,
  sttModel: "",
  sttLanguage: "de",
  ttsModel: "",
  ttsVoice: "alloy",
  ttsSpeed: 1,
  maxAudioMinutes: 60,
  baseUrl: "",
  apiKey: "",
  hostIp: "",
  ignoreTlsErrors: false,
};

export function SpeechPage() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["settings"], queryFn: () => api.get<Settings>("/settings") });
  const [form, setForm] = useState<SpeechSettings>();
  const [test, setTest] = useState<SpeechTestResult>();
  const [testError, setTestError] = useState<string>();
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [models, setModels] = useState<SpeechModels>();
  const [loadingModels, setLoadingModels] = useState(false);
  const autoLoaded = useRef(false);

  useEffect(() => {
    if (q.data && !form) setForm({ ...EMPTY, ...q.data.speech });
  }, [q.data, form]);

  // Beim Öffnen einmal die Modelle des gespeicherten Endpunkts holen
  useEffect(() => {
    if (!form || !q.data || autoLoaded.current) return;
    autoLoaded.current = true;
    if (form.baseUrl.trim() || q.data.llm.baseUrl) void loadModels(form);
  }, [form, q.data]);

  if (q.isPending || (!form && !q.isError)) return <Loading />;
  if (q.isError) return <ErrorBox error={q.error} />;
  const f = form!;
  const set = (patch: Partial<SpeechSettings>) => setForm({ ...f, ...patch });

  const customEndpoint = f.baseUrl.trim() !== "";
  const urlError = customEndpoint && !/^https?:\/\/\S+$/.test(f.baseUrl.trim()) ? "Bitte eine vollständige URL mit http:// oder https:// angeben" : undefined;
  const ipError = customEndpoint ? hostIpError(f.hostIp ?? "") : undefined;
  const llmConfigured = !!q.data.llm.baseUrl;
  const speedInvalid = Number.isNaN(f.ttsSpeed) || f.ttsSpeed < 0.5 || f.ttsSpeed > 2;
  const minutesInvalid = Number.isNaN(f.maxAudioMinutes) || f.maxAudioMinutes < 1 || f.maxAudioMinutes > 180;
  const canSave = !urlError && !ipError && !speedInvalid && !minutesInvalid;
  const canTest = canSave && (!!f.sttModel.trim() || !!f.ttsModel.trim()) && (customEndpoint || llmConfigured);

  // Ohne eigenen Endpunkt zählen Adresse, Schlüssel und Verbindungsoptionen des KI-Endpunkts
  const payload = (): SpeechSettings => payloadOf(f);
  function payloadOf(f: SpeechSettings): SpeechSettings {
    const custom = f.baseUrl.trim() !== "";
    return {
      ...f,
      sttModel: f.sttModel.trim(),
      sttLanguage: f.sttLanguage.trim(),
      ttsModel: f.ttsModel.trim(),
      ttsVoice: f.ttsVoice.trim(),
      baseUrl: f.baseUrl.trim(),
      hostIp: custom ? (f.hostIp ?? "").trim() : "",
      ignoreTlsErrors: custom ? (f.ignoreTlsErrors ?? false) : false,
      apiKey: custom ? f.apiKey : "",
    };
  }

  // Vom Endpunkt gemeldete Modelle und Stimmen; sonst die bekannten Vorschläge
  const sttOptions = models?.stt.length ? models.stt : STT_MODELS;
  const ttsOptions = models?.tts.length ? models.tts : TTS_MODELS;
  const voiceOptions = models?.voices[f.ttsModel.trim()] ?? TTS_VOICES;
  const unknownModel = (name: string, list?: string[]) =>
    name.trim() && list?.length && !list.includes(name.trim()) ? <span className="mt-1 block text-warning">Der Endpunkt meldet kein Modell „{name.trim()}“.</span> : null;

  async function loadModels(current: SpeechSettings) {
    setLoadingModels(true);
    try {
      setModels(await api.post<SpeechModels>("/settings/speech/models", payloadOf(current)));
    } catch (err) {
      setModels({ stt: [], tts: [], voices: {}, error: errorMessage(err) });
    } finally {
      setLoadingModels(false);
    }
  }

  const runTest = async () => {
    setTesting(true);
    setTestError(undefined);
    setTest(undefined);
    try {
      setTest(await api.post<SpeechTestResult>("/settings/speech/test", payload()));
    } catch (err) {
      setTestError(errorMessage(err));
    } finally {
      setTesting(false);
    }
  };

  const save = async () => {
    setSaving(true);
    const res = await withToast(async () => ({ body: await api.put<{ settings?: Settings } | undefined>("/settings/speech", payload()) }), "Einstellungen gespeichert");
    setSaving(false);
    if (!res) return;
    if (res.body?.settings) {
      qc.setQueryData(["settings"], res.body.settings);
      setForm({ ...EMPTY, ...res.body.settings.speech });
    } else {
      await qc.invalidateQueries({ queryKey: ["settings"] });
      setForm(undefined);
    }
  };

  return (
    <>
      <PageHeader
        title="Sprache & App"
        description="Hier schaltest du die Mobile App frei und richtest Spracherkennung (Sprachnachrichten, Diktat, Aufnahmen) und Sprachausgabe (Vorlesen) ein. Die App ist ein Kanal wie Telegram: Agenten und Wissen kommen aus AgentHelper."
      />

      <Section title="Mobile App" description="Nutzer chatten per App mit den Agenten, schicken Sprachnachrichten und nehmen Besprechungen auf.">
        <SwitchField
          label="Mobile App erlauben"
          description="Aus: Anmeldungen und alle laufenden Sitzungen der App werden abgewiesen."
          isSelected={f.appEnabled}
          onChange={(appEnabled) => set({ appEnabled })}
        />
        <div className="mt-6">
          <AppLoginInfo />
        </div>
      </Section>

      <Section
        title="Spracherkennung"
        description={
          <>
            Wandelt Sprachnachrichten, Diktat und Aufnahmen aus der App in Text um. Leer = aus. Der Endpunkt muss die OpenAI-Route <code>/v1/audio/transcriptions</code> anbieten.
          </>
        }
      >
        <div className="grid gap-4 md:grid-cols-2">
          <ComboField
            label="Modell"
            value={f.sttModel}
            onChange={(sttModel) => set({ sttModel })}
            options={sttOptions}
            placeholder="z. B. whisper-1"
            description={
              <>
                OpenAI: whisper-1 oder gpt-4o-transcribe. On-Premise z. B. mit Speaches oder faster-whisper-server: der dort geladene Modellname. Bei LLM Hub: der dort angelegte Modellname.
                {unknownModel(f.sttModel, models?.stt)}
              </>
            }
          />
          <ComboField
            label="Sprache"
            value={f.sttLanguage}
            onChange={(sttLanguage) => set({ sttLanguage })}
            options={LANGUAGES}
            placeholder="de"
            description="Zweibuchstabiger Sprachcode (ISO 639-1). Leer = automatisch erkennen – das ist langsamer und bei kurzen Sätzen unsicherer."
          />
          <NumberInput
            label="Maximale Länge einer Aufnahme (Minuten)"
            value={f.maxAudioMinutes}
            onChange={(maxAudioMinutes) => set({ maxAudioMinutes })}
            min={1}
            max={180}
            description="Längere Aufnahmen lehnt der Server ab. Außerdem gilt das Größenlimit des Sprachdienstes (OpenAI: 25 MB je Datei)."
          />
        </div>
      </Section>

      <Section
        title="Sprachausgabe"
        description={
          <>
            Liest Antworten in der App vor. Leer = aus. Der Endpunkt muss die OpenAI-Route <code>/v1/audio/speech</code> anbieten.
          </>
        }
      >
        <div className="grid gap-4 md:grid-cols-2">
          <ComboField
            label="Modell"
            value={f.ttsModel}
            onChange={(ttsModel) => set({ ttsModel })}
            options={ttsOptions}
            placeholder="z. B. tts-1"
            description={
              <>
                OpenAI: tts-1 oder gpt-4o-mini-tts. On-Premise z. B. Kokoro-FastAPI (kokoro) oder Speaches. Bei LLM Hub: der dort angelegte Modellname.
                {unknownModel(f.ttsModel, models?.tts)}
              </>
            }
          />
          <ComboField
            label="Stimme"
            value={f.ttsVoice}
            onChange={(ttsVoice) => set({ ttsVoice })}
            options={voiceOptions}
            placeholder="alloy"
            description="OpenAI: alloy, nova, onyx … Andere Dienste nennen ihre eigenen Stimmen, z. B. af_heart bei Kokoro."
          />
          <NumberInput label="Sprechtempo" value={f.ttsSpeed} onChange={(ttsSpeed) => set({ ttsSpeed })} min={0.5} max={2} description="1 = normal, 0,5 = halb so schnell, 2 = doppelt so schnell." />
        </div>
      </Section>

      <Section
        title="Eigener Endpunkt (optional)"
        description="Für Spracherkennung und Sprachausgabe gilt der KI-Endpunkt aus „KI-Modelle“. Trägst du hier eine Adresse ein, nutzen beide stattdessen diesen Dienst, z. B. einen lokalen Speaches- oder Kokoro-Server."
      >
        {!customEndpoint && !llmConfigured && (
          <div className="mb-4">
            <Hint tone="warning">
              Es ist noch kein KI-Endpunkt eingerichtet. Trage hier einen Sprach-Endpunkt ein oder richte zuerst <Link to="/ki" className="underline">KI-Modelle</Link> ein.
            </Hint>
          </div>
        )}
        <div className="grid gap-4 md:grid-cols-2">
          <Field
            label="Endpunkt-URL"
            value={f.baseUrl}
            onChange={(baseUrl) => set({ baseUrl })}
            placeholder="leer = KI-Endpunkt aus „KI-Modelle“"
            description="Meist endet die Adresse auf /v1, z. B. http://speaches:8000/v1 – bei LLM Hub auf /api/v1."
            error={urlError}
          />
          <SecretField
            label="API-Key"
            mask={SECRET_MASK}
            value={f.apiKey}
            onChange={(apiKey) => set({ apiKey })}
            placeholder="leer lassen, wenn nicht nötig"
            isDisabled={!customEndpoint}
          />
        </div>
        {customEndpoint && (
          <div className="mt-4">
            <ConnectionOptions value={{ hostIp: f.hostIp ?? "", ignoreTlsErrors: f.ignoreTlsErrors ?? false }} onChange={set} url={f.baseUrl} />
          </div>
        )}
        <div className="mt-4 flex flex-wrap items-center gap-3 text-sm">
          <Button variant="secondary" onPress={() => loadModels(f)} isPending={loadingModels} isDisabled={!!urlError || !!ipError || (!customEndpoint && !llmConfigured)}>
            <ListRestart className="size-4" /> Modelle abrufen
          </Button>
          {models &&
            (models.error ? (
              <span className="text-danger">{models.error}</span>
            ) : models.stt.length || models.tts.length ? (
              <span className="text-muted">
                Der Endpunkt bietet {models.stt.length} Modell{models.stt.length === 1 ? "" : "e"} für die Spracherkennung und {models.tts.length} für die Sprachausgabe – sie stehen oben zur Auswahl.
              </span>
            ) : (
              <span className="text-muted">Der Endpunkt meldet keine Sprachmodelle. Trag die Namen von Hand ein.</span>
            ))}
        </div>
      </Section>

      <Section title="Prüfen und speichern" description="Der Test schickt einen kurzen Beispielton an die Spracherkennung und lässt die Sprachausgabe einen Satz sprechen. Es wird nichts gespeichert.">
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="secondary" onPress={runTest} isPending={testing} isDisabled={!canTest}>
            <PlugZap className="size-4" /> Verbindung testen
          </Button>
          {!canTest && !f.sttModel.trim() && !f.ttsModel.trim() && <span className="text-sm text-muted">Trage zuerst ein Modell ein.</span>}
        </div>
        {testError && (
          <div className="mt-4">
            <ErrorBox error={testError} />
          </div>
        )}
        {test && (
          <ul className="mt-4 flex flex-col gap-2 text-sm">
            {test.stt && (
              <TestLine
                icon={<Mic className="size-4" />}
                ok={test.stt.ok}
                label={`Spracherkennung „${f.sttModel}“`}
                detail={test.stt.error ?? (test.stt.sample ? `funktioniert, erkannt: „${test.stt.sample}“` : "funktioniert")}
              />
            )}
            {test.tts && (
              <TestLine
                icon={<Volume2 className="size-4" />}
                ok={test.tts.ok}
                label={`Sprachausgabe „${f.ttsModel}“`}
                detail={test.tts.error ?? (test.tts.bytes ? `funktioniert, ${formatBytes(test.tts.bytes)} Audio erhalten` : "funktioniert")}
              />
            )}
            {!test.stt && !test.tts && <li className="text-muted">Nichts zu testen – es ist weder ein Spracherkennungs- noch ein Sprachausgabe-Modell eingetragen.</li>}
          </ul>
        )}
        <div className="mt-6 flex justify-end">
          <Button variant="primary" onPress={save} isPending={saving} isDisabled={!canSave}>
            Speichern
          </Button>
        </div>
      </Section>

      <MessageReports />
    </>
  );
}

/**
 * Antworten, die Nutzer in der App gemeldet haben (lange auf die Antwort drücken › „Antwort melden“). Google Play
 * verlangt für KI-Inhalte eine Meldemöglichkeit; die Meldungen helfen, Anweisungen und Wissen der Agenten zu verbessern.
 */
function MessageReports() {
  const qc = useQueryClient();
  const reports = useQuery({ queryKey: ["message-reports"], queryFn: () => api.get<MessageReport[]>("/message-reports") });
  const done = async (r: MessageReport) => {
    if (await tryToast(() => api.del(`/message-reports/${r.id}`), "Meldung erledigt")) await qc.invalidateQueries({ queryKey: ["message-reports"] });
  };

  return (
    <Section
      title="Gemeldete Antworten"
      description="Antworten, die Nutzer in der App als anstößig oder falsch gemeldet haben. Prüfe Anweisungen und Wissen des Agenten und markiere die Meldung danach als erledigt."
    >
      {reports.isPending ? (
        <Loading />
      ) : reports.isError ? (
        <ErrorBox error={reports.error} />
      ) : reports.data.length === 0 ? (
        <p className="text-sm text-muted">Keine offenen Meldungen.</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {reports.data.map((r) => (
            <li key={r.id} className="rounded-lg border border-border px-4 py-3 text-sm">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex min-w-0 items-start gap-2">
                  <Flag className="mt-0.5 size-4 shrink-0 text-danger" strokeWidth={1.5} aria-hidden />
                  <div className="min-w-0">
                    <div className="font-medium">{r.reason ? `„${r.reason}“` : "Ohne Begründung"}</div>
                    <div className="text-xs text-muted">
                      {r.userName}
                      {r.userEmail ? ` (${r.userEmail})` : ""} · {r.agentName ?? "ohne Agent"} · {formatDate(r.createdAt)}
                    </div>
                  </div>
                </div>
                <ConfirmButton
                  title="Meldung erledigt?"
                  body="Die Meldung verschwindet aus der Liste. Die Antwort selbst bleibt im Verlauf der Person."
                  confirmLabel="Erledigt"
                  onConfirm={() => done(r)}
                >
                  <Check className="size-4" /> Erledigt
                </ConfirmButton>
              </div>
              {r.question && (
                <div className="mt-3">
                  <div className="text-xs text-muted">Frage</div>
                  <p className="whitespace-pre-wrap break-words">{r.question}</p>
                </div>
              )}
              <div className="mt-2">
                <div className="text-xs text-muted">Gemeldete Antwort</div>
                <p className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded bg-surface-secondary px-3 py-2">{r.content}</p>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/** So melden sich Nutzer in der App an – die Adresse ist die, unter der du gerade das Dashboard geöffnet hast. */
function AppLoginInfo() {
  const origin = window.location.origin;
  const insecure = window.location.protocol !== "https:";
  return (
    <div className="rounded-xl border border-border bg-surface-secondary px-4 py-4 text-sm">
      <div className="font-medium text-foreground">So melden sich Nutzer in der App an</div>
      <dl className="mt-3 grid grid-cols-[max-content_1fr] items-center gap-x-4 gap-y-2">
        <dt className="text-muted">Server-Adresse</dt>
        <dd className="flex flex-wrap items-center gap-2">
          <code className="rounded bg-surface px-1.5 py-0.5 break-all">{origin}</code>
          <CopyButton text={origin} />
        </dd>
        <dt className="text-muted">Benutzername</dt>
        <dd>die E-Mail-Adresse des Nutzers</dd>
        <dt className="text-muted">Passwort</dt>
        <dd>das Passwort, das du unter <Link to="/nutzer" className="underline">Nutzer &amp; Gruppen</Link> vergibst</dd>
      </dl>
      <p className="mt-3 text-muted">
        Die Server-Adresse ist die öffentliche Adresse des Dashboards. Die App erreicht den Server nur aus dem Internet oder per VPN – ist das Dashboard dort unter einer anderen Adresse erreichbar, nimm diese.
      </p>
      {insecure && (
        <div className="mt-3">
          <Hint tone="warning">Du hast das Dashboard ohne HTTPS geöffnet. Passwörter und Audio laufen dann unverschlüsselt durchs Netz – für die App unbedingt HTTPS per Reverse Proxy einrichten.</Hint>
        </div>
      )}
    </div>
  );
}

function TestLine({ ok, icon, label, detail }: { ok: boolean; icon: ReactNode; label: string; detail: string }) {
  return (
    <li className="flex items-start gap-2">
      {ok ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" /> : <XCircle className="mt-0.5 size-4 shrink-0 text-danger" />}
      <span>
        <span className="mr-1 inline-block align-text-bottom text-muted">{icon}</span>
        <span className="font-medium">{label}:</span> <span className={ok ? "text-muted" : "text-danger"}>{detail}</span>
      </span>
    </li>
  );
}

const formatBytes = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
