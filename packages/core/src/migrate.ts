import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Sql } from "./db.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const LOCK_ID = 0x5a6f726d61; // "Zorma"

/**
 * Platzhalter der Erstmigration. Die Vektorspalte startet ohne feste Dimension; sobald im Dashboard ein
 * Embedding-Modell eingerichtet wird, legt applySearchIndex() Dimension und HNSW-Index fest.
 */
export function renderMigration(source: string): string {
  return source
    .replaceAll("vector({{EMBEDDING_DIMENSIONS}})", "vector")
    .replaceAll("{{TEXT_SEARCH_CONFIG}}", "german")
    .replaceAll("{{EMBEDDING_INDEX}}", "-- HNSW-Index entsteht beim Einrichten des Embedding-Modells");
}

/** Wendet ausstehende Migrationen an und legt Standarddaten an. Idempotent. */
export async function migrate(sql: Sql, log: (msg: string) => void = console.log): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(${LOCK_ID})`;
    await tx`create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())`;
    const applied = new Set((await tx<{ name: string }[]>`select name from schema_migrations`).map((r) => r.name));
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      if (applied.has(file)) continue;
      const source = await readFile(join(MIGRATIONS_DIR, file), "utf8");
      await tx.unsafe(renderMigration(source));
      await tx`insert into schema_migrations (name) values (${file})`;
      log(`Migration angewendet: ${file}`);
    }
    await seed(tx as unknown as Sql, log);
  });
}

async function seed(sql: Sql, log: (msg: string) => void): Promise<void> {
  const [row] = await sql<{ count: number }[]>`select count(*)::int as count from agents`;
  if ((row?.count ?? 0) > 0) return;
  const [space] = await sql<{ id: string }[]>`
    insert into knowledge_spaces (slug, name, description)
    values ('allgemein', 'Allgemein', 'Für alle Mitarbeitenden freigegebenes Wissen')
    on conflict (slug) do update set slug = excluded.slug
    returning id`;
  await sql`
    insert into space_access (space_id, principal_type, permission)
    values (${space!.id}, 'everyone', 'read') on conflict do nothing`;
  await sql`insert into sources (space_id, type, name) values (${space!.id}, 'upload', 'Uploads') on conflict do nothing`;
  const [agent] = await sql<{ id: string }[]>`
    insert into agents (slug, name, description, visibility, instructions)
    values ('assistent', 'Assistent', 'Allgemeiner Assistent mit Zugriff auf das freigegebene Wissen', 'global',
            'Beantworte Fragen freundlich und präzise auf Basis des bereitgestellten Wissens.')
    returning id`;
  await sql`insert into agent_spaces (agent_id, space_id) values (${agent!.id}, ${space!.id})`;
  log(`Standarddaten angelegt: Wissensbereich "allgemein", globaler Agent "assistent"`);
}
