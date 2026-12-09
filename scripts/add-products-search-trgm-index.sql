-- Speeds up zipper-new-shop's search-as-you-type endpoint
-- (src/app/api/search/suggestions/route.ts -> searchSuggestions() in
-- src/lib/queries.ts), which matches a typed query against
-- title/main_title/pcode via `ILIKE '%term%'` — a leading wildcard, which
-- a plain btree index can't use at all, forcing a full sequential scan of
-- `products` on every keystroke. Purely additive: a new index on existing
-- columns, no table/column/relation change, nothing else in any of the
-- three sites that share this database reads or depends on it existing —
-- safe to skip or roll back (DROP INDEX) with zero effect on anything else.
--
-- pg_trgm's GIN index supports ILIKE '%term%' (and plain '=') efficiently;
-- confirm the extension is enabled first (Supabase projects usually have
-- it available, but not necessarily turned on for this schema).
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS idx_products_title_trgm
  ON products USING gin (title gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_products_main_title_trgm
  ON products USING gin (main_title gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_products_pcode_trgm
  ON products USING gin (pcode gin_trgm_ops);

-- Apply once via the Supabase SQL editor (this project's harness won't run
-- DDL against the shared production database directly — see this
-- repo's own create-dashboard-chart-function.sql for the same note).
