import { vectorIndexMode } from "../config.ts";
import type { Sql } from "../db.ts";
import { INDEX_STATE_KEY, notifySettingsChanged, type IndexState } from "../settings.ts";

const LOCK_ID = 0x5a6f726d62;

/**
 * Bringt den Suchindex auf den gewünschten Stand (Embedding-Modell/-Dimension, Sprache der Volltextsuche).
 * - andere Dimension: Vektorspalte und HNSW-Index werden neu angelegt, alle Chunks verworfen
 * - anderes Modell bei gleicher Dimension: Vektoren nicht vergleichbar → alles neu indexieren
 * - andere Sprache: Volltext-Spalte wird neu berechnet (ohne Neuindexierung)
 * Rückgabe `reindex: true` → der Aufrufer muss alle Dokumente neu einreihen.
 */
export async function applySearchIndex(sql: Sql, target: IndexState): Promise<{ reindex: boolean }> {
  if (!/^[a-z_]+$/.test(target.textSearch)) throw new Error("Ungültige Suchsprache");
  if (!Number.isInteger(target.dimensions) || target.dimensions < 1 || target.dimensions > 16000) throw new Error("Ungültige Dimension");
  const [cfg] = await sql`select 1 from pg_ts_config where cfgname = ${target.textSearch}`;
  if (!cfg) throw new Error(`Die Suchsprache „${target.textSearch}“ kennt die Datenbank nicht`);

  const reindex = await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(${LOCK_ID})`;
    const [row] = await tx<{ value: IndexState }[]>`select value from settings where key = ${INDEX_STATE_KEY}`;
    const current = row?.value?.dimensions ? row.value : null;
    let reindex = false;

    if (current?.dimensions !== target.dimensions) {
      const dims = target.dimensions;
      await tx`delete from chunks`;
      await tx.unsafe(`drop index if exists chunks_embedding_idx`);
      await tx.unsafe(`alter table chunks alter column embedding type vector(${dims})`);
      const mode = vectorIndexMode(dims);
      if (mode === "vector") await tx.unsafe(`create index chunks_embedding_idx on chunks using hnsw (embedding vector_cosine_ops)`);
      if (mode === "halfvec") await tx.unsafe(`create index chunks_embedding_idx on chunks using hnsw ((embedding::halfvec(${dims})) halfvec_cosine_ops)`);
      reindex = true;
    } else if (current.model !== target.model) {
      reindex = true;
    }

    if ((current?.textSearch ?? (await currentTextSearch(tx as unknown as Sql))) !== target.textSearch) {
      await tx.unsafe(`alter table chunks drop column tsv`);
      await tx.unsafe(
        `alter table chunks add column tsv tsvector generated always as (
           to_tsvector('${target.textSearch}'::regconfig, coalesce(heading, '') || ' ' || content)) stored`,
      );
      await tx.unsafe(`create index chunks_tsv_idx on chunks using gin (tsv)`);
    }

    if (reindex) await tx`update documents set status = 'pending', content_hash = null, updated_at = now()`;
    await tx`insert into settings (key, value) values (${INDEX_STATE_KEY}, ${tx.json(target)})
             on conflict (key) do update set value = excluded.value`;
    await notifySettingsChanged(tx as unknown as Sql, INDEX_STATE_KEY);
    return reindex;
  });
  return { reindex };
}

/** Liest die Sprache aus der Definition der generierten tsv-Spalte (für Installationen ohne Index-Zustand). */
async function currentTextSearch(sql: Sql): Promise<string | null> {
  const [row] = await sql<{ expr: string }[]>`
    select pg_get_expr(d.adbin, d.adrelid) as expr from pg_attrdef d
    join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum
    where d.adrelid = 'chunks'::regclass and a.attname = 'tsv'`;
  return /'([a-z_]+)'::regconfig/.exec(row?.expr ?? "")?.[1] ?? null;
}
