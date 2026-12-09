import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Card, Chip, Tabs } from "@heroui/react";
import { Bot, Mail, MessageCircle, Pencil, Plus, Send, Trash2 } from "lucide-react";
import { api, errorMessage, type Agent, type AgentInput, type Group, type McpServer, type PlaygroundReply, type Settings, type Space, type User } from "../api.ts";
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
  email: null,
  spaceIds: [],
  mcpServerIds: [],
};

export function AgentsPage() {
  const agents = useQuery({ queryKey: ["agents"], queryFn: () => api.get<Agent[]>("/agents") });
  const spaces = useQuery({ queryKey: ["spaces"], queryFn: () => api.get<Space[]>("/spaces") });
  const users = useQuery({ queryKey: ["users"], queryFn: () => api.get<User[]>("/users") });
  const groups = useQuery({ queryKey: ["groups"], queryFn: () => api.get<Group[]>("/groups") });
  const settings = useQuery({ queryKey: ["settings"], queryFn: () => api.get<Settings>("/settings") });
  const mcpServers = useQuery({ queryKey: ["mcp-servers"], queryFn: () => api.get<McpServer[]>("/mcp-servers") });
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
                  {a.email && (
                    <Chip size="sm" variant="soft">
                      <Mail className="size-3" aria-hidden />
                      {a.email}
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
  existingSlugs,
  onClose,
}: {
  agent?: Agent;
  spaces: Space[];
  users: User[];
  groups: Group[];
  mcpServers: McpServer[];
  existingSlugs: string[];
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const models = useQuery({ queryKey: ["models"], queryFn: () => api.get<{ models: string[] }>("/models"), retry: false, staleTime: 60_000 });
  const [form, setForm] = useState<AgentInput>(() => (agent ? { ...agent } : { ...emptyAgent }));
  const [slugTouched, setSlugTouched] = useState(!!agent);
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<AgentInput>) => setForm((f) => ({ ...f, ...patch }));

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
    email: form.email?.trim() && !EMAIL_RE.test(form.email.trim()) ? "Bitte eine gültige E-Mail-Adresse angeben" : undefined,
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
      email: form.email?.trim().toLowerCase() || null,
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
          <Field
            label="E-Mail-Adresse (optional)"
            type="email"
            value={form.email ?? ""}
            onChange={(email) => set({ email })}
            placeholder="z. B. it-support@firma.de"
            error={errors.email}
            description="Mit Adresse kann der Agent E-Mails verschicken. Die Domain braucht passende DNS-Einträge (SPF), siehe Einstellungen › E-Mail-Versand."
          />
          <SwitchField label="Aktiv" description="Deaktivierte Agenten antworten niemandem." isSelected={form.enabled} onChange={(enabled) => set({ enabled })} />
        </Tabs.Panel>

        <Tabs.Panel id="verhalten" className="flex flex-col gap-4 pt-4">
          <TextAreaField
            label="Anweisungen"
            value={form.instructions}
            onChange={(instructions) => set({ instructions })}
            rows={6}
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
          {form.email?.trim() && EMAIL_RE.test(form.email.trim()) && <Hint>Eingebautes Tool: E-Mails verschicken von {form.email.trim().toLowerCase()}</Hint>}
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
        </Tabs.Panel>
      </Tabs>
    </Dialog>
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
