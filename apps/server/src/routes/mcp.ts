import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import {
  CONFIRM_MODES,
  confirmOverridesSchema,
  decryptHeaders,
  describeMcpError,
  encryptHeaders,
  hostIpSchema,
  ignoreTlsErrorsSchema,
  maskHeaders,
  MCP_TRANSPORTS,
  mcpHeaderSchema,
  mcpUrlSchema,
  mergeHeaders,
  probeMcpServer,
  type McpHeader,
  type McpTransportMode,
} from "@zorma/core";
import { body, patchSchema, type AppDeps } from "../app.ts";
import type { AuthVars } from "../auth.ts";

const slug = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "nur Kleinbuchstaben, Ziffern und Bindestriche").max(40, "höchstens 40 Zeichen");

const serverSchema = z.object({
  slug,
  name: z.string().trim().min(1, "Name fehlt"),
  description: z.string().default(""),
  url: mcpUrlSchema,
  transport: z.enum(MCP_TRANSPORTS).default("auto"),
  headers: z.array(mcpHeaderSchema).max(20).default([]),
  hostIp: hostIpSchema,
  ignoreTlsErrors: ignoreTlsErrorsSchema,
  enabled: z.boolean().default(true),
  /** null = alle Tools */
  enabledTools: z.array(z.string()).nullable().default(null),
  /** Welche Tools vor der Ausführung per Button bestätigt werden müssen. */
  confirmMode: z.enum(CONFIRM_MODES).default("mutating"),
  /** Ausnahmen pro Toolname: true = immer bestätigen, false = nie */
  confirmOverrides: confirmOverridesSchema.default({}),
});

type StoredServer = { id: string; url: string; transport: McpTransportMode; headers: McpHeader[]; hostIp: string; ignoreTlsErrors: boolean };

export function registerMcpRoutes(api: Hono<AuthVars>, deps: AppDeps): void {
  const { sql } = deps;
  const secrets = deps.settings.secrets;

  const selectServers = (where = sql``) => sql<{ headers: McpHeader[] }[]>`
    select s.id, s.slug, s.name, s.description, s.url, s.transport, s.headers, s.host_ip, s.ignore_tls_errors, s.enabled, s.enabled_tools, s.confirm_mode, s.confirm_overrides, s.tools, s.server_info,
           s.last_checked_at, s.last_error, s.created_at, s.updated_at,
           coalesce((select array_agg(x.agent_id) from agent_mcp_servers x where x.server_id = s.id), '{}') as agent_ids
    from mcp_servers s ${where} order by s.name`;
  const view = <T extends { headers: McpHeader[] }>(row: T) => ({ ...row, headers: maskHeaders(row.headers) });
  const one = async (id: string) => {
    const [row] = await selectServers(sql`where s.id = ${id}`);
    if (!row) throw new HTTPException(404, { message: "MCP-Server nicht gefunden" });
    return view(row);
  };
  const stored = async (id: string): Promise<StoredServer> => {
    const [row] = await sql<StoredServer[]>`select id, url, transport, headers, host_ip, ignore_tls_errors from mcp_servers where id = ${id}`;
    if (!row) throw new HTTPException(404, { message: "MCP-Server nicht gefunden" });
    return { ...row, headers: decryptHeaders(secrets, row.headers) };
  };

  /** Verbindet sich mit dem Server und speichert Tool-Liste bzw. Fehler. */
  const refresh = async (id: string) => {
    const s = await stored(id);
    try {
      const probe = await probeMcpServer(s);
      await sql`
        update mcp_servers set tools = ${sql.json(probe.tools as never)}, server_info = ${sql.json({ ...probe.serverInfo, transport: probe.transport })},
               last_checked_at = now(), last_error = null
        where id = ${id}`;
    } catch (err) {
      await sql`update mcp_servers set last_checked_at = now(), last_error = ${describeMcpError(err)} where id = ${id}`;
    }
  };

  api.get("/mcp-servers", async (c) => c.json((await selectServers()).map(view)));

  /** Verbindung testen, ohne zu speichern. Mit `id` werden maskierte Header-Werte aus dem gespeicherten Server übernommen. */
  api.post("/mcp-servers/test", async (c) => {
    const b = await body(c, z.object({ id: z.uuid().optional(), url: mcpUrlSchema, transport: z.enum(MCP_TRANSPORTS).default("auto"), headers: z.array(mcpHeaderSchema).max(20).default([]), hostIp: hostIpSchema, ignoreTlsErrors: ignoreTlsErrorsSchema }));
    const previous = b.id ? (await stored(b.id)).headers : [];
    const started = Date.now();
    try {
      const probe = await probeMcpServer({ url: b.url, transport: b.transport, headers: mergeHeaders(b.headers, previous), hostIp: b.hostIp, ignoreTlsErrors: b.ignoreTlsErrors });
      return c.json({ ok: true, ms: Date.now() - started, ...probe });
    } catch (err) {
      return c.json({ ok: false, ms: Date.now() - started, error: describeMcpError(err) });
    }
  });

  api.post("/mcp-servers", async (c) => {
    const b = await body(c, serverSchema);
    const headers = encryptHeaders(secrets, mergeHeaders(b.headers, []));
    const [row] = await sql<{ id: string }[]>`
      insert into mcp_servers (slug, name, description, url, transport, headers, host_ip, ignore_tls_errors, enabled, enabled_tools, confirm_mode, confirm_overrides)
      values (${b.slug}, ${b.name}, ${b.description}, ${b.url}, ${b.transport}, ${sql.json(headers)}, ${b.hostIp}, ${b.ignoreTlsErrors}, ${b.enabled}, ${b.enabledTools}, ${b.confirmMode}, ${sql.json(b.confirmOverrides)})
      returning id`;
    await refresh(row!.id);
    return c.json(await one(row!.id), 201);
  });

  api.patch("/mcp-servers/:id", async (c) => {
    const id = c.req.param("id");
    const b = await body(c, patchSchema(serverSchema).omit({ slug: true }));
    const current = await stored(id);
    const fields: Record<string, unknown> = {};
    if (b.name !== undefined) fields.name = b.name;
    if (b.description !== undefined) fields.description = b.description;
    if (b.url !== undefined) fields.url = b.url;
    if (b.transport !== undefined) fields.transport = b.transport;
    if (b.hostIp !== undefined) fields.host_ip = b.hostIp;
    if (b.ignoreTlsErrors !== undefined) fields.ignore_tls_errors = b.ignoreTlsErrors;
    if (b.enabled !== undefined) fields.enabled = b.enabled;
    if (b.enabledTools !== undefined) fields.enabled_tools = b.enabledTools;
    if (b.confirmMode !== undefined) fields.confirm_mode = b.confirmMode;
    if (b.confirmOverrides !== undefined) fields.confirm_overrides = sql.json(b.confirmOverrides);
    if (b.headers !== undefined) fields.headers = sql.json(encryptHeaders(secrets, mergeHeaders(b.headers, current.headers)));
    if (Object.keys(fields).length) await sql`update mcp_servers set ${sql(fields)}, updated_at = now() where id = ${id}`;
    // Verbindungsdaten geändert → Tool-Liste neu abrufen
    if (b.url !== undefined || b.transport !== undefined || b.headers !== undefined || b.hostIp !== undefined || b.ignoreTlsErrors !== undefined) await refresh(id);
    return c.json(await one(id));
  });

  api.post("/mcp-servers/:id/refresh", async (c) => {
    await refresh(c.req.param("id"));
    return c.json(await one(c.req.param("id")));
  });

  // „Immer erlauben“: Personen, die ein Tool dieses Servers für sich dauerhaft freigegeben haben – einsehen und widerrufen
  api.get("/mcp-servers/:id/approvals", async (c) => {
    const rows = await sql`
      select a.user_id, u.display_name, a.tool_name, a.created_at
      from user_tool_approvals a join users u on u.id = a.user_id
      where a.server_id = ${c.req.param("id")}
      order by u.display_name, a.tool_name`;
    return c.json(rows);
  });

  api.delete("/mcp-servers/:id/approvals", async (c) => {
    const b = await body(c, z.object({ userId: z.uuid(), toolName: z.string().min(1).max(200) }));
    await sql`delete from user_tool_approvals where server_id = ${c.req.param("id")} and user_id = ${b.userId} and tool_name = ${b.toolName}`;
    return c.body(null, 204);
  });

  api.delete("/mcp-servers/:id", async (c) => {
    await sql`delete from mcp_servers where id = ${c.req.param("id")}`;
    return c.body(null, 204);
  });
}
