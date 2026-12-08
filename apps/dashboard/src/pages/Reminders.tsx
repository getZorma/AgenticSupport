import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Chip, Switch, Table } from "@heroui/react";
import { Play, Trash2 } from "lucide-react";
import { api, CHANNEL_LABELS, type Reminder } from "../api.ts";
import { ConfirmButton, EmptyHint, ErrorBox, Loading, PageHeader, SelectField, formatRelative, tryToast } from "../ui.tsx";

const WEEKDAYS = ["Sonntag", "Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag", "Sonntag"];
const pad = (n: string) => n.padStart(2, "0");

/** Häufige Cron-Ausdrücke in Worten („werktags um 08:00“), sonst der Ausdruck selbst. */
export function describeCron(cron: string): string {
  const [min, hour, dom, mon, dow] = cron.split(" ");
  if (!min || !hour || !/^\d+$/.test(min) || !/^\d+$/.test(hour)) return `Zeitplan „${cron}“`;
  const time = `${pad(hour)}:${pad(min)}`;
  if (mon !== "*") return `Zeitplan „${cron}“`;
  if (dom === "*" && dow === "*") return `täglich um ${time}`;
  if (dom === "*" && dow === "1-5") return `werktags um ${time}`;
  if (dom === "*" && (dow === "0,6" || dow === "6,0")) return `am Wochenende um ${time}`;
  if (dom === "*" && /^[0-7](,[0-7])*$/.test(dow ?? "")) return `${dow!.split(",").map((d) => `${WEEKDAYS[Number(d)]}s`).join(", ")} um ${time}`;
  if (/^\d+$/.test(dom ?? "") && dow === "*") return `monatlich am ${dom}. um ${time}`;
  return `Zeitplan „${cron}“`;
}

/** Uhrzeit so, wie die Person sie angelegt hat – in der Zeitzone der Erinnerung. */
const formatInZone = (iso: string, timeZone: string) => {
  const local = new Intl.DateTimeFormat("de-DE", { dateStyle: "short", timeStyle: "short", timeZone }).format(new Date(iso));
  return timeZone === Intl.DateTimeFormat().resolvedOptions().timeZone ? local : `${local} (${timeZone})`;
};

function status(r: Reminder): { label: string; color: "success" | "default" | "warning" | "danger" } {
  if (!r.nextRunAt && !r.cron) return { label: "erledigt", color: "default" };
  if (!r.active) return { label: r.lastError ? "gestoppt" : "pausiert", color: r.lastError ? "danger" : "warning" };
  if (r.lastError) return { label: "Problem", color: "danger" };
  return { label: "aktiv", color: "success" };
}

export function RemindersPage() {
  const qc = useQueryClient();
  const [filter, setFilter] = useState("open");
  const q = useQuery({ queryKey: ["reminders"], queryFn: () => api.get<Reminder[]>("/reminders"), refetchInterval: 15_000 });
  const refresh = () => qc.invalidateQueries({ queryKey: ["reminders"] });
  const reminders = (q.data ?? []).filter((r) => filter === "all" || r.nextRunAt !== null || r.cron !== null);

  return (
    <>
      <PageHeader
        title="Erinnerungen"
        description={
          <>
            Erinnerungen und geplante Aufgaben, die Nutzer im Chat angelegt haben – z. B. „Erinnere mich werktags um 8 an den Standup“ oder „Schick mir jeden Montag die neuen Wiki-Artikel“.
            Zum Zeitpunkt meldet sich der Agent von selbst im selben Chat. Pro Agent abschaltbar unter Agenten › Verhalten.
          </>
        }
        actions={
          <SelectField
            label="Anzeigen"
            className="w-44"
            value={filter}
            onChange={setFilter}
            options={[
              { id: "open", label: "Anstehende" },
              { id: "all", label: "Alle, auch erledigte" },
            ]}
          />
        }
      />
      {q.isPending ? (
        <Loading />
      ) : q.isError ? (
        <ErrorBox error={q.error} />
      ) : reminders.length === 0 ? (
        <EmptyHint title="Noch keine Erinnerungen">
          Schreib einem Agenten z. B. „Erinnere mich morgen um 9 an das Angebot für Müller“ – die Erinnerung erscheint dann hier.
        </EmptyHint>
      ) : (
        <Table>
          <Table.ScrollContainer>
            <Table.Content aria-label="Erinnerungen">
              <Table.Header>
                <Table.Column isRowHeader>Erinnerung</Table.Column>
                <Table.Column>Für</Table.Column>
                <Table.Column>Wann</Table.Column>
                <Table.Column>Status</Table.Column>
                <Table.Column>Aktionen</Table.Column>
              </Table.Header>
              <Table.Body>
                {reminders.map((r) => {
                  const s = status(r);
                  const done = !r.nextRunAt && !r.cron;
                  return (
                    <Table.Row key={r.id} id={r.id}>
                      <Table.Cell>
                        <div className="max-w-md whitespace-pre-wrap text-sm">{r.text}</div>
                        <div className="mt-1 text-xs text-muted">
                          {r.agentName} · {CHANNEL_LABELS[r.channel] ?? r.channel}
                          {r.conversationType === "group" ? ` · ${r.conversationTitle ?? "Gruppenchat"}` : " · Direktchat"}
                        </div>
                      </Table.Cell>
                      <Table.Cell className="text-sm">{r.userName}</Table.Cell>
                      <Table.Cell className="text-sm">
                        <div>{r.cron ? describeCron(r.cron) : "einmalig"}</div>
                        <div className="text-xs text-muted">
                          {r.nextRunAt ? `nächstes Mal ${formatInZone(r.nextRunAt, r.timezone)}` : r.lastRunAt ? `zuletzt ${formatRelative(r.lastRunAt)}` : "–"}
                        </div>
                      </Table.Cell>
                      <Table.Cell>
                        <Chip size="sm" variant="soft" color={s.color}>
                          {s.label}
                        </Chip>
                        {r.lastError && <div className="mt-1 max-w-xs text-xs text-danger">{r.lastError}</div>}
                        {r.runCount > 0 && <div className="mt-1 text-xs text-muted">{r.runCount}× ausgelöst</div>}
                      </Table.Cell>
                      <Table.Cell>
                        <div className="flex items-center gap-1">
                          {!done && (
                            <Switch
                              aria-label={r.active ? "Pausieren" : "Fortsetzen"}
                              isSelected={r.active}
                              onChange={async (active) => {
                                await tryToast(() => api.patch(`/reminders/${r.id}`, { active }), active ? "Fortgesetzt" : "Pausiert");
                                await refresh();
                              }}
                            >
                              <Switch.Control>
                                <Switch.Thumb />
                              </Switch.Control>
                            </Switch>
                          )}
                          <Button
                            size="sm"
                            variant="ghost"
                            isIconOnly
                            aria-label="Jetzt auslösen"
                            onPress={async () => {
                              await tryToast(() => api.post(`/reminders/${r.id}/run`), "Wird innerhalb einer Minute ausgelöst");
                              await refresh();
                            }}
                          >
                            <Play className="size-4" />
                          </Button>
                          <ConfirmButton
                            isIconOnly
                            ariaLabel="Löschen"
                            title="Erinnerung löschen?"
                            body={`„${r.text}“ für ${r.userName} wird gelöscht.`}
                            onConfirm={async () => {
                              await api.del(`/reminders/${r.id}`);
                              await refresh();
                            }}
                          >
                            <Trash2 className="size-4" />
                          </ConfirmButton>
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
    </>
  );
}
