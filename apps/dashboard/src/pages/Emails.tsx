import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button, Chip, Table } from "@heroui/react";
import { Eye } from "lucide-react";
import { api, type Agent, type EmailLog } from "../api.ts";
import { Dialog, EmptyHint, ErrorBox, Loading, PageHeader, SelectField, formatDate, formatRelative } from "../ui.tsx";

const STATUS = {
  queued: { color: "success", label: "übergeben" },
  failed: { color: "danger", label: "Fehler" },
  blocked: { color: "warning", label: "blockiert" },
} as const;

function StatusChip({ status }: { status: EmailLog["status"] }) {
  const s = STATUS[status];
  return (
    <Chip size="sm" variant="soft" color={s.color}>
      {s.label}
    </Chip>
  );
}

const recipients = (m: EmailLog) => [...m.toAddresses, ...m.ccAddresses.map((a) => `${a} (Kopie)`)];

export function EmailsPage() {
  const [agentId, setAgentId] = useState("all");
  const [open, setOpen] = useState<EmailLog>();
  const agents = useQuery({ queryKey: ["agents"], queryFn: () => api.get<Agent[]>("/agents") });
  const q = useQuery({
    queryKey: ["emails", agentId],
    queryFn: () => api.get<EmailLog[]>(`/emails?limit=100${agentId === "all" ? "" : `&agentId=${agentId}`}`),
    refetchInterval: 15_000,
  });

  return (
    <>
      <PageHeader
        title="E-Mails"
        description="Alle E-Mails, die Agenten verschickt haben – auch abgelehnte Versuche."
        actions={
          <SelectField
            label="Agent"
            className="w-56"
            value={agentId}
            onChange={setAgentId}
            options={[{ id: "all", label: "Alle Agenten" }, ...(agents.data ?? []).map((a) => ({ id: a.id, label: a.name, description: a.email ?? undefined }))]}
          />
        }
      />
      {q.isPending ? (
        <Loading />
      ) : q.isError ? (
        <ErrorBox error={q.error} />
      ) : q.data.length === 0 ? (
        <EmptyHint title="Noch keine E-Mails">
          Sobald ein Agent mit eigener Adresse eine Mail verschickt (oder du unter Einstellungen › E-Mail-Versand eine Test-Mail sendest), erscheint sie hier.
        </EmptyHint>
      ) : (
        <Table>
          <Table.ScrollContainer>
            <Table.Content aria-label="E-Mails" onRowAction={(key) => setOpen(q.data.find((m) => m.id === String(key)))}>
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
                {q.data.map((m) => (
                  <Table.Row key={m.id} id={m.id} className={m.status === "failed" ? "bg-danger/5" : undefined}>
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
                        <StatusChip status={m.status} />
                        {m.error && <span className={`max-w-xs text-xs ${m.status === "failed" ? "text-danger" : "text-muted"}`}>{m.error}</span>}
                      </div>
                    </Table.Cell>
                    <Table.Cell>{triggeredBy(m)}</Table.Cell>
                    <Table.Cell>
                      <Button size="sm" variant="ghost" isIconOnly aria-label={`„${m.subject}“ ansehen`} onPress={() => setOpen(m)}>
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
      {open && <EmailDialog mail={open} onClose={() => setOpen(undefined)} />}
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
        <StatusChip status={mail.status} />
        {mail.direction === "inbound" && (
          <Chip size="sm" variant="soft">
            eingehend
          </Chip>
        )}
      </div>
      {mail.error && <p className={`text-sm ${mail.status === "failed" ? "text-danger" : "text-muted"}`}>{mail.error}</p>}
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
