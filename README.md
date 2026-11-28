# CoSpace KB

This is a small internal Bun service for the local CoSpace prototype. It stores Markdown pages in a dedicated TerminusDB database and lets MAS read them through MCP. It is **not** a workflow database or an independently secured public API.

## Run and verify

Use the sibling `cospace` launcher: it provides `TERMINUS_URL`, `TERMINUS_PASSWORD`, a dedicated database volume, and the private network. It sets `MAS_KB_URL` on the corresponding MAS instance. From `cospace`, run `bun run smoke:genesis` for a real DB/MCP round trip and a reopen check. From this package, `bun install --frozen-lockfile` and `bun run typecheck` check the service alone; there is no standalone test suite here.

## Contract and limits

- `GET /pages/<slug>` returns `{ page, revision }` or a 404. The page has a slug, title, and Markdown body. The JSON currently also includes TerminusDB document metadata; clients should not rely on it.
- `GET /search?q=...` returns `{ matches, revision, scanLimited }`. It does a case-insensitive substring scan over the first 500 pages and returns at most 20 slug/title pairs. A negative search result is not proof a page does not exist. There is no index, ranking, or pagination.
- `revision` is the opaque TerminusDB data version of the read (or `null` if the DB omits it). The API cannot fetch an old revision or pin a series of requests to one version. `/health` reports that the service started after bootstrap, not continuous database readiness.
- Only operators write through `cospace space page SPACE SLUG TITLE < PAGE.md`. This replaces the page at that slug, with no compare-and-swap or editor reconciliation. Existing data survives ordinary `node down`/restart with the same volume. There is no built-in schema migration, export, backup or restore.
- The KB HTTP service has no authentication of its own. Keep it on the private space network. MAS has a read-only surface here; the operator CLI uses the backend's database administrator credentials.

For the Genesis target, this covers the storage/read slice only. The seeded home page is not a versioned Genesis seed contract. There are no typed topics, proposals, reviews, or landing records and no linkage between Git and KB revisions.
