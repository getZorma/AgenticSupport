/**
 * Migration 022: camelCase-Schlüssel in mcp_servers.confirm_overrides werden auf den echten Toolnamen zurückgesetzt.
 * Läuft nur mit ZORMA_TEST_DATABASE_URL (Wegwerf-Datenbank mit pgvector, siehe computers.db.test.ts).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createSql, type Sql } from "../src/db.ts";
import { migrate } from "../src/migrate.ts";

const url = process.env.ZORMA_TEST_DATABASE_URL;
const skip = url ? false : "ZORMA_TEST_DATABASE_URL nicht gesetzt";
const tag = randomUUID().slice(0, 8);
let sql: Sql;
let repair = "";

before(async () => {
  if (!url) return;
  sql = createSql({ DATABASE_URL: url }, { max: 2 });
  await migrate(sql, () => {});
  repair = await readFile(new URL("../migrations/022_confirm_overrides_reparatur.sql", import.meta.url), "utf8");
});

after(async () => {
  if (!sql) return;
  await sql`delete from mcp_servers where slug like ${`%-${tag}`}`;
  await sql.end({ timeout: 2 });
});

const tools = (...names: string[]) => names.map((name) => ({ name, description: "", inputSchema: {} }));
async function server(key: string, toolNames: string[], overrides: Record<string, boolean>): Promise<string> {
  const [row] = await sql<{ id: string }[]>`
    insert into mcp_servers (slug, name, url, tools, confirm_overrides)
    values (${`${key}-${tag}`}, ${key}, 'http://mcp.test', ${sql.json(tools(...toolNames) as never)}, ${sql.json(overrides)}) returning id`;
  return row!.id;
}
const overridesOf = async (id: string) => (await sql<{ confirmOverrides: Record<string, boolean> }[]>`select confirm_overrides from mcp_servers where id = ${id}`)[0]!.confirmOverrides;

test("camelCase-Schlüssel in confirm_overrides werden auf den Toolnamen zurückgesetzt – idempotent, nur bei eindeutigem Treffer", { skip }, async () => {
  const broken = await server("kaputt", ["create_ticket", "delete_ticket", "list_tickets"], { createTicket: true, delete_ticket: false, listTickets: false });
  const clean = await server("sauber", ["create_ticket"], { create_ticket: true });
  // Kein passendes Tool (Tool inzwischen entfernt): bleibt unverändert
  const orphan = await server("verwaist", ["list_tickets"], { removedTool: true });
  // Der echte Name ist schon belegt: der vorhandene Eintrag gewinnt, der camelCase-Schlüssel bleibt stehen
  const clash = await server("doppelt", ["create_ticket"], { create_ticket: false, createTicket: true });
  // Zwei Tools mit gleicher camelCase-Form (x_y und x_Y): nicht eindeutig, nichts raten
  const ambiguous = await server("mehrdeutig", ["x_y", "x_Y"], { xY: true });
  const none = await server("leer", ["create_ticket"], {});

  await sql.unsafe(repair);
  assert.deepEqual(await overridesOf(broken), { create_ticket: true, delete_ticket: false, list_tickets: false });
  assert.deepEqual(await overridesOf(clean), { create_ticket: true });
  assert.deepEqual(await overridesOf(orphan), { removedTool: true });
  assert.deepEqual(await overridesOf(clash), { create_ticket: false, createTicket: true });
  assert.deepEqual(await overridesOf(ambiguous), { xY: true });
  assert.deepEqual(await overridesOf(none), {});

  // Zweiter Lauf ändert nichts
  const snapshot = await sql`select id, confirm_overrides, updated_at from mcp_servers where slug like ${`%-${tag}`} order by slug`;
  await sql.unsafe(repair);
  assert.deepEqual(await sql`select id, confirm_overrides, updated_at from mcp_servers where slug like ${`%-${tag}`} order by slug`, snapshot);
});
