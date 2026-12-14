import { Link } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { Card } from "@heroui/react";
import { Check, ChevronRight } from "lucide-react";
import { api, CHANNEL_LABELS, type Overview } from "../api.ts";
import { ChannelStateChip, ErrorBox, Loading, PageHeader, Section, StatusDot } from "../ui.tsx";
import { RunsTable } from "./Runs.tsx";

const STEPS = [
  { key: "llm", title: "KI verbinden", text: "Den KI-Endpunkt eures Unternehmens eintragen und testen", to: "/ki" },
  { key: "knowledge", title: "Wissen hinzufügen", text: "Dokumente hochladen oder Wiki.js anbinden", to: "/wissen" },
  { key: "channels", title: "Kanal verbinden", text: "Teams, Discord, Telegram oder die Mobile App einrichten", to: "/kanaele" },
  { key: "users", title: "Nutzer einladen", text: "Nutzer anlegen und Verknüpfungs-Codes verteilen", to: "/nutzer" },
] as const;

const fmt = (n: number) => n.toLocaleString("de-DE");

export function OverviewPage() {
  const q = useQuery({ queryKey: ["overview"], queryFn: () => api.get<Overview>("/overview"), refetchInterval: 15_000 });
  if (q.isPending) return <Loading />;
  if (q.isError) return <ErrorBox error={q.error} />;
  const o = q.data;
  const done = STEPS.filter((s) => o.checklist[s.key]).length;

  return (
    <>
      <PageHeader title="Übersicht" description="Zustand eurer Instanz: Einrichtung, Auslastung und letzte Anfragen" />

      {done < STEPS.length && (
        <Section title="Einrichtung" description={`${done} von ${STEPS.length} Schritten erledigt`}>
          <ol className="-mx-5 -mb-5 divide-y divide-border border-t border-border">
            {STEPS.map((s, i) => {
              const ok = o.checklist[s.key];
              return (
                <li key={s.key}>
                  <Link
                    to={s.to}
                    className="group flex min-h-14 items-center gap-4 px-5 py-3 transition-colors duration-150 hover:bg-surface-secondary/60"
                  >
                    <span
                      className={`flex size-6 shrink-0 items-center justify-center rounded-full text-xs tnum ${
                        ok ? "bg-success/15 text-success" : "border border-border text-muted"
                      }`}
                    >
                      {ok ? <Check className="size-3.5" strokeWidth={2} aria-label="Erledigt" /> : i + 1}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className={`text-sm font-medium ${ok ? "text-muted" : "text-foreground"}`}>{s.title}</div>
                      <div className="text-sm text-muted">{s.text}</div>
                    </div>
                    {!ok && <ChevronRight className="size-4 shrink-0 text-muted transition-colors group-hover:text-foreground" strokeWidth={1.5} />}
                  </Link>
                </li>
              );
            })}
          </ol>
        </Section>
      )}

      <Card className="mb-6 overflow-hidden !p-0">
        <div className="grid grid-cols-2 gap-px bg-border lg:grid-cols-4">
          <Stat label="Nutzer" value={o.counts.users} hint={`${fmt(o.counts.linkedUsers)} mit Chat verknüpft`} to="/nutzer" />
          <Stat label="Agenten" value={o.counts.agents} hint="eingerichtet" to="/agenten" />
          <Stat
            label="Dokumente"
            value={o.counts.documents}
            hint={
              o.counts.documentsFailed > 0
                ? `${fmt(o.counts.documentsFailed)} fehlgeschlagen`
                : o.counts.documentsPending > 0
                  ? `${fmt(o.counts.documentsPending)} werden indexiert`
                  : `in ${fmt(o.counts.spaces)} Wissensbereichen`
            }
            warn={o.counts.documentsFailed > 0}
            to="/wissen"
          />
          <Stat
            label="Anfragen, 24 Std."
            value={o.counts.runs24h}
            hint={o.counts.errors24h > 0 ? `${fmt(o.counts.errors24h)} mit Fehler` : "ohne Fehler"}
            warn={o.counts.errors24h > 0}
            to="/protokoll"
          />
        </div>
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Section title="KI" actions={<Link className="text-sm text-accent hover:underline" to="/ki">Ändern</Link>}>
          {o.llm.configured ? (
            <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-3 text-sm">
              <dt className="text-muted">Chat-Modell</dt>
              <dd className="truncate font-mono text-[13px] text-foreground">{o.llm.chatModel}</dd>
              <dt className="text-muted">Embedding-Modell</dt>
              <dd className="truncate font-mono text-[13px] text-foreground">
                {o.llm.embeddingModel} {o.llm.dimensions ? <span className="text-muted">{o.llm.dimensions} Dim.</span> : null}
              </dd>
            </dl>
          ) : (
            <p className="text-sm text-muted">
              Noch keine KI verbunden. <Link className="text-accent hover:underline" to="/ki">Jetzt einrichten</Link>
            </p>
          )}
        </Section>
        <Section title="Kanäle" actions={<Link className="text-sm text-accent hover:underline" to="/kanaele">Verwalten</Link>}>
          <ul className="flex flex-col gap-3">
            {o.channels.map((c) => (
              <li key={c.channel} className="flex items-center justify-between gap-4 text-sm">
                <div className="min-w-0">
                  <div className="text-foreground">{CHANNEL_LABELS[c.channel]}</div>
                  <div className="truncate text-muted">{c.enabled ? c.account ?? c.detail ?? "" : "nicht aktiviert"}</div>
                </div>
                {c.enabled ? <ChannelStateChip state={c.state} /> : <StatusDot tone="neutral">Aus</StatusDot>}
              </li>
            ))}
          </ul>
        </Section>
      </div>

      <Section title="Letzte Anfragen" actions={<Link className="text-sm text-accent hover:underline" to="/protokoll">Alle anzeigen</Link>}>
        <RunsTable runs={o.recentRuns} compact />
      </Section>
    </>
  );
}

function Stat({ label, value, hint, warn, to }: { label: string; value: number; hint?: string; warn?: boolean; to: string }) {
  return (
    <Link to={to} className="block bg-surface p-5 transition-colors duration-150 hover:bg-surface-secondary">
      <div className="text-sm text-muted">{label}</div>
      <div className="mt-2 text-[28px] leading-none font-medium text-foreground tnum">{fmt(value)}</div>
      {hint && <div className={`mt-2 text-xs tnum ${warn ? "text-danger" : "text-muted"}`}>{hint}</div>}
    </Link>
  );
}
