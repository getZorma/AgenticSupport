import { vectorIndexMode } from "../config.ts";
import type { SettingsStore } from "../settings.ts";
import { toVectorLiteral, type Sql } from "../db.ts";
import type { Llm } from "../llm.ts";

export type SearchHit = {
  chunkId: string;
  documentId: string;
  title: string;
  uri: string | null;
  heading: string | null;
  content: string;
  spaceSlug: string;
  spaceName: string;
  score: number;
};

export type SearchDeps = { sql: Sql; llm: Llm; settings: SettingsStore };

const RRF_K = 60;
const CANDIDATES = 40;

/**
 * Hybride Suche (Vektor + Volltext, fusioniert per Reciprocal Rank Fusion).
 * WICHTIG: `spaceIds` ist die bereits berechnete Rechte-Schnittmenge – die Suche filtert hart darauf.
 */
export async function searchKnowledge(deps: SearchDeps, query: string, spaceIds: string[], limit: number): Promise<SearchHit[]> {
  if (spaceIds.length === 0 || !query.trim()) return [];
  const { sql, llm } = deps;
  const index = deps.settings.get().index;
  if (!index) return []; // Embedding-Modell noch nicht eingerichtet
  const [embedding] = await llm.embed([query]);
  const vec = toVectorLiteral(embedding!);
  const dims = index.dimensions;
  // Der Ausdruck muss zum Index aus der Migration passen, sonst greift der HNSW-Index nicht.
  const distanceSql =
    vectorIndexMode(dims) === "halfvec"
      ? `c.embedding::halfvec(${dims}) <=> $1::halfvec(${dims})`
      : `c.embedding <=> $1::vector`;

  return sql.begin(async (tx) => {
    // pgvector ≥ 0.8: bei gefilterten HNSW-Suchen weiterscannen, bis genug Treffer da sind
    await tx.unsafe(`set local hnsw.iterative_scan = relaxed_order`).catch(() => {});
    const rows = await tx.unsafe<SearchHit[]>(
      `
      with
      vec as (
        select c.id, row_number() over (order by ${distanceSql}) as r
        from chunks c
        where c.space_id = any($2::uuid[])
        order by ${distanceSql}
        limit ${CANDIDATES}
      ),
      fts as (
        select c.id, row_number() over (order by ts_rank_cd(c.tsv, q) desc) as r
        from chunks c, websearch_to_tsquery($3::regconfig, $4) q
        where c.space_id = any($2::uuid[]) and c.tsv @@ q
        order by ts_rank_cd(c.tsv, q) desc
        limit ${CANDIDATES}
      ),
      fused as (
        select id, sum(1.0 / (${RRF_K} + r)) as score
        from (select * from vec union all select * from fts) x
        group by id
      )
      select c.id::text as chunk_id, d.id as document_id, d.title, d.uri, c.heading, c.content,
             s.slug as space_slug, s.name as space_name, f.score::float8 as score
      from fused f
      join chunks c on c.id = f.id
      join documents d on d.id = c.document_id
      join knowledge_spaces s on s.id = c.space_id
      order by f.score desc
      limit $5`,
      [vec, spaceIds, index.textSearch, query, limit],
    );
    return rows;
  }) as Promise<SearchHit[]>;
}
