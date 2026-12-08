/**
 * Minimaler MCP-Server (Streamable HTTP, JSON-Antworten, zustandslos) für Entwicklung und Tests – ohne Abhängigkeiten.
 *  - Tools: get_time (nur lesen), create_ticket (legt ein Fake-Ticket an)
 *  - Ist FAKE_MCP_TOKEN gesetzt, wird "Authorization: Bearer <Token>" verlangt.
 * Start: node tools/fake-mcp.ts  (PORT, FAKE_MCP_TOKEN) → im Dashboard: http://fake-mcp:11600/mcp
 */
import { createServer } from "node:http";

const PORT = Number(process.env.PORT ?? 11600);
const TOKEN = process.env.FAKE_MCP_TOKEN ?? "";
let nextTicket = 1000;

const TOOLS = [
  {
    name: "get_time",
    title: "Uhrzeit",
    description: "Liefert die aktuelle Uhrzeit des Servers",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "create_ticket",
    title: "Ticket anlegen",
    description: "Legt ein Ticket im (Fake-)Ticketsystem an",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Kurze Beschreibung des Problems" },
        priority: { type: "string", enum: ["niedrig", "normal", "hoch"] },
      },
      required: ["title"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
];

type Rpc = { jsonrpc: "2.0"; id?: string | number; method: string; params?: Record<string, unknown> };

function handle(msg: Rpc): unknown {
  switch (msg.method) {
    case "initialize":
      return {
        protocolVersion: (msg.params?.protocolVersion as string) ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "zorma-fake-mcp", version: "0.1.0" },
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools: TOOLS };
    case "tools/call": {
      const name = msg.params?.name;
      const args = (msg.params?.arguments ?? {}) as Record<string, string>;
      if (name === "get_time") return { content: [{ type: "text", text: new Date().toLocaleString("de-DE", { timeZone: "Europe/Berlin" }) }] };
      if (name === "create_ticket") {
        if (!args.title) return { isError: true, content: [{ type: "text", text: "title fehlt" }] };
        return { content: [{ type: "text", text: `Ticket #${nextTicket++} „${args.title}“ (${args.priority ?? "normal"}) angelegt.` }] };
      }
      throw Object.assign(new Error(`Unbekanntes Tool: ${String(name)}`), { code: -32602 });
    }
    default:
      throw Object.assign(new Error(`Methode nicht unterstützt: ${msg.method}`), { code: -32601 });
  }
}

createServer(async (req, res) => {
  if (TOKEN && req.headers.authorization !== `Bearer ${TOKEN}`) {
    res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
    return;
  }
  if (!req.url?.startsWith("/mcp")) return void res.writeHead(404).end();
  // Kein Server-zu-Client-Stream (GET) und keine Sitzungen (DELETE)
  if (req.method !== "POST") return void res.writeHead(405, { allow: "POST" }).end();

  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  let body: Rpc | Rpc[];
  try {
    body = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
    return;
  }
  const requests = (Array.isArray(body) ? body : [body]).filter((m) => m.id !== undefined);
  if (requests.length === 0) return void res.writeHead(202).end(); // nur Benachrichtigungen

  const replies = requests.map((m) => {
    try {
      return { jsonrpc: "2.0", id: m.id, result: handle(m) };
    } catch (err) {
      return { jsonrpc: "2.0", id: m.id, error: { code: (err as { code?: number }).code ?? -32603, message: (err as Error).message } };
    }
  });
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(Array.isArray(body) ? replies : replies[0]));
}).listen(PORT, () => console.log(`Fake-MCP auf http://0.0.0.0:${PORT}/mcp${TOKEN ? " (mit Bearer-Token)" : ""}`));
