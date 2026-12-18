import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Card, Checkbox, CheckboxGroup, Chip, Description, Label, toast } from "@heroui/react";
import { CheckCircle2, Pencil, Plug, PlugZap, Plus, RefreshCw, Trash2, X, XCircle } from "lucide-react";
import { api, errorMessage, SECRET_MASK, type Agent, type McpServer, type McpConfirmMode, type McpServerInput, type McpTestResult, type McpTool, type McpToolApproval } from "../api.ts";
import {
  ConfirmButton,
  Dialog,
  EmptyHint,
  ErrorBox,
  Field,
  ConnectionOptions,
  Hint,
  hostIpError,
  Loading,
  PageHeader,
  SecretField,
  SelectField,
  SLUG_RE,
  StatusDot,
  SwitchField,
  formatRelative,
  slugify,
  tryToast,
  withToast,
} from "../ui.tsx";

const TRANSPORTS = [
  { id: "auto", label: "Automatisch", description: "Erst Streamable HTTP, sonst das ältere HTTP+SSE." },
  { id: "streamable-http", label: "Streamable HTTP", description: "Aktueller MCP-Standard, meist unter …/mcp." },
  { id: "sse", label: "HTTP+SSE (älter)", description: "Für ältere Server, meist unter …/sse." },
];

const emptyServer: McpServerInput = { slug: "", name: "", description: "", url: "", transport: "auto", headers: [], hostIp: "", ignoreTlsErrors: false, enabled: true, enabledTools: null, confirmMode: "mutating", confirmOverrides: {} };

export function ToolsPage() {
  const servers = useQuery({ queryKey: ["mcp-servers"], queryFn: () => api.get<McpServer[]>("/mcp-servers") });
  const agents = useQuery({ queryKey: ["agents"], queryFn: () => api.get<Agent[]>("/agents") });
  const [editing, setEditing] = useState<McpServer | "new">();

  return (
    <>
      <PageHeader
        title="Tools (MCP)"
        description="Über MCP-Server bekommen Agenten Zugriff auf externe Systeme – z. B. Ticketsystem, Kalender oder CRM. Hier bindest du Server an; welcher Agent welche Tools nutzen darf, legst du beim Agenten fest."
        actions={
          <Button variant="primary" onPress={() => setEditing("new")}>
            <Plus className="size-4" /> MCP-Server hinzufügen
          </Button>
        }
      />
      {servers.isPending ? (
        <Loading />
      ) : servers.isError ? (
        <ErrorBox error={servers.error} />
      ) : servers.data.length === 0 ? (
        <EmptyHint title="Noch keine MCP-Server" action={<Button variant="primary" onPress={() => setEditing("new")}>Ersten Server anbinden</Button>}>
          Viele Anwendungen bieten inzwischen einen MCP-Server an. Du brauchst nur seine Adresse und ggf. einen API-Schlüssel.
        </EmptyHint>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {servers.data.map((s) => (
            <ServerCard key={s.id} server={s} agents={agents.data ?? []} onEdit={() => setEditing(s)} />
          ))}
        </div>
      )}
      <div className="mt-6">
        <Hint>
          Tools laufen mit den Zugangsdaten des MCP-Servers, nicht mit denen der fragenden Person. Gib einem Agenten deshalb nur Tools, die alle seine Nutzer verwenden dürfen –
          in Gruppenchats sehen außerdem alle Mitlesenden die Antwort. Agenten mit Tools brauchen ein Modell mit Tool-Calling.
        </Hint>
      </div>
      {editing && (
        <ServerDialog server={editing === "new" ? undefined : editing} existingSlugs={(servers.data ?? []).map((s) => s.slug)} onClose={() => setEditing(undefined)} />
      )}
    </>
  );
}

function ServerStatus({ server }: { server: McpServer }) {
  if (!server.enabled)
    return <StatusDot tone="warning">Deaktiviert</StatusDot>;
  if (server.lastError)
    return <StatusDot tone="danger">Fehler</StatusDot>;
  if (!server.lastCheckedAt)
    return <StatusDot tone="neutral">Nicht geprüft</StatusDot>;
  return <StatusDot tone="success">Verbunden</StatusDot>;
}

function ServerCard({ server: s, agents, onEdit }: { server: McpServer; agents: Agent[]; onEdit: () => void }) {
  const qc = useQueryClient();
  const [refreshing, setRefreshing] = useState(false);
  const enabledCount = s.enabledTools === null ? s.tools.length : s.tools.filter((t) => s.enabledTools!.includes(t.name)).length;
  const usedBy = agents.filter((a) => s.agentIds.includes(a.id));

  const refresh = async () => {
    setRefreshing(true);
    const res = await withToast(() => api.post<McpServer>(`/mcp-servers/${s.id}/refresh`));
    setRefreshing(false);
    if (res) {
      qc.setQueryData<McpServer[]>(["mcp-servers"], (list) => list?.map((x) => (x.id === res.id ? res : x)));
      if (res.lastError) toast.danger(res.lastError);
      else toast.success(`${res.tools.length} Tools gefunden`);
    }
  };

  return (
    <Card className={s.enabled ? "" : "opacity-60"}>
      <Card.Header className="flex flex-row items-start gap-3">
        <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-accent/10 text-accent">
          <Plug className="size-5" />
        </div>
        <div className="min-w-0 flex-1">
          <Card.Title className="truncate">{s.name}</Card.Title>
          <Card.Description className="truncate" title={s.url}>
            {s.url}
          </Card.Description>
        </div>
        <ServerStatus server={s} />
      </Card.Header>
      <Card.Content className="flex flex-1 flex-col gap-3 text-sm">
        {s.description && <p className="line-clamp-2 text-muted">{s.description}</p>}
        {s.lastError ? (
          <p className="text-danger">{s.lastError}</p>
        ) : (
          s.serverInfo && (
            <p className="text-muted">
              {s.serverInfo.title ?? s.serverInfo.name} {s.serverInfo.version} · geprüft {formatRelative(s.lastCheckedAt)}
            </p>
          )
        )}
        <div className="flex flex-wrap gap-1">
          <Chip size="sm" variant="soft">
            {s.enabledTools === null ? `alle ${s.tools.length} Tools` : `${enabledCount} von ${s.tools.length} Tools`}
          </Chip>
          <Chip size="sm" variant="soft" color={s.confirmMode === "none" ? "warning" : "success"}>
            {{ none: "ohne Bestätigung", mutating: "Bestätigung bei Änderungen", all: "Bestätigung bei allen Tools" }[s.confirmMode ?? "mutating"]}
          </Chip>
          <Chip size="sm" variant="soft" color={usedBy.length ? "accent" : "default"}>
            {usedBy.length ? `genutzt von ${usedBy.map((a) => a.name).join(", ")}` : "noch keinem Agenten zugewiesen"}
          </Chip>
        </div>
      </Card.Content>
      <Card.Footer className="flex justify-end gap-1">
        <Button size="sm" variant="ghost" onPress={refresh} isPending={refreshing}>
          <RefreshCw className="size-4" /> Tools aktualisieren
        </Button>
        <Button size="sm" variant="secondary" onPress={onEdit}>
          <Pencil className="size-4" /> Bearbeiten
        </Button>
        <ConfirmButton
          isIconOnly
          ariaLabel={`${s.name} entfernen`}
          title={`„${s.name}“ entfernen?`}
          body={usedBy.length ? `Die Agenten ${usedBy.map((a) => a.name).join(", ")} verlieren damit Zugriff auf diese Tools.` : "Der Server wird aus Zorma entfernt."}
          confirmLabel="Entfernen"
          onConfirm={async () => {
            await api.del(`/mcp-servers/${s.id}`);
            await qc.invalidateQueries({ queryKey: ["mcp-servers"] });
            void qc.invalidateQueries({ queryKey: ["agents"] });
          }}
        >
          <Trash2 className="size-4" />
        </ConfirmButton>
      </Card.Footer>
    </Card>
  );
}

function ServerDialog({ server, existingSlugs, onClose }: { server?: McpServer; existingSlugs: string[]; onClose: () => void }) {
  const qc = useQueryClient();
  const [form, setForm] = useState<McpServerInput>(() =>
    server
      ? { slug: server.slug, name: server.name, description: server.description, url: server.url, transport: server.transport, headers: server.headers, hostIp: server.hostIp ?? "", ignoreTlsErrors: server.ignoreTlsErrors ?? false, enabled: server.enabled, enabledTools: server.enabledTools, confirmMode: server.confirmMode ?? "mutating", confirmOverrides: server.confirmOverrides ?? {} }
      : { ...emptyServer, headers: [{ name: "Authorization", value: "" }] },
  );
  const [slugTouched, setSlugTouched] = useState(!!server);
  const [test, setTest] = useState<McpTestResult>();
  const [testing, setTesting] = useState(false);
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<McpServerInput>) => setForm((f) => ({ ...f, ...patch }));

  const tools: McpTool[] = test?.ok ? test.tools : (server?.tools ?? []);
  const errors = {
    name: !form.name.trim() ? "Bitte einen Namen angeben" : undefined,
    slug: !server
      ? !form.slug
        ? "Bitte einen Kurznamen angeben"
        : !SLUG_RE.test(form.slug)
          ? "Nur Kleinbuchstaben, Ziffern und Bindestriche"
          : existingSlugs.includes(form.slug)
            ? "Diesen Kurznamen gibt es schon"
            : undefined
      : undefined,
    url: !form.url ? "Bitte die Adresse angeben" : !/^https?:\/\/\S+$/.test(form.url.trim()) ? "Bitte eine vollständige URL mit http:// oder https:// angeben" : undefined,
    hostIp: hostIpError(form.hostIp),
  };
  const invalid = Object.values(errors).some(Boolean);
  const cleanHeaders = () => form.headers.filter((h) => h.name.trim() && h.value).map((h) => ({ name: h.name.trim(), value: h.value }));

  const runTest = async () => {
    setTesting(true);
    setTest(undefined);
    try {
      setTest(await api.post<McpTestResult>("/mcp-servers/test", { ...(server ? { id: server.id } : {}), url: form.url.trim(), transport: form.transport, headers: cleanHeaders(), hostIp: form.hostIp.trim(), ignoreTlsErrors: form.ignoreTlsErrors }));
    } catch (err) {
      setTest({ ok: false, ms: 0, error: errorMessage(err) });
    } finally {
      setTesting(false);
    }
  };

  const save = async () => {
    setBusy(true);
    const body = { ...form, name: form.name.trim(), url: form.url.trim(), headers: cleanHeaders(), hostIp: form.hostIp.trim() };
    let saved: McpServer | undefined;
    const ok = await tryToast(async () => {
      if (server) {
        const { slug: _slug, ...patch } = body;
        saved = await api.patch<McpServer>(`/mcp-servers/${server.id}`, patch);
      } else {
        saved = await api.post<McpServer>("/mcp-servers", body);
      }
    }, server ? "MCP-Server gespeichert" : "MCP-Server angebunden");
    setBusy(false);
    if (ok) {
      if (saved?.lastError) toast.warning(`Gespeichert, aber die Verbindung klappt nicht: ${saved.lastError}`);
      await qc.invalidateQueries({ queryKey: ["mcp-servers"] });
      onClose();
    }
  };

  const setHeader = (i: number, patch: Partial<{ name: string; value: string }>) =>
    set({ headers: form.headers.map((h, j) => (j === i ? { ...h, ...patch } : h)) });

  return (
    <Dialog
      isOpen
      size="lg"
      onOpenChange={(o) => !o && onClose()}
      title={server ? `${server.name} bearbeiten` : "MCP-Server anbinden"}
      footer={
        <>
          <Button variant="tertiary" onPress={onClose}>
            Abbrechen
          </Button>
          <Button variant="primary" onPress={save} isPending={busy} isDisabled={invalid}>
            {server ? "Speichern" : "Anbinden"}
          </Button>
        </>
      }
    >
      <div className="grid gap-4 md:grid-cols-2">
        <Field
          label="Name"
          value={form.name}
          onChange={(name) => set({ name, ...(slugTouched ? {} : { slug: slugify(name).slice(0, 40) }) })}
          placeholder="z. B. Ticketsystem"
          error={form.name ? errors.name : undefined}
          isRequired
        />
        <Field
          label="Kurzname"
          value={form.slug}
          onChange={(slug) => {
            setSlugTouched(true);
            set({ slug: slug.toLowerCase() });
          }}
          isDisabled={!!server}
          error={form.slug || slugTouched ? errors.slug : undefined}
          description={server ? "Kann nachträglich nicht geändert werden." : "Wird den Tool-Namen vorangestellt, z. B. tickets__create_ticket."}
        />
      </div>
      <Field label="Beschreibung" value={form.description} onChange={(description) => set({ description })} placeholder="Wofür ist dieser Server da?" />
      <div className="grid gap-4 md:grid-cols-[2fr_1fr]">
        <Field
          label="Adresse"
          type="url"
          value={form.url}
          onChange={(url) => set({ url })}
          placeholder="https://mcp.firma.de/mcp"
          error={form.url ? errors.url : undefined}
          description="Nur entfernte Server über HTTP(S). Der Zorma-Server muss die Adresse erreichen können."
          isRequired
        />
        <SelectField label="Protokoll" value={form.transport} onChange={(v) => set({ transport: v as McpServerInput["transport"] })} options={TRANSPORTS} />
      </div>
      <ConnectionOptions value={form} onChange={set} url={form.url} />

      <div className="flex flex-col gap-2">
        <div className="text-sm font-medium text-foreground">Anmeldung (HTTP-Header)</div>
        <p className="text-sm text-muted">
          Meist ein Header <code>Authorization</code> mit dem Wert <code>Bearer &lt;Token&gt;</code> oder ein API-Key-Header. Die Werte werden verschlüsselt gespeichert.
        </p>
        {form.headers.map((h, i) => (
          <div key={i} className="grid grid-cols-[1fr_1.5fr_auto] items-end gap-2">
            <Field label="Header" value={h.name} onChange={(name) => setHeader(i, { name })} placeholder="Authorization" />
            <SecretField label="Wert" mask={SECRET_MASK} value={h.value} onChange={(value) => setHeader(i, { value })} placeholder="Bearer …" />
            <Button isIconOnly variant="ghost" aria-label="Header entfernen" onPress={() => set({ headers: form.headers.filter((_, j) => j !== i) })}>
              <X className="size-4" />
            </Button>
          </div>
        ))}
        <div>
          <Button size="sm" variant="secondary" onPress={() => set({ headers: [...form.headers, { name: "", value: "" }] })}>
            <Plus className="size-4" /> Header hinzufügen
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <Button variant="secondary" onPress={runTest} isPending={testing} isDisabled={!!errors.url || !!errors.hostIp}>
          <PlugZap className="size-4" /> Verbindung testen
        </Button>
        {test && (
          <span className={`flex items-center gap-1 text-sm ${test.ok ? "text-success" : "text-danger"}`}>
            {test.ok ? <CheckCircle2 className="size-4" /> : <XCircle className="size-4" />}
            {test.ok
              ? `${test.serverInfo.title ?? test.serverInfo.name} ${test.serverInfo.version} · ${test.tools.length} Tools · ${test.transport === "sse" ? "HTTP+SSE" : "Streamable HTTP"}`
              : test.error}
          </span>
        )}
      </div>

      <ToolSelection tools={tools} value={form.enabledTools} onChange={(enabledTools) => set({ enabledTools })} />

      <ConfirmSettings tools={tools} mode={form.confirmMode} overrides={form.confirmOverrides} onChange={set} />

      {server && <ToolApprovals serverId={server.id} />}

      <SwitchField label="Aktiv" description="Deaktivierte Server werden keinem Agenten angeboten." isSelected={form.enabled} onChange={(enabled) => set({ enabled })} />
    </Dialog>
  );
}

const CONFIRM_MODES: { id: McpConfirmMode; label: string; description: string }[] = [
  { id: "mutating", label: "Verändernde Tools (empfohlen)", description: "Alle Tools, die der Server nicht ausdrücklich als „nur lesen“ meldet." },
  { id: "all", label: "Alle Tools", description: "Auch lesende Tools brauchen eine Bestätigung." },
  { id: "none", label: "Keine", description: "Das Modell darf alle Tools dieses Servers ohne Rückfrage ausführen." },
];

/** Gilt für dieses Tool eine Bestätigungspflicht? Gleiche Regel wie im Server (toolNeedsConfirmation). */
const needsConfirmation = (tool: McpTool, mode: McpConfirmMode, overrides: Record<string, boolean>) =>
  overrides[tool.name] ?? (mode === "all" || (mode === "mutating" && tool.readOnly !== true));

function ConfirmSettings({ tools, mode, overrides, onChange }: { tools: McpTool[]; mode: McpConfirmMode; overrides: Record<string, boolean>; onChange: (patch: Partial<McpServerInput>) => void }) {
  const choice = (t: McpTool) => (overrides[t.name] === undefined ? "default" : overrides[t.name] ? "always" : "never");
  const setChoice = (t: McpTool, value: string) => {
    const { [t.name]: _removed, ...rest } = overrides;
    onChange({ confirmOverrides: value === "default" ? rest : { ...rest, [t.name]: value === "always" } });
  };
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-border p-4">
      <SelectField
        label="Bestätigung per Button"
        value={mode}
        onChange={(v) => onChange({ confirmMode: v as McpConfirmMode })}
        options={CONFIRM_MODES}
        description="Diese Tools führt Zorma erst aus, wenn die fragende Person im Chat auf „Bestätigen“ klickt – das Modell kann das nicht selbst freigeben. In automatischen Läufen (z. B. Erinnerungen) werden sie nicht ausgeführt. „Nie bestätigen“ gilt nicht nach fremden Inhalten: Hat der Agent vorher Internetseiten, Mails oder Nachrichten anderer Agenten gelesen, fragt Zorma bei verändernden Tools trotzdem (als „Freigeben“)."
      />
      {tools.length > 0 && (
        <details>
          <summary className="cursor-pointer text-sm font-medium text-foreground">Ausnahmen pro Tool</summary>
          <div className="mt-3 flex max-h-72 flex-col gap-2 overflow-y-auto pr-2">
            {tools.map((t) => (
              <div key={t.name} className="flex items-center justify-between gap-3">
                <code className="min-w-0 truncate text-sm" title={t.name}>
                  {t.name}
                </code>
                <select
                  aria-label={`Bestätigung für ${t.name}`}
                  className="rounded-lg border border-border bg-surface px-2 py-1 text-sm"
                  value={choice(t)}
                  onChange={(e) => setChoice(t, e.target.value)}
                >
                  <option value="default">Standard ({needsConfirmation(t, mode, {}) ? "bestätigen" : "ohne Rückfrage"})</option>
                  <option value="always">Immer bestätigen</option>
                  <option value="never">Nie bestätigen</option>
                </select>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

/** „Immer erlauben“ aus dem Chat: wer welches Tool für sich ohne Rückfrage nutzt. Widerruf wirkt sofort, ohne Speichern. */
function ToolApprovals({ serverId }: { serverId: string }) {
  const qc = useQueryClient();
  const key = ["mcp-approvals", serverId];
  const { data } = useQuery({ queryKey: key, queryFn: () => api.get<McpToolApproval[]>(`/mcp-servers/${serverId}/approvals`) });
  if (!data || data.length === 0) return null;
  const revoke = (a: McpToolApproval) =>
    tryToast(async () => {
      await api.del(`/mcp-servers/${serverId}/approvals`, { userId: a.userId, toolName: a.toolName });
      await qc.invalidateQueries({ queryKey: key });
    }, "Freigabe widerrufen");
  return (
    <div className="flex flex-col gap-2 rounded-xl border border-border p-4">
      <div className="text-sm font-medium text-foreground">Immer erlaubt</div>
      <p className="text-sm text-muted">
        Diese Personen haben im Chat „Immer erlauben“ gewählt. Ihre Aufrufe dieser Tools laufen ohne Bestätigung – außer nachdem der Agent fremde Inhalte gelesen hat. Andere Personen werden weiter gefragt.
      </p>
      {data.map((a) => (
        <div key={`${a.userId}:${a.toolName}`} className="flex items-center justify-between gap-3">
          <span className="min-w-0 truncate text-sm">
            {a.displayName} · <code title={a.toolName}>{a.toolName}</code> <span className="text-muted">· {formatRelative(a.createdAt)}</span>
          </span>
          <Button size="sm" variant="ghost" onPress={() => void revoke(a)}>
            <X className="size-4" /> Widerrufen
          </Button>
        </div>
      ))}
    </div>
  );
}

function ToolSelection({ tools, value, onChange }: { tools: McpTool[]; value: string[] | null; onChange: (v: string[] | null) => void }) {
  if (tools.length === 0)
    return <Hint>Noch keine Tools bekannt. Teste die Verbindung, um die Tools des Servers zu sehen und auszuwählen.</Hint>;
  const all = value === null;
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-border p-4">
      <SwitchField
        label="Alle Tools freigeben"
        description="Aus: nur die ausgewählten Tools sind für Agenten nutzbar. Neue Tools des Servers erscheinen erst nach „Tools aktualisieren“."
        isSelected={all}
        onChange={(v) => onChange(v ? null : tools.map((t) => t.name))}
      />
      <CheckboxGroup value={all ? tools.map((t) => t.name) : value} onChange={(v) => onChange(v)} isDisabled={all}>
        <Label>Tools</Label>
        <div className="flex max-h-72 flex-col gap-3 overflow-y-auto pr-2">
          {tools.map((t) => (
            <Checkbox key={t.name} value={t.name}>
              <Checkbox.Control>
                <Checkbox.Indicator />
              </Checkbox.Control>
              <Checkbox.Content>
                <Label className="flex flex-wrap items-center gap-2">
                  <code>{t.name}</code>
                  {t.readOnly && (
                    <Chip size="sm" variant="soft" color="success">
                      nur lesen
                    </Chip>
                  )}
                  {t.destructive && (
                    <Chip size="sm" variant="soft" color="danger">
                      kann löschen/ändern
                    </Chip>
                  )}
                </Label>
                {(t.title || t.description) && <Description className="line-clamp-2">{t.title && t.title !== t.name ? `${t.title} – ` : ""}{t.description}</Description>}
              </Checkbox.Content>
            </Checkbox>
          ))}
        </div>
      </CheckboxGroup>
    </div>
  );
}
