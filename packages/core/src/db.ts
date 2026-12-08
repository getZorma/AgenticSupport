import postgres from "postgres";
import type { Env } from "./config.ts";

export type Sql = postgres.Sql;

export function createSql(config: Pick<Env, "DATABASE_URL">, opts: { max?: number } = {}): Sql {
  return postgres(config.DATABASE_URL, {
    max: opts.max ?? 10,
    onnotice: () => {},
    transform: postgres.camel,
  });
}

/** pgvector-Literal aus einem Zahlen-Array. */
export function toVectorLiteral(values: number[]): string {
  return `[${values.join(",")}]`;
}
