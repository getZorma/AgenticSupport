import { Link } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { Card, Chip } from "@heroui/react";
import { CheckCircle2, Circle, ArrowRight } from "lucide-react";
import { api, CHANNEL_LABELS, type Overview } from "../api.ts";
import { ChannelStateChip, ErrorBox, Loading, PageHeader, Section } from "../ui.tsx";
import { RunsTable } from "./Runs.tsx";

const STEPS = [
  { key: "llm", title: "KI verbinden", text: "Den KI-Endpunkt eures Unternehmens eintragen und testen.", to: "/ki" },
  { key: "knowledge", title: "Wissen hinzufügen", text: "Dokumente hochladen oder Wiki.js anbinden.", to: "/wissen" },
  { key: "channels", title: "Kanal verbinden", text: "Teams, Discord oder Telegram einrichten.", to: "/kanaele" },
  { key: "users", title: "Nutzer einladen", text: "Nutzer anlegen und Verknüpfungs-Codes verteilen.", to: "/nutzer" },
] as const;

export function OverviewPage() {
  const q = useQuery({ queryKey: ["overview"], queryFn: () => api.get<Overview>("/overview"), refetchInterval: 15_000 });
  if (q.isPending) return <Loading />;
  if (q.isError) return <ErrorBox error={q.error} />;
  const o = q.data;
  const done = STEPS.filter((s) => o.checklist[s.key]).length;

  return (
    <>
      <PageHeader title="Übersicht" description="So steht es um eure Zorma-Instanz." />

      {done < STEPS.length && (
        <Section title="Einrichtung" description={`${done} von ${STEPS.length} Schritten erledigt`}>
          <ol className="grid gap-3 md:grid-cols-2">
            {STEPS.map((s, i) => {
              const ok = o.checklist[s.key];
              return (
                <li key={s.key}>
                  <Link
                    to={s.to}
                    className={`group flex items-start gap-3 rounded-xl border p-4 transition-colors ${ok ? "border-success/30 bg-success/5" : "border-border hover:border-accent/50 hover:bg-accent/5"}`}
                  >
                    {ok ? <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-success" /> : <Circle className="mt-0.5 size-5 shrink-0 text-muted" />}
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-foreground">
                        {i + 1}. {s.title}
                      </div>
                      <div className="text-sm text-muted">{s.text}</div>
                    </div>
                    {!ok && <ArrowRight className="mt-0.5 size-4 shrink-0 text-muted group-hover:text-accent" />}
                  </Link>
                </li>
              );
            })}
          </ol>
        </Section>
      )}

      <div className="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Nutzer" value={o.counts.users} hint={`${o.counts.linkedUsers} mit Chat verknüpft`} to="/nutzer" />
        <Stat label="Agenten" value={o.counts.agents} to="/agenten" />
        <Stat
          label="Dokumente"
          value={o.counts.documents}
          hint={
            o.counts.documentsFailed > 0
              ? `${o.counts.documentsFailed} fehlgeschlagen`
              : o.counts.documentsPending > 0
                ? `${o.counts.documentsPending} werden indexiert`
                : `in ${o.counts.spaces} Wissensbereichen`
          }
          warn={o.counts.documentsFailed > 0}
          to="/wissen"
        />
        <Stat label="Anfragen (24 Std.)" value={o.counts.runs24h} hint={o.counts.errors24h > 0 ? `${o.counts.errors24h} mit Fehler` : "ohne Fehler"} warn={o.counts.errors24h > 0} to="/protokoll" />
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Section title="KI" actions={<Link className="text-sm text-accent" to="/ki">Ändern</Link>}>
          {o.llm.configured ? (
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
              <dt className="text-muted">Chat-Modell</dt>
              <dd className="truncate font-medium">{o.llm.chatModel}</dd>
              <dt className="text-muted">Embedding-Modell</dt>
              <dd className="truncate font-medium">
                {o.llm.embeddingModel} {o.llm.dimensions ? <span className="text-muted">({o.llm.dimensions} Dim.)</span> : null}
              </dd>
            </dl>
          ) : (
            <p className="text-sm text-muted">
              Noch keine KI verbunden. <Link className="text-accent" to="/ki">Jetzt einrichten</Link>
            </p>
          )}
        </Section>
        <Section title="Kanäle" actions={<Link className="text-sm text-accent" to="/kanaele">Verwalten</Link>}>
          <ul className="flex flex-col gap-3">
            {o.channels.map((c) => (
              <li key={c.channel} className="flex items-center justify-between gap-3 text-sm">
                <div className="min-w-0">
                  <div className="font-medium">{CHANNEL_LABELS[c.channel]}</div>
                  <div className="truncate text-muted">{c.enabled ? c.account ?? c.detail ?? "" : "nicht aktiviert"}</div>
                </div>
                {c.enabled ? <ChannelStateChip state={c.state} /> : <Chip size="sm" variant="soft">Aus</Chip>}
              </li>
            ))}
          </ul>
        </Section>
      </div>

      <Section title="Letzte Anfragen" actions={<Link className="text-sm text-accent" to="/protokoll">Alle anzeigen</Link>}>
        <RunsTable runs={o.recentRuns} compact />
      </Section>
    </>
  );
}

function Stat({ label, value, hint, warn, to }: { label: string; value: number; hint?: string; warn?: boolean; to: string }) {
  return (
    <Link to={to}>
      <Card className="h-full transition-shadow hover:shadow-md">
        <Card.Content>
          <div className="text-sm text-muted">{label}</div>
          <div className="mt-1 text-3xl font-semibold tabular-nums text-foreground">{value.toLocaleString("de-DE")}</div>
          {hint && <div className={`mt-1 text-xs ${warn ? "text-danger" : "text-muted"}`}>{hint}</div>}
        </Card.Content>
      </Card>
    </Link>
  );
}
