#!/usr/bin/env node
/** Apply db/migrations/0066_retainer_term_payments.sql. DRY RUN unless --apply is passed. */
import fs from "node:fs";
import { neon } from "@neondatabase/serverless";
const FILE = "db/migrations/0066_retainer_term_payments.sql";
const raw = fs.readFileSync(".env.production.vercel", "utf8");
const m = raw.match(/^DATABASE_URL=(.*)$/m);
if (!m) throw new Error("DATABASE_URL missing");
const sql = neon(m[1].trim().replace(/^["']|["']$/g, ""));
const statements = fs.readFileSync(FILE, "utf8")
  .split("\n").filter((l) => !l.trim().startsWith("--")).join("\n")
  .split(";").map((s) => s.trim()).filter(Boolean);
if (statements.length !== 1) { console.error(`✖ expected 1 statement, parsed ${statements.length}`); process.exit(1); }
if (!process.argv.includes("--apply")) {
  console.log(`DRY RUN. Would run:\n  ${statements[0]}\nRe-run with --apply to execute.`);
  process.exit(0);
}
await sql.query(statements[0]);
const c = await sql`SELECT data_type, is_nullable FROM information_schema.columns WHERE table_name='proposals' AND column_name='term_payments'`;
if (c.length !== 1 || c[0].data_type !== "integer" || c[0].is_nullable !== "YES") { console.error("✖ verification failed", c); process.exit(1); }
console.log("✔ proposals.term_payments (integer, nullable)");
