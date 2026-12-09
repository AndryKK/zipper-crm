// Local, file-based backup/restore for every table in the shared Supabase
// Postgres database (storefronts + this CRM both write to it). Built after
// the 2026-11-23 data-loss incident (~16 tables wiped, cause unconfirmed —
// see Supabase Dashboard > Logs > Postgres Logs) as an INDEPENDENT safety
// net that doesn't depend on Supabase's own dashboard-only scheduled
// backups (those are a full-project restore, not per-table, and weren't
// reachable from this app's own credentials).
//
// Usage:
//   node scripts/db-backup-restore.mjs backup
//   node scripts/db-backup-restore.mjs backup --out="D:\other-location"
//   node scripts/db-backup-restore.mjs list
//   node scripts/db-backup-restore.mjs restore "2026-11-23_15-04-12"
//   node scripts/db-backup-restore.mjs restore "2026-11-23_15-04-12" --confirm
//   node scripts/db-backup-restore.mjs restore "2026-11-23_15-04-12" --confirm --tables=orders,orders_item
//
// SAFE BY DESIGN — won't overload the live DB while it runs:
//   - Talks ONLY to PostgREST via @supabase/supabase-js (the same API the
//     app itself uses), never a raw long-held `pg`/Prisma connection — a
//     backup run never occupies one of the DB's limited direct connection
//     slots that the storefronts/CRM are also competing for.
//   - Paginates every table in small pages (PAGE_SIZE rows at a time, not
//     one giant SELECT *).
//   - Sleeps PAGE_DELAY_MS between every page AND TABLE_DELAY_MS between
//     every table — fully sequential, exactly one request in flight at a
//     time, never parallel across tables.
//   - A failed page is retried with backoff (2s/4s/8s) instead of hammering;
//     a table that still fails is logged and skipped, not fatal to the run.
//   - Read-only. Backing up never writes anything to the database.
//
// RESTORE is intentionally non-destructive:
//   - It only INSERTs/UPSERTs rows from a backup folder back into the live
//     tables (upsert on each row's own `id`, overwriting a live row that
//     has the same id with the backup's values) — it NEVER DELETEs or
//     TRUNCATEs anything. A row that exists live but isn't in the backup
//     is left completely alone.
//   - Defaults to a DRY RUN that only prints what it would do. Nothing is
//     written until you pass --confirm.
//   - Also paginated/throttled the same way as backup, for the same reason.

import "dotenv/config";
import fs from "fs";
import path from "path";

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!SUPABASE_URL || !SERVICE_KEY) {
  console.error("Missing NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY env vars.");
  process.exit(1);
}
const REST_URL = `${SUPABASE_URL.replace(/\/$/, "")}/rest/v1`;
const AUTH_HEADERS = {
  apikey: SERVICE_KEY,
  Authorization: `Bearer ${SERVICE_KEY}`,
};

// Plain `fetch` straight to PostgREST — deliberately NOT @supabase/supabase-js
// here: its client always spins up a Realtime/WebSocket client on
// construction, which throws on a plain `node script.mjs` run under Node 20
// (no native WebSocket outside Next.js's own runtime). A bare fetch is also
// just lighter for a standalone backup script with no other needs.
function parseTotalFromContentRange(res) {
  const cr = res.headers.get("content-range"); // e.g. "0-999/12345" or "0-999/*"
  if (!cr) return null;
  const total = cr.split("/")[1];
  return total === "*" ? null : parseInt(total, 10);
}

const DEFAULT_BACKUP_ROOT = "C:\\avian-code\\zipper-backup";
const PAGE_SIZE = 1000; // rows per request — keeps any single query light
const PAGE_DELAY_MS = 350; // pause between pages of the SAME table
const TABLE_DELAY_MS = 1500; // pause between tables
const MAX_RETRIES = 3;
const UPSERT_BATCH_SIZE = 500; // rows per upsert request during restore

// Every table in prisma/schema.prisma's `@@map(...)`, in FK-safe order
// (parents before children — matters for restore, harmless for backup).
// Regenerate by extracting `model ... @@map("...")` from that file if it
// drifts from this list.
const TABLES = [
  "adm_users", "adm_login_fails", "langs", "currency", "settings", "settings_text",
  "custom_strings", "socials", "core", "measures", "measures_real", "categories",
  "slider", "articles", "articles_photos", "news", "news_photos", "services",
  "managers", "gallery", "users", "users_categories", "users_recover_password",
  "warehouses", "product_groups", "all_filters", "all_filters_filters",
  "all_filters_items", "products", "products_categories", "products_photos",
  "products_photos2", "products_chars", "products_colors", "products_together",
  "products_favourites", "cart", "orders", "orders_item", "orders_returns",
  "docs", "inventory", "inventory_history",
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (const arg of argv) {
    if (arg.startsWith("--")) {
      const [k, v] = arg.slice(2).split("=");
      flags[k] = v ?? true;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function timestampFolderName(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`
  );
}

async function fetchPageWithRetry(table, from, to) {
  const url = `${REST_URL}/${table}?select=*&order=id.asc`;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const res = await fetch(url, {
      headers: {
        ...AUTH_HEADERS,
        Range: `${from}-${to}`,
        "Range-Unit": "items",
        Prefer: attempt === 1 && from === 0 ? "count=exact" : undefined,
      },
    });
    if (res.ok || res.status === 206) {
      const data = await res.json();
      return { data, total: parseTotalFromContentRange(res) };
    }
    const body = await res.text().catch(() => "");
    console.error(`  [${table}] page ${from}-${to} failed (attempt ${attempt}/${MAX_RETRIES}): HTTP ${res.status} ${body.slice(0, 200)}`);
    if (attempt < MAX_RETRIES) await sleep(2000 * attempt);
  }
  throw new Error(`[${table}] page ${from}-${to} failed after ${MAX_RETRIES} attempts`);
}

async function backupTable(table, outDir) {
  const rows = [];
  let from = 0;
  let page = 0;
  let total = null;
  while (true) {
    const to = from + PAGE_SIZE - 1;
    let pageResult;
    try {
      pageResult = await fetchPageWithRetry(table, from, to);
    } catch (e) {
      console.error(`  [${table}] giving up: ${e.message}`);
      return { table, rows: rows.length, pages: page, error: e.message };
    }
    const pageRows = pageResult.data ?? [];
    if (pageResult.total != null) total = pageResult.total;
    rows.push(...pageRows);
    page++;
    console.log(`  [${table}] page ${page} — ${rows.length}/${total ?? "?"} rows`);
    if (pageRows.length < PAGE_SIZE) break; // last page
    from += PAGE_SIZE;
    await sleep(PAGE_DELAY_MS);
  }

  fs.writeFileSync(path.join(outDir, `${table}.json`), JSON.stringify(rows));
  return { table, rows: rows.length, pages: page };
}

async function runBackup(flags) {
  const root = flags.out || DEFAULT_BACKUP_ROOT;
  const folderName = timestampFolderName();
  const outDir = path.join(root, folderName);
  fs.mkdirSync(outDir, { recursive: true });

  console.log(`Backing up ${TABLES.length} tables to ${outDir}`);
  console.log(`(page size ${PAGE_SIZE}, ${PAGE_DELAY_MS}ms between pages, ${TABLE_DELAY_MS}ms between tables — this is deliberately slow)\n`);

  const startedAt = new Date().toISOString();
  const results = [];
  for (const table of TABLES) {
    console.log(`Table: ${table}`);
    const result = await backupTable(table, outDir);
    results.push(result);
    await sleep(TABLE_DELAY_MS);
  }
  const finishedAt = new Date().toISOString();

  const manifest = {
    startedAt,
    finishedAt,
    durationMs: new Date(finishedAt).getTime() - new Date(startedAt).getTime(),
    pageSize: PAGE_SIZE,
    pageDelayMs: PAGE_DELAY_MS,
    tableDelayMs: TABLE_DELAY_MS,
    tables: results,
  };
  fs.writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2));

  console.log("\n=== Backup complete ===");
  console.log(`Folder: ${outDir}`);
  for (const r of results) {
    console.log(`  ${r.table.padEnd(24)} ${String(r.rows).padStart(8)} rows${r.error ? "  ERROR: " + r.error : ""}`);
  }
  const failed = results.filter((r) => r.error);
  if (failed.length) {
    console.log(`\n${failed.length} table(s) had errors — see above. Re-run the backup if any of these matter.`);
  }
}

function listBackups(flags) {
  const root = flags.out || DEFAULT_BACKUP_ROOT;
  if (!fs.existsSync(root)) {
    console.log(`No backup folder at ${root} yet.`);
    return;
  }
  const entries = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).sort();
  if (!entries.length) {
    console.log(`${root} exists but has no backups yet.`);
    return;
  }
  console.log(`Backups under ${root}:`);
  for (const e of entries) {
    const manifestPath = path.join(root, e.name, "manifest.json");
    if (fs.existsSync(manifestPath)) {
      const m = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const totalRows = m.tables.reduce((s, t) => s + (t.rows || 0), 0);
      console.log(`  ${e.name}  (${m.tables.length} tables, ${totalRows} rows total, finished ${m.finishedAt})`);
    } else {
      console.log(`  ${e.name}  (no manifest.json — incomplete run)`);
    }
  }
}

async function upsertBatch(table, rows) {
  const url = `${REST_URL}/${table}?on_conflict=id`;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        ...AUTH_HEADERS,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal",
      },
      body: JSON.stringify(rows),
    });
    if (res.ok) return;
    const body = await res.text().catch(() => "");
    console.error(`  [${table}] upsert batch failed (attempt ${attempt}/${MAX_RETRIES}): HTTP ${res.status} ${body.slice(0, 300)}`);
    if (attempt < MAX_RETRIES) await sleep(2000 * attempt);
    else throw new Error(`[${table}] upsert batch failed after ${MAX_RETRIES} attempts: HTTP ${res.status} ${body.slice(0, 300)}`);
  }
}

async function getLiveCount(table) {
  const res = await fetch(`${REST_URL}/${table}?select=id`, {
    headers: { ...AUTH_HEADERS, Range: "0-0", "Range-Unit": "items", Prefer: "count=exact" },
  });
  return parseTotalFromContentRange(res);
}

async function restoreTable(table, backupDir, confirm) {
  const filePath = path.join(backupDir, `${table}.json`);
  if (!fs.existsSync(filePath)) {
    console.log(`  [${table}] no ${table}.json in this backup — skipping`);
    return { table, rows: 0, skipped: true };
  }
  const rows = JSON.parse(fs.readFileSync(filePath, "utf8"));
  const liveCount = await getLiveCount(table);

  if (!confirm) {
    console.log(`  [DRY RUN] [${table}] would upsert ${rows.length} rows (table currently has ${liveCount ?? "?"} rows live)`);
    return { table, rows: rows.length, dryRun: true };
  }

  console.log(`  [${table}] upserting ${rows.length} rows (table currently has ${liveCount ?? "?"} rows live)...`);
  for (let i = 0; i < rows.length; i += UPSERT_BATCH_SIZE) {
    const batch = rows.slice(i, i + UPSERT_BATCH_SIZE);
    await upsertBatch(table, batch);
    console.log(`  [${table}] upserted ${Math.min(i + UPSERT_BATCH_SIZE, rows.length)}/${rows.length}`);
    await sleep(PAGE_DELAY_MS);
  }
  return { table, rows: rows.length };
}

async function runRestore(positional, flags) {
  const folderArg = positional[0];
  if (!folderArg) {
    console.error('Usage: node scripts/db-backup-restore.mjs restore "<folder-name>" [--confirm] [--tables=t1,t2]');
    process.exit(1);
  }
  const root = flags.out || DEFAULT_BACKUP_ROOT;
  const backupDir = path.isAbsolute(folderArg) ? folderArg : path.join(root, folderArg);
  const manifestPath = path.join(backupDir, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    console.error(`No manifest.json found at ${backupDir} — is this a valid backup folder?`);
    process.exit(1);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const confirm = !!flags.confirm;
  const tableFilter = flags.tables ? String(flags.tables).split(",").map((t) => t.trim()) : null;
  const tablesToRestore = (tableFilter ?? manifest.tables.map((t) => t.table)).filter((t) => TABLES.includes(t));

  console.log(`Restoring from: ${backupDir}`);
  console.log(`Backup was taken: ${manifest.startedAt} — ${manifest.finishedAt}`);
  console.log(`Tables: ${tablesToRestore.join(", ")}`);
  console.log(
    confirm
      ? "MODE: LIVE — this WILL upsert rows into the database (overwriting any live row sharing an id with the backup; never deletes anything not in the backup).\n"
      : "MODE: DRY RUN — nothing will be written. Pass --confirm to actually restore.\n"
  );

  const results = [];
  for (const table of tablesToRestore) {
    const result = await restoreTable(table, backupDir, confirm);
    results.push(result);
    await sleep(TABLE_DELAY_MS);
  }

  console.log(`\n=== Restore ${confirm ? "complete" : "dry run complete"} ===`);
  for (const r of results) {
    console.log(`  ${r.table.padEnd(24)} ${String(r.rows).padStart(8)} rows${r.skipped ? "  (skipped, not in backup)" : ""}`);
  }
}

async function main() {
  const [, , command, ...rest] = process.argv;
  const { positional, flags } = parseArgs(rest);

  if (command === "backup") {
    await runBackup(flags);
  } else if (command === "list") {
    listBackups(flags);
  } else if (command === "restore") {
    await runRestore(positional, flags);
  } else {
    console.log(`Usage:
  node scripts/db-backup-restore.mjs backup
  node scripts/db-backup-restore.mjs list
  node scripts/db-backup-restore.mjs restore "<folder-name>" [--confirm] [--tables=t1,t2]`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error("FATAL:", e.message);
  process.exit(1);
});
