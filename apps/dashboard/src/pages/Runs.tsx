import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Table } from "@heroui/react";
import { api, type Run } from "../api.ts";
import { EmptyHint, ErrorBox, Loading, PageHeader, SelectField, StatusDot, formatRelative } from "../ui.tsx";

/** „· 2 Suchen · tickets: create_ticket“ – ältere Läufe ohne Tool-Protokoll zeigen nur die Anzahl. */
function toolSummary(r: Run): string {
  if (!r.tools?.length) return (r.toolCalls ?? 0) > 0 ? ` · ${r.toolCalls} Suche${r.toolCalls === 1 ? "" : "n"}` : "";
  const searches = r.tools.filter((t) => t.name === "search_knowledge").length;
  // Computer-Use: viele kleine Aktionen, daher nur zusammengefasst
  const computer = r.tools.filter((t) => t.server === "computer");
  const computerFailed = computer.filter((t) => !t.ok).length;
  const computerPart = computer.length
    ? `computer: ${computer.length} Aktion${computer.length === 1 ? "" : "en"}${computer.some((t) => t.confirm === "pending") ? " (wartet auf Bestätigung)" : computer.some((t) => t.confirm === "blocked") ? " (nicht bestätigbar)" : computerFailed ? ` (${computerFailed} mit Fehler)` : ""}`
    : "";
  const mcp = r.tools.filter((t) => t.name !== "search_knowledge" && t.server !== "computer").map((t) => `${t.server}: ${t.name}${t.detail ? ` „${t.detail.length > 80 ? `${t.detail.slice(0, 79)}…` : t.detail}“` : ""}${t.confirm === "pending" ? " (wartet auf Bestätigung)" : t.confirm === "blocked" ? " (nicht bestätigbar, nicht ausgeführt)" : t.ok ? "" : " (Fehler)"}`);
  return [searches ? `${searches} Suche${searches === 1 ? "" : "n"}` : "", ...mcp, computerPart].filter(Boolean).map((p) => ` · ${p}`).join("");
}

export function RunsTable({ runs, compact }: { runs: Run[]; compact?: boolean }) {
  if (runs.length === 0)
    return <EmptyHint title="Noch keine Anfragen">Sobald jemand einem Agenten schreibt, erscheint die Anfrage hier – mit Modell, Dauer und verwendeten Quellen.</EmptyHint>;
  return (
    <Table variant="secondary">
      <Table.ScrollContainer>
        <Table.Content aria-label="Anfragen">
          <Table.Header>
            <Table.Column isRowHeader>Zeit</Table.Column>
            <Table.Column>Nutzer</Table.Column>
            <Table.Column>Agent</Table.Column>
            <Table.Column>Ergebnis</Table.Column>
            <Table.Column>{compact ? "Dauer" : "Modell / Dauer"}</Table.Column>
          </Table.Header>
          <Table.Body>
            {runs.map((r) => (
              <Table.Row key={r.id} id={r.id} >
                <Table.Cell className="whitespace-nowrap text-muted">{formatRelative(r.createdAt)}</Table.Cell>
                <Table.Cell>{r.userName ?? "–"}</Table.Cell>
                <Table.Cell>{r.agentSlug ?? "–"}</Table.Cell>
                <Table.Cell>
                  {r.error ? (
                    <div className="flex flex-col gap-1">
                      <StatusDot tone="danger">Fehler</StatusDot>
                      {!compact && <span className="max-w-md text-xs text-danger">{r.error}</span>}
                    </div>
                  ) : (
                    <span className="text-sm">
                      {(r.sources?.length ?? 0) > 0 ? `${r.sources!.length} Quelle${r.sources!.length === 1 ? "" : "n"}` : "ohne Quellen"}
                      {!compact && toolSummary(r)}
                    </span>
                  )}
                </Table.Cell>
                <Table.Cell className="whitespace-nowrap text-sm text-muted">
                  {!compact && r.model ? `${r.model} · ` : ""}
                  {r.durationMs != null ? `${(r.durationMs / 1000).toFixed(1)} s` : "–"}
                  {!compact && r.promptTokens != null ? ` · ${(r.promptTokens ?? 0) + (r.completionTokens ?? 0)} Tokens` : ""}
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table.Content>
      </Table.ScrollContainer>
    </Table>
  );
}

export function RunsPage() {
  const [limit, setLimit] = useState("50");
  const [onlyErrors, setOnlyErrors] = useState("all");
  const q = useQuery({ queryKey: ["runs", limit], queryFn: () => api.get<Run[]>(`/runs?limit=${limit}`), refetchInterval: 10_000 });
  const runs = (q.data ?? []).filter((r) => onlyErrors === "all" || r.error);
  return (
    <>
      <PageHeader
        title="Protokoll"
        description="Jede Anfrage an einen Agenten wird protokolliert – wer gefragt hat, welcher Agent geantwortet hat, welche Quellen genutzt wurden und ob Fehler auftraten."
        actions={
          <>
            <SelectField
              label="Anzeigen"
              className="w-40"
              value={onlyErrors}
              onChange={setOnlyErrors}
              options={[
                { id: "all", label: "Alle Anfragen" },
                { id: "errors", label: "Nur Fehler" },
              ]}
            />
            <SelectField
              label="Anzahl"
              className="w-28"
              value={limit}
              onChange={setLimit}
              options={["50", "100", "250", "500"].map((n) => ({ id: n, label: n }))}
            />
          </>
        }
      />
      {q.isPending ? <Loading /> : q.isError ? <ErrorBox error={q.error} /> : <RunsTable runs={runs} />}
    </>
  );
}
