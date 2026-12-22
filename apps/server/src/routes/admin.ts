import { mkdir, rm, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import {
  deleteMessageReport,
  listMessageReports,
  createLinkCode,
  deleteAppData,
  describeLlmError,
  effectiveSpaceIds,
  cancelAgentRequest,
  generateInstructions,
  getAgentBySlug,
  nextCronRun,
  hashPassword,
  keepSecret,
  listAppSessions,
  maskSecret,
  optionalEmailInputSchema,
  optionalSenderNameSchema,
  resolveAgentEmail,
  revokeAppSessions,
  EmailInputError,
  promptAssistInputSchema,
  QUEUES,
  runAgent,
  searchKnowledge,
  SUPPORTED_EXTENSIONS,
  wikiJsConfigSchema,
} from "@zorma/core";
import { body, patchSchema, removeSpaceFiles, type AppDeps } from "../app.ts";
import type { AuthVars } from "../auth.ts";

const slug = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "nur Kleinbuchstaben, Ziffern und Bindestriche");
const channelEnum = z.enum(["teams", "discord", "telegram", "web", "app"]);

export function registerAdminRoutes(api: Hono<AuthVars>, deps: AppDeps): void {
  const { sql, env, settings: store } = deps;
  const secrets = store.secrets;

  // ---- Nutzer -------------------------------------------------------------------------
  const userSelect = (where = sql``) => sql`
    select u.id, u.display_name, u.email, u.role, (u.password_hash is not null) as has_password, (u.entra_oid is not null) as m365_linked, u.default_agent_id, u.created_at, u.last_login_at,
           coalesce((select json_agg(json_build_object('channel', ci.channel, 'externalId', ci.external_id, 'displayName', ci.display_name, 'linkedAt', ci.linked_at,
                       -- Neue Verknüpfung, deren Hinweis an die bisherigen Chats niemanden erreicht hat
                       'noticeUndelivered', exists(select 1 from identity_link_events e where e.user_id = u.id and e.channel = ci.channel
                                                     and e.external_id = ci.external_id and e.notified_chats = 0 and e.created_at >= ci.linked_at)))
                     from channel_identities ci where ci.user_id = u.id), '[]') as identities,
           coalesce((select json_agg(json_build_object('id', g.id, 'name', g.name) order by g.name)
                     from group_members m join groups g on g.id = m.group_id where m.user_id = u.id), '[]') as groups
    from users u ${where} order by u.display_name`;

  api.get("/users", async (c) => c.json(await userSelect()));

  const userSchema = z.object({
    displayName: z.string().trim().min(1, "Name fehlt"),
    email: z.email("Ungültige E-Mail-Adresse").transform((e) => e.toLowerCase()).nullable().optional(),
    role: z.enum(["admin", "user"]).default("user"),
  });
  api.post("/users", async (c) => {
    const b = await body(c, userSchema);
    const [user] = await sql<{ id: string }[]>`
      insert into users (display_name, email, role) values (${b.displayName}, ${b.email ?? null}, ${b.role}) returning id`;
    const [row] = await userSelect(sql`where u.id = ${user!.id}`);
    return c.json(row, 201);
  });
  api.patch("/users/:id", async (c) => {
    const id = c.req.param("id");
    const b = await body(c, patchSchema(userSchema).extend({ password: z.string().min(10, "Das Passwort braucht mindestens 10 Zeichen").optional() }));
    const me = c.get("me");
    if (me?.id === id && b.role === "user") throw new HTTPException(400, { message: "Du kannst dir die Admin-Rolle nicht selbst entziehen" });
    const fields: Record<string, unknown> = {};
    if (b.displayName !== undefined) fields.display_name = b.displayName;
    if (b.email !== undefined) fields.email = b.email;
    if (b.role !== undefined) fields.role = b.role;
    if (b.password) fields.password_hash = await hashPassword(b.password);
    if (b.email !== undefined) {
      // Neue Adresse → Microsoft-Verknüpfung lösen; sie wird bei der nächsten Anmeldung über die neue Adresse neu gesetzt
      const changed = await sql`update users set entra_oid = null where id = ${id} and entra_oid is not null and email is distinct from ${b.email} returning id`;
      if (changed.length) await sql`delete from sessions where user_id = ${id} and method = 'm365'`;
    }
    if (Object.keys(fields).length) await sql`update users set ${sql(fields)} where id = ${id}`;
    // Neues Passwort → alle Geräte der App müssen sich neu anmelden
    if (b.password) await revokeAppSessions(sql, id);
    if (b.role === "user") await sql`delete from sessions where user_id = ${id}`;
    const [row] = await userSelect(sql`where u.id = ${id}`);
    if (!row) throw new HTTPException(404, { message: "Nutzer nicht gefunden" });
    return c.json(row);
  });
  api.delete("/users/:id", async (c) => {
    if (c.get("me")?.id === c.req.param("id")) throw new HTTPException(400, { message: "Du kannst dein eigenes Konto nicht löschen" });
    // Die App-Sitzungen verschwinden mit dem Konto; Unterhaltung und Aufnahmen der App werden mit entfernt
    await deleteAppData(sql, env.UPLOAD_DIR, c.req.param("id"));
    await sql`delete from users where id = ${c.req.param("id")}`;
    return c.body(null, 204);
  });
  // Geräte, auf denen die Person in der App angemeldet ist
  api.get("/users/:id/app-sessions", async (c) => c.json(await listAppSessions(sql, c.req.param("id"))));
  api.delete("/users/:id/app-sessions/:sessionId", async (c) => {
    await revokeAppSessions(sql, c.req.param("id"), c.req.param("sessionId"));
    return c.body(null, 204);
  });
  // Gemeldete Antworten aus der App (Seite „Sprache & App“); Löschen = erledigt
  api.get("/message-reports", async (c) => c.json(await listMessageReports(sql)));
  api.delete("/message-reports/:id", async (c) => {
    const id = z.uuid().safeParse(c.req.param("id"));
    if (!id.success || !(await deleteMessageReport(sql, id.data))) throw new HTTPException(404, { message: "Diese Meldung gibt es nicht (mehr)" });
    return c.body(null, 204);
  });
  api.post("/users/:id/link-codes", async (c) => c.json(await createLinkCode(sql, c.req.param("id")), 201));
  api.delete("/users/:id/identities/:channel", async (c) => {
    await sql`delete from channel_identities where user_id = ${c.req.param("id")} and channel = ${c.req.param("channel")}`;
    return c.body(null, 204);
  });

  // ---- Gruppen ------------------------------------------------------------------------
  api.get("/groups", async (c) =>
    c.json(await sql`select g.id, g.slug, g.name, (select count(*)::int from group_members m where m.group_id = g.id) as members from groups g order by name`),
  );
  api.post("/groups", async (c) => {
    const b = await body(c, z.object({ slug, name: z.string().trim().min(1) }));
    const [group] = await sql`insert into groups (slug, name) values (${b.slug}, ${b.name}) returning id, slug, name`;
    return c.json({ ...group, members: 0 }, 201);
  });
  api.patch("/groups/:id", async (c) => {
    const b = await body(c, z.object({ name: z.string().trim().min(1) }));
    const [group] = await sql`update groups set name = ${b.name} where id = ${c.req.param("id")} returning id, slug, name`;
    if (!group) throw new HTTPException(404, { message: "Gruppe nicht gefunden" });
    return c.json(group);
  });
  api.delete("/groups/:id", async (c) => {
    const [used] = await sql`select 1 from agents where owner_group_id = ${c.req.param("id")} limit 1`;
    if (used) throw new HTTPException(400, { message: "Die Gruppe besitzt noch Agenten – diese zuerst löschen oder umstellen" });
    await sql`delete from space_access where principal_type = 'group' and principal_id = ${c.req.param("id")}`;
    await sql`delete from groups where id = ${c.req.param("id")}`;
    return c.body(null, 204);
  });
  api.get("/groups/:id/members", async (c) =>
    c.json(await sql`
      select u.id, u.display_name, u.email from group_members m join users u on u.id = m.user_id
      where m.group_id = ${c.req.param("id")} order by u.display_name`),
  );
  api.post("/groups/:id/members", async (c) => {
    const b = await body(c, z.object({ userId: z.uuid() }));
    await sql`insert into group_members (group_id, user_id) values (${c.req.param("id")}, ${b.userId}) on conflict do nothing`;
    return c.body(null, 204);
  });
  api.delete("/groups/:id/members/:userId", async (c) => {
    await sql`delete from group_members where group_id = ${c.req.param("id")} and user_id = ${c.req.param("userId")}`;
    return c.body(null, 204);
  });

  // ---- Wissensbereiche & Rechte ----------------------------------------------------------
  api.get("/spaces", async (c) =>
    c.json(await sql`
      select s.id, s.slug, s.name, s.description, s.created_at,
             (select count(*)::int from documents d where d.space_id = s.id) as documents,
             (select coalesce(json_agg(json_build_object('principalType', a.principal_type, 'principalId', a.principal_id, 'permission', a.permission)), '[]')
                from space_access a where a.space_id = s.id) as access
      from knowledge_spaces s order by s.name`),
  );
  api.post("/spaces", async (c) => {
    const b = await body(c, z.object({ slug, name: z.string().trim().min(1), description: z.string().default("") }));
    const space = await sql.begin(async (tx) => {
      const [s] = await tx<{ id: string }[]>`insert into knowledge_spaces (slug, name, description) values (${b.slug}, ${b.name}, ${b.description}) returning *`;
      await tx`insert into sources (space_id, type, name) values (${s!.id}, 'upload', 'Uploads')`;
      return s;
    });
    return c.json({ ...space, documents: 0, access: [] }, 201);
  });
  api.patch("/spaces/:id", async (c) => {
    const b = await body(c, z.object({ name: z.string().trim().min(1).optional(), description: z.string().optional() }));
    const fields = Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined));
    if (Object.keys(fields).length) await sql`update knowledge_spaces set ${sql(fields)} where id = ${c.req.param("id")}`;
    const [space] = await sql`select * from knowledge_spaces where id = ${c.req.param("id")}`;
    if (!space) throw new HTTPException(404, { message: "Wissensbereich nicht gefunden" });
    return c.json(space);
  });
  api.delete("/spaces/:id", async (c) => {
    const id = c.req.param("id");
    await sql`delete from knowledge_spaces where id = ${id}`;
    await sql`update channel_bindings set allowed_space_ids = array_remove(allowed_space_ids, ${id}::uuid)`;
    await removeSpaceFiles(env, id);
    return c.body(null, 204);
  });
  const accessSchema = z.discriminatedUnion("principalType", [
    z.object({ principalType: z.literal("everyone"), permission: z.enum(["read", "write"]).default("read") }),
    z.object({ principalType: z.enum(["user", "group"]), principalId: z.uuid(), permission: z.enum(["read", "write"]).default("read") }),
  ]);
  api.post("/spaces/:id/access", async (c) => {
    const b = await body(c, accessSchema);
    const principalId = "principalId" in b ? b.principalId : null;
    await sql`
      insert into space_access (space_id, principal_type, principal_id, permission)
      values (${c.req.param("id")}, ${b.principalType}, ${principalId}, ${b.permission})
      on conflict (space_id, principal_type, coalesce(principal_id, '00000000-0000-0000-0000-000000000000'))
      do update set permission = excluded.permission`;
    return c.body(null, 204);
  });
  api.delete("/spaces/:id/access", async (c) => {
    const b = await body(c, z.object({ principalType: z.enum(["everyone", "user", "group"]), principalId: z.uuid().nullable().optional() }));
    await sql`
      delete from space_access where space_id = ${c.req.param("id")} and principal_type = ${b.principalType}
        and principal_id is not distinct from ${b.principalId ?? null}`;
    return c.body(null, 204);
  });

  // ---- Dokumente -------------------------------------------------------------------------
  api.get("/spaces/:id/documents", async (c) =>
    c.json(await sql`
      select d.id, d.title, d.uri, d.mime_type, d.status, d.error, d.indexed_at, d.updated_at, s.type as source_type, s.name as source_name,
             (select count(*)::int from chunks ch where ch.document_id = d.id) as chunks
      from documents d join sources s on s.id = d.source_id
      where d.space_id = ${c.req.param("id")} order by d.title`),
  );
  api.post("/spaces/:id/documents", async (c) => {
    const spaceId = c.req.param("id");
    const maxMb = store.get().knowledge.maxUploadMb;
    const form = await c.req.parseBody();
    const file = form.file;
    if (!(file instanceof File)) throw new HTTPException(400, { message: "Feld 'file' (multipart/form-data) fehlt" });
    if (file.size > maxMb * 1024 * 1024) throw new HTTPException(413, { message: `Die Datei ist größer als ${maxMb} MB` });
    const ext = extname(file.name).toLowerCase();
    if (!SUPPORTED_EXTENSIONS.includes(ext)) throw new HTTPException(415, { message: `Dateityp nicht unterstützt. Erlaubt: ${SUPPORTED_EXTENSIONS.join(", ")}` });

    const [source] = await sql<{ id: string }[]>`select id from sources where space_id = ${spaceId} and type = 'upload'`;
    if (!source) throw new HTTPException(404, { message: "Wissensbereich nicht gefunden" });
    const title = typeof form.title === "string" && form.title ? form.title : file.name.replace(/\.[^.]+$/, "");
    const safeName = file.name.replace(/[^\w.\-]+/g, "_");

    const [doc] = await sql<{ id: string; filePath: string | null }[]>`
      insert into documents (source_id, space_id, external_id, title, mime_type, status)
      values (${source.id}, ${spaceId}, ${safeName}, ${title}, ${file.type || null}, 'pending')
      on conflict (source_id, external_id) do update set title = excluded.title, mime_type = excluded.mime_type, status = 'pending', updated_at = now()
      returning id, file_path`;
    const dir = join(env.UPLOAD_DIR, spaceId);
    const path = join(dir, `${doc!.id}-${safeName}`);
    await mkdir(dir, { recursive: true });
    await writeFile(path, Buffer.from(await file.arrayBuffer()));
    if (doc!.filePath && doc!.filePath !== path) await rm(doc!.filePath, { force: true });
    await sql`update documents set file_path = ${path} where id = ${doc!.id}`;
    await deps.enqueue(QUEUES.ingestDocument, { documentId: doc!.id });
    return c.json({ id: doc!.id, title, status: "pending" }, 202);
  });
  api.post("/documents/:id/reindex", async (c) => {
    await sql`update documents set content_hash = null, status = 'pending' where id = ${c.req.param("id")}`;
    await deps.enqueue(QUEUES.ingestDocument, { documentId: c.req.param("id") });
    return c.body(null, 202);
  });
  api.delete("/documents/:id", async (c) => {
    const [doc] = await sql<{ filePath: string | null }[]>`delete from documents where id = ${c.req.param("id")} returning file_path`;
    if (doc?.filePath) await rm(doc.filePath, { force: true });
    return c.body(null, 204);
  });

  // ---- Quellen (Wiki.js) ------------------------------------------------------------------
  const sourceView = (r: { config: Record<string, unknown>; [k: string]: unknown }) => ({
    ...r,
    config: { ...r.config, ...(r.config.apiKey !== undefined ? { apiKey: maskSecret(String(r.config.apiKey)) } : {}) },
  });
  const selectSources = (where = sql``) => sql<{ config: Record<string, unknown> }[]>`
    select s.id, s.space_id, s.type, s.name, s.config, s.last_synced_at as last_sync_at, s.last_error, s.created_at,
           (select count(*)::int from documents d where d.source_id = s.id) as documents
    from sources s ${where} order by s.created_at`;
  api.get("/sources", async (c) => c.json((await selectSources()).map(sourceView)));
  api.post("/sources", async (c) => {
    const b = await body(c, z.object({ spaceId: z.uuid(), type: z.literal("wikijs"), name: z.string().trim().min(1), config: wikiJsConfigSchema }));
    const config = { ...b.config, apiKey: secrets.encrypt(b.config.apiKey) };
    const [source] = await sql<{ id: string }[]>`
      insert into sources (space_id, type, name, config) values (${b.spaceId}, ${b.type}, ${b.name}, ${sql.json(config)}) returning id`;
    await deps.enqueue(QUEUES.syncSource, { sourceId: source!.id });
    const [row] = await selectSources(sql`where s.id = ${source!.id}`);
    return c.json(sourceView(row!), 201);
  });
  api.patch("/sources/:id", async (c) => {
    const id = c.req.param("id");
    const b = await body(c, z.object({ name: z.string().trim().min(1).optional(), config: patchSchema(wikiJsConfigSchema).optional() }));
    const [current] = await sql<{ type: string; config: Record<string, unknown> }[]>`select type, config from sources where id = ${id}`;
    if (!current || current.type !== "wikijs") throw new HTTPException(404, { message: "Quelle nicht gefunden" });
    if (b.name) await sql`update sources set name = ${b.name} where id = ${id}`;
    if (b.config) {
      const merged = { ...current.config, ...b.config };
      const apiKey = keepSecret(b.config.apiKey, String(current.config.apiKey ?? ""));
      const config = wikiJsConfigSchema.parse({ ...merged, apiKey });
      await sql`update sources set config = ${sql.json({ ...config, apiKey: secrets.encrypt(apiKey) })} where id = ${id}`;
      await deps.enqueue(QUEUES.syncSource, { sourceId: id });
    }
    const [row] = await selectSources(sql`where s.id = ${id}`);
    return c.json(sourceView(row!));
  });
  api.post("/sources/:id/sync", async (c) => {
    await deps.enqueue(QUEUES.syncSource, { sourceId: c.req.param("id") });
    return c.body(null, 202);
  });
  api.delete("/sources/:id", async (c) => {
    await sql`delete from sources where id = ${c.req.param("id")} and type <> 'upload'`;
    return c.body(null, 204);
  });

  // ---- Agenten -----------------------------------------------------------------------------
  const agentSchema = z.object({
    slug,
    name: z.string().trim().min(1, "Name fehlt"),
    description: z.string().default(""),
    visibility: z.enum(["personal", "group", "global"]),
    ownerUserId: z.uuid().nullable().default(null),
    ownerGroupId: z.uuid().nullable().default(null),
    model: z.string().trim().nullable().transform((m) => m || null).default(null),
    instructions: z.string().default(""),
    retrievalMode: z.enum(["always", "tool", "off"]).default("always"),
    topK: z.number().int().min(1).max(50).default(6),
    temperature: z.number().min(0).max(2).nullable().default(null),
    enabled: z.boolean().default(true),
    addressForm: z.enum(["du", "sie"]).default("du"),
    persona: z.string().default(""),
    remindersEnabled: z.boolean().default(true),
    /** Internet-Zugriff (docs/internet-zugriff.md): wirksam nur zusammen mit den globalen Einstellungen › Internet. */
    webSearchEnabled: z.boolean().default(false),
    webFetchEnabled: z.boolean().default(false),
    /** Absenderadresse für E-Mails; leer = Agent kann nicht mailen. */
    email: optionalEmailInputSchema.default(null),
    /** Anzeigename als Absender; leer = Name des Agenten. */
    emailSenderName: optionalSenderNameSchema.default(null),
    spaceIds: z.array(z.uuid()).default([]),
    mcpServerIds: z.array(z.uuid()).default([]),
    skillIds: z.array(z.uuid()).default([]),
    /** Darf selbst Skills schreiben (packages/core/src/skill-writing.ts). */
    skillsWriteEnabled: z.boolean().default(false),
    /** Zugewiesener Computer (Computer-Use); ein Computer gehört höchstens einem Agenten. */
    computerId: z.uuid().nullable().default(null),
    /** Inter-Agent-Kommunikation (docs/agent-kommunikation.md): darf andere Agenten anfragen. */
    requestsOutbound: z.boolean().default(false),
    /** Für andere Agenten erreichbar: aus, alle oder nur die Agenten bzw. Gruppen aus `requestAgentIds`/`requestGroupIds`. */
    requestsInbound: z.enum(["off", "all", "selected"]).default("off"),
    requestAgentIds: z.array(z.uuid()).default([]),
    requestGroupIds: z.array(z.uuid()).default([]),
  });
  /** Ersetzt die Liste, wer den Agenten anfragen darf (wirksam bei `requestsInbound = "selected"`). */
  const setRequestAccess = async (tx: typeof sql, agentId: string, agentIds: string[] | undefined, groupIds: string[] | undefined) => {
    for (const [type, ids] of [["agent", agentIds], ["group", groupIds]] as const) {
      if (!ids) continue;
      await tx`delete from agent_request_access where agent_id = ${agentId} and principal_type = ${type}`;
      for (const id of new Set(ids)) {
        if (type === "agent" && id === agentId) continue; // ein Agent fragt sich nie selbst an
        await tx`insert into agent_request_access (agent_id, principal_type, principal_id) values (${agentId}, ${type}, ${id})`;
      }
    }
  };
  /** Ersetzt die zugewiesenen Skills. */
  const setSkills = async (tx: typeof sql, agentId: string, skillIds: string[] | undefined) => {
    if (!skillIds) return;
    await tx`delete from agent_skills where agent_id = ${agentId}`;
    for (const skillId of new Set(skillIds)) await tx`insert into agent_skills (agent_id, skill_id) values (${agentId}, ${skillId})`;
  };
  const ownerCheck = (b: { visibility?: string; ownerUserId?: string | null; ownerGroupId?: string | null }) => {
    if (b.visibility === "personal" && !b.ownerUserId) throw new HTTPException(400, { message: "Persönliche Agenten brauchen eine Besitzerin bzw. einen Besitzer" });
    if (b.visibility === "group" && !b.ownerGroupId) throw new HTTPException(400, { message: "Gruppen-Agenten brauchen eine Gruppe" });
    return {
      ownerUserId: b.visibility === "personal" ? b.ownerUserId! : null,
      ownerGroupId: b.visibility === "group" ? b.ownerGroupId! : null,
    };
  };
  /** Ergänzt die feste Absender-Domain (Einstellungen › E-Mail-Versand) und prüft die Adresse; undefined bleibt undefined. */
  const resolveEmail = (raw: string | null | undefined): string | null | undefined => {
    if (raw === undefined) return undefined;
    try {
      return resolveAgentEmail(raw, store.get().mail.senderDomain);
    } catch (err) {
      if (err instanceof EmailInputError) throw new HTTPException(400, { message: err.message });
      throw err;
    }
  };
  /** Eine E-Mail-Adresse gehört höchstens einem Agenten (eingehende Mails sollen sich später zuordnen lassen). */
  const checkEmailFree = async (email: string | null | undefined, agentId: string | null) => {
    if (!email) return;
    const [taken] = await sql<{ id: string }[]>`select id from agents where email = ${email} and (${agentId}::uuid is null or id <> ${agentId}::uuid) limit 1`;
    if (taken) throw new HTTPException(409, { message: "Diese E-Mail-Adresse hat schon ein anderer Agent" });
  };
  /** Ein Computer gehört höchstens einem Agenten. Unbekannte Computer fängt der Fremdschlüssel ab (400). */
  const checkComputerFree = async (computerId: string | null | undefined, agentId: string | null) => {
    if (!computerId) return;
    const [taken] = await sql<{ name: string }[]>`
      select name from agents where computer_id = ${computerId} and (${agentId}::uuid is null or id <> ${agentId}::uuid) limit 1`;
    if (taken) throw new HTTPException(409, { message: `Dieser Computer ist schon dem Agenten ${taken.name} zugewiesen` });
  };
  const selectAgents = (where = sql``) => sql`
    select a.*,
           coalesce((select array_agg(x.space_id) from agent_spaces x where x.agent_id = a.id), '{}') as space_ids,
           coalesce((select array_agg(m.server_id) from agent_mcp_servers m where m.agent_id = a.id), '{}') as mcp_server_ids,
           coalesce((select array_agg(k.skill_id) from agent_skills k where k.agent_id = a.id), '{}') as skill_ids,
           coalesce((select array_agg(x.principal_id) from agent_request_access x where x.agent_id = a.id and x.principal_type = 'agent'), '{}') as request_agent_ids,
           coalesce((select array_agg(x.principal_id) from agent_request_access x where x.agent_id = a.id and x.principal_type = 'group'), '{}') as request_group_ids
    from agents a ${where}
    order by a.visibility desc, a.name`;

  api.get("/agents", async (c) => c.json(await selectAgents()));
  api.post("/agents", async (c) => {
    const b = await body(c, agentSchema);
    const owners = ownerCheck(b);
    b.email = resolveEmail(b.email)!;
    await checkEmailFree(b.email, null);
    await checkComputerFree(b.computerId, null);
    const id = await sql.begin(async (tx) => {
      const [a] = await tx<{ id: string }[]>`
        insert into agents (slug, name, description, visibility, owner_user_id, owner_group_id, model, instructions, retrieval_mode, top_k, temperature, enabled, address_form, persona, reminders_enabled, web_search_enabled, web_fetch_enabled, email, email_sender_name, computer_id, requests_outbound, requests_inbound, skills_write_enabled)
        values (${b.slug}, ${b.name}, ${b.description}, ${b.visibility}, ${owners.ownerUserId}, ${owners.ownerGroupId}, ${b.model}, ${b.instructions},
                ${b.retrievalMode}, ${b.topK}, ${b.temperature}, ${b.enabled}, ${b.addressForm}, ${b.persona}, ${b.remindersEnabled}, ${b.webSearchEnabled}, ${b.webFetchEnabled}, ${b.email}, ${b.emailSenderName}, ${b.computerId},
                ${b.requestsOutbound}, ${b.requestsInbound}, ${b.skillsWriteEnabled})
        returning id`;
      await setRequestAccess(tx as unknown as typeof sql, a!.id, b.requestAgentIds, b.requestGroupIds);
      for (const spaceId of b.spaceIds) await tx`insert into agent_spaces (agent_id, space_id) values (${a!.id}, ${spaceId})`;
      for (const serverId of b.mcpServerIds) await tx`insert into agent_mcp_servers (agent_id, server_id) values (${a!.id}, ${serverId})`;
      await setSkills(tx as unknown as typeof sql, a!.id, b.skillIds);
      return a!.id;
    });
    const [row] = await selectAgents(sql`where a.id = ${id}`);
    return c.json(row, 201);
  });
  api.patch("/agents/:id", async (c) => {
    const id = c.req.param("id");
    const b = await body(c, patchSchema(agentSchema).omit({ slug: true }));
    const { spaceIds, mcpServerIds, skillIds, requestAgentIds, requestGroupIds, ...fields } = b;
    const [current] = await sql<{ slug: string; visibility: string; ownerUserId: string | null; ownerGroupId: string | null }[]>`
      select slug, visibility, owner_user_id, owner_group_id from agents where id = ${id}`;
    if (!current) throw new HTTPException(404, { message: "Agent nicht gefunden" });
    if (fields.email !== undefined) fields.email = resolveEmail(fields.email)!;
    await checkEmailFree(fields.email, id);
    await checkComputerFree(fields.computerId, id);
    if (fields.visibility !== undefined || fields.ownerUserId !== undefined || fields.ownerGroupId !== undefined) {
      Object.assign(fields, ownerCheck({ ...current, ...fields }));
    }
    if (current.slug === store.get().chat.defaultAgent && ((fields.visibility && fields.visibility !== "global") || fields.enabled === false)) {
      throw new HTTPException(400, { message: "Das ist der Standard-Agent – er muss global und aktiv bleiben (Einstellungen › Chat)" });
    }
    const columns = Object.fromEntries(
      Object.entries(fields)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k.replace(/[A-Z]/g, (m) => `_${m.toLowerCase()}`), v]),
    );
    await sql.begin(async (tx) => {
      if (Object.keys(columns).length) await tx`update agents set ${tx(columns)}, updated_at = now() where id = ${id}`;
      if (spaceIds) {
        await tx`delete from agent_spaces where agent_id = ${id}`;
        for (const spaceId of spaceIds) await tx`insert into agent_spaces (agent_id, space_id) values (${id}, ${spaceId})`;
      }
      if (mcpServerIds) {
        await tx`delete from agent_mcp_servers where agent_id = ${id}`;
        for (const serverId of mcpServerIds) await tx`insert into agent_mcp_servers (agent_id, server_id) values (${id}, ${serverId})`;
      }
      await setSkills(tx as unknown as typeof sql, id, skillIds);
      await setRequestAccess(tx as unknown as typeof sql, id, requestAgentIds, requestGroupIds);
    });
    const [row] = await selectAgents(sql`where a.id = ${id}`);
    return c.json(row);
  });
  api.delete("/agents/:id", async (c) => {
    const [agent] = await sql<{ slug: string }[]>`select slug from agents where id = ${c.req.param("id")}`;
    if (agent?.slug === store.get().chat.defaultAgent) {
      throw new HTTPException(400, { message: "Der Standard-Agent kann nicht gelöscht werden – erst unter Einstellungen › Chat einen anderen wählen" });
    }
    await sql`delete from agents where id = ${c.req.param("id")}`;
    return c.body(null, 204);
  });

  /** Prompt-Assistent: Anweisungen eines Agenten erstellen oder überarbeiten (speichert nichts). */
  api.post("/agents/instructions", async (c) => {
    const b = await body(c, promptAssistInputSchema);
    if (b.mode === "improve" && !b.current.trim()) throw new HTTPException(400, { message: "Es gibt noch keine Anweisungen zum Überarbeiten" });
    const spaces = b.agent.spaceIds.length
      ? await sql<{ name: string; description: string }[]>`select name, description from knowledge_spaces where id = any(${b.agent.spaceIds}::uuid[]) order by name`
      : [];
    const servers = b.agent.mcpServerIds.length
      ? await sql<{ name: string; enabledTools: string[] | null; tools: { name: string; title?: string; description?: string }[] }[]>`
          select name, enabled_tools, tools from mcp_servers where id = any(${b.agent.mcpServerIds}::uuid[]) and enabled order by name`
      : [];
    const tools = servers.flatMap((s) =>
      s.tools
        .filter((t) => s.enabledTools === null || s.enabledTools.includes(t.name))
        .slice(0, 40)
        .map((t) => ({ server: s.name, name: t.title || t.name, description: t.description ?? "" })),
    );
    const skills = b.agent.skillIds.length
      ? await sql<{ name: string; description: string }[]>`select name, description from skills where id = any(${b.agent.skillIds}::uuid[]) and enabled order by name`
      : [];
    try {
      return c.json(await generateInstructions(deps.llm, store.get(), b, { spaces, tools, skills }));
    } catch (err) {
      throw new HTTPException(502, { message: `Der Prompt-Assistent konnte keine Anweisungen erstellen: ${describeLlmError(err)}` });
    }
  });

  // ---- Unterhaltungen & Kanalbindungen ----------------------------------------------------
  api.get("/conversations", async (c) =>
    c.json(await sql`
      select cv.id, cv.channel, cv.external_id, cv.type, cv.title, cv.last_message_at,
             case when b.agent_id is null then null else
               json_build_object('agentId', b.agent_id, 'agentName', a.name, 'agentSlug', a.slug, 'allowedSpaceIds', b.allowed_space_ids) end as binding
      from conversations cv
      left join channel_bindings b on b.channel = cv.channel and b.conversation_id = cv.external_id
      left join agents a on a.id = b.agent_id
      where cv.type = 'group'
      order by cv.last_message_at desc nulls last`),
  );
  api.get("/bindings", async (c) =>
    c.json(await sql`select b.*, a.slug as agent_slug from channel_bindings b join agents a on a.id = b.agent_id order by b.channel, b.conversation_id`),
  );
  api.put("/bindings", async (c) => {
    const b = await body(c, z.object({
      channel: channelEnum,
      conversationId: z.string().min(1),
      agentSlug: slug,
      allowedSpaceIds: z.array(z.uuid()).default([]),
    }));
    const agent = await getAgentBySlug(sql, b.agentSlug);
    if (!agent) throw new HTTPException(404, { message: "Agent nicht gefunden" });
    await sql`
      insert into channel_bindings (channel, conversation_id, agent_id, allowed_space_ids)
      values (${b.channel}, ${b.conversationId}, ${agent.id}, ${b.allowedSpaceIds}::uuid[])
      on conflict (channel, conversation_id) do update set agent_id = excluded.agent_id, allowed_space_ids = excluded.allowed_space_ids`;
    return c.body(null, 204);
  });
  api.delete("/bindings/:channel/:conversationId", async (c) => {
    await sql`delete from channel_bindings where channel = ${c.req.param("channel")} and conversation_id = ${c.req.param("conversationId")}`;
    return c.body(null, 204);
  });

  // ---- Testen ---------------------------------------------------------------------------------
  const resolveForUser = async (userId: string, agentSlug: string | undefined) => {
    const agent = await getAgentBySlug(sql, agentSlug ?? store.get().chat.defaultAgent);
    if (!agent) throw new HTTPException(404, { message: "Agent nicht gefunden" });
    const spaceIds = await effectiveSpaceIds(sql, { agentId: agent.id, userId, scope: { type: "direct" } });
    return { agent, spaceIds };
  };

  api.post("/search", async (c) => {
    const b = await body(c, z.object({ userId: z.uuid(), agentSlug: slug.optional(), query: z.string().min(1), limit: z.number().int().min(1).max(50).default(8) }));
    const { spaceIds } = await resolveForUser(b.userId, b.agentSlug);
    const hits = await searchKnowledge(deps, b.query, spaceIds, b.limit);
    return c.json({
      spaceIds,
      hits: hits.map((h) => ({ title: h.title, uri: h.uri, space: h.spaceName, heading: h.heading, content: h.content, score: h.score })),
    });
  });

  api.post("/playground", async (c) => {
    const b = await body(c, z.object({ userId: z.uuid(), agentSlug: slug, text: z.string().trim().min(1).max(20_000) }));
    const { agent, spaceIds } = await resolveForUser(b.userId, b.agentSlug);
    const [user] = await sql<{ displayName: string; email: string | null }[]>`select display_name, email from users where id = ${b.userId}`;
    if (!user) throw new HTTPException(404, { message: "Nutzer nicht gefunden" });
    try {
      const out = await runAgent(deps, { agent, userName: user.displayName, text: b.text, history: [], spaceIds, email: { userId: b.userId, conversationId: null, userEmail: user.email } });
      return c.json({ text: out.text, messages: out.messages, sources: out.sources, model: out.model, toolCalls: out.toolCalls, tools: out.tools });
    } catch (err) {
      throw new HTTPException(502, { message: `Der KI-Endpunkt hat nicht geantwortet: ${err instanceof Error ? err.message : String(err)}` });
    }
  });

  // ---- Erinnerungen --------------------------------------------------------------------------
  const selectReminders = (where = sql``) => sql`
    select r.id, r.text, r.cron, r.timezone, r.next_run_at, r.last_run_at, r.last_error, r.run_count, r.active, r.created_at,
           r.user_id, u.display_name as user_name, r.agent_id, a.name as agent_name,
           c.channel, c.type as conversation_type, c.title as conversation_title
    from reminders r join users u on u.id = r.user_id join agents a on a.id = r.agent_id join conversations c on c.id = r.conversation_id
    ${where}
    order by (r.active and r.next_run_at is not null) desc, r.next_run_at nulls last, r.created_at desc`;

  api.get("/reminders", async (c) => c.json(await selectReminders()));
  api.patch("/reminders/:id", async (c) => {
    const id = c.req.param("id");
    const b = await body(c, z.object({ active: z.boolean() }));
    const [r] = await sql<{ cron: string | null; timezone: string; nextRunAt: Date | null }[]>`select cron, timezone, next_run_at from reminders where id = ${id}`;
    if (!r) throw new HTTPException(404, { message: "Erinnerung nicht gefunden" });
    let nextRunAt = r.nextRunAt;
    if (b.active) {
      if (r.cron) {
        // Beim Fortsetzen ab jetzt weiterplanen, statt Verpasstes nachzuholen
        try {
          nextRunAt = nextCronRun(r.cron, r.timezone, new Date());
        } catch {
          throw new HTTPException(400, { message: "Der Zeitplan dieser Erinnerung ist ungültig" });
        }
      } else if (!nextRunAt || nextRunAt.getTime() <= Date.now()) {
        throw new HTTPException(400, { message: "Diese einmalige Erinnerung liegt in der Vergangenheit" });
      }
    }
    await sql`update reminders set active = ${b.active}, next_run_at = ${nextRunAt}, last_error = ${b.active ? null : sql`last_error`} where id = ${id}`;
    const [row] = await selectReminders(sql`where r.id = ${id}`);
    return c.json(row);
  });
  /** Zum Ausprobieren: beim nächsten Durchlauf des Workers (spätestens in einer Minute) auslösen. */
  api.post("/reminders/:id/run", async (c) => {
    const [row] = await sql`update reminders set active = true, next_run_at = now() where id = ${c.req.param("id")} returning id`;
    if (!row) throw new HTTPException(404, { message: "Erinnerung nicht gefunden" });
    return c.body(null, 202);
  });
  api.delete("/reminders/:id", async (c) => {
    await sql`delete from reminders where id = ${c.req.param("id")}`;
    return c.body(null, 204);
  });

  // ---- Agent-Anfragen (Inter-Agent-Kommunikation) ------------------------------------------------
  // Die Liste enthält nur, wer wen wann angefragt hat und den Status. Den Wortlaut von Anfrage und Antwort liefert erst
  // der Einzelabruf – wie alle Routen hier nur für angemeldete Admins.
  const selectAgentRequests = (where = sql``, limit = 100) => sql`
    select r.id, r.thread_id, r.parent_id, r.depth, r.mode, r.status, r.error, r.note, r.created_at, r.notified_at, r.answered_at, r.result_delivered_at, r.expires_at,
           r.from_agent_id, fa.name as from_agent_name, fa.slug as from_agent_slug, r.from_user_id, fu.display_name as from_user_name,
           r.to_agent_id, ta.name as to_agent_name, ta.slug as to_agent_slug, r.to_user_id, tu.display_name as to_user_name
    from agent_requests r
    join agents fa on fa.id = r.from_agent_id join users fu on fu.id = r.from_user_id
    join agents ta on ta.id = r.to_agent_id left join users tu on tu.id = r.to_user_id
    ${where}
    order by r.created_at desc limit ${limit}`;
  const requestStatus = z.enum(["open", "working", "answered", "declined", "expired", "failed"]);

  api.get("/agent-requests", async (c) => {
    const status = requestStatus.safeParse(c.req.query("status"));
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 100) || 100, 1), 500);
    return c.json(await selectAgentRequests(status.success ? sql`where r.status = ${status.data}` : sql``, limit));
  });
  /** Die Anfrage mit dieser ID – 404 auch für IDs, die keine UUID sind (die Datenbank würde sonst einen Fehler werfen). */
  const agentRequestById = async (raw: string) => {
    const id = z.uuid().safeParse(raw);
    const [row] = id.success ? await selectAgentRequests(sql`where r.id = ${id.data}`, 1) : [];
    if (!row) throw new HTTPException(404, { message: "Anfrage nicht gefunden" });
    return row as Record<string, unknown> & { id: string };
  };
  api.get("/agent-requests/:id", async (c) => {
    const row = await agentRequestById(c.req.param("id"));
    const [content] = await sql<{ text: string; answer: string | null }[]>`select text, answer from agent_requests where id = ${row.id}`;
    return c.json({ ...row, ...content });
  });
  /**
   * Bricht eine offene Anfrage ab. Die anfragende Person bekommt die Rückmeldung im Chat (Worker, innerhalb einer Minute).
   * Eine gerade laufende automatische Bearbeitung wird nicht unterbrochen, ihr Ergebnis aber verworfen.
   */
  api.post("/agent-requests/:id/cancel", async (c) => {
    const row = await agentRequestById(c.req.param("id"));
    if (!(await cancelAgentRequest(deps, row.id))) throw new HTTPException(409, { message: "Die Anfrage ist nicht mehr offen" });
    return c.json(await agentRequestById(row.id));
  });

  api.get("/runs", async (c) =>
    c.json(await sql`
      select r.id, r.created_at, a.slug as agent_slug, a.name as agent_name, u.display_name as user_name, r.model, r.prompt_tokens,
             r.completion_tokens, r.duration_ms, r.tool_calls, r.tools, r.sources, r.error
      from runs r left join agents a on a.id = r.agent_id left join users u on u.id = r.user_id
      order by r.created_at desc limit ${Math.min(Number(c.req.query("limit") ?? 50) || 50, 500)}`),
  );
}
