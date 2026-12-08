import type { Sql } from "./db.ts";

/** Wissensbereiche, die ein Nutzer lesen darf (direkt, über Gruppen oder für alle freigegeben). */
export async function readableSpaceIds(sql: Sql, userId: string): Promise<string[]> {
  const rows = await sql<{ spaceId: string }[]>`
    select distinct sa.space_id
    from space_access sa
    where sa.principal_type = 'everyone'
       or (sa.principal_type = 'user' and sa.principal_id = ${userId})
       or (sa.principal_type = 'group' and sa.principal_id in (select group_id from group_members where user_id = ${userId}))`;
  return rows.map((r) => r.spaceId);
}

/** Bereiche, die für alle freigegeben sind – Standard für Gruppenchats ohne explizite Freigabe. */
export async function publicSpaceIds(sql: Sql): Promise<string[]> {
  const rows = await sql<{ spaceId: string }[]>`select distinct space_id from space_access where principal_type = 'everyone'`;
  return rows.map((r) => r.spaceId);
}

export async function agentSpaceIds(sql: Sql, agentId: string): Promise<string[]> {
  const rows = await sql<{ spaceId: string }[]>`select space_id from agent_spaces where agent_id = ${agentId}`;
  return rows.map((r) => r.spaceId);
}

export function intersect(...sets: string[][]): string[] {
  if (sets.length === 0) return [];
  const [first, ...rest] = sets;
  return [...new Set(first)].filter((id) => rest.every((s) => s.includes(id)));
}

export type ConversationScope = { type: "direct" } | { type: "group"; allowedSpaceIds: string[] };

/**
 * Kernregel des Systems: Ein Agent sieht nur Wissen, das
 *   (1) dem Agenten zugewiesen ist,
 *   (2) der anfragende Nutzer lesen darf und
 *   (3) in Gruppenchats zusätzlich für die Unterhaltung freigegeben ist (alle Mitlesenden sehen die Antwort).
 */
export async function effectiveSpaceIds(sql: Sql, args: { agentId: string; userId: string; scope: ConversationScope }): Promise<string[]> {
  const [agentSpaces, userSpaces] = await Promise.all([agentSpaceIds(sql, args.agentId), readableSpaceIds(sql, args.userId)]);
  if (args.scope.type === "direct") return intersect(agentSpaces, userSpaces);
  return intersect(agentSpaces, userSpaces, args.scope.allowedSpaceIds);
}

/** Darf der Nutzer den Agenten verwenden? */
export async function canUseAgent(sql: Sql, userId: string, agentId: string): Promise<boolean> {
  const [row] = await sql<{ ok: boolean }[]>`
    select exists (
      select 1 from agents a
      where a.id = ${agentId} and a.enabled
        and (a.visibility = 'global'
          or (a.visibility = 'personal' and a.owner_user_id = ${userId})
          or (a.visibility = 'group' and a.owner_group_id in (select group_id from group_members where user_id = ${userId})))
    ) as ok`;
  return row?.ok ?? false;
}
