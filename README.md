# CoSpace KB

This internal Bun service stores Markdown pages and Genesis task workflow records in TerminusDB.

## Run and verify

The sibling `cospace` launcher provides `TERMINUS_URL`, `TERMINUS_PASSWORD`, a persistent TerminusDB volume, and private networking. The server listens on port `3100` (`KB_PORT` overrides it). For workflow support, set `KB_TASK_TOKEN` on the KB and supply the same secret to the trusted workflow HTTP client. Keep it out of model-facing MCP, prompts, tools, and subprocess environments. All `/tasks` routes, including reads, require `Authorization: Bearer <KB_TASK_TOKEN>` (401 without a valid token, 503 when disabled).

Run `bun install --frozen-lockfile` and `bun run typecheck` from this package. `KB_TEST_DOCKER=1 bun test tasks.integration.test.ts` exercises the HTTP contract against the launcher's pinned TerminusDB Docker image in a disposable container, including a DB and KB restart. The test removes its fixture container and storage. The sibling `cospace` package also has `bun run smoke:genesis` for the main KB/MCP path.

## Main KB reads

- `GET /pages/:slug` → `{ page, revision }` or 404. The page has a slug, title, and Markdown body. Clients should not rely on TerminusDB document metadata.
- `GET /search?q=...` → `{ matches, revision, scanLimited }`. This scans the first 500 pages for a case-insensitive substring and returns at most 20 slug/title pairs. A negative result is not proof a page does not exist.
- `GET /health` reports successful bootstrap, not continuous database readiness.

Main reads stay available without the task token on the private network. In a space without the reviewed task workflow, the operator can replace a main page through `cospace space page SPACE SLUG TITLE < PAGE.md`. In a task-enabled space the launcher sets `KB_TASKS_REQUIRE_REVIEW=1`: main pages change through task merges, so an operator page edit cannot race a merge between Git and TerminusDB.

## Task HTTP contract

IDs are UUIDs. Successful calls below return HTTP 200. Treat revisions as opaque and pass them back unchanged.

| Request | Input | Success |
| --- | --- | --- |
| `GET /tasks/base` | | `{ revision }` for main |
| `PUT /tasks/:id/branch` | `{ base }` | `{ revision }`; creates at the supplied current main revision, or returns the existing task head when retried with the original base |
| `GET /tasks/:id/branch` | | `{ revision }` for the task branch |
| `GET /tasks/:id/pages/:slug` | | `{ page, revision }` scoped to the task branch |
| `GET /tasks/:id/search?q=...` | | `{ matches, revision, scanLimited }` scoped to the task branch |
| `PUT /tasks/:id/pages/:slug` | `{ title, body, expectedRevision }` | `{ revision }`; upserts a page only at the given task head |
| `GET /tasks/:id/diff?base=...&candidate=...` | | `{ changes: [{ slug, before, after }] }` for human review; each side is a full `{ slug, title, body }` or `null` if absent |
| `POST /tasks/:id/merge` | `{ base, candidate }` | `{ revision }` equal to `candidate`; requires main at the task's original base and the task branch at the exact reviewed candidate, which must descend from or equal base |
| `GET /tasks/:id/merge?base=...&candidate=...` | | `{ revision }` for that exact merge if applied, otherwise 404 |
| `GET /tasks` | | `{ tasks: [...] }`; all current workflow records, unordered |
| `GET /tasks/:id` | | `{ task }` or 404 |
| `PUT /tasks/:id` | `{ task: { id, version, ... }, expectedVersion }` | `{ task }`; `expectedVersion: null` creates, otherwise it must equal the stored version and the submitted version must advance by one |

The diff requires both main and the task's original base to match `base`, and the task head to match `candidate`. It verifies the versions of the page snapshots and checks both heads again before returning the preview. It returns 409 if either head has moved, and lists only changed pages, ordered by slug. If either snapshot exceeds 500 pages or 8 MiB of JSON, or the resulting JSON exceeds 1 MiB, the diff returns 413 without partial results. Submit the same `base` and `candidate` to merge so the merge can recheck them at approval time.

The merge and its receipt are written in one repository transaction. A successful merge can be replayed or looked up after either branch moves or the service restarts. One merge is recorded per task, including no-op merges. Workflow records live in the separate `knowledge_tasks` database: creating or checkpointing a record does not change any knowledge revision. Branches and records can be created independently.

Errors use `{ error }`: 400 for invalid input, 404 for missing branches/pages/records/receipts, 409 for stale revisions or versions and conflicting branch or merge requests, 413 for an oversized diff or a task record over 1 MiB, and 502 for backend failure. Page limits match the operator CLI: a nonempty title up to 200 characters and a nonempty Markdown body up to 64 Ki characters. A task version is a nonnegative safe integer.

## Operational limits

Run one KB service per TerminusDB instance and route all writes through it, including operator page edits. The pinned TerminusDB can acknowledge concurrent transactions against the same starting data version; the KB serializes supported writes and also sends a database version guard. Concurrent direct TerminusDB mutations or multiple KB writers bypass that serialization and are unsupported. Task branch base and merge receipts are reserved branch refs in the knowledge repository; do not edit or delete them directly. Task state and refs survive restarts with the same TerminusDB volume. There is no branch or record deletion, rebase, historical page read, or pagination API.
