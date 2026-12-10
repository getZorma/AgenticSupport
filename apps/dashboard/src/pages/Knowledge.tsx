import { useEffect, useRef, useState, type DragEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Chip, Table, Tabs, toast } from "@heroui/react";
import { BookOpen, FileUp, Globe, Plus, RefreshCw, Search, Trash2, UserRound, Users as UsersIcon, Pencil } from "lucide-react";
import {
  api,
  errorMessage,
  SECRET_MASK,
  UPLOAD_EXTENSIONS,
  type Access,
  type Agent,
  type Document,
  type Group,
  type SearchHit,
  type Source,
  type Space,
  type User,
} from "../api.ts";
import {
  ConfirmButton,
  Dialog,
  DocStatusChip,
  EmptyHint,
  ErrorBox,
  Field,
  Loading,
  PageHeader,
  SecretField,
  Section,
  SelectField,
  SLUG_RE,
  formatRelative,
  ConnectionOptions,
  hostIpError,
  slugify,
  tryToast,
} from "../ui.tsx";

export function KnowledgePage() {
  return (
    <>
      <PageHeader
        title="Wissen"
        description="Hier liegt das Wissen, auf das die Agenten zugreifen. Wissensbereiche bündeln Dokumente und legen fest, wer sie sehen darf."
      />
      <Tabs>
        <Tabs.ListContainer>
          <Tabs.List aria-label="Wissen">
            <Tabs.Tab id="bereiche">
              Wissensbereiche & Dokumente
              <Tabs.Indicator />
            </Tabs.Tab>
            <Tabs.Tab id="wiki">
              Wiki.js
              <Tabs.Indicator />
            </Tabs.Tab>
            <Tabs.Tab id="suche">
              Suche testen
              <Tabs.Indicator />
            </Tabs.Tab>
          </Tabs.List>
        </Tabs.ListContainer>
        <Tabs.Panel id="bereiche" className="pt-6">
          <SpacesTab />
        </Tabs.Panel>
        <Tabs.Panel id="wiki" className="pt-6">
          <WikiTab />
        </Tabs.Panel>
        <Tabs.Panel id="suche" className="pt-6">
          <SearchTab />
        </Tabs.Panel>
      </Tabs>
    </>
  );
}

const useSpaces = () => useQuery({ queryKey: ["spaces"], queryFn: () => api.get<Space[]>("/spaces") });
const useGroups = () => useQuery({ queryKey: ["groups"], queryFn: () => api.get<Group[]>("/groups") });
const useUsers = () => useQuery({ queryKey: ["users"], queryFn: () => api.get<User[]>("/users") });

// ---- Wissensbereiche ------------------------------------------------------------------

function SpacesTab() {
  const spaces = useSpaces();
  const [selected, setSelected] = useState<string>();
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    if (spaces.data && spaces.data.length > 0 && !spaces.data.some((s) => s.id === selected)) setSelected(spaces.data[0]!.id);
  }, [spaces.data, selected]);

  if (spaces.isPending) return <Loading />;
  if (spaces.isError) return <ErrorBox error={spaces.error} />;
  const space = spaces.data.find((s) => s.id === selected);

  return (
    <div className="grid gap-6 lg:grid-cols-[260px_1fr]">
      <div className="flex flex-col gap-2">
        <Button variant="secondary" onPress={() => setCreating(true)}>
          <Plus className="size-4" /> Neuer Wissensbereich
        </Button>
        <nav className="flex flex-col gap-1">
          {spaces.data.map((s) => (
            <button
              key={s.id}
              type="button"
              onClick={() => setSelected(s.id)}
              className={`flex items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm transition-colors ${
                s.id === selected ? "bg-accent/10 font-medium text-accent" : "text-foreground hover:bg-surface-secondary"
              }`}
            >
              <span className="flex min-w-0 items-center gap-2">
                <BookOpen className="size-4 shrink-0" />
                <span className="truncate">{s.name}</span>
              </span>
              <span className="text-xs text-muted tabular-nums">{s.documents}</span>
            </button>
          ))}
        </nav>
        {spaces.data.length === 0 && <p className="px-1 text-sm text-muted">Noch keine Wissensbereiche.</p>}
      </div>
      <div className="min-w-0">
        {space ? (
          <SpaceDetail key={space.id} space={space} />
        ) : (
          <EmptyHint title="Kein Wissensbereich ausgewählt" action={<Button onPress={() => setCreating(true)}>Wissensbereich anlegen</Button>}>
            Lege z. B. „Allgemein“ für alle und „IT intern“ nur für die IT an.
          </EmptyHint>
        )}
      </div>
      {creating && <SpaceDialog existing={spaces.data.map((s) => s.slug)} onClose={(id) => { setCreating(false); if (id) setSelected(id); }} />}
    </div>
  );
}

function SpaceDialog({ space, existing, onClose }: { space?: Space; existing: string[]; onClose: (id?: string) => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(space?.name ?? "");
  const [slug, setSlug] = useState(space?.slug ?? "");
  const [slugTouched, setSlugTouched] = useState(!!space);
  const [description, setDescription] = useState(space?.description ?? "");
  const [busy, setBusy] = useState(false);
  const slugError = !space && slug && (!SLUG_RE.test(slug) ? "Nur Kleinbuchstaben, Ziffern und Bindestriche" : existing.includes(slug) ? "Gibt es schon" : undefined);

  const save = async () => {
    setBusy(true);
    let id: string | undefined;
    const ok = await tryToast(async () => {
      if (space) await api.patch(`/spaces/${space.id}`, { name: name.trim(), description });
      else id = (await api.post<Space>("/spaces", { slug, name: name.trim(), description })).id;
    }, space ? "Gespeichert" : "Wissensbereich angelegt");
    setBusy(false);
    if (ok) {
      await qc.invalidateQueries({ queryKey: ["spaces"] });
      onClose(id);
    }
  };

  return (
    <Dialog
      isOpen
      onOpenChange={(o) => !o && onClose()}
      title={space ? "Wissensbereich bearbeiten" : "Neuer Wissensbereich"}
      footer={
        <>
          <Button variant="tertiary" onPress={() => onClose()}>
            Abbrechen
          </Button>
          <Button variant="primary" isPending={busy} isDisabled={!name.trim() || !slug || !!slugError} onPress={save}>
            {space ? "Speichern" : "Anlegen"}
          </Button>
        </>
      }
    >
      <Field label="Name" value={name} onChange={(v) => { setName(v); if (!slugTouched) setSlug(slugify(v)); }} placeholder="z. B. IT intern" isRequired autoFocus />
      <Field label="Kurzname" value={slug} onChange={(v) => { setSlugTouched(true); setSlug(v.toLowerCase()); }} isDisabled={!!space} error={slugError || undefined} />
      <Field label="Beschreibung" value={description} onChange={setDescription} placeholder="Was liegt hier?" />
    </Dialog>
  );
}

function SpaceDetail({ space }: { space: Space }) {
  const qc = useQueryClient();
  const spaces = useSpaces();
  const [editing, setEditing] = useState(false);
  return (
    <>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold">{space.name}</h2>
          {space.description && <p className="text-sm text-muted">{space.description}</p>}
        </div>
        <div className="flex gap-2">
          <Button size="sm" variant="secondary" onPress={() => setEditing(true)}>
            <Pencil className="size-4" /> Bearbeiten
          </Button>
          <ConfirmButton
            variant="danger-soft"
            title={`„${space.name}“ löschen?`}
            body={`Alle ${space.documents} Dokumente in diesem Bereich werden gelöscht. Agenten verlieren den Zugriff darauf.`}
            onConfirm={async () => {
              await api.del(`/spaces/${space.id}`);
              await qc.invalidateQueries({ queryKey: ["spaces"] });
            }}
          >
            <Trash2 className="size-4" /> Löschen
          </ConfirmButton>
        </div>
      </div>
      <AccessSection space={space} />
      <DocumentsSection space={space} />
      {editing && <SpaceDialog space={space} existing={(spaces.data ?? []).map((s) => s.slug)} onClose={() => setEditing(false)} />}
    </>
  );
}

function AccessSection({ space }: { space: Space }) {
  const qc = useQueryClient();
  const groups = useGroups();
  const users = useUsers();
  const [adding, setAdding] = useState(false);
  const [kind, setKind] = useState<"everyone" | "group" | "user">("group");
  const [principalId, setPrincipalId] = useState<string | null>(null);
  const everyone = space.access.some((a) => a.principalType === "everyone");

  const label = (a: Access) =>
    a.principalType === "everyone"
      ? "Alle Mitarbeitenden"
      : a.principalType === "group"
        ? groups.data?.find((g) => g.id === a.principalId)?.name ?? "Unbekannte Gruppe"
        : users.data?.find((u) => u.id === a.principalId)?.displayName ?? "Unbekannte Person";

  const add = async () => {
    const ok = await tryToast(() => api.post(`/spaces/${space.id}/access`, { principalType: kind, ...(kind === "everyone" ? {} : { principalId }) }), "Zugriff freigegeben");
    if (ok) {
      await qc.invalidateQueries({ queryKey: ["spaces"] });
      setAdding(false);
      setPrincipalId(null);
    }
  };

  return (
    <Section
      title="Wer darf das sehen?"
      description="Agenten zeigen Wissen aus diesem Bereich nur Personen, die hier freigegeben sind."
      actions={
        <Button size="sm" variant="secondary" onPress={() => setAdding(true)}>
          <Plus className="size-4" /> Freigeben
        </Button>
      }
    >
      {space.access.length === 0 ? (
        <p className="text-sm text-warning">Noch für niemanden freigegeben – die Agenten können dieses Wissen niemandem zeigen.</p>
      ) : (
        <div className="flex flex-wrap gap-2">
          {space.access.map((a) => (
            <span key={`${a.principalType}-${a.principalId}`} className="flex items-center gap-1 rounded-full border border-border bg-surface-secondary py-1 pr-1 pl-3 text-sm">
              {a.principalType === "everyone" ? <Globe className="size-3.5" /> : a.principalType === "group" ? <UsersIcon className="size-3.5" /> : <UserRound className="size-3.5" />}
              {label(a)}
              <ConfirmButton
                isIconOnly
                ariaLabel="Freigabe entfernen"
                title="Freigabe entfernen?"
                body={`${label(a)} sieht das Wissen aus „${space.name}“ danach nicht mehr.`}
                confirmLabel="Entfernen"
                onConfirm={async () => {
                  await api.del(`/spaces/${space.id}/access`, { principalType: a.principalType, ...(a.principalId ? { principalId: a.principalId } : {}) });
                  await qc.invalidateQueries({ queryKey: ["spaces"] });
                }}
              >
                <Trash2 className="size-3.5" />
              </ConfirmButton>
            </span>
          ))}
        </div>
      )}
      <Dialog
        isOpen={adding}
        onOpenChange={setAdding}
        title={`„${space.name}“ freigeben`}
        footer={
          <>
            <Button variant="tertiary" onPress={() => setAdding(false)}>
              Abbrechen
            </Button>
            <Button variant="primary" onPress={add} isDisabled={kind !== "everyone" && !principalId}>
              Freigeben
            </Button>
          </>
        }
      >
        <SelectField
          label="Für"
          value={kind}
          onChange={(v) => {
            setKind(v as typeof kind);
            setPrincipalId(null);
          }}
          options={[
            ...(everyone ? [] : [{ id: "everyone", label: "Alle Mitarbeitenden" }]),
            { id: "group", label: "Eine Gruppe" },
            { id: "user", label: "Eine Person" },
          ]}
        />
        {kind === "group" && <SelectField label="Gruppe" value={principalId} onChange={setPrincipalId} options={(groups.data ?? []).map((g) => ({ id: g.id, label: g.name }))} />}
        {kind === "user" && <SelectField label="Person" value={principalId} onChange={setPrincipalId} options={(users.data ?? []).map((u) => ({ id: u.id, label: u.displayName, description: u.email ?? undefined }))} />}
      </Dialog>
    </Section>
  );
}

function DocumentsSection({ space }: { space: Space }) {
  const qc = useQueryClient();
  const docs = useQuery({
    queryKey: ["documents", space.id],
    queryFn: () => api.get<Document[]>(`/spaces/${space.id}/documents`),
    // Solange etwas indexiert wird, alle 3 s aktualisieren
    refetchInterval: (query) => (query.state.data?.some((d) => d.status === "pending") ? 3000 : false),
  });
  const [uploading, setUploading] = useState<string[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const upload = async (files: File[]) => {
    const valid = files.filter((f) => UPLOAD_EXTENSIONS.some((ext) => f.name.toLowerCase().endsWith(ext)));
    const rejected = files.filter((f) => !valid.includes(f));
    if (rejected.length) toast.warning(`Nicht unterstützt: ${rejected.map((f) => f.name).join(", ")}`);
    for (const file of valid) {
      setUploading((u) => [...u, file.name]);
      const form = new FormData();
      form.append("file", file);
      try {
        await api.post(`/spaces/${space.id}/documents`, form);
      } catch (err) {
        toast.danger(`${file.name}: ${errorMessage(err)}`);
      } finally {
        setUploading((u) => u.filter((n) => n !== file.name));
      }
    }
    if (valid.length) {
      await qc.invalidateQueries({ queryKey: ["documents", space.id] });
      void qc.invalidateQueries({ queryKey: ["spaces"] });
    }
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    void upload([...e.dataTransfer.files]);
  };

  return (
    <Section title="Dokumente" description="Hochgeladene Dateien und Wiki.js-Seiten in diesem Bereich.">
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={onDrop}
        className={`mb-4 flex flex-col items-center gap-2 rounded-xl border-2 border-dashed px-6 py-8 text-center transition-colors ${dragOver ? "border-accent bg-accent/5" : "border-border"}`}
      >
        <FileUp className="size-7 text-muted" />
        <p className="text-sm text-foreground">Dateien hierher ziehen oder</p>
        <Button size="sm" variant="secondary" onPress={() => input.current?.click()}>
          Dateien auswählen
        </Button>
        <p className="text-xs text-muted">PDF, Word (DOCX), Markdown, Text, HTML, CSV, JSON, YAML</p>
        <input
          ref={input}
          type="file"
          multiple
          hidden
          accept={UPLOAD_EXTENSIONS.join(",")}
          onChange={(e) => {
            void upload([...(e.target.files ?? [])]);
            e.target.value = "";
          }}
        />
        {uploading.length > 0 && <p className="text-sm text-accent">Lädt hoch: {uploading.join(", ")} …</p>}
      </div>

      {docs.isPending ? (
        <Loading />
      ) : docs.isError ? (
        <ErrorBox error={docs.error} />
      ) : docs.data.length === 0 ? (
        <EmptyHint title="Noch keine Dokumente">Lade Handbücher, Richtlinien oder FAQs hoch – die Agenten können sie danach durchsuchen und zitieren.</EmptyHint>
      ) : (
        <Table variant="secondary">
          <Table.ScrollContainer>
            <Table.Content aria-label="Dokumente">
              <Table.Header>
                <Table.Column isRowHeader>Titel</Table.Column>
                <Table.Column>Quelle</Table.Column>
                <Table.Column>Status</Table.Column>
                <Table.Column>Aktualisiert</Table.Column>
                <Table.Column>
                  <span className="sr-only">Aktionen</span>
                </Table.Column>
              </Table.Header>
              <Table.Body>
                {docs.data.map((d) => (
                  <Table.Row key={d.id} id={d.id}>
                    <Table.Cell>
                      <div className="font-medium">{d.uri ? <a className="hover:underline" href={d.uri} target="_blank" rel="noreferrer">{d.title}</a> : d.title}</div>
                      {d.status === "failed" && d.error && <div className="max-w-md text-xs text-danger">{d.error}</div>}
                      {d.status === "indexed" && <div className="text-xs text-muted">{d.chunks} Abschnitte</div>}
                    </Table.Cell>
                    <Table.Cell className="text-sm">{d.sourceType === "wikijs" ? d.sourceName : "Upload"}</Table.Cell>
                    <Table.Cell>
                      <DocStatusChip status={d.status} />
                    </Table.Cell>
                    <Table.Cell className="whitespace-nowrap text-sm text-muted">{formatRelative(d.indexedAt ?? d.updatedAt)}</Table.Cell>
                    <Table.Cell>
                      <div className="flex justify-end gap-1">
                        <Button
                          size="sm"
                          variant="ghost"
                          isIconOnly
                          aria-label="Neu indexieren"
                          onPress={async () => {
                            if (await tryToast(() => api.post(`/documents/${d.id}/reindex`), "Wird neu indexiert")) await qc.invalidateQueries({ queryKey: ["documents", space.id] });
                          }}
                        >
                          <RefreshCw className="size-4" />
                        </Button>
                        {d.sourceType === "upload" && (
                          <ConfirmButton
                            isIconOnly
                            ariaLabel={`${d.title} löschen`}
                            title={`„${d.title}“ löschen?`}
                            body="Die Datei und ihr Suchindex werden gelöscht."
                            onConfirm={async () => {
                              await api.del(`/documents/${d.id}`);
                              await qc.invalidateQueries({ queryKey: ["documents", space.id] });
                              void qc.invalidateQueries({ queryKey: ["spaces"] });
                            }}
                          >
                            <Trash2 className="size-4" />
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
    </Section>
  );
}

// ---- Wiki.js ----------------------------------------------------------------------------

function WikiTab() {
  const qc = useQueryClient();
  const sources = useQuery({
    queryKey: ["sources"],
    queryFn: () => api.get<Source[]>("/sources"),
    refetchInterval: 10_000,
  });
  const spaces = useSpaces();
  const [editing, setEditing] = useState<Source | "new">();
  const wiki = (sources.data ?? []).filter((s) => s.type === "wikijs");
  const spaceName = (id: string) => spaces.data?.find((s) => s.id === id)?.name ?? "?";

  return (
    <Section
      title="Wiki.js-Anbindungen"
      description="Zorma übernimmt veröffentlichte Seiten aus Wiki.js automatisch und hält sie aktuell. Das Intervall stellst du unter „Einstellungen“ ein."
      actions={
        <Button size="sm" variant="primary" onPress={() => setEditing("new")}>
          <Plus className="size-4" /> Wiki.js anbinden
        </Button>
      }
    >
      {sources.isPending ? (
        <Loading />
      ) : sources.isError ? (
        <ErrorBox error={sources.error} />
      ) : wiki.length === 0 ? (
        <EmptyHint title="Noch kein Wiki angebunden">
          Ihr braucht die Adresse eures Wiki.js und einen API-Schlüssel (Wiki.js › Administration › API-Zugang, Leserechte genügen).
        </EmptyHint>
      ) : (
        <Table variant="secondary">
          <Table.ScrollContainer>
            <Table.Content aria-label="Wiki.js-Quellen">
              <Table.Header>
                <Table.Column isRowHeader>Name</Table.Column>
                <Table.Column>Wissensbereich</Table.Column>
                <Table.Column>Seiten</Table.Column>
                <Table.Column>Letzter Abgleich</Table.Column>
                <Table.Column>
                  <span className="sr-only">Aktionen</span>
                </Table.Column>
              </Table.Header>
              <Table.Body>
                {wiki.map((s) => (
                  <Table.Row key={s.id} id={s.id}>
                    <Table.Cell>
                      <div className="font-medium">{s.name}</div>
                      <div className="text-xs text-muted">
                        {s.config.baseUrl}
                        {s.config.pathPrefix ? ` · nur /${s.config.pathPrefix}` : ""}
                        {s.config.locale ? ` · ${s.config.locale}` : ""}
                      </div>
                    </Table.Cell>
                    <Table.Cell>{spaceName(s.spaceId)}</Table.Cell>
                    <Table.Cell className="tabular-nums">{s.documents}</Table.Cell>
                    <Table.Cell>
                      {s.lastError ? (
                        <div className="flex flex-col gap-1">
                          <Chip size="sm" variant="soft" color="danger">
                            Fehler
                          </Chip>
                          <span className="max-w-xs text-xs text-danger">{s.lastError}</span>
                        </div>
                      ) : (
                        <span className="text-sm text-muted">{s.lastSyncAt ? formatRelative(s.lastSyncAt) : "noch nie"}</span>
                      )}
                    </Table.Cell>
                    <Table.Cell>
                      <div className="flex justify-end gap-1">
                        <Button
                          size="sm"
                          variant="secondary"
                          onPress={() => tryToast(() => api.post(`/sources/${s.id}/sync`), "Abgleich gestartet")}
                        >
                          <RefreshCw className="size-4" /> Jetzt abgleichen
                        </Button>
                        <Button size="sm" variant="ghost" isIconOnly aria-label="Bearbeiten" onPress={() => setEditing(s)}>
                          <Pencil className="size-4" />
                        </Button>
                        <ConfirmButton
                          isIconOnly
                          ariaLabel={`${s.name} entfernen`}
                          title={`„${s.name}“ entfernen?`}
                          body="Die Anbindung und alle daraus übernommenen Seiten werden aus Zorma gelöscht. Im Wiki selbst ändert sich nichts."
                          confirmLabel="Entfernen"
                          onConfirm={async () => {
                            await api.del(`/sources/${s.id}`);
                            await qc.invalidateQueries({ queryKey: ["sources"] });
                            void qc.invalidateQueries({ queryKey: ["spaces"] });
                          }}
                        >
                          <Trash2 className="size-4" />
                        </ConfirmButton>
                      </div>
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Content>
          </Table.ScrollContainer>
        </Table>
      )}
      {editing && <WikiDialog source={editing === "new" ? undefined : editing} spaces={spaces.data ?? []} onClose={() => setEditing(undefined)} />}
    </Section>
  );
}

function WikiDialog({ source, spaces, onClose }: { source?: Source; spaces: Space[]; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(source?.name ?? "Wiki");
  const [spaceId, setSpaceId] = useState<string | null>(source?.spaceId ?? spaces[0]?.id ?? null);
  const [baseUrl, setBaseUrl] = useState(source?.config.baseUrl ?? "");
  const [apiKey, setApiKey] = useState(source?.config.apiKey ?? "");
  const [pathPrefix, setPathPrefix] = useState(source?.config.pathPrefix ?? "");
  const [locale, setLocale] = useState(source?.config.locale ?? "");
  const [net, setNet] = useState({ hostIp: source?.config.hostIp ?? "", ignoreTlsErrors: source?.config.ignoreTlsErrors ?? false });
  const [busy, setBusy] = useState(false);
  const urlError = baseUrl && !/^https?:\/\/\S+$/.test(baseUrl) ? "Vollständige Adresse mit http:// oder https://" : undefined;

  const save = async () => {
    setBusy(true);
    const config = {
      baseUrl: baseUrl.trim().replace(/\/+$/, ""),
      apiKey,
      ...(pathPrefix.trim() ? { pathPrefix: pathPrefix.trim().replace(/^\/+/, "") } : {}),
      ...(locale.trim() ? { locale: locale.trim() } : {}),
      hostIp: net.hostIp.trim(),
      ignoreTlsErrors: net.ignoreTlsErrors,
    };
    const ok = await tryToast(
      () => (source ? api.patch(`/sources/${source.id}`, { name: name.trim(), config }) : api.post("/sources", { spaceId, type: "wikijs", name: name.trim(), config })),
      source ? "Gespeichert" : "Wiki.js angebunden – der erste Abgleich läuft",
    );
    setBusy(false);
    if (ok) {
      await qc.invalidateQueries({ queryKey: ["sources"] });
      onClose();
    }
  };

  return (
    <Dialog
      isOpen
      onOpenChange={(o) => !o && onClose()}
      title={source ? "Wiki.js-Anbindung bearbeiten" : "Wiki.js anbinden"}
      footer={
        <>
          <Button variant="tertiary" onPress={onClose}>
            Abbrechen
          </Button>
          <Button variant="primary" onPress={save} isPending={busy} isDisabled={!name.trim() || !spaceId || !baseUrl || !!urlError || !apiKey || !!hostIpError(net.hostIp)}>
            {source ? "Speichern" : "Anbinden"}
          </Button>
        </>
      }
    >
      <Field label="Name" value={name} onChange={setName} placeholder="z. B. IT-Wiki" isRequired />
      <SelectField
        label="Wissensbereich"
        value={spaceId}
        onChange={setSpaceId}
        isDisabled={!!source}
        options={spaces.map((s) => ({ id: s.id, label: s.name }))}
        description="Die Wiki-Seiten landen in diesem Bereich und erben dessen Freigaben."
      />
      <Field label="Wiki.js-Adresse" value={baseUrl} onChange={setBaseUrl} placeholder="https://wiki.firma.de" error={urlError} isRequired />
      <ConnectionOptions value={net} onChange={(patch) => setNet((n) => ({ ...n, ...patch }))} url={baseUrl} />
      <SecretField label="API-Schlüssel" mask={SECRET_MASK} value={apiKey} onChange={setApiKey} description="Wiki.js › Administration › API-Zugang. Leserechte genügen." />
      <div className="grid gap-4 md:grid-cols-2">
        <Field label="Nur Pfad (optional)" value={pathPrefix} onChange={setPathPrefix} placeholder="z. B. it/" description="Nur Seiten unterhalb dieses Pfads übernehmen." />
        <Field label="Sprache (optional)" value={locale} onChange={setLocale} placeholder="z. B. de" description="Nur Seiten in dieser Sprache." />
      </div>
    </Dialog>
  );
}

// ---- Suchtest -----------------------------------------------------------------------------

function SearchTab() {
  const users = useUsers();
  const agents = useQuery({ queryKey: ["agents"], queryFn: () => api.get<Agent[]>("/agents") });
  const [userId, setUserId] = useState<string | null>(null);
  const [agentSlug, setAgentSlug] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<{ spaceIds: string[]; hits: SearchHit[] }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const spaces = useSpaces();

  const run = async () => {
    if (!userId || !agentSlug || !query.trim()) return;
    setBusy(true);
    setError(undefined);
    try {
      setResult(await api.post("/search", { userId, agentSlug, query: query.trim(), limit: 8 }));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title="Was findet ein Agent?" description="Prüfe, welche Textstellen ein Agent für eine bestimmte Person zu einer Frage findet – mit allen Berechtigungen.">
      <form
        className="grid gap-4 md:grid-cols-[1fr_1fr_2fr_auto] md:items-end"
        onSubmit={(e) => {
          e.preventDefault();
          void run();
        }}
      >
        <SelectField label="Person" value={userId} onChange={setUserId} options={(users.data ?? []).map((u) => ({ id: u.id, label: u.displayName }))} />
        <SelectField label="Agent" value={agentSlug} onChange={setAgentSlug} options={(agents.data ?? []).map((a) => ({ id: a.slug, label: a.name }))} />
        <Field label="Suchanfrage" value={query} onChange={setQuery} placeholder="z. B. VPN einrichten" />
        <Button type="submit" variant="primary" isPending={busy} isDisabled={!userId || !agentSlug || !query.trim()}>
          <Search className="size-4" /> Suchen
        </Button>
      </form>
      {error && (
        <div className="mt-4">
          <ErrorBox error={error} />
        </div>
      )}
      {result && (
        <div className="mt-6 flex flex-col gap-3">
          <p className="text-sm text-muted">
            Durchsuchte Bereiche:{" "}
            {result.spaceIds.length ? result.spaceIds.map((id) => spaces.data?.find((s) => s.id === id)?.name ?? id).join(", ") : "keine – die Person darf keinen Bereich dieses Agenten sehen"}
          </p>
          {result.hits.length === 0 ? (
            <EmptyHint title="Nichts gefunden">Probiere andere Begriffe oder prüfe die Freigaben.</EmptyHint>
          ) : (
            result.hits.map((h, i) => (
              <div key={i} className="rounded-xl border border-border p-4">
                <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                  <div className="font-medium">
                    {h.title}
                    {h.heading ? <span className="text-muted"> › {h.heading}</span> : null}
                  </div>
                  <span className="text-xs text-muted">
                    {h.space} · Relevanz {h.score.toFixed(3)}
                  </span>
                </div>
                <p className="line-clamp-4 whitespace-pre-wrap text-sm text-muted">{h.content}</p>
              </div>
            ))
          )}
        </div>
      )}
    </Section>
  );
}
