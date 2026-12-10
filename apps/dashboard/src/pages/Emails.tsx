import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Chip, Table } from "@heroui/react";
import { Eye, RotateCw } from "lucide-react";
import { api, errorMessage, type Agent, type DeliveryState, type EmailLog, type MailStatus } from "../api.ts";
import { Dialog, EmptyHint, ErrorBox, Hint, Loading, PageHeader, SelectField, StatusDot, formatDate, formatRelative } from "../ui.tsx";

const STATUS = {
  failed: { tone: "danger", label: "Fehler" },
  blocked: { tone: "warning", label: "Blockiert" },
} as const;

// „Übergeben“ heißt nur: Der Mail-Dienst hat die Mail angenommen. Ob sie ankam, steht im Zustellstatus.
const DELIVERY = {
  pending: { tone: "neutral", label: "Übergeben" },
  delivered: { tone: "success", label: "Zugestellt" },
  deferred: { tone: "warning", label: "Verzögert" },
  bounced: { tone: "danger", label: "Zurückgewiesen" },
} as const satisfies Record<DeliveryState, { tone: "neutral" | "success" | "warning" | "danger"; label: string }>;

function StatusChip({ mail }: { mail: EmailLog }) {
  const s = mail.status === "queued" ? DELIVERY[mail.delivery?.state ?? "pending"] : STATUS[mail.status];
  return <StatusDot tone={s.tone}>{s.label}</StatusDot>;
}

/** Hat die Mail ein Problem (Fehler, abgelehnt, verzögert oder zurückgewiesen)? */
const hasProblem = (m: EmailLog) => m.status !== "queued" || m.delivery?.state === "bounced" || m.delivery?.state === "deferred";

/** Kurzer Grund unter dem Status: bei Zustellproblemen die Erklärung bzw. die Meldung des Empfänger-Servers. */
function problemText(m: EmailLog): { text: string; danger: boolean } | null {
  if (m.error) return { text: m.error, danger: m.status === "failed" };
  const bad = m.delivery?.recipients.find((r) => r.status === "bounced") ?? m.delivery?.recipients.find((r) => r.status === "deferred");
  if (!bad) return null;
  return { text: bad.hint ?? bad.detail ?? "Keine Meldung vom Empfänger-Server", danger: bad.status === "bounced" };
}

const recipients = (m: EmailLog) => [...m.toAddresses, ...m.ccAddresses.map((a) => `${a} (Kopie)`)];

export function EmailsPage() {
  const [agentId, setAgentId] = useState("all");
  const [filter, setFilter] = useState("all");
  const [openId, setOpenId] = useState<string>();
  const agents = useQuery({ queryKey: ["agents"], queryFn: () => api.get<Agent[]>("/agents") });
  const q = useQuery({
    queryKey: ["emails", agentId],
    queryFn: () => api.get<EmailLog[]>(`/emails?limit=100${agentId === "all" ? "" : `&agentId=${agentId}`}`),
    refetchInterval: 15_000,
  });
  // Ob der Zustellstatus überhaupt ermittelt werden kann (Log des Mail-Dienstes erreichbar)
  const mailStatus = useQuery({ queryKey: ["mail-status"], queryFn: () => api.get<MailStatus>("/mail/status"), retry: false, staleTime: 60_000 });
  const trackingError = mailStatus.data?.delivery.enabled ? mailStatus.data.delivery.error : null;
  const rows = (q.data ?? []).filter((m) => filter === "all" || hasProblem(m));
  // Aus den aktuellen Daten, damit der Dialog nach „Erneut zustellen“ den neuen Status zeigt
  const open = q.data?.find((m) => m.id === openId);

  return (
    <>
      <PageHeader
        title="E-Mails"
        description="Alle E-Mails, die Agenten verschickt haben, mit Zustellstatus – auch abgelehnte Versuche."
        actions={
          <>
            <SelectField
              label="Anzeige"
              className="w-48"
              value={filter}
              onChange={setFilter}
              options={[
                { id: "all", label: "Alle" },
                { id: "problems", label: "Nur Probleme" },
              ]}
            />
            <SelectField
              label="Agent"
              className="w-56"
              value={agentId}
              onChange={setAgentId}
              options={[{ id: "all", label: "Alle Agenten" }, ...(agents.data ?? []).map((a) => ({ id: a.id, label: a.name, description: a.email ?? undefined }))]}
            />
          </>
        }
      />
      {trackingError && (
        <div className="mb-4">
          <Hint tone="warning">
            <strong>Zustellstatus nicht verfügbar.</strong> {trackingError} Ohne ihn bleibt jede Mail bei „Übergeben“, auch wenn der Empfänger sie abgelehnt hat.
          </Hint>
        </div>
      )}
      {q.isPending ? (
        <Loading />
      ) : q.isError ? (
        <ErrorBox error={q.error} />
      ) : rows.length === 0 ? (
        <EmptyHint title={q.data.length === 0 ? "Noch keine E-Mails" : "Keine Probleme"}>
          {q.data.length === 0
            ? "Sobald ein Agent mit eigener Adresse eine Mail verschickt (oder du unter Einstellungen › E-Mail-Versand eine Test-Mail sendest), erscheint sie hier."
            : "Alle E-Mails in dieser Ansicht wurden übergeben oder zugestellt."}
        </EmptyHint>
      ) : (
        <Table variant="secondary">
          <Table.ScrollContainer>
            <Table.Content aria-label="E-Mails" onRowAction={(key) => setOpenId(String(key))}>
              <Table.Header>
                <Table.Column isRowHeader>Zeit</Table.Column>
                <Table.Column>Agent</Table.Column>
                <Table.Column>An</Table.Column>
                <Table.Column>Betreff</Table.Column>
                <Table.Column>Status</Table.Column>
                <Table.Column>Ausgelöst von</Table.Column>
                <Table.Column>
                  <span className="sr-only">Aktionen</span>
                </Table.Column>
              </Table.Header>
              <Table.Body>
                {rows.map((m) => (
                  <Table.Row key={m.id} id={m.id} className={m.status === "failed" || m.delivery?.state === "bounced" ? "bg-danger/5" : undefined}>
                    <Table.Cell className="whitespace-nowrap text-muted">{formatRelative(m.createdAt)}</Table.Cell>
                    <Table.Cell>{m.agentName ?? "–"}</Table.Cell>
                    <Table.Cell className="text-sm">
                      <span className="block max-w-56 truncate" title={recipients(m).join(", ")}>
                        {recipients(m).join(", ")}
                      </span>
                    </Table.Cell>
                    <Table.Cell>
                      <span className="block max-w-64 truncate" title={m.subject}>
                        {m.subject}
                      </span>
                    </Table.Cell>
                    <Table.Cell>
                      <div className="flex flex-col gap-1">
                        <StatusChip mail={m} />
                        {problemText(m) && <span className={`max-w-xs text-xs ${problemText(m)!.danger ? "text-danger" : "text-muted"}`}>{problemText(m)!.text}</span>}
                      </div>
                    </Table.Cell>
                    <Table.Cell>{triggeredBy(m)}</Table.Cell>
                    <Table.Cell>
                      <Button size="sm" variant="ghost" isIconOnly aria-label={`„${m.subject}“ ansehen`} onPress={() => setOpenId(m.id)}>
                        <Eye className="size-4" />
                      </Button>
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Content>
          </Table.ScrollContainer>
        </Table>
      )}
      {open && <EmailDialog mail={open} onClose={() => setOpenId(undefined)} />}
    </>
  );
}

function EmailDialog({ mail, onClose }: { mail: EmailLog; onClose: () => void }) {
  const rows: [string, string][] = [
    ["Zeit", formatDate(mail.createdAt)],
    ["Von", mail.fromAddress],
    ["An", mail.toAddresses.join(", ")],
    ...(mail.ccAddresses.length ? ([["Kopie", mail.ccAddresses.join(", ")]] as [string, string][]) : []),
    ...(mail.replyTo ? ([["Antworten an", mail.replyTo]] as [string, string][]) : []),
    ["Agent", mail.agentName ?? "–"],
    ["Ausgelöst von", triggeredBy(mail)],
    ...(mail.messageId ? ([["Message-ID", mail.messageId]] as [string, string][]) : []),
  ];
  return (
    <Dialog isOpen size="lg" onOpenChange={(o) => !o && onClose()} title={mail.subject} footer={<Button variant="tertiary" onPress={onClose}>Schließen</Button>}>
      <div className="flex items-center gap-2">
        <StatusChip mail={mail} />
        {mail.direction === "inbound" && (
          <Chip size="sm" variant="soft">
            eingehend
          </Chip>
        )}
      </div>
      {mail.error && <p className={`text-sm ${mail.status === "failed" ? "text-danger" : "text-muted"}`}>{mail.error}</p>}
      {mail.status === "queued" && <DeliveryDetails mail={mail} />}
      {mail.delivery?.state === "deferred" && <RetryDelivery mail={mail} />}
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-muted">{k}</dt>
            <dd className="min-w-0 break-words text-foreground">{v}</dd>
          </div>
        ))}
      </dl>
      <div className="whitespace-pre-wrap rounded-xl border border-border bg-surface-secondary p-4 text-sm text-foreground">{mail.bodyText}</div>
    </Dialog>
  );
}

function triggeredBy(m: EmailLog): string {
  const who = m.userName ?? "–";
  return m.reminderId ? `Erinnerung (${who})` : who;
}

const RECIPIENT_STATUS = {
  delivered: { tone: "success", label: "Zugestellt" },
  deferred: { tone: "warning", label: "Verzögert, Postfix versucht es weiter" },
  bounced: { tone: "danger", label: "Zurückgewiesen" },
} as const;

/** Ergebnis je Empfänger, mit Erklärung und der Originalmeldung des Empfänger-Servers. */
function DeliveryDetails({ mail }: { mail: EmailLog }) {
  const rows = mail.delivery?.recipients ?? [];
  if (rows.length === 0) {
    return <p className="text-sm text-muted">Noch keine Rückmeldung vom Empfänger-Server. Der Mail-Dienst hat die Mail angenommen und stellt sie zu.</p>;
  }
  return (
    <div className="flex flex-col gap-3">
      {rows.map((r) => (
        <div key={r.recipient} className="flex flex-col gap-1 rounded-xl border border-border p-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 break-all font-medium text-foreground">{r.recipient}</span>
            <StatusDot tone={RECIPIENT_STATUS[r.status].tone}>{RECIPIENT_STATUS[r.status].label}</StatusDot>
          </div>
          {r.hint && <p className="text-foreground">{r.hint}</p>}
          {r.detail && r.status !== "delivered" && (
            <p className="break-words font-mono text-xs text-muted">
              {r.dsn ? `${r.dsn} · ` : ""}
              {r.detail}
            </p>
          )}
          <p className="text-xs text-muted">
            {r.relay && r.relay !== "none" ? `${r.relay} · ` : ""}
            {formatDate(r.updatedAt)}
          </p>
        </div>
      ))}
    </div>
  );
}

/** Verzögerte Mail sofort erneut zustellen lassen, statt auf den nächsten automatischen Versuch von Postfix zu warten. */
function RetryDelivery({ mail }: { mail: EmailLog }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string }>();

  async function retry() {
    setBusy(true);
    setResult(undefined);
    try {
      const { state } = await api.post<{ ok: true; state: DeliveryState }>(`/emails/${mail.id}/retry`);
      await qc.invalidateQueries({ queryKey: ["emails"] });
      setResult(
        state === "delivered"
          ? { ok: true, text: "Zugestellt." }
          : state === "bounced"
            ? { ok: false, text: "Der Empfänger-Server hat die Mail zurückgewiesen. Die Meldung steht oben." }
            : { ok: false, text: "Der erneute Versuch läuft noch oder war wieder nicht erfolgreich. Die aktuelle Meldung steht oben." },
      );
    } catch (err) {
      setResult({ ok: false, text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <div>
        <Button variant="secondary" size="sm" isPending={busy} onPress={retry}>
          <RotateCw className="size-4" />
          Jetzt erneut zustellen
        </Button>
      </div>
      {result && <p className={`text-sm ${result.ok ? "text-success" : "text-muted"}`}>{result.text}</p>}
    </div>
  );
}
