import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Table } from "@heroui/react";
import { Ban, Eye } from "lucide-react";
import { api, type AgentRequest, type AgentRequestDetail, type AgentRequestStatus } from "../api.ts";
import { ConfirmButton, Dialog, EmptyHint, ErrorBox, Loading, PageHeader, SelectField, StatusDot, formatDate, formatRelative } from "../ui.tsx";

type Tone = "success" | "neutral" | "warning" | "danger";

/** Status in Worten. „In Bearbeitung“ heißt bei persönlichen Agenten: liegt der Person vor. */
function status(r: AgentRequest): { label: string; tone: Tone } {
  switch (r.status) {
    case "open":
      return { label: r.mode === "owner" ? "Noch nicht vorgelegt" : "Offen", tone: "warning" };
    case "working":
      return { label: r.mode === "owner" ? "Liegt vor, wartet auf Freigabe" : "In Bearbeitung", tone: "warning" };
    case "answered":
      return { label: "Beantwortet", tone: "success" };
    case "declined":
      return { label: "Abgelehnt", tone: "neutral" };
    case "expired":
      return { label: "Abgelaufen", tone: "neutral" };
    case "failed":
      return { label: "Fehlgeschlagen", tone: "danger" };
  }
}

const FILTERS: { id: "all" | AgentRequestStatus; label: string }[] = [
  { id: "all", label: "Alle" },
  { id: "open", label: "Offen" },
  { id: "working", label: "In Bearbeitung" },
  { id: "answered", label: "Beantwortet" },
  { id: "declined", label: "Abgelehnt" },
  { id: "expired", label: "Abgelaufen" },
  { id: "failed", label: "Fehlgeschlagen" },
];

export function AgentRequestsPage() {
  const qc = useQueryClient();
  const [filter, setFilter] = useState<"all" | AgentRequestStatus>("all");
  const [showing, setShowing] = useState<AgentRequest>();
  const q = useQuery({
    queryKey: ["agent-requests", filter],
    queryFn: () => api.get<AgentRequest[]>(`/agent-requests?limit=200${filter === "all" ? "" : `&status=${filter}`}`),
    refetchInterval: 15_000,
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ["agent-requests"] });

  return (
    <>
      <PageHeader
        title="Agent-Anfragen"
        description={
          <>
            Aufgaben und Anliegen, die sich Agenten gegenseitig geschickt haben: wer an wen, wann und mit welchem Ergebnis. Fachagenten antworten automatisch, persönliche Agenten legen das Anliegen ihrer Besitzerin bzw. ihrem
            Besitzer vor. Wer wen anfragen darf, legst du beim Agenten im Reiter „Agenten“ fest.
          </>
        }
        actions={<SelectField label="Anzeigen" className="w-44" value={filter} onChange={(v) => setFilter(v as typeof filter)} options={FILTERS} />}
      />
      {q.isPending ? (
        <Loading />
      ) : q.isError ? (
        <ErrorBox error={q.error} />
      ) : q.data.length === 0 ? (
        <EmptyHint title="Noch keine Agent-Anfragen">
          Schalte bei einem Agenten „Darf andere Agenten anfragen“ ein und mach einen anderen erreichbar. Dann schreib z. B. „Frag den Vertrieb nach den offenen Angeboten für Kunde X“.
        </EmptyHint>
      ) : (
        <Table variant="secondary">
          <Table.ScrollContainer>
            <Table.Content aria-label="Agent-Anfragen">
              <Table.Header>
                <Table.Column isRowHeader>Zeit</Table.Column>
                <Table.Column>Von</Table.Column>
                <Table.Column>An</Table.Column>
                <Table.Column>Status</Table.Column>
                <Table.Column>Aktionen</Table.Column>
              </Table.Header>
              <Table.Body>
                {q.data.map((r) => {
                  const s = status(r);
                  const open = r.status === "open" || r.status === "working";
                  return (
                    <Table.Row key={r.id} id={r.id}>
                      <Table.Cell className="whitespace-nowrap text-muted">{formatRelative(r.createdAt)}</Table.Cell>
                      <Table.Cell>
                        <div className="text-sm">{r.fromUserName}</div>
                        <div className="text-xs text-muted">
                          über {r.fromAgentName}
                          {r.depth > 1 ? ` · Weiterleitung, Stufe ${r.depth}` : ""}
                        </div>
                      </Table.Cell>
                      <Table.Cell>
                        <div className="text-sm">{r.mode === "owner" ? (r.toUserName ?? "–") : r.toAgentName}</div>
                        <div className="text-xs text-muted">{r.mode === "owner" ? `persönlicher Agent ${r.toAgentName}` : "Fachagent, antwortet automatisch"}</div>
                      </Table.Cell>
                      <Table.Cell>
                        <StatusDot tone={s.tone}>{s.label}</StatusDot>
                        {r.error && <div className="mt-1 max-w-xs text-xs text-danger">{r.error}</div>}
                        {r.note && <div className="mt-1 max-w-xs text-xs text-muted">{r.note}</div>}
                        {open ? (
                          <div className="mt-1 text-xs text-muted">läuft ab am {formatDate(r.expiresAt)}</div>
                        ) : (
                          !r.resultDeliveredAt && <div className="mt-1 text-xs text-muted">Rückmeldung steht noch aus</div>
                        )}
                      </Table.Cell>
                      <Table.Cell>
                        <div className="flex items-center gap-1">
                          <Button size="sm" variant="ghost" isIconOnly aria-label="Inhalt anzeigen" onPress={() => setShowing(r)}>
                            <Eye className="size-4" />
                          </Button>
                          {open && (
                            <ConfirmButton
                              isIconOnly
                              ariaLabel="Abbrechen"
                              title="Anfrage abbrechen?"
                              body={`${r.fromUserName} bekommt im Chat die Rückmeldung, dass die Anfrage nicht bearbeitet wurde.`}
                              onConfirm={async () => {
                                await api.post(`/agent-requests/${r.id}/cancel`);
                                await refresh();
                              }}
                            >
                              <Ban className="size-4" />
                            </ConfirmButton>
                          )}
                        </div>
                      </Table.Cell>
                    </Table.Row>
                  );
                })}
              </Table.Body>
            </Table.Content>
          </Table.ScrollContainer>
        </Table>
      )}
      {showing && <RequestDialog request={showing} onClose={() => setShowing(undefined)} />}
    </>
  );
}

/** Wortlaut von Anfrage und Antwort – wird erst hier geladen, die Liste enthält ihn nicht. */
function RequestDialog({ request, onClose }: { request: AgentRequest; onClose: () => void }) {
  const q = useQuery({ queryKey: ["agent-request", request.id], queryFn: () => api.get<AgentRequestDetail>(`/agent-requests/${request.id}`) });
  const s = status(q.data ?? request);
  return (
    <Dialog isOpen size="lg" onOpenChange={(o) => !o && onClose()} title={`Anfrage von ${request.fromUserName}`}>
      {q.isPending ? (
        <Loading />
      ) : q.isError ? (
        <ErrorBox error={q.error} />
      ) : (
        <>
          <div className="grid gap-x-6 gap-y-1 text-sm md:grid-cols-2">
            <div>
              <span className="text-muted">Von:</span> {q.data.fromUserName} über {q.data.fromAgentName}
            </div>
            <div>
              <span className="text-muted">An:</span> {q.data.mode === "owner" ? `${q.data.toUserName ?? "–"} (Agent ${q.data.toAgentName})` : q.data.toAgentName}
            </div>
            <div>
              <span className="text-muted">Gestellt:</span> {formatDate(q.data.createdAt)}
            </div>
            <div>
              <span className="text-muted">{q.data.mode === "owner" ? "Vorgelegt:" : "Erledigt:"}</span> {formatDate(q.data.mode === "owner" ? q.data.notifiedAt : q.data.answeredAt)}
            </div>
          </div>
          <div>
            <div className="mb-1 text-xs text-muted">Anfrage</div>
            <div className="max-h-60 overflow-y-auto whitespace-pre-wrap rounded-lg border border-border bg-surface-secondary p-3 text-sm text-foreground">{q.data.text}</div>
          </div>
          <div>
            <div className="mb-1 flex items-center gap-3 text-xs text-muted">
              Antwort <StatusDot tone={s.tone}>{s.label}</StatusDot>
            </div>
            {q.data.answer ? (
              <div className="max-h-72 overflow-y-auto whitespace-pre-wrap rounded-lg border border-border bg-surface-secondary p-3 text-sm text-foreground">{q.data.answer}</div>
            ) : (
              <p className="text-sm text-muted">{q.data.error ?? (q.data.mode === "owner" ? "Noch keine freigegebene Antwort." : "Noch keine Antwort.")}</p>
            )}
          </div>
          {q.data.threadId !== q.data.id && <p className="text-xs text-muted">Gehört zum Vorgang {q.data.threadId}.</p>}
        </>
      )}
    </Dialog>
  );
}
