import { createHash } from "node:crypto";
import type { SettingsStore } from "../settings.ts";
import { toVectorLiteral, type Sql } from "../db.ts";
import type { Llm } from "../llm.ts";
import { chunkMarkdown } from "./chunk.ts";

export function contentHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export type IndexDeps = { sql: Sql; llm: Llm; settings: SettingsStore };

/**
 * Indexiert den Text eines Dokuments neu: Chunking → Embeddings → Austausch der Chunks in einer Transaktion.
 * Bleibt der Inhalt gleich (Hash), wird nichts neu berechnet.
 */
export async function indexDocumentText(deps: IndexDeps, documentId: string, text: string): Promise<{ chunks: number; skipped: boolean }> {
  const { sql, llm } = deps;
  const { knowledge } = deps.settings.get();
  const hash = contentHash(text);
  const [doc] = await sql<{ id: string; spaceId: string; title: string; contentHash: string | null; status: string }[]>`
    select id, space_id, title, content_hash, status from documents where id = ${documentId}`;
  if (!doc) throw new Error(`Dokument ${documentId} nicht gefunden`);
  if (doc.contentHash === hash && doc.status === "indexed") return { chunks: 0, skipped: true };

  const chunks = chunkMarkdown(text, { size: knowledge.chunkSize, overlap: Math.min(knowledge.chunkOverlap, Math.floor(knowledge.chunkSize / 2)) });
  // Titel und Überschrift fließen ins Embedding ein, damit kurze Chunks ihren Kontext behalten.
  const embeddings = chunks.length
    ? await llm.embed(chunks.map((c) => [doc.title, c.heading, c.content].filter(Boolean).join("\n")))
    : [];

  await sql.begin(async (tx) => {
    await tx`delete from chunks where document_id = ${documentId}`;
    for (const [i, chunk] of chunks.entries()) {
      await tx`
        insert into chunks (document_id, space_id, ordinal, heading, content, embedding)
        values (${documentId}, ${doc.spaceId}, ${i}, ${chunk.heading}, ${chunk.content}, ${toVectorLiteral(embeddings[i]!)}::vector)`;
    }
    await tx`
      update documents
      set status = 'indexed', error = null, content_hash = ${hash}, indexed_at = now(), updated_at = now()
      where id = ${documentId}`;
  });
  return { chunks: chunks.length, skipped: false };
}

export async function markDocumentFailed(sql: Sql, documentId: string, error: unknown): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  await sql`update documents set status = 'failed', error = ${message.slice(0, 2000)}, updated_at = now() where id = ${documentId}`;
}
