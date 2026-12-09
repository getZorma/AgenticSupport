import { z } from "zod";
import type { Sql } from "../db.ts";
import { htmlToText } from "./parse.ts";
import { fetchFor, hostIpSchema, ignoreTlsErrorsSchema } from "../net.ts";
import { indexDocumentText, markDocumentFailed, type IndexDeps } from "./indexer.ts";

export const wikiJsConfigSchema = z.object({
  baseUrl: z.string().url(),
  apiKey: z.string().min(1),
  /** Nur Seiten unterhalb dieses Pfads, z. B. "it/" */
  pathPrefix: z.string().default(""),
  /** Nur diese Sprache, z. B. "de" */
  locale: z.string().optional(),
  /** Optionale feste IP für den Hostnamen der Wiki.js-Adresse (interner DNS). */
  hostIp: hostIpSchema,
  /** Zertifikat des Wikis nicht prüfen (selbstsignierte Zertifikate). */
  ignoreTlsErrors: ignoreTlsErrorsSchema,
});
export type WikiJsConfig = z.infer<typeof wikiJsConfigSchema>;

type PageListItem = { id: number; path: string; locale: string; title: string; updatedAt: string; isPublished: boolean };
type Page = { id: number; path: string; locale: string; title: string; description: string; content: string; contentType: string; updatedAt: string };

/** Minimaler Client für die GraphQL-API von Wiki.js 2.x. */
export class WikiJsClient {
  readonly #config: WikiJsConfig;
  readonly #fetch: typeof fetch;

  constructor(config: WikiJsConfig, fetchImpl?: typeof fetch) {
    this.#config = config;
    this.#fetch = fetchImpl ?? fetchFor(config.baseUrl, config);
  }

  async #query<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const res = await this.#fetch(new URL("/graphql", this.#config.baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.#config.apiKey}` },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error(`Wiki.js antwortete mit ${res.status}`);
    const body = (await res.json()) as { data?: T; errors?: { message: string }[] };
    if (body.errors?.length) throw new Error(`Wiki.js-Fehler: ${body.errors.map((e) => e.message).join("; ")}`);
    if (!body.data) throw new Error("Wiki.js lieferte keine Daten");
    return body.data;
  }

  async listPages(): Promise<PageListItem[]> {
    const data = await this.#query<{ pages: { list: PageListItem[] } }>(
      `query { pages { list(orderBy: UPDATED, limit: 100000) { id path locale title updatedAt isPublished } } }`,
    );
    const prefix = this.#config.pathPrefix.replace(/^\/+/, "");
    return data.pages.list.filter(
      (p) => p.isPublished && p.path.startsWith(prefix) && (!this.#config.locale || p.locale === this.#config.locale),
    );
  }

  async getPage(id: number): Promise<Page> {
    const data = await this.#query<{ pages: { single: Page } }>(
      `query ($id: Int!) { pages { single(id: $id) { id path locale title description content contentType updatedAt } } }`,
      { id },
    );
    return data.pages.single;
  }

  pageUrl(page: { locale: string; path: string }): string {
    return new URL(`/${page.locale}/${page.path}`, this.#config.baseUrl).toString();
  }
}

export function pageToMarkdown(page: Page): string {
  const body = page.contentType === "html" ? htmlToText(page.content) : page.content;
  return page.description ? `${page.description}\n\n${body}` : body;
}

export type SyncResult = { total: number; updated: number; unchanged: number; deleted: number; failed: number };

/**
 * Synchronisiert eine Wiki.js-Quelle: neue/geänderte Seiten indexieren, gelöschte entfernen.
 * Geänderte Seiten werden über updatedAt erkannt; der Inhalts-Hash verhindert unnötige Embeddings.
 */
export async function syncWikiJsSource(deps: IndexDeps, sourceId: string, fetchImpl?: typeof fetch): Promise<SyncResult> {
  const { sql } = deps;
  const [source] = await sql<{ id: string; spaceId: string; config: unknown }[]>`
    select id, space_id, config from sources where id = ${sourceId} and type = 'wikijs'`;
  if (!source) throw new Error(`Wiki.js-Quelle ${sourceId} nicht gefunden`);
  const config = wikiJsConfigSchema.parse(source.config);
  // API-Key liegt verschlüsselt in der Datenbank
  const client = new WikiJsClient({ ...config, apiKey: deps.settings.secrets.decrypt(config.apiKey) }, fetchImpl);
  const result: SyncResult = { total: 0, updated: 0, unchanged: 0, deleted: 0, failed: 0 };

  try {
    const pages = await client.listPages();
    result.total = pages.length;
    const known = new Map(
      (await sql<{ id: string; externalId: string; sourceUpdatedAt: Date | null; status: string }[]>`
        select id, external_id, source_updated_at, status from documents where source_id = ${sourceId}`).map((d) => [d.externalId, d]),
    );

    for (const item of pages) {
      const externalId = String(item.id);
      const existing = known.get(externalId);
      known.delete(externalId);
      const updatedAt = new Date(item.updatedAt);
      if (existing && existing.status === "indexed" && existing.sourceUpdatedAt?.getTime() === updatedAt.getTime()) {
        result.unchanged++;
        continue;
      }
      let documentId = existing?.id;
      try {
        const page = await client.getPage(item.id);
        const text = pageToMarkdown(page);
        const [doc] = await sql<{ id: string }[]>`
          insert into documents (source_id, space_id, external_id, title, uri, mime_type, source_updated_at, status)
          values (${sourceId}, ${source.spaceId}, ${externalId}, ${page.title}, ${client.pageUrl(page)},
                  ${page.contentType === "html" ? "text/html" : "text/markdown"}, ${updatedAt}, 'pending')
          on conflict (source_id, external_id) do update
            set title = excluded.title, uri = excluded.uri, mime_type = excluded.mime_type,
                source_updated_at = excluded.source_updated_at, updated_at = now()
          returning id`;
        documentId = doc!.id;
        const { skipped } = await indexDocumentText(deps, documentId, text);
        if (skipped) result.unchanged++;
        else result.updated++;
      } catch (err) {
        result.failed++;
        if (documentId) await markDocumentFailed(sql, documentId, err);
      }
    }

    // Was nicht mehr im Wiki existiert (oder nicht mehr veröffentlicht ist), wird entfernt.
    const removed = [...known.values()].map((d) => d.id);
    if (removed.length) await sql`delete from documents where id = any(${removed}::uuid[])`;
    result.deleted = removed.length;

    await sql`update sources set last_synced_at = now(), last_error = null where id = ${sourceId}`;
    return result;
  } catch (err) {
    await sql`update sources set last_error = ${err instanceof Error ? err.message : String(err)} where id = ${sourceId}`;
    throw err;
  }
}

