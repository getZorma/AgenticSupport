import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@heroui/react";
import { Send } from "lucide-react";
import { api, type Agent, type AssistSettings, type ChatSettings, type KnowledgeSettings, type MailSettings, type MailStatus, type Settings } from "../api.ts";
import { M365Section } from "./M365.tsx";
import { UpdateSection } from "./Updates.tsx";
import { ComboField, ErrorBox, Field, Hint, Loading, NumberInput, PageHeader, Section, SelectField, StatusDot, SwitchField, TextAreaField, withToast } from "../ui.tsx";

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
      <PageHeader title="Einstellungen" description="Grundeinstellungen für Wissenssuche, Chat-Verhalten, Prompt-Assistent, E-Mail-Versand, Microsoft 365 und Updates." />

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

      <AssistSection key={JSON.stringify(q.data.assist)} assist={q.data.assist} chatModel={q.data.llm.chatModel} />

      <MailSection key={JSON.stringify(q.data.mail)} mail={q.data.mail} agents={agents.data ?? []} />

      <M365Section />

      <UpdateSection />
    </>
  );
}

function AssistSection({ assist, chatModel }: { assist: AssistSettings; chatModel: string }) {
  const qc = useQueryClient();
  const models = useQuery({ queryKey: ["models"], queryFn: () => api.get<{ models: string[]; error?: string }>("/models"), retry: false, staleTime: 60_000 });
  const [a, setA] = useState(assist);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setBusy(true);
    const res = await withToast(() => api.put<{ settings: Settings }>("/settings/assist", { model: a.model.trim() }), "Prompt-Assistent gespeichert");
    setBusy(false);
    if (res) qc.setQueryData(["settings"], res.settings);
  };

  return (
    <Section
      title="Prompt-Assistent"
      description="Hilft beim Schreiben der Anweisungen von Agenten (Agenten › Bearbeiten › Verhalten). Ein starkes Modell lohnt sich hier – es läuft nur, wenn jemand auf „Erstellen“ oder „Verbessern“ klickt."
    >
      <div className="grid gap-4 md:grid-cols-2">
        <ComboField
          label="Modell"
          value={a.model}
          onChange={(model) => setA({ ...a, model })}
          options={models.data?.models ?? []}
          placeholder={chatModel ? `Standard: ${chatModel}` : "Standard-Chat-Modell"}
          description="Leer lassen für das Standard-Chat-Modell."
        />
      </div>
      {models.data?.error && <p className="mt-2 text-sm text-muted">Modellliste nicht abrufbar – Namen frei eingeben.</p>}
      <div className="mt-6 flex justify-end">
        <Button variant="primary" onPress={save} isPending={busy}>
          Speichern
        </Button>
      </div>
    </Section>
  );
}

const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** „firma.de, Partner.com“ → ["firma.de", "partner.com"] */
const parseDomains = (text: string) => [...new Set(text.split(/[\s,;]+/).map((d) => d.trim().toLowerCase()).filter(Boolean))];

function MailSection({ mail, agents }: { mail: MailSettings; agents: Agent[] }) {
  const qc = useQueryClient();
  const status = useQuery({ queryKey: ["mail-status"], queryFn: () => api.get<MailStatus>("/mail/status"), retry: false });
  const [domains, setDomains] = useState(mail.allowedRecipientDomains.join(", "));
  const [m, setM] = useState(mail);
  const [busy, setBusy] = useState(false);
  const [testAgent, setTestAgent] = useState<string | null>(null);
  const [testTo, setTestTo] = useState("");
  const [testing, setTesting] = useState(false);

  const withAddress = agents.filter((a) => a.email);
  const selectedTestAgent = testAgent ?? withAddress[0]?.id ?? null;
  const parsedDomains = parseDomains(domains);
  const badDomain = parsedDomains.find((d) => !DOMAIN_RE.test(d));
  const senderDomain = m.senderDomain.trim().toLowerCase().replace(/^@/, "");
  const badSenderDomain = senderDomain !== "" && !DOMAIN_RE.test(senderDomain);
  const mismatched = senderDomain ? agents.filter((a) => a.email && !a.email.endsWith(`@${senderDomain}`)) : [];
  const numbersInvalid = [m.maxRecipients, m.maxPerAgentPerHour, m.maxPerAgentPerDay].some(Number.isNaN);

  const save = async () => {
    setBusy(true);
    const res = await withToast(() => api.put<{ settings: Settings }>("/settings/mail", { ...m, senderDomain, allowedRecipientDomains: parsedDomains }), "E-Mail-Einstellungen gespeichert");
    setBusy(false);
    if (res) qc.setQueryData(["settings"], res.settings);
  };

  const sendTest = async () => {
    if (!selectedTestAgent) return;
    setTesting(true);
    const res = await withToast(() => api.post<{ ok: true; id: string; messageId: string }>("/mail/test", { agentId: selectedTestAgent, to: testTo.trim() }), "Test-Mail an den Mail-Dienst übergeben");
    setTesting(false);
    if (res) void qc.invalidateQueries({ queryKey: ["emails"] });
  };

  const st = status.data;
  return (
    <Section
      title="E-Mail-Versand"
      description="Agenten mit eigener E-Mail-Adresse können Mails verschicken. Der Versand läuft über den mitgelieferten Mail-Dienst (Postfix); eingehende Mails werden nicht gelesen."
      actions={
        <Button size="sm" variant="secondary" onPress={() => void status.refetch()} isPending={status.isFetching}>
          Verbindung prüfen
        </Button>
      }
    >
      <div className="mb-4 flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {status.isPending ? (
            <span className="text-muted">Mail-Dienst wird geprüft …</span>
          ) : status.isError ? (
            <StatusDot tone="danger">Status nicht abrufbar</StatusDot>
          ) : (
            <>
              <StatusDot tone={st!.reachable ? "success" : "danger"}>{st!.reachable ? "Mail-Dienst erreichbar" : "Mail-Dienst nicht erreichbar"}</StatusDot>
              <span className="text-muted">
                SMTP: {st!.smtp} · Mail-Hostname: {st!.hostname ?? "nicht gesetzt"}
              </span>
            </>
          )}
        </div>
        {status.isError && <p className="text-sm text-danger">{status.error.message}</p>}
        {st && !st.reachable && st.error && <p className="text-sm text-danger">{st.error}</p>}
        {st?.delivery.enabled && (
          <div className="flex flex-col gap-1 text-sm">
            <StatusDot tone={st.delivery.error ? "warning" : "success"}>{st.delivery.error ? "Zustellstatus nicht verfügbar" : "Zustellstatus aktiv"}</StatusDot>
            <span className="text-muted">
              {st.delivery.error ?? "Unter E-Mails siehst du, ob der Empfänger eine Mail angenommen, verzögert oder zurückgewiesen hat."}
            </span>
          </div>
        )}
        <Hint>
          <strong>DNS-Einträge für gute Zustellbarkeit:</strong> Ergänze im SPF-Eintrag der Absender-Domain <code>ip4:&lt;öffentliche IP des Servers&gt;</code>, z. B. <code>v=spf1 mx ip4:203.0.113.10 -all</code>. Der PTR-Eintrag (Reverse-DNS) der IP muss auf{" "}
          <code>{st?.hostname ?? "<Mail-Hostname>"}</code> zeigen, und ein A-Record für diesen Hostnamen auf dieselbe IP. Läuft der Versand über einen Relay, gilt stattdessen das SPF des Anbieters. Hostname und Relay legst du in der <code>.env</code> bzw. mit{" "}
          <code>setup.sh --mail-hostname</code> fest.
        </Hint>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <div className="md:col-span-2">
          <Field
            label="Absender-Domain"
            value={m.senderDomain}
            onChange={(v) => setM({ ...m, senderDomain: v })}
            placeholder="z. B. firma.de"
            error={badSenderDomain ? `„${senderDomain}“ ist keine gültige Domain` : undefined}
            description={
              <>
                Feste Domain für die Adressen der Agenten. Ist sie gesetzt, tragen Agenten nur noch den Teil vor dem @ ein (<code>it-support</code> wird zu <code>it-support@{senderDomain || "firma.de"}</code>). Leer = jede Adresse frei wählbar.
                {mismatched.length > 0 && (
                  <>
                    {" "}Diese Agenten haben noch eine andere Domain und werden beim nächsten Speichern umgestellt: {mismatched.map((a) => a.name).join(", ")}.
                  </>
                )}
              </>
            }
          />
        </div>
        <div className="md:col-span-2">
          <Field
            label="Erlaubte Empfänger-Domains"
            value={domains}
            onChange={setDomains}
            placeholder="z. B. firma.de, partner.com"
            error={badDomain ? `„${badDomain}“ ist keine gültige Domain` : undefined}
            description="Kommagetrennt, inklusive Subdomains. Leer = Agenten dürfen an alle Domains schreiben. Eine Liste schützt davor, dass Daten per Prompt-Injection nach außen geschickt werden."
          />
        </div>
        <NumberInput label="Empfänger pro Mail" value={m.maxRecipients} onChange={(maxRecipients) => setM({ ...m, maxRecipients })} min={1} max={50} description="An + Kopie. Standard: 10." />
        <NumberInput label="Mails pro Agent und Stunde" value={m.maxPerAgentPerHour} onChange={(maxPerAgentPerHour) => setM({ ...m, maxPerAgentPerHour })} min={1} max={1000} description="Standard: 20." />
        <NumberInput label="Mails pro Agent und Tag" value={m.maxPerAgentPerDay} onChange={(maxPerAgentPerDay) => setM({ ...m, maxPerAgentPerDay })} min={1} max={10000} description="Standard: 100." />
      </div>
      <div className="mt-4">
        <TextAreaField
          label="Fußzeile"
          value={m.footer}
          onChange={(footer) => setM({ ...m, footer })}
          rows={3}
          description={
            <>
              Wird an jede Mail angehängt. <code>{"{name}"}</code> wird durch den Namen des Agenten ersetzt. Leer = keine Fußzeile. Ein KI-Hinweis sorgt für Transparenz gegenüber den Empfängern.
            </>
          }
        />
      </div>
      <div className="mt-6 flex justify-end">
        <Button variant="primary" onPress={save} isPending={busy} isDisabled={!!badDomain || badSenderDomain || numbersInvalid}>
          Speichern
        </Button>
      </div>

      <div className="mt-6 border-t border-border pt-4">
        <h3 className="mb-1 text-sm font-medium text-foreground">Test-Mail senden</h3>
        <p className="mb-3 text-sm text-muted">Schickt eine kurze Testnachricht im Namen eines Agenten. Sie zählt beim Limit mit und erscheint unter E-Mails.</p>
        {withAddress.length === 0 ? (
          <Hint>Noch kein Agent hat eine E-Mail-Adresse. Trage sie unter Agenten › Grunddaten ein.</Hint>
        ) : (
          <div className="flex flex-wrap items-end gap-3">
            <SelectField
              label="Agent"
              className="w-72"
              value={selectedTestAgent}
              onChange={setTestAgent}
              options={withAddress.map((a) => ({ id: a.id, label: a.name, description: a.email ?? undefined }))}
            />
            <Field label="An" type="email" className="w-72" value={testTo} onChange={setTestTo} placeholder="z. B. du@firma.de" />
            <Button variant="secondary" onPress={sendTest} isPending={testing} isDisabled={!selectedTestAgent || !EMAIL_RE.test(testTo.trim())}>
              <Send className="size-4" /> Test-Mail senden
            </Button>
          </div>
        )}
      </div>
    </Section>
  );
}
