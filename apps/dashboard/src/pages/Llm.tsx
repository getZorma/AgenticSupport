import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@heroui/react";
import { CheckCircle2, PlugZap, XCircle } from "lucide-react";
import { api, errorMessage, SECRET_MASK, type LlmSettings, type LlmTestResult, type Settings } from "../api.ts";
import { ComboField, ErrorBox, Field, ConnectionOptions, Hint, hostIpError, Loading, NumberInput, PageHeader, SecretField, Section, withToast } from "../ui.tsx";

export function LlmPage() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["settings"], queryFn: () => api.get<Settings>("/settings") });
  const [form, setForm] = useState<LlmSettings>();
  const [test, setTest] = useState<LlmTestResult>();
  const [testError, setTestError] = useState<string>();
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reindexInfo, setReindexInfo] = useState(false);

  useEffect(() => {
    if (q.data && !form) setForm(q.data.llm);
  }, [q.data, form]);

  if (q.isPending || (!form && !q.isError)) return <Loading />;
  if (q.isError) return <ErrorBox error={q.error} />;
  const f = form!;
  const set = (patch: Partial<LlmSettings>) => setForm({ ...f, ...patch });
  const ipError = hostIpError(f.hostIp ?? "");
  const urlError = f.baseUrl && !/^https?:\/\/\S+$/.test(f.baseUrl) ? "Bitte eine vollständige URL mit http:// oder https:// angeben" : undefined;
  const models = test?.models ?? [];

  const runTest = async () => {
    setTesting(true);
    setTestError(undefined);
    setTest(undefined);
    try {
      setTest(
        await api.post<LlmTestResult>("/settings/llm/test", {
          baseUrl: f.baseUrl.trim(),
          apiKey: f.apiKey,
          hostIp: (f.hostIp ?? "").trim(),
          ignoreTlsErrors: f.ignoreTlsErrors ?? false,
          ...(f.chatModel ? { chatModel: f.chatModel } : {}),
          ...(f.embeddingModel ? { embeddingModel: f.embeddingModel } : {}),
        }),
      );
    } catch (err) {
      setTestError(errorMessage(err));
    } finally {
      setTesting(false);
    }
  };

  const save = async () => {
    setSaving(true);
    const res = await withToast(() => api.put<{ settings: Settings; reindex: boolean }>("/settings/llm", { ...f, baseUrl: f.baseUrl.trim(), hostIp: (f.hostIp ?? "").trim() }), "KI-Einstellungen gespeichert");
    setSaving(false);
    if (res) {
      qc.setQueryData(["settings"], res.settings);
      setForm(res.settings.llm);
      setReindexInfo(res.reindex);
      void qc.invalidateQueries({ queryKey: ["overview"] });
    }
  };

  const canSave = !!f.baseUrl && !urlError && !ipError && !!f.chatModel && !!f.embeddingModel && f.embeddingBatchSize >= 1;

  return (
    <>
      <PageHeader
        title="KI-Modelle"
        description="AgentHelper nutzt den KI-Endpunkt eures Unternehmens. Er muss OpenAI-kompatibel sein (z. B. vLLM, Ollama, LiteLLM, Azure OpenAI) und ein Chat- sowie ein Embedding-Modell anbieten."
      />

      {reindexInfo && (
        <div className="mb-6">
          <Hint tone="warning">
            Das Embedding-Modell hat sich geändert. Alle Dokumente werden jetzt im Hintergrund neu indexiert – bis dahin findet die Suche ggf. weniger.
          </Hint>
        </div>
      )}

      <Section title="Verbindung" description="Adresse und Zugangsschlüssel des KI-Endpunkts.">
        <div className="grid gap-4 md:grid-cols-2">
          <Field
            label="Endpunkt-URL"
            value={f.baseUrl}
            onChange={(v) => set({ baseUrl: v })}
            placeholder="https://ki.firma.de/v1"
            description="Meist endet die Adresse auf /v1."
            error={urlError}
            isRequired
          />
          <SecretField label="API-Key" mask={SECRET_MASK} value={f.apiKey} onChange={(v) => set({ apiKey: v })} placeholder="leer lassen, wenn nicht nötig" />
        </div>
        <div className="mt-4">
          <ConnectionOptions value={{ hostIp: f.hostIp ?? "", ignoreTlsErrors: f.ignoreTlsErrors ?? false }} onChange={set} url={f.baseUrl} />
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Button variant="secondary" onPress={runTest} isPending={testing} isDisabled={!f.baseUrl || !!urlError || !!ipError}>
            <PlugZap className="size-4" /> Verbindung testen
          </Button>
          {test && !test.modelsError && <span className="text-sm text-success">{test.models.length} Modelle gefunden</span>}
        </div>
        {testError && (
          <div className="mt-4">
            <ErrorBox error={testError} />
          </div>
        )}
        {test && (
          <ul className="mt-4 flex flex-col gap-2 text-sm">
            <TestLine ok={!test.modelsError} label="Modellliste abrufen" detail={test.modelsError ?? `${test.models.length} Modelle`} />
            {test.chat && <TestLine ok={test.chat.ok} label={`Chat-Modell „${f.chatModel}“`} detail={test.chat.error ?? `antwortet in ${(test.chat.ms / 1000).toFixed(1)} s`} />}
            {test.embedding && (
              <TestLine ok={test.embedding.ok} label={`Embedding-Modell „${f.embeddingModel}“`} detail={test.embedding.error ?? `${test.embedding.dimensions} Dimensionen`} />
            )}
          </ul>
        )}
      </Section>

      <Section title="Modelle" description={models.length ? "Aus der Liste wählen oder Namen frei eingeben." : "Tipp: Erst „Verbindung testen“, dann kannst du die Modelle aus einer Liste wählen."}>
        <div className="grid gap-4 md:grid-cols-2">
          <ComboField
            label="Chat-Modell"
            value={f.chatModel}
            onChange={(v) => set({ chatModel: v })}
            options={models}
            placeholder="z. B. gpt-4o, llama-3.3-70b"
            description="Standard für alle Agenten; pro Agent änderbar."
          />
          <ComboField
            label="Embedding-Modell"
            value={f.embeddingModel}
            onChange={(v) => set({ embeddingModel: v })}
            options={models}
            placeholder="z. B. bge-m3, text-embedding-3-small"
            description="Für die Wissenssuche. Ein Wechsel löst eine Neuindexierung aus."
          />
          <NumberInput label="Batch-Größe für Embeddings" value={f.embeddingBatchSize} onChange={(v) => set({ embeddingBatchSize: v })} min={1} max={512} description="Wie viele Textabschnitte pro Anfrage. Bei Fehlern verkleinern." />
        </div>
        {q.data.index && (
          <div className="mt-4">
            <Hint>
              Aktueller Suchindex: <strong>{q.data.index.model}</strong> mit {q.data.index.dimensions} Dimensionen, Suchsprache „{q.data.index.textSearch}“.
            </Hint>
          </div>
        )}
        <div className="mt-6 flex justify-end">
          <Button variant="primary" onPress={save} isPending={saving} isDisabled={!canSave}>
            Speichern
          </Button>
        </div>
        <p className="mt-2 text-right text-xs text-muted">Beim Speichern prüft AgentHelper das Embedding-Modell und erkennt die Dimension automatisch.</p>
      </Section>
    </>
  );
}

function TestLine({ ok, label, detail }: { ok: boolean; label: string; detail: string }) {
  return (
    <li className="flex items-start gap-2">
      {ok ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" /> : <XCircle className="mt-0.5 size-4 shrink-0 text-danger" />}
      <span>
        <span className="font-medium">{label}:</span> <span className={ok ? "text-muted" : "text-danger"}>{detail}</span>
      </span>
    </li>
  );
}
