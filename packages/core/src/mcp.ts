import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Sql } from "./db.ts";
import type { ChatTool } from "./llm.ts";
import { fetchFor } from "./net.ts";
import { keepSecret, maskSecret, type SecretBox } from "./secrets.ts";
import { APP_VERSION } from "./version.ts";

/**
 * Anbindung externer Tools über das Model Context Protocol (MCP).
 * Unterstützt werden entfernte Server per Streamable HTTP und – für ältere Server – HTTP+SSE.
 *
 * Agenten bekommen nur Tools angeboten, die beim letzten Abruf (Test bzw. „Tools aktualisieren“ im Dashboard)
 * gemeldet wurden. So taucht ein neues Tool erst auf, nachdem ein Admin die Liste gesehen hat.
 * Die Verbindung zum Server wird erst beim ersten tatsächlichen Tool-Aufruf eines Laufs aufgebaut.
 */

export const MCP_TRANSPORTS = ["auto", "streamable-http", "sse"] as const;
export type McpTransportMode = (typeof MCP_TRANSPORTS)[number];

export type McpHeader = { name: string; value: string };

/**
 * Welche Tools eines Servers vor der Ausführung per Button bestätigt werden müssen:
 * `none` keine, `mutating` alle, die der Server nicht ausdrücklich als „nur lesen“ meldet, `all` alle.
 */
export const CONFIRM_MODES = ["none", "mutating", "all"] as const;
export type ConfirmMode = (typeof CONFIRM_MODES)[number];
export type ConfirmPolicy = {
  mode: ConfirmMode;
  /** Ausnahmen pro Toolname: true = immer bestätigen, false = nie. */
  overrides: Record<string, boolean>;
};
/** Ohne ausdrückliche Einstellung gilt: verändernde Tools bestätigen lassen. */
export const DEFAULT_CONFIRM_POLICY: ConfirmPolicy = { mode: "mutating", overrides: {} };

export const confirmOverridesSchema = z.record(z.string().max(200), z.boolean());

/** Braucht dieser Aufruf eine Bestätigung? Ein Tool ohne Angabe des Servers gilt als verändernd (MCP: readOnlyHint ist standardmäßig false). */
export function toolNeedsConfirmation(tool: Pick<McpToolInfo, "name" | "readOnly">, policy: ConfirmPolicy): boolean {
  const override = policy.overrides[tool.name];
  if (override !== undefined) return override;
  return policy.mode === "all" || (policy.mode === "mutating" && tool.readOnly !== true);
}

/**
 * Parameter, mit denen ein Tool seine eigene zweite Stufe absichert (z. B. `confirmation_token`): Der erste Aufruf liefert
 * ein Token, erst der zweite mit diesem Token führt aus.
 */
export function confirmationTokenKeys(schema: Record<string, unknown> | undefined): string[] {
  const props = (schema?.properties ?? {}) as Record<string, unknown>;
  return Object.keys(props).filter((k) => /^confirm(ation)?[_-]?token$/i.test(k));
}

const snakeCase = (k: string) => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const camelCase = (k: string) => k.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/**
 * Prüft die obersten Argumente eines Aufrufs gegen das Eingabeschema: unbekannte Parameter (sofern das Schema sie nicht
 * ausdrücklich erlaubt) und fehlende Pflichtparameter. Gedacht für Aufrufe, die der Person zur Bestätigung vorgelegt werden:
 * Sie soll nicht etwas freigeben, das so gar nicht ausgeführt werden kann – oder bei dem ein Sicherheitsparameter wie
 * `expected_name` unter falschem Namen (`expectedName`) stillschweigend wegfällt. `undefined`: passt.
 */
export function argumentProblem(schema: Record<string, unknown> | undefined, args: Record<string, unknown>): string | undefined {
  const props = schema?.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return undefined;
  const known = Object.keys(props);
  const problems: string[] = [];
  const extra = schema.additionalProperties;
  // Ohne beschriebene Eigenschaften (`properties: {}`) sagt das Schema nichts über die Namen – dann nichts ablehnen
  const extrasAllowed = known.length === 0 || extra === true || (!!extra && typeof extra === "object") || !!schema.patternProperties;
  if (!extrasAllowed) {
    for (const k of Object.keys(args).filter((k) => !known.includes(k))) {
      const guess = [snakeCase(k), camelCase(k)].find((g) => g !== k && known.includes(g));
      problems.push(`unbekannter Parameter „${k}“${guess ? ` (gemeint ist wohl „${guess}“)` : ""}`);
    }
  }
  const required = Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === "string") : [];
  const missing = required.filter((r) => args[r] === undefined);
  if (missing.length > 0) problems.push(`fehlende Pflichtparameter: ${missing.map((m) => `„${m}“`).join(", ")}`);
  if (problems.length === 0) return undefined;
  return `Fehler: Nicht ausgeführt und der Person nicht vorgelegt – ${problems.join("; ")}. Erlaubte Parameter: ${known.join(", ") || "(keine)"}. Ruf das Tool genau einmal mit den Parameternamen aus dem Schema erneut auf.`;
}

export type McpToolInfo = {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Hinweise des Servers (nicht verbindlich): Tool liest nur bzw. kann Daten verändern/löschen. */
  readOnly?: boolean;
  destructive?: boolean;
};

export type McpConnection = {
  url: string;
  transport: McpTransportMode;
  headers: McpHeader[];
  /** Optionale feste IP für den Hostnamen der URL (interner DNS). */
  hostIp?: string;
  /** Zertifikat nicht prüfen (selbstsignierte Zertifikate). */
  ignoreTlsErrors?: boolean;
};

export type McpProbeResult = {
  serverInfo: { name: string; version: string; title?: string };
  transport: Exclude<McpTransportMode, "auto">;
  tools: McpToolInfo[];
};

const CLIENT_INFO = { name: "agenthelper", version: APP_VERSION };
const CONNECT_TIMEOUT_MS = 15_000;
const CALL_TIMEOUT_MS = 60_000;
/** Längere Tool-Ergebnisse werden gekürzt, damit sie das Kontextfenster nicht sprengen. */
export const MAX_TOOL_RESULT_CHARS = 16_000;

/** Header, die der MCP-Client selbst setzt und die sich nicht überschreiben lassen. */
const RESERVED_HEADERS = new Set(["content-type", "accept", "mcp-session-id", "mcp-protocol-version", "content-length", "host"]);

export const mcpHeaderSchema = z.object({
  name: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/, "Ungültiger Header-Name")
    .refine((n) => !RESERVED_HEADERS.has(n.toLowerCase()), "Dieser Header wird vom MCP-Client selbst gesetzt"),
  value: z.string(),
});

export const mcpUrlSchema = z
  .url("Bitte eine vollständige URL angeben, z. B. https://mcp.firma.de/mcp")
  .refine((u) => /^https?:\/\//i.test(u), "Nur http:// und https:// werden unterstützt");

// ---- Verbindung -------------------------------------------------------------------

export class McpConnectError extends Error {}

const headersInit = (headers: McpHeader[]): Record<string, string> =>
  Object.fromEntries(headers.filter((h) => h.name).map((h) => [h.name, h.value]));

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new McpConnectError(`${what}: keine Antwort nach ${Math.round(ms / 1000)} s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Soll nach einem Fehlschlag mit Streamable HTTP noch das alte SSE-Protokoll probiert werden? */
function shouldFallBackToSse(err: unknown): boolean {
  if (err instanceof StreamableHTTPError) return err.code === undefined || err.code === -1 || [400, 404, 405, 406].includes(err.code);
  return false;
}

async function connectWith(mode: Exclude<McpTransportMode, "auto">, conn: McpConnection): Promise<Client> {
  const url = new URL(conn.url);
  const opts = { requestInit: { headers: headersInit(conn.headers) } satisfies RequestInit, fetch: fetchFor(conn.url, conn) };
  const transport: Transport = mode === "sse" ? new SSEClientTransport(url, opts) : new StreamableHTTPClientTransport(url, opts);
  const client = new Client(CLIENT_INFO, { capabilities: {} });
  try {
    await withTimeout(client.connect(transport, { timeout: CONNECT_TIMEOUT_MS }), CONNECT_TIMEOUT_MS, "Verbindungsaufbau");
  } catch (err) {
    await client.close().catch(() => {});
    throw err;
  }
  return client;
}

/** Verbindet sich mit einem MCP-Server. „auto“ versucht erst Streamable HTTP, dann HTTP+SSE. */
export async function connectMcp(conn: McpConnection): Promise<{ client: Client; transport: Exclude<McpTransportMode, "auto"> }> {
  if (conn.transport !== "auto") return { client: await connectWith(conn.transport, conn), transport: conn.transport };
  try {
    return { client: await connectWith("streamable-http", conn), transport: "streamable-http" };
  } catch (err) {
    if (!shouldFallBackToSse(err)) throw err;
    try {
      return { client: await connectWith("sse", conn), transport: "sse" };
    } catch {
      throw err; // der ursprüngliche Fehler ist meist aussagekräftiger
    }
  }
}

async function listAllTools(client: Client): Promise<McpToolInfo[]> {
  const tools: McpToolInfo[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : {}, { timeout: CONNECT_TIMEOUT_MS });
    for (const t of page.tools) {
      tools.push({
        name: t.name,
        ...(t.title || t.annotations?.title ? { title: t.title ?? t.annotations?.title } : {}),
        description: t.description ?? "",
        inputSchema: t.inputSchema as Record<string, unknown>,
        ...(t.annotations?.readOnlyHint !== undefined ? { readOnly: t.annotations.readOnlyHint } : {}),
        ...(t.annotations?.destructiveHint !== undefined ? { destructive: t.annotations.destructiveHint } : {}),
      });
    }
    cursor = page.nextCursor;
  } while (cursor && tools.length < 1000);
  return tools;
}

/** Verbindet sich, liest Serverinfo und Tool-Liste und trennt wieder. */
export async function probeMcpServer(conn: McpConnection): Promise<McpProbeResult> {
  const { client, transport } = await connectMcp(conn);
  try {
    const info = client.getServerVersion();
    if (!client.getServerCapabilities()?.tools) {
      return { serverInfo: { name: info?.name ?? "?", version: info?.version ?? "?" }, transport, tools: [] };
    }
    return {
      serverInfo: { name: info?.name ?? "?", version: info?.version ?? "?", ...(info?.title ? { title: info.title } : {}) },
      transport,
      tools: await listAllTools(client),
    };
  } finally {
    await client.close().catch(() => {});
  }
}

/** Verständlicher Fehlertext für das Dashboard. */
export function describeMcpError(err: unknown): string {
  if (err instanceof StreamableHTTPError) {
    if (err.code === 401) return "Der Server verlangt eine Anmeldung (401). Stimmt der Authorization-Header bzw. API-Key?";
    if (err.code === 403) return "Zugriff verweigert (403). Hat der Schlüssel die nötigen Rechte?";
    if (err.code === 404) return "Unter dieser Adresse wurde kein MCP-Endpunkt gefunden (404). Oft endet die URL auf /mcp oder /sse.";
    if (err.code === -1) return "Der Server antwortet nicht wie ein MCP-Server (unerwarteter Inhaltstyp).";
    return `Der Server meldet einen Fehler${err.code ? ` (${err.code})` : ""}: ${err.message}`;
  }
  if (err instanceof McpError) return `MCP-Fehler: ${err.message}`;
  const cause = (err as { cause?: { code?: string } })?.cause;
  if (cause?.code === "ECONNREFUSED" || cause?.code === "ENOTFOUND" || cause?.code === "EAI_AGAIN") {
    return "Der Server ist nicht erreichbar. Stimmt die URL, und kann der AgentHelper-Server sie erreichen?";
  }
  if (err instanceof Error && /fetch failed/i.test(err.message)) return "Der Server ist nicht erreichbar. Stimmt die URL, und kann der AgentHelper-Server sie erreichen?";
  return err instanceof Error ? err.message : String(err);
}

// ---- Tool-Definitionen für das Sprachmodell -----------------------------------------

/** OpenAI-kompatible Funktionsnamen: ^[a-zA-Z0-9_-]{1,64}$ */
export function toolFunctionName(serverSlug: string, toolName: string, taken: Set<string>): string {
  const clean = (s: string) => s.replace(/[^a-zA-Z0-9_-]+/g, "_");
  const base = `${clean(serverSlug)}__${clean(toolName)}`.slice(0, 64);
  let name = base;
  for (let i = 2; taken.has(name); i++) name = `${base.slice(0, 64 - String(i).length - 1)}_${i}`;
  taken.add(name);
  return name;
}

/** Bereinigt ein JSON-Schema so, dass auch strengere OpenAI-kompatible Endpunkte es akzeptieren. */
export function toolParameters(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = schema ?? {};
  return { ...rest, type: "object", properties: (rest.properties as Record<string, unknown> | undefined) ?? {} };
}

type ContentBlock = { type: string; text?: string; mimeType?: string; uri?: string; name?: string; resource?: { uri?: string; text?: string; mimeType?: string } };

/** Wandelt ein MCP-Tool-Ergebnis in Text für das Sprachmodell um. */
export function formatToolResult(result: { content?: unknown; structuredContent?: unknown; isError?: boolean; toolResult?: unknown }): string {
  const parts: string[] = [];
  const content = Array.isArray(result.content) ? (result.content as ContentBlock[]) : [];
  for (const block of content) {
    switch (block.type) {
      case "text":
        parts.push(block.text ?? "");
        break;
      case "image":
        parts.push(`[Bild (${block.mimeType ?? "unbekanntes Format"}) – kann hier nicht angezeigt werden]`);
        break;
      case "audio":
        parts.push(`[Audio (${block.mimeType ?? "unbekanntes Format"}) – kann hier nicht abgespielt werden]`);
        break;
      case "resource":
        parts.push(block.resource?.text ?? `[Ressource ${block.resource?.uri ?? ""}]`);
        break;
      case "resource_link":
        parts.push(`[Link: ${block.name ?? ""} ${block.uri ?? ""}]`.replace(/\s+]/, "]"));
        break;
    }
  }
  if (parts.length === 0 && result.structuredContent !== undefined) parts.push(JSON.stringify(result.structuredContent));
  if (parts.length === 0 && result.toolResult !== undefined) parts.push(JSON.stringify(result.toolResult));
  let text = parts.join("\n\n").trim() || "(Das Tool hat kein Ergebnis geliefert.)";
  if (text.length > MAX_TOOL_RESULT_CHARS) text = `${text.slice(0, MAX_TOOL_RESULT_CHARS)}\n\n[… gekürzt, ${text.length - MAX_TOOL_RESULT_CHARS} weitere Zeichen]`;
  return result.isError ? `Das Tool meldet einen Fehler:\n${text}` : text;
}

// ---- Werkzeugkasten eines Laufs -----------------------------------------------------

export type McpServerRuntime = {
  id: string;
  slug: string;
  name: string;
  connection: McpConnection;
  /** Bereits nach enabled_tools gefiltert. */
  tools: McpToolInfo[];
  /** Bestätigungspflicht; ohne Angabe: verändernde Tools. */
  confirm?: ConfirmPolicy;
};

/** Was die Bestätigungsabfrage über ein Tool wissen muss. */
export type McpToolRef = {
  serverId: string;
  serverSlug: string;
  serverName: string;
  toolName: string;
  title?: string;
  description: string;
  tokenKeys: string[];
};

/** `confirm`: Aufruf wartete auf Bestätigung (`pending`) bzw. wurde nicht ausgeführt, weil niemand bestätigen konnte (`blocked`). */
export type ToolCallLog = { name: string; server: string; ok: boolean; ms: number; confirm?: "pending" | "blocked" };

/**
 * Die MCP-Tools, die einem Agenten in einem Lauf zur Verfügung stehen.
 * Verbindungen entstehen erst beim ersten Aufruf und werden mit close() beendet.
 */
export class McpToolbox {
  readonly #byFunction = new Map<string, { server: McpServerRuntime; tool: McpToolInfo; confirm: boolean }>();
  readonly #definitions: ChatTool[] = [];
  readonly #clients = new Map<string, Promise<Client>>();
  readonly log: ToolCallLog[] = [];
  readonly #connect: (conn: McpConnection) => Promise<{ client: Client }>;

  constructor(servers: McpServerRuntime[], opts: { connect?: (conn: McpConnection) => Promise<{ client: Client }>; reserved?: string[] } = {}) {
    this.#connect = opts.connect ?? connectMcp;
    const taken = new Set(opts.reserved ?? []);
    for (const server of servers) {
      for (const tool of server.tools) {
        const fn = toolFunctionName(server.slug, tool.name, taken);
        this.#byFunction.set(fn, { server, tool, confirm: toolNeedsConfirmation(tool, server.confirm ?? DEFAULT_CONFIRM_POLICY) });
        const description = `[${server.name}] ${tool.title && tool.title !== tool.name ? `${tool.title}: ` : ""}${tool.description}`.trim();
        this.#definitions.push({
          type: "function",
          function: { name: fn, description: description.slice(0, 1024), parameters: toolParameters(tool.inputSchema) },
        });
      }
    }
  }

  static readonly empty = () => new McpToolbox([]);

  get size(): number {
    return this.#definitions.length;
  }

  definitions(): ChatTool[] {
    return this.#definitions;
  }

  has(functionName: string): boolean {
    return this.#byFunction.has(functionName);
  }

  /** Darf das Programm den Aufruf erst nach Bestätigung durch die Person ausführen? */
  requiresConfirmation(functionName: string): boolean {
    return this.#byFunction.get(functionName)?.confirm ?? false;
  }

  /** Verändert das Tool womöglich etwas? (Ohne readOnlyHint des Servers: ja.) */
  mayMutate(functionName: string): boolean {
    return this.#byFunction.get(functionName)?.tool.readOnly !== true;
  }

  /** Gibt es Tools, die womöglich etwas verändern? */
  get hasMutatingTools(): boolean {
    return [...this.#byFunction.values()].some((e) => e.tool.readOnly !== true);
  }

  /** Gibt es überhaupt Tools mit Bestätigungspflicht? */
  get hasConfirmedTools(): boolean {
    return [...this.#byFunction.values()].some((e) => e.confirm);
  }

  /** Passen die Argumente nicht zum Schema des Tools, eine Fehlermeldung fürs Modell (siehe `argumentProblem`). */
  argumentProblem(functionName: string, args: Record<string, unknown>): string | undefined {
    const entry = this.#byFunction.get(functionName);
    return entry ? argumentProblem(entry.tool.inputSchema, args) : undefined;
  }

  ref(functionName: string): McpToolRef | undefined {
    const entry = this.#byFunction.get(functionName);
    if (!entry) return undefined;
    const { server, tool } = entry;
    return {
      serverId: server.id,
      serverSlug: server.slug,
      serverName: server.name,
      toolName: tool.name,
      ...(tool.title ? { title: tool.title } : {}),
      description: tool.description,
      tokenKeys: confirmationTokenKeys(tool.inputSchema),
    };
  }

  #client(server: McpServerRuntime): Promise<Client> {
    let client = this.#clients.get(server.id);
    if (!client) {
      client = this.#connect(server.connection).then((c) => c.client);
      // Fehlgeschlagene Verbindungen nicht cachen, damit ein zweiter Aufruf neu versuchen kann
      client.catch(() => this.#clients.delete(server.id));
      this.#clients.set(server.id, client);
    }
    return client;
  }

  /** Führt ein Tool aus. Fehler werden als Text an das Modell zurückgegeben, nicht geworfen. */
  async call(functionName: string, rawArguments: string): Promise<string> {
    const entry = this.#byFunction.get(functionName);
    if (!entry) return `Unbekanntes Tool: ${functionName}`;
    const { server, tool } = entry;
    const started = Date.now();
    let args: Record<string, unknown> = {};
    try {
      const parsed = rawArguments.trim() ? JSON.parse(rawArguments) : {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
    } catch {
      this.log.push({ name: tool.name, server: server.slug, ok: false, ms: 0 });
      return "Die Tool-Argumente waren kein gültiges JSON. Bitte erneut mit gültigen Argumenten aufrufen.";
    }
    try {
      const client = await this.#client(server);
      const result = await client.callTool({ name: tool.name, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS });
      this.log.push({ name: tool.name, server: server.slug, ok: !result.isError, ms: Date.now() - started });
      return formatToolResult(result);
    } catch (err) {
      this.log.push({ name: tool.name, server: server.slug, ok: false, ms: Date.now() - started });
      return `Das Tool „${tool.name}“ von ${server.name} konnte nicht ausgeführt werden: ${describeMcpError(err)}`;
    }
  }

  async close(): Promise<void> {
    const clients = [...this.#clients.values()];
    this.#clients.clear();
    await Promise.allSettled(clients.map(async (c) => (await c).close()));
  }
}

// ---- Datenbank ------------------------------------------------------------------------

type McpServerRow = {
  id: string;
  slug: string;
  name: string;
  url: string;
  transport: McpTransportMode;
  headers: McpHeader[];
  hostIp: string;
  ignoreTlsErrors: boolean;
  enabledTools: string[] | null;
  confirmMode: ConfirmMode;
  confirmOverrides: Record<string, boolean>;
  tools: McpToolInfo[];
};

export const filterEnabledTools = (tools: McpToolInfo[], enabled: string[] | null): McpToolInfo[] =>
  enabled === null ? tools : tools.filter((t) => enabled.includes(t.name));

/** Lädt die aktiven MCP-Server eines Agenten (ohne Verbindung aufzubauen). */
export async function loadAgentToolbox(sql: Sql, secrets: SecretBox, agentId: string, opts: { reserved?: string[] } = {}): Promise<McpToolbox> {
  const rows = await sql<McpServerRow[]>`
    select s.id, s.slug, s.name, s.url, s.transport, s.headers, s.host_ip, s.ignore_tls_errors, s.enabled_tools, s.confirm_mode, s.confirm_overrides, s.tools
    from agent_mcp_servers x join mcp_servers s on s.id = x.server_id
    where x.agent_id = ${agentId} and s.enabled
    order by s.slug`;
  if (rows.length === 0) return McpToolbox.empty();
  const servers = rows.map((r) => ({
    id: r.id,
    slug: r.slug,
    name: r.name,
    connection: { url: r.url, transport: r.transport, headers: decryptHeaders(secrets, r.headers), hostIp: r.hostIp, ignoreTlsErrors: r.ignoreTlsErrors },
    tools: filterEnabledTools(r.tools, r.enabledTools),
    confirm: { mode: r.confirmMode, overrides: r.confirmOverrides ?? {} },
  }));
  return new McpToolbox(servers, opts);
}

export const encryptHeaders = (secrets: SecretBox, headers: McpHeader[]): McpHeader[] =>
  headers.map((h) => ({ name: h.name, value: secrets.encrypt(h.value) }));

export const decryptHeaders = (secrets: SecretBox, headers: McpHeader[]): McpHeader[] =>
  (headers ?? []).map((h) => ({ name: h.name, value: secrets.decrypt(h.value) }));

/** Für die API: Header-Werte werden nie im Klartext ausgeliefert. */
export const maskHeaders = (headers: McpHeader[]): McpHeader[] => (headers ?? []).map((h) => ({ name: h.name, value: maskSecret(h.value) }));

/**
 * Übernimmt maskierte Header-Werte (••••••••) aus der bisherigen Konfiguration (Abgleich über den Namen,
 * ohne Groß-/Kleinschreibung). `previous` ist entschlüsselt.
 */
export function mergeHeaders(incoming: McpHeader[], previous: McpHeader[]): McpHeader[] {
  return incoming
    .filter((h) => h.name.trim())
    .map((h) => {
      const old = previous.find((p) => p.name.toLowerCase() === h.name.trim().toLowerCase());
      return { name: h.name.trim(), value: keepSecret(h.value, old?.value ?? "") };
    });
}
