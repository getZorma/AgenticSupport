import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertDialog, Button, Card, Chip, Modal, Spinner, toast } from "@heroui/react";
import { Eye, Laptop, Pencil, Play, Plus, RefreshCw, RotateCcw, Square, Trash2 } from "lucide-react";
import type RFB from "@novnc/novnc";
import { api, ApiError, COMPUTER_RESOLUTIONS, errorMessage, type Computer, type ComputerInput, type ComputerManagerStatus } from "../api.ts";
import {
  ConfirmButton,
  Dialog,
  EmptyHint,
  ErrorBox,
  Field,
  Hint,
  Loading,
  NumberInput,
  PageHeader,
  SelectField,
  SLUG_RE,
  StatusDot,
  SwitchField,
  formatRelative,
  slugify,
  tryToast,
} from "../ui.tsx";

const emptyComputer: ComputerInput = {
  slug: "",
  name: "",
  description: "",
  enabled: true,
  resolution: "1280x800",
  cpuLimit: 2,
  memoryMb: 2048,
  allowShell: false,
  requireConfirmation: true,
  maxSteps: 30,
  idleTimeoutMinutes: 15,
};

/** Obergrenzen laut Datenmodell; der Computer-Dienst kann engere melden. */
const DEFAULT_LIMITS = { maxCpus: 16, maxMemoryMb: 32768 };

const resolutionLabel = (r: string) => r.replace("x", " × ");
const formatMemory = (mb: number) => (mb % 1024 === 0 ? `${mb / 1024} GB RAM` : `${mb} MB RAM`);
const formatCpus = (n: number) => `${n.toLocaleString("de-DE")} CPU-Kern${n === 1 ? "" : "e"}`;

/** Angebot, eine abgelehnte Aktion mit force zu wiederholen (Computer belegt bzw. Computer-Dienst nicht erreichbar). */
type ForceOffer = { title: string; body: string; confirmLabel: string; run: () => Promise<void> };

export function ComputersPage() {
  const [editing, setEditing] = useState<Computer | "new">();
  const [viewing, setViewing] = useState<string>();
  const [force, setForce] = useState<ForceOffer>();
  const dialogOpen = !!editing || !!viewing;
  const computers = useQuery({
    queryKey: ["computers"],
    queryFn: () => api.get<Computer[]>("/computers"),
    // Häufiger nachladen, solange etwas läuft oder ein Dialog offen ist
    refetchInterval: (q) => (dialogOpen || q.state.data?.some((c) => c.state === "running") ? 5_000 : 30_000),
  });
  const manager = useQuery({ queryKey: ["computers", "manager"], queryFn: () => api.get<ComputerManagerStatus>("/computers/manager"), refetchInterval: 30_000 });
  const reachable = manager.data?.reachable ?? false;
  const viewed = computers.data?.find((c) => c.id === viewing);

  return (
    <>
      <PageHeader
        title="Computer"
        description="Ein Computer ist ein eigener Linux-Desktop mit Browser, den ein Agent selbst bedient: Er sieht den Bildschirm, klickt und tippt. Hier legst du Computer an; welchem Agenten einer gehört, legst du beim Agenten fest."
        actions={
          <Button variant="primary" onPress={() => setEditing("new")}>
            <Plus className="size-4" /> Computer hinzufügen
          </Button>
        }
      />
      {manager.data && !manager.data.reachable && (
        <div className="mb-6">
          <Hint tone="warning">{manager.data.error ?? "Der Computer-Dienst ist nicht erreichbar."}</Hint>
        </div>
      )}
      {computers.isPending ? (
        <Loading />
      ) : computers.isError ? (
        <ErrorBox error={computers.error} />
      ) : computers.data.length === 0 ? (
        <EmptyHint title="Noch keine Computer" action={<Button variant="primary" onPress={() => setEditing("new")}>Ersten Computer anlegen</Button>}>
          Ein Computer ist ein Linux-Desktop mit Firefox. Weise ihn danach einem Agenten zu, der Webseiten selbst bedienen soll.
        </EmptyHint>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {computers.data.map((c) => (
            <ComputerCard key={c.id} computer={c} canStart={reachable} onEdit={() => setEditing(c)} onView={() => setViewing(c.id)} onForce={setForce} />
          ))}
        </div>
      )}
      <div className="mt-6">
        <Hint>
          Der Computer läuft abgeschottet in einem eigenen Container, erreicht aber das Internet und euer internes Netz. Alle, die den Agenten nutzen dürfen, teilen sich seinen Browser samt
          Anmeldungen. Meldet dort nur Konten mit geringen Rechten an.
        </Hint>
      </div>
      {editing && (
        <ComputerDialog
          computer={editing === "new" ? undefined : editing}
          existingSlugs={(computers.data ?? []).map((c) => c.slug)}
          limits={manager.data?.limits ?? null}
          onClose={() => setEditing(undefined)}
        />
      )}
      {viewing && viewed && <LiveView computer={viewed} onClose={() => setViewing(undefined)} />}
      {force && <ForceDialog offer={force} onClose={() => setForce(undefined)} />}
    </>
  );
}

function ComputerStatus({ computer: c }: { computer: Computer }) {
  if (c.busy) return <StatusDot tone="success">Wird gerade verwendet</StatusDot>;
  if (c.state === "running") return <StatusDot tone="success">Läuft</StatusDot>;
  if (!c.enabled) return <StatusDot tone="warning">Deaktiviert</StatusDot>;
  if (c.state === "stopped") return <StatusDot tone="neutral">Gestoppt</StatusDot>;
  if (c.state === "absent") return <StatusDot tone="neutral">Noch nicht gestartet</StatusDot>;
  return <StatusDot tone="neutral">Unbekannt</StatusDot>;
}

/** Aktualisiert einen Computer in der Liste mit der Antwort des Servers. */
function useComputerCache() {
  const qc = useQueryClient();
  return (c: Computer) => qc.setQueryData<Computer[]>(["computers"], (list) => list?.map((x) => (x.id === c.id ? c : x)));
}

function ComputerCard({
  computer: c,
  canStart,
  onEdit,
  onView,
  onForce,
}: {
  computer: Computer;
  canStart: boolean;
  onEdit: () => void;
  onView: () => void;
  onForce: (offer: ForceOffer) => void;
}) {
  const qc = useQueryClient();
  const update = useComputerCache();
  const [pending, setPending] = useState<"start" | "stop">();
  const running = c.state === "running";
  const errors = [...new Set([c.lastError, c.stateError].filter((e): e is string => !!e))];
  const busyBody = (action: string) =>
    `Der Computer wird gerade von einer Anfrage verwendet. Wenn du ihn trotzdem ${action}, bricht die Arbeit des Agenten ab.`;

  const refresh = () => qc.invalidateQueries({ queryKey: ["computers"] });

  const start = async () => {
    setPending("start");
    try {
      const res = await api.post<Computer>(`/computers/${c.id}/start`);
      update(res);
      toast.success(`„${c.name}“ läuft`);
    } catch (err) {
      toast.danger(errorMessage(err));
      void refresh();
    } finally {
      setPending(undefined);
    }
  };

  const stop = async (force: boolean) => {
    setPending("stop");
    try {
      update(await api.post<Computer>(`/computers/${c.id}/stop`, { force }));
      toast.success(`„${c.name}“ gestoppt`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && !force)
        onForce({ title: `„${c.name}“ trotzdem stoppen?`, body: busyBody("stoppst"), confirmLabel: "Trotzdem stoppen", run: () => stop(true) });
      else toast.danger(errorMessage(err));
    } finally {
      setPending(undefined);
    }
  };

  // Fehler außer „belegt“ wirft reset weiter, damit ConfirmButton sie anzeigt
  const reset = async (force: boolean) => {
    try {
      update(await api.post<Computer>(`/computers/${c.id}/reset`, { force }));
      toast.success(`„${c.name}“ zurückgesetzt`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && !force)
        onForce({ title: `„${c.name}“ trotzdem zurücksetzen?`, body: busyBody("zurücksetzt"), confirmLabel: "Trotzdem zurücksetzen", run: () => reset(true) });
      else throw err;
    }
  };

  const remove = async (force: boolean) => {
    try {
      await api.del(`/computers/${c.id}${force ? "?force=true" : ""}`);
      toast.success(`„${c.name}“ gelöscht`);
      await refresh();
      void qc.invalidateQueries({ queryKey: ["agents"] });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && !force)
        onForce({ title: `„${c.name}“ trotzdem löschen?`, body: busyBody("löschst"), confirmLabel: "Trotzdem löschen", run: () => remove(true) });
      else if (err instanceof ApiError && err.status === 502 && !force)
        onForce({
          title: `Nur den Eintrag „${c.name}“ löschen?`,
          body: `${err.message} Du kannst den Computer trotzdem aus der Liste löschen. Container und Daten bleiben dann auf dem Server liegen, bis der Computer-Dienst sie entfernt.`,
          confirmLabel: "Nur Eintrag löschen",
          run: () => remove(true),
        });
      else throw err;
    }
  };

  return (
    <Card className={c.enabled ? "" : "opacity-60"}>
      <Card.Header className="flex flex-row items-start gap-3">
        <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-accent/10 text-accent">
          <Laptop className="size-5" />
        </div>
        <div className="min-w-0 flex-1">
          <Card.Title className="truncate">{c.name}</Card.Title>
          <Card.Description className="truncate">{c.slug}</Card.Description>
        </div>
        <ComputerStatus computer={c} />
      </Card.Header>
      <Card.Content className="flex flex-1 flex-col gap-3 text-sm">
        {c.description && <p className="line-clamp-2 text-muted">{c.description}</p>}
        <p className="text-muted">
          {resolutionLabel(c.resolution)} · {formatCpus(c.cpuLimit)} · {formatMemory(c.memoryMb)}
          {c.lastUsedAt ? ` · zuletzt genutzt ${formatRelative(c.lastUsedAt)}` : ""}
        </p>
        {errors.map((e) => (
          <p key={e} className="text-danger">
            {e}
          </p>
        ))}
        <div className="flex flex-wrap gap-1">
          <Chip size="sm" variant="soft" color={c.agentName ? "accent" : "default"}>
            {c.agentName ? `Agent: ${c.agentName}` : "Keinem Agenten zugewiesen"}
          </Chip>
          {c.allowShell && (
            <Chip size="sm" variant="soft" color="warning">
              Shell erlaubt
            </Chip>
          )}
          {!c.requireConfirmation && (
            <Chip size="sm" variant="soft" color="warning">
              Ohne Bestätigung
            </Chip>
          )}
        </div>
      </Card.Content>
      <Card.Footer className="flex flex-wrap justify-end gap-1">
        {running ? (
          <>
            <Button size="sm" variant="ghost" onPress={onView}>
              <Eye className="size-4" /> Live-Ansicht
            </Button>
            <Button size="sm" variant="ghost" onPress={() => void stop(false)} isPending={pending === "stop"} isDisabled={!canStart || !!pending}>
              <Square className="size-4" /> Stoppen
            </Button>
          </>
        ) : (
          <Button size="sm" variant="ghost" onPress={() => void start()} isPending={pending === "start"} isDisabled={!canStart || !c.enabled || !!pending}>
            <Play className="size-4" /> Starten
          </Button>
        )}
        <Button size="sm" variant="secondary" onPress={onEdit}>
          <Pencil className="size-4" /> Bearbeiten
        </Button>
        <ConfirmButton
          title={`„${c.name}“ zurücksetzen?`}
          body="Browser-Profil, Anmeldungen und Dateien dieses Computers werden gelöscht."
          confirmLabel="Zurücksetzen"
          onConfirm={() => reset(false)}
        >
          <RotateCcw className="size-4" /> Zurücksetzen
        </ConfirmButton>
        <ConfirmButton
          isIconOnly
          ariaLabel={`${c.name} löschen`}
          title={`„${c.name}“ löschen?`}
          body={`${c.agentName ? `Der Agent ${c.agentName} verliert damit seinen Computer. ` : ""}Container, Browser-Profil, Anmeldungen und Dateien werden gelöscht.`}
          onConfirm={() => remove(false)}
        >
          <Trash2 className="size-4" />
        </ConfirmButton>
      </Card.Footer>
    </Card>
  );
}

function ForceDialog({ offer, onClose }: { offer: ForceOffer; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <AlertDialog.Backdrop isOpen onOpenChange={(o) => !o && onClose()}>
      <AlertDialog.Container>
        <AlertDialog.Dialog>
          <AlertDialog.Header>
            <AlertDialog.Icon status="warning" />
            <AlertDialog.Heading>{offer.title}</AlertDialog.Heading>
          </AlertDialog.Header>
          <AlertDialog.Body>{offer.body}</AlertDialog.Body>
          <AlertDialog.Footer>
            <Button variant="tertiary" onPress={onClose}>
              Abbrechen
            </Button>
            <Button
              variant="danger"
              isPending={busy}
              onPress={async () => {
                setBusy(true);
                await tryToast(offer.run);
                setBusy(false);
                onClose();
              }}
            >
              {offer.confirmLabel}
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Dialog>
      </AlertDialog.Container>
    </AlertDialog.Backdrop>
  );
}

function ComputerDialog({
  computer,
  existingSlugs,
  limits,
  onClose,
}: {
  computer?: Computer;
  existingSlugs: string[];
  limits: ComputerManagerStatus["limits"];
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [form, setForm] = useState<ComputerInput>(() =>
    computer
      ? {
          slug: computer.slug,
          name: computer.name,
          description: computer.description,
          enabled: computer.enabled,
          resolution: computer.resolution,
          cpuLimit: computer.cpuLimit,
          memoryMb: computer.memoryMb,
          allowShell: computer.allowShell,
          requireConfirmation: computer.requireConfirmation,
          maxSteps: computer.maxSteps,
          idleTimeoutMinutes: computer.idleTimeoutMinutes,
        }
      : { ...emptyComputer },
  );
  const [slugTouched, setSlugTouched] = useState(!!computer);
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<ComputerInput>) => setForm((f) => ({ ...f, ...patch }));
  const maxCpus = limits?.maxCpus ?? DEFAULT_LIMITS.maxCpus;
  const maxMemoryMb = limits?.maxMemoryMb ?? DEFAULT_LIMITS.maxMemoryMb;

  const outOfRange = (v: number, min: number, max: number, integer = false) => Number.isNaN(v) || v < min || v > max || (integer && !Number.isInteger(v));
  const errors = {
    name: !form.name.trim() ? "Bitte einen Namen angeben" : undefined,
    slug: !computer
      ? !form.slug
        ? "Bitte einen Kurznamen angeben"
        : !SLUG_RE.test(form.slug)
          ? "Nur Kleinbuchstaben, Ziffern und Bindestriche"
          : form.slug.length > 40
            ? "Höchstens 40 Zeichen"
            : existingSlugs.includes(form.slug)
              ? "Diesen Kurznamen gibt es schon"
              : undefined
      : undefined,
    numbers:
      outOfRange(form.cpuLimit, 0.5, maxCpus) ||
      outOfRange(form.memoryMb, 1024, maxMemoryMb, true) ||
      outOfRange(form.idleTimeoutMinutes, 1, 1440, true) ||
      outOfRange(form.maxSteps, 5, 100, true),
  };
  const invalid = Object.values(errors).some(Boolean);
  // Diese Angaben greifen erst, wenn der Manager den Container beim nächsten Start neu erstellt
  const needsRecreate =
    !!computer &&
    computer.state === "running" &&
    (form.resolution !== computer.resolution || form.cpuLimit !== computer.cpuLimit || form.memoryMb !== computer.memoryMb || form.allowShell !== computer.allowShell);

  const save = async () => {
    setBusy(true);
    const body = { ...form, name: form.name.trim(), description: form.description.trim() };
    const ok = await tryToast(async () => {
      if (computer) {
        const { slug: _slug, ...patch } = body;
        await api.patch<Computer>(`/computers/${computer.id}`, patch);
      } else {
        await api.post<Computer>("/computers", body);
      }
    }, computer ? "Computer gespeichert" : "Computer angelegt");
    setBusy(false);
    if (ok) {
      await qc.invalidateQueries({ queryKey: ["computers"] });
      onClose();
    }
  };

  return (
    <Dialog
      isOpen
      size="lg"
      onOpenChange={(o) => !o && onClose()}
      title={computer ? `${computer.name} bearbeiten` : "Computer hinzufügen"}
      footer={
        <>
          <Button variant="tertiary" onPress={onClose}>
            Abbrechen
          </Button>
          <Button variant="primary" onPress={save} isPending={busy} isDisabled={invalid}>
            {computer ? "Speichern" : "Anlegen"}
          </Button>
        </>
      }
    >
      <div className="grid gap-4 md:grid-cols-2">
        <Field
          label="Name"
          value={form.name}
          onChange={(name) => set({ name, ...(slugTouched ? {} : { slug: slugify(name).slice(0, 40).replace(/-+$/, "") }) })}
          placeholder="z. B. Recherche-PC"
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
          isDisabled={!!computer}
          error={form.slug || slugTouched ? errors.slug : undefined}
          description={computer ? "Kann nachträglich nicht geändert werden." : "Nur Kleinbuchstaben, Ziffern und Bindestriche."}
        />
      </div>
      <Field label="Beschreibung" value={form.description} onChange={(description) => set({ description })} placeholder="Wofür ist dieser Computer da?" />
      <div className="grid gap-4 md:grid-cols-3">
        <SelectField
          label="Auflösung"
          value={form.resolution}
          onChange={(v) => set({ resolution: v as ComputerInput["resolution"] })}
          options={COMPUTER_RESOLUTIONS.map((r) => ({ id: r, label: resolutionLabel(r) }))}
        />
        <NumberInput label="CPU-Kerne" value={form.cpuLimit} onChange={(cpuLimit) => set({ cpuLimit })} min={0.5} max={maxCpus} step={0.5} />
        <NumberInput label="Arbeitsspeicher in MB" value={form.memoryMb} onChange={(memoryMb) => set({ memoryMb })} min={1024} max={maxMemoryMb} step={256} integer />
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <NumberInput
          label="Stoppen nach Leerlauf (Minuten)"
          value={form.idleTimeoutMinutes}
          onChange={(idleTimeoutMinutes) => set({ idleTimeoutMinutes })}
          min={1}
          max={1440}
          integer
          description="Ohne Nutzung stoppt AgentHelper den Computer danach. Anmeldungen und Dateien bleiben erhalten."
        />
        <NumberInput
          label="Höchstzahl Schritte pro Anfrage"
          value={form.maxSteps}
          onChange={(maxSteps) => set({ maxSteps })}
          min={5}
          max={100}
          integer
          description="Wie oft der Agent pro Anfrage handeln darf, bevor er aufhören muss. Standard: 30."
        />
      </div>
      {needsRecreate && <Hint>Auflösung, CPU, Arbeitsspeicher und Shell gelten ab dem nächsten Start. Anmeldungen und Dateien bleiben dabei erhalten.</Hint>}
      <SwitchField label="Aktiv" description="Deaktivierte Computer werden keinem Agenten angeboten und nicht gestartet." isSelected={form.enabled} onChange={(enabled) => set({ enabled })} />
      <SwitchField
        label="Bestätigung per Button"
        description="Die Person gibt die Nutzung pro Anfrage frei, Shell-Befehle einzeln. Für Erinnerungen und geplante Aufgaben muss das aus sein."
        isSelected={form.requireConfirmation}
        onChange={(requireConfirmation) => set({ requireConfirmation })}
      />
      <SwitchField
        label="Shell-Befehle erlauben"
        description="Der Agent darf Befehle im Container ausführen. Nur einschalten, wenn nötig."
        isSelected={form.allowShell}
        onChange={(allowShell) => set({ allowShell })}
      />
      {form.allowShell && !form.requireConfirmation && (
        <Hint tone="warning">Der Agent darf Shell-Befehle ohne Rückfrage ausführen, auch mit Zugriff aufs Internet und euer internes Netz.</Hint>
      )}
    </Dialog>
  );
}

// ---- Live-Ansicht ----------------------------------------------------------------

/** Fehlversuche in Folge, nach denen die Live-Ansicht auf Screenshots umschaltet. */
const LIVE_MAX_FAILURES = 3;

type LiveMode = "connecting" | "connected" | "fallback";

/** Live-Ansicht per noVNC über den VNC-Proxy des Servers, mit Rückfall auf Screenshots. */
function LiveView({ computer, onClose }: { computer: Computer; onClose: () => void }) {
  const screenRef = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<RFB | null>(null);
  const failures = useRef(0);
  const [mode, setMode] = useState<LiveMode>("connecting");
  // Erhöhen baut die Verbindung neu auf
  const [attempt, setAttempt] = useState(0);
  const [viewOnly, setViewOnly] = useState(true);
  const viewOnlyRef = useRef(viewOnly);
  const live = mode !== "fallback";
  const [width, height] = computer.resolution.split("x").map(Number) as [number, number];

  useEffect(() => {
    if (!live) return;
    const target = screenRef.current;
    if (!target) return;
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let rfb: RFB | undefined;
    const fail = () => {
      if (cancelled) return;
      rfbRef.current = null;
      failures.current += 1;
      if (failures.current >= LIVE_MAX_FAILURES) {
        setMode("fallback");
      } else {
        setMode("connecting");
        retry = setTimeout(() => setAttempt((a) => a + 1), Math.min(1000 * failures.current, 5000));
      }
    };
    // Der Client wird erst hier nachgeladen, damit er nicht im Haupt-Bundle landet
    import("@novnc/novnc")
      .then(({ default: Rfb }) => {
        if (cancelled) return;
        const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
        // Ohne Zugangsdaten: Der Server prüft die Sitzung per Cookie und kennt das Token des Computers
        rfb = new Rfb(target, `${proto}//${window.location.host}/api/v1/computers/${computer.id}/vnc`, { shared: true });
        rfb.scaleViewport = true;
        rfb.viewOnly = viewOnlyRef.current;
        rfb.background = "transparent";
        rfb.addEventListener("connect", () => {
          failures.current = 0;
          if (!cancelled) setMode("connected");
        });
        // Getrennt (auch nach 30 Minuten durch den Server): neu verbinden
        rfb.addEventListener("disconnect", fail);
        rfb.addEventListener("securityfailure", () => {
          failures.current = LIVE_MAX_FAILURES;
        });
        rfb.addEventListener("credentialsrequired", () => {
          failures.current = LIVE_MAX_FAILURES;
          rfb?.disconnect();
        });
        rfbRef.current = rfb;
      })
      .catch(() => {
        if (!cancelled) setMode("fallback");
      });
    return () => {
      cancelled = true;
      clearTimeout(retry);
      rfb?.disconnect();
      rfbRef.current = null;
    };
  }, [computer.id, attempt, live]);

  useEffect(() => {
    viewOnlyRef.current = viewOnly;
    const rfb = rfbRef.current;
    if (!rfb) return;
    rfb.viewOnly = viewOnly;
    if (!viewOnly) rfb.focus();
  }, [viewOnly]);

  const retryLive = () => {
    failures.current = 0;
    setMode("connecting");
    setAttempt((a) => a + 1);
  };

  return (
    <Modal.Backdrop isOpen onOpenChange={(o) => !o && onClose()}>
      <Modal.Container size="lg" scroll="inside">
        <Modal.Dialog className="sm:max-w-5xl">
          <Modal.CloseTrigger />
          <Modal.Header>
            <Modal.Heading>{computer.name}: Live-Ansicht</Modal.Heading>
          </Modal.Header>
          <Modal.Body className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              {mode === "connected" ? (
                <StatusDot tone="success">{viewOnly ? "Verbunden, nur ansehen" : "Verbunden, du steuerst"}</StatusDot>
              ) : mode === "connecting" ? (
                <StatusDot tone="warning">Verbindet</StatusDot>
              ) : (
                <StatusDot tone="neutral">Nur Screenshot</StatusDot>
              )}
              {live && (
                <SwitchField label="Selbst steuern" isSelected={!viewOnly} onChange={(v) => setViewOnly(!v)} isDisabled={mode !== "connected"} />
              )}
            </div>
            {live ? (
              <>
                <div className="relative overflow-hidden rounded-xl border border-border bg-surface-secondary" style={{ aspectRatio: `${width} / ${height}`, maxHeight: "70vh" }}>
                  {/* Inhalt verwaltet noVNC, React rendert hier nichts hinein */}
                  <div ref={screenRef} className="absolute inset-0" />
                  {mode === "connecting" && (
                    <div className="absolute inset-0 flex items-center justify-center gap-3 text-sm text-muted">
                      <Spinner size="sm" /> Verbindung zum Bildschirm wird aufgebaut
                    </div>
                  )}
                </div>
                {!viewOnly && (
                  <Hint>
                    Maus und Tastatur gehen jetzt an den Computer, z. B. um dich von Hand auf einer Seite anzumelden. Arbeitet gleichzeitig ein Agent darauf, kommt ihr euch in die Quere.
                  </Hint>
                )}
              </>
            ) : (
              <ScreenshotView computer={computer} width={width} height={height} onRetryLive={retryLive} />
            )}
          </Modal.Body>
          <Modal.Footer>
            <Button variant="tertiary" onPress={onClose}>
              Schließen
            </Button>
          </Modal.Footer>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}

function ScreenshotView({ computer, width, height, onRetryLive }: { computer: Computer; width: number; height: number; onRetryLive: () => void }) {
  const [stamp, setStamp] = useState(() => Date.now());
  const [state, setState] = useState<"loading" | "ok" | "error">("loading");
  const reload = () => {
    setState("loading");
    setStamp(Date.now());
  };
  return (
    <>
      <Hint tone="warning">
        Die Live-Ansicht ließ sich nicht aufbauen, deshalb siehst du einen Screenshot. Steht ein Reverse Proxy vor AgentHelper, muss er WebSockets durchlassen (Header <code>Upgrade</code> und{" "}
        <code>Connection</code> für <code>/api/v1/computers/…/vnc</code>).
      </Hint>
      <div className="relative overflow-hidden rounded-xl border border-border bg-surface-secondary" style={{ aspectRatio: `${width} / ${height}`, maxHeight: "70vh" }}>
        <img
          src={`/api/v1/computers/${computer.id}/screenshot?t=${stamp}`}
          alt={`Bildschirm von ${computer.name}`}
          className={`size-full object-contain ${state === "error" ? "invisible" : ""}`}
          onLoad={() => setState("ok")}
          onError={() => setState("error")}
        />
        {state !== "ok" && (
          <div className="absolute inset-0 flex items-center justify-center gap-3 p-6 text-center text-sm text-muted">
            {state === "loading" ? (
              <>
                <Spinner size="sm" /> Screenshot wird geladen
              </>
            ) : (
              "Kein Screenshot möglich. Läuft der Computer noch?"
            )}
          </div>
        )}
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <Button size="sm" variant="ghost" onPress={onRetryLive}>
          <Eye className="size-4" /> Live-Ansicht erneut versuchen
        </Button>
        <Button size="sm" variant="secondary" onPress={reload} isPending={state === "loading"}>
          <RefreshCw className="size-4" /> Aktualisieren
        </Button>
      </div>
    </>
  );
}
