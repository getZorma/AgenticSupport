import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@heroui/react";
import { api, type Agent, type ChatSettings, type KnowledgeSettings, type Settings } from "../api.ts";
import { ComboField, ErrorBox, Field, Hint, Loading, NumberInput, PageHeader, Section, SelectField, SwitchField, withToast } from "../ui.tsx";

const LANGUAGES = [
  { id: "german", label: "Deutsch" },
  { id: "english", label: "Englisch" },
  { id: "french", label: "Französisch" },
  { id: "spanish", label: "Spanisch" },
  { id: "italian", label: "Italienisch" },
  { id: "dutch", label: "Niederländisch" },
  { id: "simple", label: "Sprachneutral", description: "ohne Wortstamm-Erkennung, für gemischte Sprachen" },
];

const SYNC = [
  { id: "*/15 * * * *", label: "alle 15 Minuten" },
  { id: "*/30 * * * *", label: "alle 30 Minuten" },
  { id: "0 * * * *", label: "stündlich" },
  { id: "0 */6 * * *", label: "alle 6 Stunden" },
  { id: "0 3 * * *", label: "täglich um 3 Uhr" },
];

const TIME_ZONES: string[] = (() => {
  try {
    const zones = Intl.supportedValuesOf("timeZone");
    return zones.includes("UTC") ? zones : [...zones, "UTC"];
  } catch {
    return ["Europe/Berlin", "Europe/Vienna", "Europe/Zurich", "UTC"];
  }
})();

export function SettingsPage() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["settings"], queryFn: () => api.get<Settings>("/settings") });
  const agents = useQuery({ queryKey: ["agents"], queryFn: () => api.get<Agent[]>("/agents") });
  const [knowledge, setKnowledge] = useState<KnowledgeSettings>();
  const [chat, setChat] = useState<ChatSettings>();
  const [busy, setBusy] = useState<"knowledge" | "chat">();
  const [reindex, setReindex] = useState(false);

  useEffect(() => {
    if (q.data) {
      setKnowledge((k) => k ?? q.data.knowledge);
      setChat((c) => c ?? q.data.chat);
    }
  }, [q.data]);

  if (q.isPending || ((!knowledge || !chat) && !q.isError)) return <Loading />;
  if (q.isError) return <ErrorBox error={q.error} />;
  const k = knowledge!;
  const c = chat!;
  const syncOptions = SYNC.some((s) => s.id === k.syncCron) ? SYNC : [...SYNC, { id: k.syncCron, label: `eigener Zeitplan (${k.syncCron})` }];
  const overlapError = k.chunkOverlap >= k.chunkSize;

  const saveKnowledge = async () => {
    setBusy("knowledge");
    const res = await withToast(() => api.put<{ settings: Settings; reindex: boolean }>("/settings/knowledge", k), "Wissens-Einstellungen gespeichert");
    setBusy(undefined);
    if (res) {
      qc.setQueryData(["settings"], res.settings);
      setKnowledge(res.settings.knowledge);
      setReindex(res.reindex);
    }
  };
  const saveChat = async () => {
    setBusy("chat");
    const res = await withToast(() => api.put<{ settings: Settings }>("/settings/chat", c), "Chat-Einstellungen gespeichert");
    setBusy(undefined);
    if (res) {
      qc.setQueryData(["settings"], res.settings);
      setChat(res.settings.chat);
    }
  };

  return (
    <>
      <PageHeader title="Einstellungen" description="Grundeinstellungen für Wissenssuche und Chat-Verhalten." />

      <Section title="Wissen & Suche">
        {reindex && (
          <div className="mb-4">
            <Hint tone="warning">Die Änderung wirkt sich auf den Suchindex aus – Zorma baut ihn jetzt im Hintergrund neu auf.</Hint>
          </div>
        )}
        <div className="grid gap-4 md:grid-cols-2">
          <SelectField
            label="Sprache der Volltextsuche"
            value={k.textSearchConfig}
            onChange={(v) => setKnowledge({ ...k, textSearchConfig: v })}
            options={LANGUAGES.some((l) => l.id === k.textSearchConfig) ? LANGUAGES : [...LANGUAGES, { id: k.textSearchConfig, label: k.textSearchConfig }]}
            description="Hauptsprache eurer Dokumente – damit „Urlaubsantrag“ auch „Urlaubsanträge“ findet."
          />
          <SelectField
            label="Wiki.js abgleichen"
            value={k.syncCron}
            onChange={(v) => setKnowledge({ ...k, syncCron: v })}
            options={syncOptions}
            description="Wie oft Änderungen aus Wiki.js übernommen werden."
          />
          <NumberInput label="Abschnittsgröße (Zeichen)" value={k.chunkSize} onChange={(v) => setKnowledge({ ...k, chunkSize: v })} min={200} max={8000} description="Dokumente werden in Abschnitte dieser Größe zerlegt. Standard: 1200." />
          <NumberInput label="Überlappung (Zeichen)" value={k.chunkOverlap} onChange={(v) => setKnowledge({ ...k, chunkOverlap: v })} min={0} max={4000} description="Wie viel Text sich benachbarte Abschnitte teilen. Standard: 200." />
          <NumberInput label="Maximale Upload-Größe (MB)" value={k.maxUploadMb} onChange={(v) => setKnowledge({ ...k, maxUploadMb: v })} min={1} max={2048} />
        </div>
        {overlapError && <p className="mt-2 text-sm text-danger">Die Überlappung muss kleiner als die Abschnittsgröße sein.</p>}
        <div className="mt-6 flex justify-end">
          <Button
            variant="primary"
            onPress={saveKnowledge}
            isPending={busy === "knowledge"}
            isDisabled={overlapError || [k.chunkSize, k.chunkOverlap, k.maxUploadMb].some(Number.isNaN)}
          >
            Speichern
          </Button>
        </div>
      </Section>

      <Section title="Chat">
        <div className="grid gap-4 md:grid-cols-2">
          <SelectField
            label="Standard-Agent"
            value={c.defaultAgent}
            onChange={(v) => setChat({ ...c, defaultAgent: v })}
            options={(agents.data ?? []).filter((a) => a.visibility === "global").map((a) => ({ id: a.slug, label: a.name, description: a.slug }))}
            description="Antwortet allen, die keinen anderen Agenten gewählt haben. Nur globale Agenten."
          />
          <NumberInput label="Gesprächsverlauf (Nachrichten)" value={c.historyMessages} onChange={(v) => setChat({ ...c, historyMessages: v })} min={0} max={100} description="Wie viele frühere Nachrichten der Agent sich merkt." />
          <ComboField
            label="Zeitzone"
            value={c.timezone}
            onChange={(v) => setChat({ ...c, timezone: v })}
            options={TIME_ZONES}
            description="Für Uhrzeiten im Chat und für Erinnerungen („morgen um 8“)."
          />
        </div>
        <div className="mt-4">
          <SwitchField
            label="Natürliche Tipp-Pausen"
            description="Längere Antworten kommen in mehreren Nachrichten mit „schreibt …“ dazwischen – wie bei einem Menschen."
            isSelected={c.humanTyping}
            onChange={(v) => setChat({ ...c, humanTyping: v })}
          />
        </div>
        <div className="mt-6 flex justify-end">
          <Button variant="primary" onPress={saveChat} isPending={busy === "chat"} isDisabled={Number.isNaN(c.historyMessages) || !c.defaultAgent || !TIME_ZONES.includes(c.timezone)}>
            Speichern
          </Button>
        </div>
      </Section>
    </>
  );
}
