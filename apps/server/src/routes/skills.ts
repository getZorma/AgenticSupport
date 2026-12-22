import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { skillSchema } from "@zorma/core";
import { body, patchSchema, type AppDeps } from "../app.ts";
import type { AuthVars } from "../auth.ts";

/** Skills: Anleitungen, die Agenten bei Bedarf laden (packages/core/src/skills.ts). Zugewiesen werden sie beim Agenten (`skillIds`). */
export function registerSkillRoutes(api: Hono<AuthVars>, deps: AppDeps): void {
  const { sql } = deps;

  const selectSkills = (where = sql``) => sql`
    select s.id, s.slug, s.name, s.description, s.instructions, s.enabled, s.draft, s.created_at, s.updated_at,
           (select a.name from agents a where a.id = s.created_by_agent_id) as created_by_agent_name,
           (select u.display_name from users u where u.id = s.created_by_user_id) as created_by_user_name,
           coalesce((select array_agg(x.agent_id) from agent_skills x where x.skill_id = s.id), '{}') as agent_ids
    from skills s ${where} order by s.draft desc, s.name`;
  const one = async (id: string) => {
    const [row] = await selectSkills(sql`where s.id = ${id}`);
    if (!row) throw new HTTPException(404, { message: "Skill nicht gefunden" });
    return row;
  };

  api.get("/skills", async (c) => c.json(await selectSkills()));

  api.post("/skills", async (c) => {
    const b = await body(c, skillSchema);
    const [row] = await sql<{ id: string }[]>`
      insert into skills (slug, name, description, instructions, enabled)
      values (${b.slug}, ${b.name}, ${b.description}, ${b.instructions}, ${b.enabled}) returning id`;
    return c.json(await one(row!.id), 201);
  });

  api.patch("/skills/:id", async (c) => {
    const id = c.req.param("id");
    const b = await body(c, patchSchema(skillSchema).omit({ slug: true }));
    const fields: Record<string, unknown> = Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined));
    // Mit dem Aktivieren hat ein Admin den Vorschlag eines Agenten angenommen
    if (b.enabled) fields.draft = false;
    if (Object.keys(fields).length) await sql`update skills set ${sql(fields)}, updated_at = now() where id = ${id}`;
    return c.json(await one(id));
  });

  api.delete("/skills/:id", async (c) => {
    await sql`delete from skills where id = ${c.req.param("id")}`;
    return c.body(null, 204);
  });
}
