import postgres from "postgres";
import type { Env } from "./config.ts";

export type Sql = postgres.Sql;

export function createSql(config: Pick<Env, "DATABASE_URL">, opts: { max?: number } = {}): Sql {
  return postgres(config.DATABASE_URL, {
    max: opts.max ?? 10,
    onnotice: () => {},
    // Nur Spaltennamen (snake_case ↔ camelCase). Bewusst kein `postgres.camel`: Das würde beim Lesen auch die Schlüssel
    // in jsonb-Werten umbenennen (`tool_calls` → `toolCalls`, MCP-Eigenschaft `vm_id` → `vmId`, Tool-Argumente).
    transform: { column: { from: postgres.toCamel, to: postgres.fromCamel } },
  });
}

/** pgvector-Literal aus einem Zahlen-Array. */
export function toVectorLiteral(values: number[]): string {
  return `[${values.join(",")}]`;
}
