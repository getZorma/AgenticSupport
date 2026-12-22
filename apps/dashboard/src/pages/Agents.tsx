import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { Button, Card, Chip, Tabs } from "@heroui/react";
import { ArrowLeftRight, Bot, Globe, Laptop, Mail, MessageCircle, Pencil, Plus, Send, Sparkles, Trash2, Undo2 } from "lucide-react";
import { api, errorMessage, type Agent, type AgentInput, type Computer, type Group, type McpServer, type PlaygroundReply, type PromptAssistResult, type Settings, type Skill, type Space, type User } from "../api.ts";
import {
  ComboField,
  ConfirmButton,
  Dialog,
  EmptyHint,
  ErrorBox,
  Field,
  Hint,
  Loading,
  MultiSelectField,
  NumberInput,
  PageHeader,
  SelectField,
  SLUG_RE,
  SwitchField,
  TextAreaField,
  slugify,
  tryToast,
} from "../ui.tsx";

const VISIBILITY = {
  global: { label: "Für alle", description: "Alle Nutzer können mit diesem Agenten schreiben." },
  group: { label: "Für eine Gruppe", description: "Nur Mitglieder einer Gruppe." },
  personal: { label: "Persönlich", description: "Gehört einer Person (z. B. ihr eigener Assistent)." },
} as const;

const RETRIEVAL = [
  { id: "always", label: "Immer im Wissen suchen", description: "Empfohlen – funktioniert mit jedem Modell." },
  { id: "tool", label: "Modell entscheidet selbst", description: "Braucht ein Modell mit Tool-Calling." },
  { id: "off", label: "Kein Wissen", description: "Reiner Chat ohne Wissensdatenbank." },
];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LOCAL_RE = /^[a-z0-9]([a-z0-9._+-]*[a-z0-9])?$/i;

const emptyAgent: AgentInput = {
  slug: "",
  name: "",
  description: "",
  visibility: "global",
  ownerUserId: null,
  ownerGroupId: null,
  model: null,
  instructions: "",
  retrievalMode: "always",
  topK: 6,
  temperature: null,
  enabled: true,
  addressForm: "du",
  persona: "",
  remindersEnabled: true,
  webSearchEnabled: false,
  webFetchEnabled: false,
  email: null,
  emailSenderName: null,
  spaceIds: [],
  mcpServerIds: [],
  skillIds: [],
  skillsWriteEnabled: false,
  computerId: null,
  requestsOutbound: false,
  requestsInbound: "off",
  requestAgentIds: [],
  requestGroupIds: [],
};

const INBOUND = [
  { id: "off", label: "Nein", description: "Kein anderer Agent kann diesen Agenten anfragen." },
  { id: "all", label: "Ja, für alle Agenten", description: "Jeder Agent, der andere anfragen darf." },
  { id: "selected", label: "Nur für bestimmte", description: "Ausgewählte Agenten oder Gruppen." },
];

export function AgentsPage() {
  const agents = useQuery({ queryKey: ["agents"], queryFn: () => api.get<Agent[]>("/agents") });
  const spaces = useQuery({ queryKey: ["spaces"], queryFn: () => api.get<Space[]>("/spaces") });
  const users = useQuery({ queryKey: ["users"], queryFn: () => api.get<User[]>("/users") });
  const groups = useQuery({ queryKey: ["groups"], queryFn: () => api.get<Group[]>("/groups") });
  const settings = useQuery({ queryKey: ["settings"], queryFn: () => api.get<Settings>("/settings") });
  const mcpServers = useQuery({ queryKey: ["mcp-servers"], queryFn: () => api.get<McpServer[]>("/mcp-servers") });
  const skills = useQuery({ queryKey: ["skills"], queryFn: () => api.get<Skill[]>("/skills") });
  const computers = useQuery({ queryKey: ["computers"], queryFn: () => api.get<Computer[]>("/computers") });
  const [editing, setEditing] = useState<Agent | "new">();
  const [trying, setTrying] = useState<Agent>();
  const qc = useQueryClient();

  const owner = (a: Agent) =>
    a.visibility === "personal"
      ? users.data?.find((u) => u.id === a.ownerUserId)?.displayName
      : a.visibility === "group"
        ? groups.data?.find((g) => g.id === a.ownerGroupId)?.name
        : undefined;

  return (
    <>
      <PageHeader
        title="Agenten"
        description="Agenten sind die Assistenten, mit denen eure Mitarbeitenden schreiben. Jeder Agent hat eigene Anweisungen, einen eigenen Ton und Zugriff auf ausgewählte Wissensbereiche."
        actions={
          <Button variant="primary" onPress={() => setEditing("new")}>
            <Plus className="size-4" /> Neuer Agent
          </Button>
        }
      />
      {agents.isPending ? (
        <Loading />
      ) : agents.isError ? (
        <ErrorBox error={agents.error} />
      ) : agents.data.length === 0 ? (
        <EmptyHint title="Noch keine Agenten" action={<Button variant="primary" onPress={() => setEditing("new")}>Ersten Agenten anlegen</Button>}>
          Lege z. B. einen „IT-Support“ an, der auf eure IT-Dokumentation zugreift.
        </EmptyHint>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {agents.data.map((a) => (
            <Card key={a.id} className={a.enabled ? "" : "opacity-60"}>
              <Card.Header className="flex flex-row items-start gap-3">
                <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-accent/10 text-accent">
                  <Bot className="size-5" />
                </div>
                <div className="min-w-0 flex-1">
                  <Card.Title className="truncate">{a.name}</Card.Title>
                  <Card.Description className="truncate">/agent {a.slug}</Card.Description>
                </div>
              </Card.Header>
              <Card.Content className="flex flex-1 flex-col gap-3">
                {a.description && <p className="line-clamp-2 text-sm text-muted">{a.description}</p>}
                <div className="flex flex-wrap gap-1">
                  <Chip size="sm" variant="soft" color={a.visibility === "global" ? "accent" : "default"}>
                    {VISIBILITY[a.visibility].label}
                    {owner(a) ? `: ${owner(a)}` : ""}
                  </Chip>
                  {!a.enabled && (
                    <Chip size="sm" variant="soft" color="warning">
                      Deaktiviert
                    </Chip>
                  )}
                  {settings.data?.chat.defaultAgent === a.slug && (
                    <Chip size="sm" variant="soft" color="success">
                      Standard
                    </Chip>
                  )}
                  <Chip size="sm" variant="soft">
                    {a.spaceIds.length} Wissensbereich{a.spaceIds.length === 1 ? "" : "e"}
                  </Chip>
                  {a.mcpServerIds.length > 0 && (
                    <Chip size="sm" variant="soft">
                      {a.mcpServerIds.length} MCP-Server
                    </Chip>
                  )}
                  {a.skillIds.length > 0 && (
                    <Chip size="sm" variant="soft">
                      {a.skillIds.length} Skill{a.skillIds.length === 1 ? "" : "s"}
                    </Chip>
                  )}
                  {a.computerId && (
                    <Chip size="sm" variant="soft">
                      <Laptop className="size-3" aria-hidden />
                      Computer
                    </Chip>
                  )}
                  {(a.webSearchEnabled || a.webFetchEnabled) && (
                    <Chip size="sm" variant="soft">
                      <Globe className="size-3" aria-hidden />
                      {a.webSearchEnabled && a.webFetchEnabled ? "Internet" : a.webSearchEnabled ? "Internet-Suche" : "Webseiten"}
                    </Chip>
                  )}
                  {a.email && (
                    <Chip size="sm" variant="soft">
                      <Mail className="size-3" aria-hidden />
                      {a.email}
                    </Chip>
                  )}
                  {(a.requestsOutbound || a.requestsInbound !== "off") && (
                    <Chip size="sm" variant="soft">
                      <ArrowLeftRight className="size-3" aria-hidden />
                      {a.requestsOutbound && a.requestsInbound !== "off" ? "Agent-Anfragen" : a.requestsOutbound ? "Fragt Agenten an" : "Für Agenten erreichbar"}
                    </Chip>
                  )}
                </div>
              </Card.Content>
              <Card.Footer className="flex justify-end gap-1">
                <Button size="sm" variant="ghost" onPress={() => setTrying(a)}>
                  <MessageCircle className="size-4" /> Ausprobieren
                </Button>
                <Button size="sm" variant="secondary" onPress={() => setEditing(a)}>
                  <Pencil className="size-4" /> Bearbeiten
                </Button>
                <ConfirmButton
                  isIconOnly
                  ariaLabel={`${a.name} löschen`}
                  title={`„${a.name}“ löschen?`}
                  body="Der Agent und sein Gesprächsverlauf werden gelöscht. Wissensbereiche und Dokumente bleiben erhalten."
                  onConfirm={async () => {
                    await api.del(`/agents/${a.id}`);
                    await qc.invalidateQueries({ queryKey: ["agents"] });
                  }}
                >
                  <Trash2 className="size-4" />
                </ConfirmButton>
              </Card.Footer>
            </Card>
          ))}
        </div>
      )}

      {editing && (
        <AgentDialog
          agent={editing === "new" ? undefined : editing}
          spaces={spaces.data ?? []}
          users={users.data ?? []}
          groups={groups.data ?? []}
          mcpServers={mcpServers.data ?? []}
          skills={skills.data ?? []}
          computers={computers.data ?? []}
          agents={agents.data ?? []}
          existingSlugs={(agents.data ?? []).map((a) => a.slug)}
          onClose={() => setEditing(undefined)}
        />
      )}
      {trying && <Playground agent={trying} users={users.data ?? []} onClose={() => setTrying(undefined)} />}
    </>
  );
}

function AgentDialog({
  agent,
  spaces,
  users,
  groups,
  mcpServers,
  skills,
  computers,
  agents,
  existingSlugs,
  onClose,
}: {
  agent?: Agent;
  agents: Agent[];
  spaces: Space[];
  users: User[];
  groups: Group[];
  mcpServers: McpServer[];
  skills: Skill[];
  computers: Computer[];
  existingSlugs: string[];
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ["settings"], queryFn: () => api.get<Settings>("/settings") });
  const senderDomain = settings.data?.mail.senderDomain ?? "";
  // Felder der Internet-Einstellungen defensiv lesen; Hinweis nur bei ausdrücklich „aus“
  const web = settings.data as (Settings & { web?: { fetchEnabled?: boolean }; webSearchConfigured?: boolean }) | undefined;
  const searchMissing = web?.webSearchConfigured === false;
  const fetchOff = web?.web?.fetchEnabled === false;
  const models = useQuery({ queryKey: ["models"], queryFn: () => api.get<{ models: string[] }>("/models"), retry: false, staleTime: 60_000 });
  const [form, setForm] = useState<AgentInput>(() =>
    agent
      ? {
          ...agent,
          computerId: agent.computerId ?? null,
          webSearchEnabled: agent.webSearchEnabled ?? false,
          webFetchEnabled: agent.webFetchEnabled ?? false,
          requestsOutbound: agent.requestsOutbound ?? false,
          requestsInbound: agent.requestsInbound ?? "off",
          requestAgentIds: agent.requestAgentIds ?? [],
          requestGroupIds: agent.requestGroupIds ?? [],
        }
      : { ...emptyAgent },
  );
  const [slugTouched, setSlugTouched] = useState(!!agent);
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<AgentInput>) => setForm((f) => ({ ...f, ...patch }));

  // Mit fester Absender-Domain (Einstellungen › E-Mail-Versand) wird nur der Teil vor dem @ eingegeben
  const emailLocal = (form.email ?? "").trim().toLowerCase().split("@")[0] ?? "";
  const fullEmail = form.email?.trim() ? (senderDomain ? (emailLocal ? `${emailLocal}@${senderDomain}` : null) : form.email.trim().toLowerCase()) : null;
  const errors = {
    name: !form.name.trim() ? "Bitte einen Namen angeben" : undefined,
    slug: !agent
      ? !form.slug
        ? "Bitte einen Kurznamen angeben"
        : !SLUG_RE.test(form.slug)
          ? "Nur Kleinbuchstaben, Ziffern und Bindestriche"
          : existingSlugs.includes(form.slug)
            ? "Diesen Kurznamen gibt es schon"
            : undefined
      : undefined,
    email: senderDomain
      ? emailLocal && !LOCAL_RE.test(emailLocal)
        ? "Nur Buchstaben, Ziffern und . _ + - (nicht am Anfang oder Ende)"
        : undefined
      : form.email?.trim() && !EMAIL_RE.test(form.email.trim()) ? "Bitte eine gültige E-Mail-Adresse angeben" : undefined,
    owner:
      form.visibility === "personal" && !form.ownerUserId
        ? "Bitte eine Person auswählen"
        : form.visibility === "group" && !form.ownerGroupId
          ? "Bitte eine Gruppe auswählen"
          : undefined,
  };
  const invalid = Object.values(errors).some(Boolean) || Number.isNaN(form.topK);

  const save = async () => {
    setBusy(true);
    const body = {
      ...form,
      name: form.name.trim(),
      model: form.model?.trim() || null,
      email: fullEmail,
      emailSenderName: form.emailSenderName?.trim() || null,
      ownerUserId: form.visibility === "personal" ? form.ownerUserId : null,
      ownerGroupId: form.visibility === "group" ? form.ownerGroupId : null,
    };
    const ok = await tryToast(async () => {
      if (agent) {
        const { slug: _slug, ...patch } = body;
        await api.patch(`/agents/${agent.id}`, patch);
      } else {
        await api.post("/agents", body);
      }
    }, agent ? "Agent gespeichert" : "Agent angelegt");
    setBusy(false);
    if (ok) {
      await qc.invalidateQueries({ queryKey: ["agents"] });
      void qc.invalidateQueries({ queryKey: ["overview"] });
      void qc.invalidateQueries({ queryKey: ["computers"] });
      void qc.invalidateQueries({ queryKey: ["skills"] });
      onClose();
    }
  };

  return (
    <Dialog
      isOpen
      size="lg"
      onOpenChange={(o) => !o && onClose()}
      title={agent ? `${agent.name} bearbeiten` : "Neuer Agent"}
      footer={
        <>
          <Button variant="tertiary" onPress={onClose}>
            Abbrechen
          </Button>
          <Button variant="primary" onPress={save} isPending={busy} isDisabled={invalid}>
            {agent ? "Speichern" : "Anlegen"}
          </Button>
        </>
      }
    >
      <Tabs>
        <Tabs.ListContainer>
          <Tabs.List aria-label="Bereiche">
            <Tabs.Tab id="basis">
              Grunddaten
              <Tabs.Indicator />
            </Tabs.Tab>
            <Tabs.Tab id="verhalten">
              Verhalten
              <Tabs.Indicator />
            </Tabs.Tab>
            <Tabs.Tab id="wissen">
              Wissen
              <Tabs.Indicator />
            </Tabs.Tab>
            <Tabs.Tab id="tools">
              Tools
              <Tabs.Indicator />
            </Tabs.Tab>
            <Tabs.Tab id="agenten">
              Agenten
              <Tabs.Indicator />
            </Tabs.Tab>
          </Tabs.List>
        </Tabs.ListContainer>

        <Tabs.Panel id="basis" className="flex flex-col gap-4 pt-4">
          <div className="grid gap-4 md:grid-cols-2">
            <Field
              label="Name"
              value={form.name}
              onChange={(name) => set({ name, ...(slugTouched ? {} : { slug: slugify(name) }) })}
              placeholder="z. B. Mia vom IT-Support"
              error={form.name ? errors.name : undefined}
              description="So stellt sich der Agent vor. Menschliche Namen wirken natürlicher."
              isRequired
            />
            <Field
              label="Kurzname"
              value={form.slug}
              onChange={(slug) => {
                setSlugTouched(true);
                set({ slug: slug.toLowerCase() });
              }}
              isDisabled={!!agent}
              error={form.slug || slugTouched ? errors.slug : undefined}
              description={agent ? "Kann nachträglich nicht geändert werden." : `Zum Wechseln im Chat: /agent ${form.slug || "kurzname"}`}
            />
          </div>
          <Field label="Beschreibung" value={form.description} onChange={(description) => set({ description })} placeholder="Wofür ist dieser Agent da?" description="Erscheint in der Agentenliste im Chat (/agents)." />
          <div className="grid gap-4 md:grid-cols-2">
            <SelectField
              label="Wer darf ihn nutzen?"
              value={form.visibility}
              onChange={(v) => set({ visibility: v as Agent["visibility"] })}
              options={Object.entries(VISIBILITY).map(([id, v]) => ({ id, label: v.label, description: v.description }))}
            />
            {form.visibility === "personal" && (
              <SelectField label="Person" value={form.ownerUserId} onChange={(ownerUserId) => set({ ownerUserId })} options={users.map((u) => ({ id: u.id, label: u.displayName, description: u.email ?? undefined }))} description={errors.owner} />
            )}
            {form.visibility === "group" && (
              <SelectField label="Gruppe" value={form.ownerGroupId} onChange={(ownerGroupId) => set({ ownerGroupId })} options={groups.map((g) => ({ id: g.id, label: g.name }))} description={errors.owner} />
            )}
          </div>
          {senderDomain ? (
            <Field
              label={`E-Mail-Adresse (optional) – Teil vor @${senderDomain}`}
              value={emailLocal}
              onChange={(v) => set({ email: v.trim() ? `${v.trim().toLowerCase().split("@")[0]}@${senderDomain}` : null })}
              placeholder="z. B. it-support"
              error={errors.email}
              description={
                agent?.email && !agent.email.endsWith(`@${senderDomain}`)
                  ? `Bisher ${agent.email}. Beim Speichern wird die Adresse auf ${emailLocal || "…"}@${senderDomain} umgestellt.`
                  : `Mit Adresse kann der Agent E-Mails verschicken. Vollständige Adresse: ${emailLocal || "…"}@${senderDomain}`
              }
            />
          ) : (
            <Field
              label="E-Mail-Adresse (optional)"
              type="email"
              value={form.email ?? ""}
              onChange={(email) => set({ email })}
              placeholder="z. B. it-support@firma.de"
              error={errors.email}
              description="Mit Adresse kann der Agent E-Mails verschicken. Die Domain braucht passende DNS-Einträge (SPF). Eine feste Absender-Domain stellst du unter Einstellungen › E-Mail-Versand ein."
            />
          )}
          {fullEmail && (
            <Field
              label="Absendername (optional)"
              value={form.emailSenderName ?? ""}
              onChange={(v) => set({ emailSenderName: v })}
              placeholder={form.name.trim() || "Name des Agenten"}
              description={`So steht der Absender im Postfach des Empfängers: „${form.emailSenderName?.trim() || form.name.trim() || "Name des Agenten"}“ <${fullEmail}>. Leer = Name des Agenten.`}
            />
          )}
          <SwitchField label="Aktiv" description="Deaktivierte Agenten antworten niemandem." isSelected={form.enabled} onChange={(enabled) => set({ enabled })} />
        </Tabs.Panel>

        <Tabs.Panel id="verhalten" className="flex flex-col gap-4 pt-4">
          <PromptAssistant form={form} onApply={(instructions) => set({ instructions })} />
          <TextAreaField
            label="Anweisungen"
            value={form.instructions}
            onChange={(instructions) => set({ instructions })}
            rows={8}
            placeholder={"z. B. Du hilfst bei IT-Fragen. Bei Störungen verweise auf das Ticketsystem unter https://…"}
            description="Was soll der Agent tun, was nicht? Ganz normal formulieren."
          />
          <div className="grid gap-4 md:grid-cols-2">
            <Field label="Persönlichkeit" value={form.persona} onChange={(persona) => set({ persona })} placeholder="z. B. locker und humorvoll" description="Gesprächsstil, z. B. „sachlich und knapp“." />
            <SelectField
              label="Anrede"
              value={form.addressForm}
              onChange={(v) => set({ addressForm: v as "du" | "sie" })}
              options={[
                { id: "du", label: "Du" },
                { id: "sie", label: "Sie" },
              ]}
            />
            <ComboField
              label="Modell"
              value={form.model ?? ""}
              onChange={(model) => set({ model: model || null })}
              options={models.data?.models ?? []}
              placeholder="Standard-Modell verwenden"
              description="Leer lassen für das Standard-Chat-Modell."
            />
            <Field
              label="Kreativität (Temperatur)"
              type="number"
              value={form.temperature == null ? "" : String(form.temperature)}
              onChange={(v) => set({ temperature: v === "" ? null : Math.min(2, Math.max(0, Number(v))) })}
              placeholder="Standard"
              description="0 = sachlich, 1 = kreativ. Leer = Standard des Modells."
            />
          </div>
        </Tabs.Panel>

        <Tabs.Panel id="wissen" className="flex flex-col gap-4 pt-4">
          <MultiSelectField
            label="Wissensbereiche"
            value={form.spaceIds}
            onChange={(spaceIds) => set({ spaceIds })}
            options={spaces.map((s) => ({ id: s.id, label: s.name }))}
            description="Der Agent findet nur Wissen aus diesen Bereichen – und nur, wenn auch die fragende Person den Bereich sehen darf."
          />
          <div className="grid gap-4 md:grid-cols-2">
            <SelectField label="Wissenssuche" value={form.retrievalMode} onChange={(v) => set({ retrievalMode: v as Agent["retrievalMode"] })} options={RETRIEVAL} />
            <NumberInput label="Anzahl Textstellen" value={form.topK} onChange={(topK) => set({ topK })} min={1} max={50} description="Wie viele Fundstellen der Agent pro Frage liest. Standard: 6." />
          </div>
          <SwitchField
            label="Erinnerungen & geplante Aufgaben"
            description="Der Agent darf sich zu einem Zeitpunkt oder regelmäßig von selbst melden, z. B. „Erinnere mich werktags um 8 an den Standup“. Das Modell muss Tool-Calling beherrschen."
            isSelected={form.remindersEnabled}
            onChange={(remindersEnabled) => set({ remindersEnabled })}
          />
        </Tabs.Panel>

        <Tabs.Panel id="tools" className="flex flex-col gap-4 pt-4">
          {skills.length === 0 ? (
            <Hint>
              Noch keine Skills angelegt. Unter <Link className="text-accent" to="/skills">Skills</Link> beschreibst du wiederkehrende Abläufe, die der Agent bei Bedarf nachschlägt.
            </Hint>
          ) : (
            <MultiSelectField
              label="Skills"
              value={form.skillIds}
              onChange={(skillIds) => set({ skillIds })}
              options={skills.map((s) => ({ id: s.id, label: `${s.name}${s.draft ? " (Entwurf)" : s.enabled ? "" : " (deaktiviert)"}` }))}
              description="Der Agent lädt die Anleitung selbst, wenn sie zur Anfrage passt. Das Modell muss Tool-Calling beherrschen."
            />
          )}
          <SwitchField
            label="Darf Skills schreiben"
            description={
              form.visibility === "personal"
                ? "Der Agent hält Abläufe aus dem Direktchat selbst als Skill fest. Aktiv wird ein Skill erst, wenn die Person ihn im Chat per Button freigibt."
                : "Der Agent hält Abläufe aus Direktchats als Entwurf fest. Aktiv wird ein Entwurf erst, wenn ihn ein Admin unter Skills prüft; Admins können auch direkt im Chat freigeben."
            }
            isSelected={form.skillsWriteEnabled}
            onChange={(skillsWriteEnabled) => set({ skillsWriteEnabled })}
          />
          {fullEmail && !errors.email && <Hint>Eingebautes Tool: E-Mails verschicken von {fullEmail}</Hint>}
          {mcpServers.length === 0 ? (
            <Hint>
              Noch keine MCP-Server angebunden. Unter <strong>Tools (MCP)</strong> kannst du z. B. euer Ticketsystem oder CRM anbinden und es danach hier zuweisen.
            </Hint>
          ) : (
            <>
              <MultiSelectField
                label="MCP-Server"
                value={form.mcpServerIds}
                onChange={(mcpServerIds) => set({ mcpServerIds })}
                options={mcpServers.map((s) => ({
                  id: s.id,
                  label: `${s.name} (${s.enabledTools === null ? s.tools.length : s.enabledTools.filter((n) => s.tools.some((t) => t.name === n)).length} Tools${s.enabled ? "" : ", deaktiviert"})`,
                }))}
                description="Der Agent darf alle freigegebenen Tools dieser Server aufrufen. Welche Tools freigegeben sind, legst du beim Server fest."
              />
              {form.mcpServerIds.length > 0 && (
                <Hint tone="warning">
                  Tools laufen mit den Zugangsdaten des Servers – jede Person, die diesen Agenten nutzen darf, kann sie indirekt verwenden. Das Modell muss Tool-Calling beherrschen.
                </Hint>
              )}
            </>
          )}
          <SwitchField
            label="Im Internet suchen"
            description="Recherchiert aktuelle Informationen über eine Suchmaschine. Das Modell muss Tool-Calling beherrschen."
            isSelected={form.webSearchEnabled}
            onChange={(webSearchEnabled) => set({ webSearchEnabled })}
          />
          {form.webSearchEnabled && searchMissing && (
            <Hint tone="warning">
              Die Websuche ist noch nicht eingerichtet, der Agent kann sie deshalb nicht nutzen. Unter <Link className="text-accent" to="/internet">Internet</Link> einen Suchanbieter eintragen.
            </Hint>
          )}
          <SwitchField
            label="Webseiten abrufen"
            description="Öffnet Webseiten und liest ihren Inhalt. Das Modell muss Tool-Calling beherrschen."
            isSelected={form.webFetchEnabled}
            onChange={(webFetchEnabled) => set({ webFetchEnabled })}
          />
          {form.webFetchEnabled && fetchOff && (
            <Hint tone="warning">
              Das Abrufen von Webseiten ist global abgeschaltet, der Agent kann es deshalb nicht nutzen. Unter <Link className="text-accent" to="/internet">Internet</Link> einschalten.
            </Hint>
          )}
          {(form.webSearchEnabled || form.webFetchEnabled) && (
            <Hint>Webinhalte gelten als nicht vertrauenswürdig. Gib dem Agenten trotzdem keine Zugriffe, die er nicht braucht – in Suchanfragen und URLs könnten Gesprächsdaten landen.</Hint>
          )}
          <ComputerSelect computers={computers} agentId={agent?.id} value={form.computerId} onChange={(computerId) => set({ computerId })} />
        </Tabs.Panel>

        <Tabs.Panel id="agenten" className="flex flex-col gap-4 pt-4">
          <SwitchField
            label="Darf andere Agenten anfragen"
            description="Der Agent kann im Direktchat erreichbaren Agenten Aufgaben und Anliegen schicken – nur solchen, die die schreibende Person selbst nutzen dürfte, und persönlichen Agenten anderer Personen, die Anfragen zulassen. Das Modell muss Tool-Calling beherrschen."
            isSelected={form.requestsOutbound}
            onChange={(requestsOutbound) => set({ requestsOutbound })}
          />
          <SelectField
            label="Von anderen Agenten erreichbar"
            value={form.requestsInbound}
            onChange={(v) => set({ requestsInbound: v as Agent["requestsInbound"] })}
            options={INBOUND}
          />
          {form.requestsInbound === "selected" && (
            <div className="grid gap-4 md:grid-cols-2">
              <MultiSelectField
                label="Diese Agenten dürfen anfragen"
                value={form.requestAgentIds}
                onChange={(requestAgentIds) => set({ requestAgentIds })}
                options={agents.filter((a) => a.id !== agent?.id).map((a) => ({ id: a.id, label: a.name }))}
              />
              <MultiSelectField
                label="Agenten von Mitgliedern dieser Gruppen"
                value={form.requestGroupIds}
                onChange={(requestGroupIds) => set({ requestGroupIds })}
                options={groups.map((g) => ({ id: g.id, label: g.name }))}
                description="Es zählt, wer gerade mit dem anfragenden Agenten schreibt."
              />
            </div>
          )}
          {form.requestsInbound === "selected" && form.requestAgentIds.length === 0 && form.requestGroupIds.length === 0 && (
            <Hint tone="warning">Noch niemand ausgewählt – so ist der Agent für keinen anderen Agenten erreichbar.</Hint>
          )}
          {form.requestsInbound !== "off" &&
            (form.visibility === "personal" ? (
              <Hint>
                Persönlicher Agent: Anliegen anderer Personen zeigt das System {users.find((u) => u.id === form.ownerUserId)?.displayName ?? "der Besitzerin bzw. dem Besitzer"} im Direktchat an. Zurück geht nur, was sie
                bzw. er ausdrücklich per Button freigibt – der Agent gibt von sich aus nichts weiter.
              </Hint>
            ) : (
              <Hint>
                Fachagent: Er bearbeitet Anfragen automatisch und nur mit dem Wissen, das auch die anfragende Person sehen darf. Verändernde Tools, E-Mails an Dritte und der Computer laufen dabei nicht, weil niemand
                bestätigen kann.
              </Hint>
            ))}
          <Hint>
            Alle Anfragen stehen unter <Link className="text-accent" to="/agent-anfragen">Agent-Anfragen</Link>. In Gruppenchats, bei Erinnerungen und im Test-Chat gibt es keine Agent-Anfragen.
          </Hint>
        </Tabs.Panel>
      </Tabs>
    </Dialog>
  );
}

/** Auswahl des Computers (Computer-Use). Anderen Agenten zugewiesene Computer sind ausgegraut. */
function ComputerSelect({ computers, agentId, value, onChange }: { computers: Computer[]; agentId?: string; value: string | null; onChange: (v: string | null) => void }) {
  if (computers.length === 0 && !value)
    return (
      <Hint>
        Noch keine Computer angelegt. Unter <strong>Computer</strong> legst du einen Linux-Desktop mit Browser an, den der Agent danach selbst bedienen kann.
      </Hint>
    );
  const selected = computers.find((c) => c.id === value);
  return (
    <>
      <SelectField
        label="Computer"
        value={value ?? "none"}
        onChange={(v) => onChange(v === "none" ? null : v)}
        options={[
          { id: "none", label: "Kein Computer" },
          ...computers.map((c) => {
            const taken = !!c.agentId && c.agentId !== agentId;
            return {
              id: c.id,
              label: c.name,
              description: taken ? `Gehört ${c.agentName ?? "einem anderen Agenten"}` : c.enabled ? undefined : "Deaktiviert",
              disabled: taken,
            };
          }),
        ]}
        description="Der Agent bedient diesen Computer selbst. Braucht ein Modell mit Bildeingabe und Tool-Calling."
      />
      {selected && !selected.requireConfirmation && (
        <Hint tone="warning">Dieser Computer ist ohne Bestätigung eingestellt: Der Agent bedient ihn, ohne dass die fragende Person es vorher freigibt.</Hint>
      )}
    </>
  );
}

/** Erstellt oder überarbeitet die Anweisungen mit dem Modell aus Einstellungen › Prompt-Assistent. */
function PromptAssistant({ form, onApply }: { form: AgentInput; onApply: (instructions: string) => void }) {
  const [open, setOpen] = useState(false);
  const [request, setRequest] = useState("");
  const [busy, setBusy] = useState<"create" | "improve">();
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<PromptAssistResult>();
  const [previous, setPrevious] = useState<string>();
  const hasInstructions = !!form.instructions.trim();

  const run = async (mode: "create" | "improve") => {
    setBusy(mode);
    setError(undefined);
    setResult(undefined);
    try {
      setResult(
        await api.post<PromptAssistResult>("/agents/instructions", {
          mode,
          request: request.trim(),
          current: form.instructions,
          agent: {
            name: form.name.trim(),
            description: form.description,
            persona: form.persona,
            addressForm: form.addressForm,
            retrievalMode: form.retrievalMode,
            remindersEnabled: form.remindersEnabled,
            webSearchEnabled: form.webSearchEnabled,
            webFetchEnabled: form.webFetchEnabled,
            email: form.email?.trim() && EMAIL_RE.test(form.email.trim()) ? form.email.trim().toLowerCase() : null,
            spaceIds: form.spaceIds,
            mcpServerIds: form.mcpServerIds,
            skillIds: form.skillIds,
          },
        }),
      );
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(undefined);
    }
  };

  const apply = () => {
    if (!result) return;
    setPrevious(form.instructions);
    onApply(result.instructions);
    setResult(undefined);
  };

  if (!open) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-surface-secondary px-4 py-3">
        <p className="text-sm text-muted">Keine Idee, wie du es formulieren sollst? Der Prompt-Assistent schreibt die Anweisungen für dich.</p>
        <div className="flex gap-1">
          {previous !== undefined && (
            <Button
              size="sm"
              variant="ghost"
              onPress={() => {
                onApply(previous);
                setPrevious(undefined);
              }}
            >
              <Undo2 className="size-4" /> Rückgängig
            </Button>
          )}
          <Button size="sm" variant="secondary" onPress={() => setOpen(true)}>
            <Sparkles className="size-4" /> Prompt-Assistent
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-accent/30 bg-accent/5 p-4">
      <div className="flex items-center gap-2 text-sm font-medium text-foreground">
        <Sparkles className="size-4 text-accent" /> Prompt-Assistent
      </div>
      <TextAreaField
        label={hasInstructions ? "Was soll anders werden? (optional)" : "Was soll der Agent tun?"}
        value={request}
        onChange={setRequest}
        rows={3}
        placeholder={
          hasInstructions
            ? "z. B. Bei Hardware-Defekten immer zuerst nach der Inventarnummer fragen."
            : "z. B. Hilft bei IT-Fragen rund um Laptop, VPN und Drucker. Bei Störungen aufs Ticketsystem verweisen, keine Passwörter zurücksetzen."
        }
        description="Name, Beschreibung, Persönlichkeit, Anrede, Wissensbereiche, Skills und Tools des Agenten fließen automatisch mit ein."
      />
      <div className="flex flex-wrap justify-end gap-2">
        <Button size="sm" variant="tertiary" onPress={() => setOpen(false)} isDisabled={!!busy}>
          Schließen
        </Button>
        {hasInstructions && (
          <Button size="sm" variant="secondary" onPress={() => void run("improve")} isPending={busy === "improve"} isDisabled={!!busy}>
            Bestehende verbessern
          </Button>
        )}
        <Button
          size="sm"
          variant={hasInstructions ? "secondary" : "primary"}
          onPress={() => void run("create")}
          isPending={busy === "create"}
          isDisabled={!!busy || (!request.trim() && !form.name.trim() && !form.description.trim())}
        >
          {hasInstructions ? "Neu schreiben" : "Anweisungen erstellen"}
        </Button>
      </div>
      {error && <ErrorBox error={error} />}
      {result && (
        <div className="flex flex-col gap-2">
          <div className="max-h-72 overflow-y-auto whitespace-pre-wrap rounded-lg border border-border bg-surface p-3 text-sm text-foreground">{result.instructions}</div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted">
              Vorschlag von {result.model}. Platzhalter in [eckigen Klammern] bitte ersetzen.
            </span>
            <div className="flex gap-2">
              <Button size="sm" variant="tertiary" onPress={() => setResult(undefined)}>
                Verwerfen
              </Button>
              <Button size="sm" variant="primary" onPress={apply}>
                Übernehmen
              </Button>
            </div>
          </div>
        </div>
      )}
      {previous !== undefined && !result && (
        <div className="flex justify-end">
          <Button
            size="sm"
            variant="ghost"
            onPress={() => {
              onApply(previous);
              setPrevious(undefined);
            }}
          >
            <Undo2 className="size-4" /> Vorherige Anweisungen wiederherstellen
          </Button>
        </div>
      )}
    </div>
  );
}

type ChatLine = { role: "user" | "assistant"; text: string; sources?: PlaygroundReply["sources"]; tools?: PlaygroundReply["tools"]; error?: boolean };

function Playground({ agent, users, onClose }: { agent: Agent; users: User[]; onClose: () => void }) {
  const [userId, setUserId] = useState<string | null>(users[0]?.id ?? null);
  const [text, setText] = useState("");
  const [lines, setLines] = useState<ChatLine[]>([]);
  const [busy, setBusy] = useState(false);

  const send = async () => {
    const question = text.trim();
    if (!question || !userId) return;
    setLines((l) => [...l, { role: "user", text: question }]);
    setText("");
    setBusy(true);
    try {
      const reply = await api.post<PlaygroundReply>("/playground", { userId, agentSlug: agent.slug, text: question });
      setLines((l) => [...l, ...reply.messages.map((m, i) => ({ role: "assistant" as const, text: m, ...(i === reply.messages.length - 1 ? { sources: reply.sources, tools: reply.tools.filter((t) => t.name !== "search_knowledge") } : {}) }))]);
    } catch (err) {
      setLines((l) => [...l, { role: "assistant", text: errorMessage(err), error: true }]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog isOpen size="lg" onOpenChange={(o) => !o && onClose()} title={`${agent.name} ausprobieren`}>
      <SelectField
        label="Fragen als"
        value={userId}
        onChange={(v) => {
          setUserId(v);
          setLines([]);
        }}
        options={users.map((u) => ({ id: u.id, label: u.displayName, description: u.email ?? undefined }))}
        description="Der Agent antwortet so, wie er dieser Person im Einzelchat antworten würde – mit ihren Rechten. Nichts wird im Verlauf gespeichert."
      />
      <div className="flex min-h-64 flex-col gap-2 rounded-xl border border-border bg-surface-secondary p-4">
        {lines.length === 0 && <p className="m-auto text-sm text-muted">Stell eine Frage, z. B. „Wie komme ich ins VPN?“</p>}
        {lines.map((l, i) => (
          <div key={i} className={`flex ${l.role === "user" ? "justify-end" : "justify-start"}`}>
            <div
              className={`max-w-[80%] whitespace-pre-wrap rounded-2xl px-4 py-2 text-sm ${
                l.role === "user" ? "bg-accent text-accent-foreground" : l.error ? "bg-danger/10 text-danger" : "bg-surface text-foreground shadow-sm"
              }`}
            >
              {l.text}
              {l.sources && l.sources.length > 0 && (
                <div className="mt-2 border-t border-border pt-2 text-xs text-muted">
                  Quellen: {l.sources.map((s) => `${s.title} (${s.space})`).join(" · ")}
                </div>
              )}
              {l.tools && l.tools.length > 0 && (
                <div className="mt-2 border-t border-border pt-2 text-xs text-muted">
                  Tools: {l.tools.map((t) => `${t.server}: ${t.name}${t.ok ? "" : " (Fehler)"}`).join(" · ")}
                </div>
              )}
            </div>
          </div>
        ))}
        {busy && <div className="text-sm text-muted">{agent.name} schreibt …</div>}
      </div>
      <form
        className="flex items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <div className="flex-1">
          <Field label="Nachricht" value={text} onChange={setText} placeholder="Frage eingeben …" isDisabled={!userId} />
        </div>
        <Button type="submit" variant="primary" isPending={busy} isDisabled={!text.trim() || !userId} isIconOnly aria-label="Senden">
          <Send className="size-4" />
        </Button>
      </form>
      {users.length === 0 && <p className="text-sm text-muted">Lege zuerst unter „Nutzer & Gruppen“ eine Person an.</p>}
    </Dialog>
  );
}
