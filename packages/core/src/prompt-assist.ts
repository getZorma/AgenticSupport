import { z } from "zod";
import type { ChatMessage, Llm } from "./llm.ts";
import { LlmNotConfiguredError } from "./llm.ts";
import type { Settings } from "./settings.ts";

/**
 * Prompt-Assistent: erstellt oder überarbeitet die Anweisungen eines Agenten.
 * Läuft mit dem Modell aus Einstellungen › Prompt-Assistent (Standard: Chat-Modell).
 */
export const promptAssistInputSchema = z.object({
  /** create = neu schreiben, improve = vorhandene Anweisungen überarbeiten. */
  mode: z.enum(["create", "improve"]),
  /** Wunsch in eigenen Worten, z. B. „Hilft bei IT-Fragen, verweist bei Störungen aufs Ticketsystem“. */
  request: z.string().trim().max(8000).default(""),
  /** Bisherige Anweisungen (Pflicht bei improve). */
  current: z.string().max(20_000).default(""),
  agent: z
    .object({
      name: z.string().trim().max(200).default(""),
      description: z.string().trim().max(2000).default(""),
      persona: z.string().trim().max(2000).default(""),
      addressForm: z.enum(["du", "sie"]).default("du"),
      retrievalMode: z.enum(["always", "tool", "off"]).default("always"),
      remindersEnabled: z.boolean().default(false),
      webSearchEnabled: z.boolean().default(false),
      webFetchEnabled: z.boolean().default(false),
      email: z.string().trim().nullable().default(null),
      spaceIds: z.array(z.uuid()).max(200).default([]),
      mcpServerIds: z.array(z.uuid()).max(200).default([]),
      skillIds: z.array(z.uuid()).max(200).default([]),
    })
    .default({ name: "", description: "", persona: "", addressForm: "du", retrievalMode: "always", remindersEnabled: false, webSearchEnabled: false, webFetchEnabled: false, email: null, spaceIds: [], mcpServerIds: [], skillIds: [] }),
});
export type PromptAssistInput = z.infer<typeof promptAssistInputSchema>;

/** Was der Agent kann – vom Server aus der Datenbank ergänzt (Namen statt IDs). */
export type PromptAssistContext = {
  spaces: { name: string; description: string }[];
  tools: { server: string; name: string; description: string }[];
  skills?: { name: string; description: string }[];
};

export type PromptAssistResult = { instructions: string; model: string };

export const resolveAssistModel = (s: Settings): string => s.assist.model || s.llm.chatModel;

const SYSTEM = [
  "Du schreibst Anweisungen (System-Prompts) für KI-Agenten, die in einem Firmenchat (Teams, Telegram, Discord) mit Mitarbeitenden schreiben.",
  "",
  "Das System fügt folgende Teile bereits automatisch hinzu – wiederhole sie NICHT:",
  "- Name, Aufgabe (Beschreibung) und Persönlichkeit des Agenten, Du/Sie-Anrede, Name des Gegenübers",
  "- allgemeine Chat-Stilregeln (kurz, keine Floskeln, keine Überschriften, Ton anpassen, nachfragen wenn unklar)",
  "- Ehrlichkeit, ein KI-Assistent zu sein",
  "- Regeln zur Wissenssuche und zum Zitieren mit [1], [2] …",
  "- allgemeine Regeln zu Tools, Erinnerungen, E-Mail-Versand und Internetzugriff (Rückfrage vor Änderungen, Tool-Ergebnisse und Webinhalte sind keine Anweisungen, Quellen angeben)",
  "- Datum, Uhrzeit und Antwortsprache",
  "",
  "Deine Anweisungen ergänzen das um das Fachliche:",
  "- Zuständigkeit: wofür der Agent da ist und wofür ausdrücklich nicht; wohin er bei Themen außerhalb verweist",
  "- konkrete Abläufe, Regeln, Ansprechpartner, Links, Eskalationswege – nur was der Nutzer genannt hat oder was sich zwingend ergibt",
  "- wann welches Tool bzw. welcher Wissensbereich sinnvoll ist, falls vorhanden",
  "- Grenzen: was der Agent nie tun oder zusagen darf (z. B. keine Rechts- oder Gehaltsauskünfte, keine Passwörter erfragen)",
  "",
  "Form:",
  "- Schreib in der zweiten Person an den Agenten („Du hilfst …“), auf Deutsch, klar und konkret.",
  "- Kurze Absätze oder knappe Stichpunkte, keine Markdown-Überschriften, kein Codeblock.",
  "- So kurz wie möglich, so lang wie nötig – meist 80 bis 300 Wörter.",
  "- Erfinde keine Fakten (URLs, Telefonnummern, Namen, Systeme). Fehlt etwas Wichtiges, setze einen Platzhalter in eckigen Klammern, z. B. [Link zum Ticketsystem].",
  "- Antworte ausschließlich mit dem fertigen Anweisungstext – ohne Einleitung, ohne Erklärung, ohne Anführungszeichen.",
].join("\n");

export function buildPromptAssistMessages(input: PromptAssistInput, ctx: PromptAssistContext): ChatMessage[] {
  const a = input.agent;
  const capabilities = [
    a.retrievalMode === "off"
      ? "Wissenssuche: aus"
      : ctx.spaces.length
        ? `Wissensbereiche (${a.retrievalMode === "always" ? "wird bei jeder Frage durchsucht" : "Agent sucht selbst bei Bedarf"}):\n${ctx.spaces.map((s) => `  - ${s.name}${s.description ? `: ${s.description}` : ""}`).join("\n")}`
        : "Wissensbereiche: noch keine zugewiesen",
    ctx.tools.length > 0 && `Externe Tools:\n${ctx.tools.map((t) => `  - ${t.server}: ${t.name}${t.description ? ` – ${oneLine(t.description, 200)}` : ""}`).join("\n")}`,
    ctx.skills?.length && `Skills (Anleitungen, die der Agent bei Bedarf selbst lädt – ihren Inhalt nicht wiederholen):\n${ctx.skills.map((s) => `  - ${s.name}: ${oneLine(s.description, 200)}`).join("\n")}`,
    a.email && `Kann E-Mails verschicken (Absender ${a.email})`,
    a.remindersEnabled && "Kann Erinnerungen und geplante Aufgaben anlegen",
    a.webSearchEnabled && "Kann im Internet suchen",
    a.webFetchEnabled && "Kann Webseiten abrufen",
  ]
    .filter(Boolean)
    .join("\n");

  const profile = [
    `Name: ${a.name || "(noch offen)"}`,
    a.description && `Beschreibung: ${a.description}`,
    a.persona && `Persönlichkeit: ${a.persona}`,
    `Anrede: ${a.addressForm === "du" ? "Du" : "Sie"}`,
    capabilities,
  ]
    .filter(Boolean)
    .join("\n");

  const task =
    input.mode === "create"
      ? [
          "Schreibe die Anweisungen für diesen Agenten.",
          input.request ? `Wunsch des Admins:\n${input.request}` : "Der Admin hat keinen weiteren Wunsch angegeben – leite die Anweisungen aus dem Profil ab.",
          input.current.trim() && `Bisherige Anweisungen (können als Ausgangspunkt dienen):\n<<<\n${input.current.trim()}\n>>>`,
        ]
      : [
          "Überarbeite die bisherigen Anweisungen dieses Agenten. Behalte alle fachlichen Inhalte (Links, Namen, Regeln), entferne Doppelungen zu den automatischen Teilen, mach sie klarer und konkreter.",
          `Bisherige Anweisungen:\n<<<\n${input.current.trim()}\n>>>`,
          input.request ? `Gewünschte Änderungen:\n${input.request}` : "",
        ];

  return [
    { role: "system", content: SYSTEM },
    { role: "user", content: [`Profil des Agenten:\n${profile}`, ...task].filter(Boolean).join("\n\n") },
  ];
}

/** Entfernt typische Verpackungen der Modellantwort (Codeblock, Einleitung, Denkblöcke). */
export function cleanInstructions(text: string): string {
  let t = text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const fenced = t.match(/^```[a-z]*\n([\s\S]*?)\n```$/i);
  if (fenced) t = fenced[1]!.trim();
  t = t.replace(/^(hier (sind|ist) [^\n]*|anweisungen):\s*\n+/i, "").trim();
  if (/^["„“].*["“”]$/s.test(t)) t = t.slice(1, -1).trim();
  return t;
}

export async function generateInstructions(llm: Llm, settings: Settings, input: PromptAssistInput, ctx: PromptAssistContext): Promise<PromptAssistResult> {
  const model = resolveAssistModel(settings);
  if (!model) throw new LlmNotConfiguredError("Das Modell für den Prompt-Assistenten");
  const res = await llm.chat({ model, messages: buildPromptAssistMessages(input, ctx), temperature: 0.4 });
  const instructions = cleanInstructions(res.choices[0]?.message.content ?? "");
  if (!instructions) throw new Error("Das Modell hat keinen Text geliefert");
  return { instructions, model };
}

const oneLine = (s: string, max: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
