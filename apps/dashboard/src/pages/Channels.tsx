import { useEffect, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Card, Chip, Table } from "@heroui/react";
import { Download, Link2, Link2Off } from "lucide-react";
import {
  api,
  CHANNEL_LABELS,
  SECRET_MASK,
  type Agent,
  type ChannelName,
  type ChannelStatus,
  type Channels,
  type Conversation,
  type DiscordConfig,
  type Space,
  type TeamsConfig,
  type TelegramConfig,
} from "../api.ts";
import {
  ChannelStateChip,
  ConfirmButton,
  CopyButton,
  Dialog,
  EmptyHint,
  ErrorBox,
  Field,
  Hint,
  Loading,
  MultiSelectField,
  PageHeader,
  SecretField,
  Section,
  SelectField,
  SwitchField,
  formatRelative,
  tryToast,
  withToast,
} from "../ui.tsx";

export function ChannelsPage() {
  const [poll, setPoll] = useState(false);
  const q = useQuery({ queryKey: ["channels"], queryFn: () => api.get<Channels>("/channels"), refetchInterval: poll ? 3000 : 15_000 });

  // Nach dem Speichern alle 3 s pollen, bis kein Kanal mehr „verbindet“ (max. 1 Minute)
  useEffect(() => {
    if (!poll) return;
    const t = setTimeout(() => setPoll(false), 60_000);
    return () => clearTimeout(t);
  }, [poll]);
  useEffect(() => {
    if (poll && q.data && !Object.values(q.data).some((c) => c.status.state === "starting")) {
      const t = setTimeout(() => setPoll(false), 6000);
      return () => clearTimeout(t);
    }
  }, [poll, q.data]);

  return (
    <>
      <PageHeader
        title="Kanäle"
        description="Über diese Plattformen schreiben eure Mitarbeitenden mit den Agenten. Änderungen werden sofort übernommen – ein Neustart ist nicht nötig."
      />
      {q.isPending ? (
        <Loading />
      ) : q.isError ? (
        <ErrorBox error={q.error} />
      ) : (
        <div className="mb-8 grid gap-6 xl:grid-cols-2">
          <TelegramCard data={q.data.telegram} onSaved={() => setPoll(true)} />
          <DiscordCard data={q.data.discord} onSaved={() => setPoll(true)} />
          <div className="xl:col-span-2">
            <TeamsCard data={q.data.teams} onSaved={() => setPoll(true)} />
          </div>
        </div>
      )}
      <Bindings />
    </>
  );
}

// ---- Karten pro Plattform ---------------------------------------------------------

function useChannelSave<T>(channel: ChannelName, onSaved: () => void) {
  const qc = useQueryClient();
  const [saving, setSaving] = useState(false);
  const save = async (body: T) => {
    setSaving(true);
    const res = await withToast(() => api.put<Channels>(`/channels/${channel}`, body), `${CHANNEL_LABELS[channel]} gespeichert`);
    setSaving(false);
    if (res) {
      qc.setQueryData(["channels"], res);
      void qc.invalidateQueries({ queryKey: ["overview"] });
      onSaved();
    }
    return res;
  };
  return { save, saving };
}

function ChannelCard({ title, status, enabled, onToggle, children, steps, footer }: { title: string; status: ChannelStatus; enabled: boolean; onToggle: (v: boolean) => void; children: ReactNode; steps: ReactNode; footer: ReactNode }) {
  return (
    <Card className="h-full">
      <Card.Header className="flex flex-row items-start justify-between gap-3">
        <div>
          <Card.Title>{title}</Card.Title>
          <Card.Description>
            <StatusLine status={status} />
          </Card.Description>
        </div>
        <SwitchField label="Aktiv" isSelected={enabled} onChange={onToggle} />
      </Card.Header>
      <Card.Content className="flex flex-col gap-4">
        {children}
        <details className="rounded-xl border border-border bg-surface-secondary px-4 py-3 text-sm">
          <summary className="cursor-pointer font-medium text-foreground">Schritt für Schritt einrichten</summary>
          <ol className="mt-3 list-decimal space-y-2 pl-5 text-muted">{steps}</ol>
        </details>
      </Card.Content>
      <Card.Footer className="flex justify-end gap-2">{footer}</Card.Footer>
    </Card>
  );
}

function StatusLine({ status }: { status: ChannelStatus }) {
  if (!status.enabled) return <span className="text-muted">Nicht aktiviert</span>;
  return (
    <span className="flex flex-wrap items-center gap-2">
      <ChannelStateChip state={status.state} />
      {status.account && <span className="text-foreground">{status.account}</span>}
      {status.detail && <span className={status.state === "error" ? "text-danger" : "text-muted"}>{status.detail}</span>}
    </span>
  );
}

function TelegramCard({ data, onSaved }: { data: Channels["telegram"]; onSaved: () => void }) {
  const [form, setForm] = useState<TelegramConfig>({ enabled: data.enabled, botToken: data.botToken });
  const { save, saving } = useChannelSave<TelegramConfig>("telegram", onSaved);
  const missing = form.enabled && !form.botToken;
  return (
    <ChannelCard
      title="Telegram"
      status={data.status}
      enabled={form.enabled}
      onToggle={(enabled) => setForm({ ...form, enabled })}
      steps={
        <>
          <li>
            In Telegram <a className="text-accent" href="https://t.me/BotFather" target="_blank" rel="noreferrer">@BotFather</a> öffnen und <code>/newbot</code> senden.
          </li>
          <li>Namen und Benutzernamen für den Bot vergeben (z. B. „Firma Assistent“, „firma_assistent_bot“).</li>
          <li>Den angezeigten Token hier einfügen, „Aktiv“ einschalten und speichern.</li>
          <li>Kein öffentlicher Zugang nötig – der Bot verbindet sich von selbst mit Telegram.</li>
        </>
      }
      footer={
        <Button variant="primary" isPending={saving} isDisabled={missing} onPress={() => save(form)}>
          Speichern
        </Button>
      }
    >
      <SecretField label="Bot-Token" mask={SECRET_MASK} value={form.botToken} onChange={(botToken) => setForm({ ...form, botToken })} placeholder="123456789:AA…" error={missing ? "Für den Betrieb wird ein Token benötigt" : undefined} />
    </ChannelCard>
  );
}

function DiscordCard({ data, onSaved }: { data: Channels["discord"]; onSaved: () => void }) {
  const [form, setForm] = useState<DiscordConfig>({ enabled: data.enabled, botToken: data.botToken });
  const { save, saving } = useChannelSave<DiscordConfig>("discord", onSaved);
  const missing = form.enabled && !form.botToken;
  return (
    <ChannelCard
      title="Discord"
      status={data.status}
      enabled={form.enabled}
      onToggle={(enabled) => setForm({ ...form, enabled })}
      steps={
        <>
          <li>
            Im <a className="text-accent" href="https://discord.com/developers/applications" target="_blank" rel="noreferrer">Discord Developer Portal</a> eine Application anlegen.
          </li>
          <li>Unter „Bot“ den Token erzeugen und hier einfügen.</li>
          <li>
            Unter „Bot › Privileged Gateway Intents“ den <strong>Message Content Intent</strong> aktivieren.
          </li>
          <li>Unter „OAuth2 › URL Generator“ Scope „bot“ mit den Rechten „Nachrichten lesen/senden“ wählen und den Bot über den Link auf euren Server einladen.</li>
        </>
      }
      footer={
        <Button variant="primary" isPending={saving} isDisabled={missing} onPress={() => save(form)}>
          Speichern
        </Button>
      }
    >
      <SecretField label="Bot-Token" mask={SECRET_MASK} value={form.botToken} onChange={(botToken) => setForm({ ...form, botToken })} error={missing ? "Für den Betrieb wird ein Token benötigt" : undefined} />
    </ChannelCard>
  );
}

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function TeamsCard({ data, onSaved }: { data: Channels["teams"]; onSaved: () => void }) {
  const { status, ...initial } = data;
  const [form, setForm] = useState<TeamsConfig>(initial);
  const { save, saving } = useChannelSave<TeamsConfig>("teams", onSaved);
  const set = (patch: Partial<TeamsConfig>) => setForm({ ...form, ...patch });
  const publicUrl = form.publicUrl.trim().replace(/\/+$/, "");
  const endpoint = publicUrl ? `${publicUrl}/api/messages` : "";
  const errors = {
    clientId: form.clientId && !GUID_RE.test(form.clientId.trim()) ? "Erwartet wird eine GUID (xxxxxxxx-xxxx-…)" : undefined,
    tenantId: form.tenantId && !GUID_RE.test(form.tenantId.trim()) ? "Erwartet wird eine GUID" : undefined,
    publicUrl: publicUrl && !/^https:\/\/\S+$/.test(publicUrl) ? "Teams verlangt eine https://-Adresse" : undefined,
  };
  const incomplete = form.enabled && (!form.clientId || !form.clientSecret || !form.tenantId || (!form.socketMode && !publicUrl));
  const invalid = Object.values(errors).some(Boolean) || incomplete;

  return (
    <ChannelCard
      title="Microsoft Teams"
      status={status}
      enabled={form.enabled}
      onToggle={(enabled) => set({ enabled })}
      steps={
        <>
          <li>
            <strong>Entra ID › App-Registrierungen:</strong> neue App (Single Tenant) anlegen, ein Client-Secret erzeugen. Anwendungs-ID, Secret und Verzeichnis-ID (Tenant) hier eintragen.
          </li>
          <li>
            <strong>Azure-Portal › Azure Bot</strong> anlegen (Typ „Single Tenant“, App-ID aus Schritt 1). Als Messaging-Endpunkt die Adresse unten eintragen und unter „Kanäle“ Microsoft Teams aktivieren.
          </li>
          <li>Eure IT leitet die öffentliche Adresse per Reverse Proxy (HTTPS) an den Zorma-Server, Port 3978, weiter.</li>
          <li>Speichern, dann das App-Paket herunterladen und im Teams Admin Center unter „Apps verwalten › Hochladen“ freigeben.</li>
        </>
      }
      footer={
        <>
          <Button variant="secondary" isDisabled={!data.clientId} onPress={() => window.open("/api/v1/channels/teams/app-package", "_blank")}>
            <Download className="size-4" /> App-Paket herunterladen
          </Button>
          <Button variant="primary" isPending={saving} isDisabled={invalid} onPress={() => save({ ...form, clientId: form.clientId.trim(), tenantId: form.tenantId.trim(), publicUrl })}>
            Speichern
          </Button>
        </>
      }
    >
      <div className="grid gap-4 md:grid-cols-3">
        <Field label="Anwendungs-ID (Client-ID)" value={form.clientId} onChange={(clientId) => set({ clientId })} error={errors.clientId} placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" />
        <SecretField label="Client-Secret" mask={SECRET_MASK} value={form.clientSecret} onChange={(clientSecret) => set({ clientSecret })} />
        <Field label="Verzeichnis-ID (Tenant-ID)" value={form.tenantId} onChange={(tenantId) => set({ tenantId })} error={errors.tenantId} placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" />
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <Field
          label="Öffentliche Adresse"
          value={form.publicUrl}
          onChange={(v) => set({ publicUrl: v })}
          placeholder="https://bot.firma.de"
          error={errors.publicUrl}
          description="Unter dieser HTTPS-Adresse ist Zorma aus dem Internet erreichbar."
          isDisabled={form.socketMode}
        />
        <div className="flex flex-col gap-1">
          <span className="text-sm font-medium text-foreground">Messaging-Endpunkt für den Azure Bot</span>
          {endpoint && !form.socketMode ? (
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded-lg bg-surface-secondary px-3 py-2 text-sm">{endpoint}</code>
              <CopyButton text={endpoint} />
            </div>
          ) : (
            <span className="text-sm text-muted">{form.socketMode ? "Im Socket-Modus nicht nötig." : "Erscheint, sobald die öffentliche Adresse eingetragen ist."}</span>
          )}
        </div>
      </div>
      <SwitchField
        label="Socket-Modus (experimentell)"
        description="Verbindung ohne öffentliche Adresse über eine ausgehende WebSocket-Verbindung. Microsoft empfiehlt das nur für Tests."
        isSelected={form.socketMode}
        onChange={(socketMode) => set({ socketMode })}
      />
      {incomplete && <Hint tone="warning">Zum Aktivieren bitte Anwendungs-ID, Secret, Tenant-ID und die öffentliche Adresse eintragen.</Hint>}
    </ChannelCard>
  );
}

// ---- Kanalbindungen ----------------------------------------------------------------

function Bindings() {
  const qc = useQueryClient();
  const conv = useQuery({ queryKey: ["conversations"], queryFn: () => api.get<Conversation[]>("/conversations") });
  const agents = useQuery({ queryKey: ["agents"], queryFn: () => api.get<Agent[]>("/agents") });
  const spaces = useQuery({ queryKey: ["spaces"], queryFn: () => api.get<Space[]>("/spaces") });
  const [edit, setEdit] = useState<Conversation>();

  const unbind = async (c: Conversation) => {
    await api.del(`/bindings/${c.channel}/${encodeURIComponent(c.externalId)}`);
    await qc.invalidateQueries({ queryKey: ["conversations"] });
  };

  return (
    <Section
      title="Gruppenchats & Kanäle"
      description="Legt fest, welcher Agent in einem Gruppenchat oder Kanal antwortet und welches Wissen dort sichtbar ist. Ohne Festlegung antwortet der Agent, den die Person gewählt hat – mit allgemein freigegebenem Wissen, da alle mitlesen."
    >
      {conv.isPending ? (
        <Loading />
      ) : conv.isError ? (
        <ErrorBox error={conv.error} />
      ) : conv.data.length === 0 ? (
        <EmptyHint title="Noch keine Gruppenchats">Fügt den Bot zu einem Teams-Kanal, Discord-Kanal oder einer Telegram-Gruppe hinzu und erwähnt ihn einmal – dann erscheint der Chat hier.</EmptyHint>
      ) : (
        <Table>
          <Table.ScrollContainer>
            <Table.Content aria-label="Gruppenchats">
              <Table.Header>
                <Table.Column isRowHeader>Chat</Table.Column>
                <Table.Column>Plattform</Table.Column>
                <Table.Column>Agent</Table.Column>
                <Table.Column>Freigegebenes Wissen</Table.Column>
                <Table.Column>Zuletzt aktiv</Table.Column>
                <Table.Column>
                  <span className="sr-only">Aktionen</span>
                </Table.Column>
              </Table.Header>
              <Table.Body>
                {conv.data.map((c) => (
                  <Table.Row key={c.id} id={c.id}>
                    <Table.Cell>
                      <div className="font-medium">{c.title ?? "Unbenannter Chat"}</div>
                      <div className="max-w-56 truncate text-xs text-muted" title={c.externalId}>
                        {c.externalId}
                      </div>
                    </Table.Cell>
                    <Table.Cell>{CHANNEL_LABELS[c.channel]}</Table.Cell>
                    <Table.Cell>{c.binding ? c.binding.agentName : <span className="text-muted">Wahl der Person</span>}</Table.Cell>
                    <Table.Cell>
                      {c.binding && c.binding.allowedSpaceIds.length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {c.binding.allowedSpaceIds.map((id) => (
                            <Chip key={id} size="sm" variant="soft">
                              {spaces.data?.find((s) => s.id === id)?.name ?? "?"}
                            </Chip>
                          ))}
                        </div>
                      ) : (
                        <span className="text-muted">nur allgemein freigegebenes</span>
                      )}
                    </Table.Cell>
                    <Table.Cell className="whitespace-nowrap text-muted">{formatRelative(c.lastMessageAt)}</Table.Cell>
                    <Table.Cell>
                      <div className="flex justify-end gap-1">
                        <Button size="sm" variant="secondary" onPress={() => setEdit(c)}>
                          <Link2 className="size-4" /> Festlegen
                        </Button>
                        {c.binding && (
                          <ConfirmButton isIconOnly ariaLabel="Festlegung aufheben" title="Festlegung aufheben?" body="Danach antwortet in diesem Chat wieder der Agent, den die jeweilige Person gewählt hat." confirmLabel="Aufheben" onConfirm={() => unbind(c)}>
                            <Link2Off className="size-4" />
                          </ConfirmButton>
                        )}
                      </div>
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Content>
          </Table.ScrollContainer>
        </Table>
      )}
      {edit && <BindingDialog conversation={edit} agents={agents.data ?? []} spaces={spaces.data ?? []} onClose={() => setEdit(undefined)} />}
    </Section>
  );
}

function BindingDialog({ conversation, agents, spaces, onClose }: { conversation: Conversation; agents: Agent[]; spaces: Space[]; onClose: () => void }) {
  const qc = useQueryClient();
  const [agentId, setAgentId] = useState(conversation.binding?.agentId ?? "");
  const [spaceIds, setSpaceIds] = useState<string[]>(conversation.binding?.allowedSpaceIds ?? []);
  const [busy, setBusy] = useState(false);
  const agent = agents.find((a) => a.id === agentId);
  const agentSpaces = agent ? spaces.filter((s) => agent.spaceIds.includes(s.id)) : spaces;

  const save = async () => {
    if (!agent) return;
    setBusy(true);
    const ok = await tryToast(
      () =>
        api.put("/bindings", {
          channel: conversation.channel,
          conversationId: conversation.externalId,
          agentSlug: agent.slug,
          allowedSpaceIds: spaceIds.filter((id) => agent.spaceIds.includes(id)),
        }),
      "Festlegung gespeichert",
    );
    setBusy(false);
    if (ok) {
      await qc.invalidateQueries({ queryKey: ["conversations"] });
      onClose();
    }
  };

  return (
    <Dialog
      isOpen
      onOpenChange={(o) => !o && onClose()}
      title={`Agent für „${conversation.title ?? conversation.externalId}“`}
      footer={
        <>
          <Button variant="tertiary" onPress={onClose}>
            Abbrechen
          </Button>
          <Button variant="primary" onPress={save} isPending={busy} isDisabled={!agent}>
            Speichern
          </Button>
        </>
      }
    >
      <SelectField label="Agent" value={agentId || null} onChange={setAgentId} options={agents.filter((a) => a.enabled).map((a) => ({ id: a.id, label: a.name, description: a.description }))} />
      <MultiSelectField
        label="In diesem Chat freigegebenes Wissen"
        value={spaceIds}
        onChange={setSpaceIds}
        options={agentSpaces.map((s) => ({ id: s.id, label: s.name }))}
        placeholder="Nur allgemein freigegebenes Wissen"
        description="Alle im Chat sehen die Antworten. Gib nur Wissen frei, das alle Mitglieder sehen dürfen. Zur Auswahl stehen die Bereiche des Agenten."
      />
    </Dialog>
  );
}
