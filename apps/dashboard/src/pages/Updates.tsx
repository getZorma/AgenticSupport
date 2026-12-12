import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@heroui/react";
import { Download, RefreshCw } from "lucide-react";
import { api, type UpdateStatus } from "../api.ts";
import { Dialog, formatDate, Hint, Section, StatusDot, tryToast, withToast } from "../ui.tsx";

/** Abfrage des Update-Zustands; während eines Updates im Sekundentakt, sonst selten (der Server merkt sich das Ergebnis). */
export function useUpdateStatus() {
  return useQuery({
    queryKey: ["update"],
    queryFn: () => api.get<UpdateStatus>("/update/status"),
    retry: false,
    staleTime: 60_000,
    refetchInterval: (q) => (q.state.data?.updater.status?.state === "running" || q.state.status === "error" ? 3_000 : 10 * 60_000),
  });
}

export function UpdateSection() {
  const qc = useQueryClient();
  const q = useUpdateStatus();
  const [confirm, setConfirm] = useState(false);
  const [checking, setChecking] = useState(false);
  const [starting, setStarting] = useState(false);
  /** Nach dem Start: Version, von der das Update ausging, und Zeitpunkt – so erkennen wir Antworten, die schon zum neuen Lauf gehören. */
  const [started, setStarted] = useState<{ from: string; at: number } | null>(null);

  const u = q.data;
  const job = u?.updater.status;
  // Der Server startet während des Updates neu: Abfragefehler gehören dazu, solange das Update noch nicht beendet ist
  const finished = !!started && q.dataUpdatedAt > started.at && !!job && job.state !== "running";
  const running = job?.state === "running" || (!!started && !finished);

  // Meldet sich der neue Server (andere Version), wird das Dashboard neu geladen – es enthält dann auch die neue Oberfläche
  useEffect(() => {
    if (started && u && u.current !== started.from) window.location.reload();
  }, [started, u]);

  const check = async () => {
    setChecking(true);
    const res = await withToast(() => api.post<UpdateStatus>("/update/check"));
    setChecking(false);
    if (res) qc.setQueryData(["update"], res);
  };

  const apply = async () => {
    setStarting(true);
    const ok = await tryToast(() => api.post("/update/apply"));
    setStarting(false);
    setConfirm(false);
    if (!ok) return;
    setStarted({ from: u?.current ?? "", at: Date.now() });
    void qc.invalidateQueries({ queryKey: ["update"] });
  };

  return (
    <Section
      title="Updates"
      description="Neue Versionen von AgentHelper installieren. Vor jedem Update wird die Datenbank gesichert; Migrationen laufen beim Start automatisch."
      actions={
        <Button size="sm" variant="secondary" onPress={check} isPending={checking} isDisabled={running}>
          <RefreshCw className="size-4" /> Nach Updates suchen
        </Button>
      }
    >
      {q.isPending ? (
        <span className="text-sm text-muted">Wird geprüft …</span>
      ) : q.isError && !running ? (
        <p className="text-sm text-danger">{q.error.message}</p>
      ) : (
        <div className="flex flex-col gap-4">
          <dl className="grid gap-x-8 gap-y-2 text-sm sm:grid-cols-[max-content_1fr]">
            <dt className="text-muted">Installiert</dt>
            <dd className="text-foreground">{u?.current === "dev" ? "Entwicklungsversion" : u?.current}</dd>
            <dt className="text-muted">Neueste Version</dt>
            <dd className="text-foreground">
              {u?.latest ?? "unbekannt"}
              {u?.publishedAt && <span className="text-muted"> · veröffentlicht am {formatDate(u.publishedAt)}</span>}
              {u?.releaseUrl && (
                <>
                  {" · "}
                  <a className="underline underline-offset-2" href={u.releaseUrl} target="_blank" rel="noreferrer">
                    Release auf GitHub
                  </a>
                </>
              )}
            </dd>
          </dl>

          {running ? (
            <RunningUpdate log={job?.log ?? ""} />
          ) : u?.available ? (
            <StatusDot tone="warning">Update auf {u.latest} verfügbar</StatusDot>
          ) : u?.latest ? (
            <StatusDot tone="success">{u.current === "dev" ? "Entwicklungsversion – kein Vergleich möglich" : "AgentHelper ist auf dem neuesten Stand"}</StatusDot>
          ) : null}

          {u?.error && !running && <p className="text-sm text-muted">{u.error}</p>}

          {!running && job?.state === "failed" && (
            <div className="flex flex-col gap-2">
              <Hint tone="warning">
                Das letzte Update ist fehlgeschlagen. Die bisherige Version läuft weiter, soweit der Server erreichbar ist. Ausgabe des Updates:
              </Hint>
              <pre className="max-h-64 overflow-auto rounded-lg border border-border bg-surface-secondary p-3 text-xs whitespace-pre-wrap">{job.log || "(keine Ausgabe)"}</pre>
            </div>
          )}

          {!running && u?.available && u.notes && (
            <details className="text-sm">
              <summary className="cursor-pointer text-foreground">Neuerungen in {u.latest}</summary>
              <pre className="mt-2 max-h-64 overflow-auto rounded-lg border border-border bg-surface-secondary p-3 text-xs whitespace-pre-wrap">{u.notes}</pre>
            </details>
          )}

          {!running && u && !u.updater.reachable && (
            <Hint>
              <strong>Update im Dashboard nicht möglich:</strong> {u.updater.error ?? "Der Updater-Dienst ist nicht erreichbar."} Auf dem Server aktualisiert <code>./setup.sh update</code> im Installations-Ordner. Den Updater schaltet <code>./setup.sh --updater</code> ein.
            </Hint>
          )}

          {!running && u?.available && u.updater.reachable && (
            <div>
              <Button variant="primary" onPress={() => setConfirm(true)}>
                <Download className="size-4" /> Jetzt auf {u.latest} aktualisieren
              </Button>
            </div>
          )}
        </div>
      )}

      <Dialog
        isOpen={confirm}
        onOpenChange={setConfirm}
        title={`Auf ${u?.latest ?? "die neueste Version"} aktualisieren?`}
        footer={
          <>
            <Button variant="tertiary" onPress={() => setConfirm(false)} isDisabled={starting}>
              Abbrechen
            </Button>
            <Button variant="primary" onPress={apply} isPending={starting}>
              Jetzt aktualisieren
            </Button>
          </>
        }
      >
        <p className="text-sm text-foreground">Zuerst wird die Datenbank gesichert (Ordner <code>backups</code> im Installations-Ordner), dann werden die neuen Images geladen und alle Dienste neu gestartet.</p>
        <p className="text-sm text-muted">Dashboard, Chat-Kanäle und Agenten sind dabei etwa ein bis zwei Minuten nicht erreichbar. Diese Seite lädt sich danach selbst neu.</p>
      </Dialog>
    </Section>
  );
}

function RunningUpdate({ log }: { log: string }) {
  return (
    <div className="flex flex-col gap-2">
      <StatusDot tone="warning">Update läuft – das Dashboard ist zwischendurch kurz nicht erreichbar</StatusDot>
      {log && <pre className="max-h-64 overflow-auto rounded-lg border border-border bg-surface-secondary p-3 text-xs whitespace-pre-wrap">{log}</pre>}
    </div>
  );
}
