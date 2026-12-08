import { createSql } from "../db.ts";
import { migrate } from "../migrate.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL fehlt");
const sql = createSql({ DATABASE_URL: url }, { max: 1 });
try {
  await migrate(sql);
} finally {
  await sql.end();
}
