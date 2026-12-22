import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Card, Chip, toast } from "@heroui/react";
import { FileUp, GraduationCap, Pencil, Plus, Trash2 } from "lucide-react";
import { api, type Agent, type Skill, type SkillInput } from "../api.ts";
import { mentionsBundledFiles, parseSkillMd } from "../skill-md.ts";
import { ConfirmButton, Dialog, EmptyHint, ErrorBox, Field, Hint, Loading, PageHeader, SLUG_RE, SwitchField, TextAreaField, slugify, tryToast } from "../ui.tsx";

const MAX_DESCRIPTION = 1024;
const MAX_INSTRUCTIONS = 50_000;

const emptySkill: SkillInput = { slug: "", name: "", description: "", instructions: "", enabled: true };

export function SkillsPage() {
  const skills = useQuery({ queryKey: ["skills"], queryFn: () => api.get<Skill[]>("/skills") });
  const agents = useQuery({ queryKey: ["agents"], queryFn: () => api.get<Agent[]>("/agents") });
  const [editing, setEditing] = useState<{ skill?: Skill; draft?: SkillInput }>();
  const drafts = (skills.data ?? []).filter((s) => s.draft).length;
  const fileInput = useRef<HTMLInputElement>(null);

  const importFile = async (file: File) => {
    if (file.size > 1024 * 1024) return void toast.danger("Die Datei ist zu groß für eine SKILL.md");
    const md = parseSkillMd(await file.text());
    const slug = slugify(md.name).slice(0, 64);
    // Im Format ist `name` ein Kurzname („urlaub-beantragen“) – als Anzeigename lesbar machen
    const name = SLUG_RE.test(md.name) ? md.name.replaceAll("-", " ").replace(/^./, (c) => c.toUpperCase()) : md.name;
    setEditing({ draft: { ...emptySkill, slug, name, description: md.description, instructions: md.instructions } });
  };

  const actions = (
    <>
      <Button variant="secondary" onPress={() => fileInput.current?.click()}>
        <FileUp className="size-4" /> SKILL.md importieren
      </Button>
      <Button variant="primary" onPress={() => setEditing({})}>
        <Plus className="size-4" /> Neuer Skill
      </Button>
    </>
  );

  return (
    <>
      <PageHeader
        title="Skills"
        description="Skills sind Anleitungen für wiederkehrende Aufgaben, z. B. „Urlaubsantrag prüfen“ oder „Angebot schreiben“. Der Agent kennt zunächst nur die Beschreibung und lädt die Anleitung, wenn sie zur Anfrage passt. Welcher Agent welche Skills hat, legst du beim Agenten fest."
        actions={<div className="flex flex-wrap gap-2">{actions}</div>}
      />
      <input
        ref={fileInput}
        type="file"
        accept=".md,text/markdown"
        className="hidden"
        aria-label="SKILL.md auswählen"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void importFile(file);
        }}
      />
      {drafts > 0 && (
        <div className="mb-4">
          <Hint tone="warning">
            {drafts === 1 ? "Ein Skill-Entwurf wartet" : `${drafts} Skill-Entwürfe warten`} auf deine Prüfung. Agenten haben sie aus Gesprächen geschrieben; sie wirken erst, wenn du sie aktivierst.
          </Hint>
        </div>
      )}
      {skills.isPending ? (
        <Loading />
      ) : skills.isError ? (
        <ErrorBox error={skills.error} />
      ) : skills.data.length === 0 ? (
        <EmptyHint title="Noch keine Skills" action={<Button variant="primary" onPress={() => setEditing({})}>Ersten Skill anlegen</Button>}>
          Beschreibe einen Ablauf einmal und gib ihn allen Agenten, die ihn brauchen.
        </EmptyHint>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {skills.data.map((s) => (
            <SkillCard key={s.id} skill={s} agents={agents.data ?? []} onEdit={() => setEditing({ skill: s })} />
          ))}
        </div>
      )}
      <div className="mt-6">
        <Hint>Wer einen Agenten nutzen darf, kann sich auch den Inhalt seiner Skills nennen lassen. Schreib deshalb keine Passwörter oder vertraulichen Daten hinein. Agenten mit Skills brauchen ein Modell mit Tool-Calling.</Hint>
      </div>
      {editing && <SkillDialog skill={editing.skill} draft={editing.draft} existingSlugs={(skills.data ?? []).map((s) => s.slug)} onClose={() => setEditing(undefined)} />}
    </>
  );
}

function SkillCard({ skill: s, agents, onEdit }: { skill: Skill; agents: Agent[]; onEdit: () => void }) {
  const qc = useQueryClient();
  const usedBy = agents.filter((a) => s.agentIds.includes(a.id)).map((a) => a.name).join(", ");
  return (
    <Card className={s.enabled || s.draft ? "" : "opacity-60"}>
      <Card.Header className="flex flex-row items-start gap-3">
        <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-accent/10 text-accent">
          <GraduationCap className="size-5" />
        </div>
        <div className="min-w-0 flex-1">
          <Card.Title className="truncate">{s.name}</Card.Title>
          <Card.Description className="truncate">{s.slug}</Card.Description>
        </div>
      </Card.Header>
      <Card.Content className="flex flex-1 flex-col gap-3">
        <p className="line-clamp-3 text-sm text-muted">{s.description}</p>
        <div className="flex flex-wrap gap-1">
          {!s.enabled && (
            <Chip size="sm" variant="soft" color="warning">
              {s.draft ? "Entwurf" : "Deaktiviert"}
            </Chip>
          )}
          {s.createdByAgentName && (
            <Chip size="sm" variant="soft">
              geschrieben von {s.createdByAgentName}
            </Chip>
          )}
          <Chip size="sm" variant="soft" color={usedBy ? "accent" : "default"}>
            {usedBy ? `genutzt von ${usedBy}` : "noch keinem Agenten zugewiesen"}
          </Chip>
        </div>
      </Card.Content>
      <Card.Footer className="flex justify-end gap-1">
        <Button size="sm" variant="secondary" onPress={onEdit}>
          <Pencil className="size-4" /> {s.draft ? "Prüfen" : "Bearbeiten"}
        </Button>
        <ConfirmButton
          isIconOnly
          ariaLabel={`${s.name} löschen`}
          title={`„${s.name}“ löschen?`}
          body={usedBy ? `Diese Agenten verlieren den Skill: ${usedBy}.` : "Die Anleitung wird gelöscht."}
          onConfirm={async () => {
            await api.del(`/skills/${s.id}`);
            await qc.invalidateQueries({ queryKey: ["skills"] });
            void qc.invalidateQueries({ queryKey: ["agents"] });
          }}
        >
          <Trash2 className="size-4" />
        </ConfirmButton>
      </Card.Footer>
    </Card>
  );
}

function SkillDialog({ skill, draft, existingSlugs, onClose }: { skill?: Skill; draft?: SkillInput; existingSlugs: string[]; onClose: () => void }) {
  const qc = useQueryClient();
  const [form, setForm] = useState<SkillInput>(() =>
    skill ? { slug: skill.slug, name: skill.name, description: skill.description, instructions: skill.instructions, enabled: skill.enabled } : (draft ?? emptySkill),
  );
  const [slugTouched, setSlugTouched] = useState(!!skill || !!draft?.slug);
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<SkillInput>) => setForm((f) => ({ ...f, ...patch }));

  const slugError = skill
    ? undefined
    : !form.slug
      ? "Bitte einen Kurznamen angeben"
      : !SLUG_RE.test(form.slug) || form.slug.length > 64
        ? "Nur Kleinbuchstaben, Ziffern und Bindestriche, höchstens 64 Zeichen"
        : existingSlugs.includes(form.slug)
          ? "Diesen Kurznamen gibt es schon"
          : undefined;
  const descriptionTooLong = form.description.trim().length > MAX_DESCRIPTION;
  const instructionsTooLong = form.instructions.trim().length > MAX_INSTRUCTIONS;
  const invalid = !!slugError || !form.name.trim() || !form.description.trim() || !form.instructions.trim() || descriptionTooLong || instructionsTooLong;

  const save = async () => {
    setBusy(true);
    const { slug, ...patch } = form;
    const ok = await tryToast(() => (skill ? api.patch(`/skills/${skill.id}`, patch) : api.post("/skills", { slug, ...patch })), skill ? "Skill gespeichert" : "Skill angelegt");
    setBusy(false);
    if (ok) {
      await qc.invalidateQueries({ queryKey: ["skills"] });
      onClose();
    }
  };

  return (
    <Dialog
      isOpen
      size="lg"
      onOpenChange={(o) => !o && onClose()}
      title={skill ? `${skill.name} bearbeiten` : draft ? "Skill importieren" : "Neuer Skill"}
      footer={
        <>
          <Button variant="tertiary" onPress={onClose}>
            Abbrechen
          </Button>
          <Button variant="primary" onPress={save} isPending={busy} isDisabled={invalid}>
            {skill ? "Speichern" : "Anlegen"}
          </Button>
        </>
      }
    >
      {skill?.draft && (
        <Hint tone="warning">
          Entwurf von {skill.createdByAgentName ?? "einem Agenten"}
          {skill.createdByUserName && ` aus einem Gespräch mit ${skill.createdByUserName}`}. Lies ihn ganz und schalte ihn unten auf „Aktiv“, um ihn anzunehmen – er gilt dann als Anweisung für alle Nutzer des Agenten.
        </Hint>
      )}
      <div className="grid gap-4 md:grid-cols-2">
        <Field
          label="Name"
          value={form.name}
          onChange={(name) => set({ name, ...(slugTouched ? {} : { slug: slugify(name).slice(0, 64) }) })}
          placeholder="z. B. Urlaubsantrag prüfen"
          isRequired
        />
        <Field
          label="Kurzname"
          value={form.slug}
          onChange={(slug) => {
            setSlugTouched(true);
            set({ slug: slug.toLowerCase() });
          }}
          isDisabled={!!skill}
          error={form.slug || slugTouched ? slugError : undefined}
          description={skill ? "Kann nachträglich nicht geändert werden." : "Unter diesem Namen lädt der Agent den Skill."}
        />
      </div>
      <TextAreaField
        label="Wann passt der Skill?"
        value={form.description}
        onChange={(description) => set({ description })}
        rows={3}
        placeholder="z. B. Prüft Urlaubsanträge auf Resturlaub und Vertretung. Nutzen, wenn jemand Urlaub beantragen oder einen Antrag prüfen lassen möchte."
        description="Nur anhand dieser Beschreibung entscheidet der Agent, ob er den Skill lädt. Nenne Aufgabe und typische Anlässe."
      />
      {descriptionTooLong && <Hint tone="warning">Die Beschreibung ist zu lang ({form.description.trim().length} von höchstens {MAX_DESCRIPTION} Zeichen).</Hint>}
      <TextAreaField
        label="Anleitung"
        value={form.instructions}
        onChange={(instructions) => set({ instructions })}
        rows={14}
        placeholder={"1. Frag nach Zeitraum und Vertretung, falls sie fehlen.\n2. …"}
        description="Schritt für Schritt, gern als Markdown. Tools und Wissensbereiche, die darin vorkommen, muss der Agent selbst zugewiesen haben."
      />
      {instructionsTooLong && <Hint tone="warning">Die Anleitung ist zu lang ({form.instructions.trim().length} von höchstens {MAX_INSTRUCTIONS} Zeichen).</Hint>}
      {mentionsBundledFiles(form.instructions) && (
        <Hint tone="warning">Die Anleitung verweist auf Dateien wie scripts/ oder references/. Agenten können sie nicht öffnen oder ausführen – übernimm Wichtiges direkt in den Text.</Hint>
      )}
      <SwitchField label="Aktiv" description="Deaktivierte Skills bietet kein Agent an, die Zuordnungen bleiben erhalten." isSelected={form.enabled} onChange={(enabled) => set({ enabled })} />
    </Dialog>
  );
}
