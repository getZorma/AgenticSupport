import type { Sql } from "./db.ts";

export type Agent = {
  id: string;
  slug: string;
  name: string;
  description: string;
  visibility: "personal" | "group" | "global";
  ownerUserId: string | null;
  ownerGroupId: string | null;
  model: string | null;
  instructions: string;
  retrievalMode: "always" | "tool" | "off";
  topK: number;
  temperature: number | null;
  enabled: boolean;
  addressForm: "du" | "sie";
  persona: string;
  remindersEnabled: boolean;
  /** Eigene Absenderadresse; gesetzt = der Agent kann E-Mails verschicken. */
  email: string | null;
  /** Anzeigename als Absender der Mails; null = Name des Agenten. */
  emailSenderName: string | null;
  /** Zugewiesener Computer (Computer-Use). */
  computerId: string | null;
  /** Darf im Internet suchen (web_search) – wirksam nur, wenn die Websuche global eingerichtet ist. */
  webSearchEnabled: boolean;
  /** Darf Webseiten abrufen (web_fetch) – wirksam nur, wenn der Abruf global erlaubt ist. */
  webFetchEnabled: boolean;
  /** Darf andere Agenten anfragen (agent_request_send), siehe docs/agent-kommunikation.md. */
  requestsOutbound: boolean;
  /** Für andere Agenten erreichbar: aus, für alle oder nur für die Einträge in `agent_request_access`. */
  requestsInbound: "off" | "all" | "selected";
  /** Zugewiesene Skills (skills.ts), auch deaktivierte. */
  skillIds?: string[];
  /** Darf selbst Skills schreiben (skill-writing.ts). */
  skillsWriteEnabled?: boolean;
};

const columns = "id, slug, name, description, visibility, owner_user_id, owner_group_id, model, instructions, retrieval_mode, top_k, temperature, enabled, address_form, persona, reminders_enabled, email, email_sender_name, computer_id, web_search_enabled, web_fetch_enabled, requests_outbound, requests_inbound, skills_write_enabled, array(select x.skill_id from agent_skills x where x.agent_id = id) as skill_ids";

export async function getAgentBySlug(sql: Sql, slug: string): Promise<Agent | undefined> {
  const [agent] = await sql.unsafe<Agent[]>(`select ${columns} from agents where slug = $1`, [slug]);
  return agent;
}

export async function getAgentById(sql: Sql, id: string): Promise<Agent | undefined> {
  const [agent] = await sql.unsafe<Agent[]>(`select ${columns} from agents where id = $1`, [id]);
  return agent;
}

/** Alle Agenten, die ein Nutzer verwenden darf. */
export async function listUsableAgents(sql: Sql, userId: string): Promise<Agent[]> {
  return sql.unsafe<Agent[]>(
    `select ${columns} from agents a
     where a.enabled and (a.visibility = 'global'
       or (a.visibility = 'personal' and a.owner_user_id = $1)
       or (a.visibility = 'group' and a.owner_group_id in (select group_id from group_members where user_id = $1)))
     order by a.visibility desc, a.name`,
    [userId],
  );
}

const PERSONAL_WORDS = new Set(["personal", "persoenlich", "persönlich", "privat", "mein", "meiner", "ich"]);
const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9äöüß]/g, "");

export type AgentPick =
  | { kind: "found"; agent: Agent }
  | { kind: "ambiguous"; agents: Agent[] }
  | { kind: "no-personal" }
  | { kind: "not-found" };

/**
 * Sucht unter den nutzbaren Agenten nach Slug oder Name ("it-support", "IT Support", "vertrieb" → "Vertriebs-Team").
 * "personal"/"persönlich"/"mein" meint den eigenen persönlichen Agenten.
 */
export function pickAgent(query: string, agents: Agent[], userId: string): AgentPick {
  const q = normalize(query);
  if (!q) return { kind: "not-found" };
  const exact = agents.filter((a) => normalize(a.slug) === q || normalize(a.name) === q);
  if (exact.length === 1) return { kind: "found", agent: exact[0]! };
  if (exact.length > 1) return { kind: "ambiguous", agents: exact };
  if (PERSONAL_WORDS.has(q)) {
    const own = agents.filter((a) => a.visibility === "personal" && a.ownerUserId === userId);
    if (own.length === 1) return { kind: "found", agent: own[0]! };
    return own.length > 1 ? { kind: "ambiguous", agents: own } : { kind: "no-personal" };
  }
  const prefix = agents.filter((a) => normalize(a.slug).startsWith(q) || normalize(a.name).startsWith(q));
  if (prefix.length === 1) return { kind: "found", agent: prefix[0]! };
  return prefix.length > 1 ? { kind: "ambiguous", agents: prefix } : { kind: "not-found" };
}
