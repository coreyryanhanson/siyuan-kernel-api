# Changelog

## [Unreleased]

## [0.8.0] - 2026-12-29

### Breaking Changes

- **Node floor raised to 22.22.1** — Node 20 is past end of life (April 2026),
  and the dev toolchain requires 22.22.1.
- `updateBlock()`'s optional `lockType` is now `boolean` (was `string`); the
  kernel's request decoder rejects strings.
- `listInvalidBlockRefs()` now returns `SearchResult` (was
  `SearchResult | null`); a successful kernel response is always a page object.
- `ChildBlock` is now a typed row (`id`, `type`, optional `subType`/`content`/
  `markdown`) instead of a bare `Record<string, unknown>`.

### Added

- `createDocByParent(params)` — `/api/filetree/createDocByParent`: ID-addressed
  document creation with an exact five-key request body (always serializes the
  required nullable `parentID`, sends no `dataType` or unknown fields),
  `{ id, document }` response typing, and exported `DocumentPath` /
  `DocumentCreateFailure` shapes.
- `getNotebookConf(id)` — `/api/notebook/getNotebookConf` with typed
  `NotebookConfData` / `DocumentCapabilities` (`documentCapabilities` is
  admin-only).
- `getBlockAttrs(id)` — `/api/attr/getBlockAttrs`: reads a block's stored IAL
  attributes as a non-null `BlockAttrs` map (`{}` for unknown/unindexed ids
  outside reader contexts).
- `setBlockAttrs(id, attrs)` — `/api/attr/setBlockAttrs`: merge-patch write
  (`BlockAttrPatch`; `null` or empty/whitespace-only removes, absent keys
  untouched; never retried).

## [0.7.0] - 2026-12-27

### Added

- `SiYuanApiError.data` exposes a rejection envelope's `data`
  (`createDocWithMd`'s `reason`, `renameDocByID`'s `closeTimeout`).

### Changed

- Non-2xx rejection envelopes surface as `SiYuanApiError` with the kernel's
  `code`/`msg`/`data` instead of status only; retry policy is unchanged.
- `transact()`'s monotonic `reqId` is shared across all client instances in a
  process, preventing same-millisecond ties.
- `fullTextSearch()`, `createDocWithMarkdown()`, and `listInvalidBlockRefs()`
  forward only their documented fields.

### Fixed

- A response body stream that breaks mid-transfer follows the transport error
  policy: reads retry once then throw `SiYuanNetworkError` with the `cause`;
  writes throw `SiYuanNetworkError` without retrying. Malformed JSON from a
  complete body remains `SiYuanApiError`.

## [0.6.0] - 2026-10-21

### Added

- `transact(transactions)` — `/api/transactions`: enqueues kernel transactions
  of block ops in array order. Each array element is its own atomic unit — the
  kernel commits and rolls them back independently, so pass a single element for
  all-or-nothing across ops. Also exports the `Transaction` and
  `TransactionOperation` payload types (the kernel's request element and
  post-commit echo are one type; `Transaction` declares the optional
  `undoOperations` field for opt-in editor undo-log entries).

## [0.5.0] - 2026-10-14

### Added

- `getHPathByID(id)` — `/api/filetree/getHPathByID`: the hpath of the block id's
  containing doc, from the live tree (fresh immediately after rename); unknown
  or invalid ids surface as `SiYuanApiError` (`code: -1`).

## [0.4.0] - 2026-10-13

### Changed

- **Breaking:** renamed the keyword-search client method `search()` →
  `fullTextSearch()` — the method wraps `/api/search/fullTextSearchBlock` with
  `method: 0` (keyword), and the generic name would collide with a semantic
  sibling endpoint (`/api/search/semanticSearchBlock`) at a later version. No
  behavior change; `types`/`orderBy`/`groupBy` remain omitted.
- `listInvalidBlockRefs` against kernel 3.8.6: an out-of-range `page` now
  surfaces as `SiYuanApiError` instead of resolving `null` — the kernel's
  far-page response changed shape (details in the `listInvalidBlockRefs` docs).
  Callers that branched on a `null` far-page to stop paginating must catch the
  error instead; a page at the exact-multiple boundary still returns an empty
  page object.

## [0.3.1] - 2026-09-15

### Fixed

- Type declarations widened under `exactOptionalPropertyTypes` —
  `SiYuanApiError.code`/`.msg` and `SiYuanRateLimitError.retryAfterSeconds` are
  now `T | undefined` instead of bare-optional `T?`. Consumers compiling the
  shipped `.ts` sources with that strict flag (the package has no build step, so
  its source compiles inside the consumer's program) hit TS2412 on the
  error-class constructors otherwise. No runtime effect; consumers without the
  flag see no difference.

## [0.3.0] - 2026-09-14

### Added

- **Encrypted-notebook endpoints** — `createEncryptedNotebook(name, password)`
  (the encrypted counterpart of `createNotebook`; requires workspace encryption
  to already be enabled, and the created notebook comes back mounted and
  unlocked — a mount failure re-locks the box, so the notebook may remain
  created but locked), `unlockAndOpenNotebook(id, password)` (the recovery path
  out of the locked state that makes `openNotebook` fail with the lease error; a
  wrong password is rejected only on a locked box — an already-unlocked box
  re-mounts without re-verifying the password), and
  `getEncryptedNotebookStatus()` (the family's state read: `enabled`, lifecycle
  `state`, `count`, and per-box rows; works in read-only workspaces, and a row's
  `name` is empty for a box that is not mounted/unlocked). Locking an encrypted
  notebook is already `closeNotebook(id)`'s job.
- `SiYuanTimeoutError` now exposes `timeoutMs`, the per-attempt budget that
  elapsed — symmetric with `SiYuanRateLimitError.retryAfterSeconds`, so callers
  can log it for the same reason.

### Changed

- **Breaking:** `listNotebooks()` now returns the wire-faithful envelope
  `{ boxDocEnabled, notebooks }` instead of unwrapping and discarding the flag —
  `boxDocEnabled` is the only way to read a notebook's `subFileCount` (the
  kernel computes it to 0 whenever the workspace's box-doc setting is off or the
  notebook is closed). `NotebookInfo` gains typed `subFileCount` with the
  zero-value caveat: it is meaningful only when `boxDocEnabled` is on and the
  notebook is open (it is also 0 for an empty or unreadable notebook), and the
  single-row creates (`createNotebook`/`createEncryptedNotebook`) carry no
  envelope flag. On kernels older than v3.7.3 both keys are absent from the wire
  (`undefined` at runtime; falsy = off is the correct reading there).
- **Breaking:** `query()` dropped its `mode` parameter — the signature is now
  `query(stmt)`. The parameter had exactly one legal value for TypeScript
  callers and the wire body still sends `mode: "readonly"` either way, so wire
  behavior is unchanged; callers that explicitly passed the second argument must
  drop it. Readonly is now the contract, not the default: `"readonly"` is the
  only mode the kernel validates for read-only safety, and the unvalidated modes
  offer a silent-corruption path against the derived SQLite index (raw SQL
  writes diverge from the source-of-truth `.sy` documents and are reverted by
  the next reindex or sync, reporting success all the while).
- Guarded-unwrap failures in `listNotebooks()`, `createNotebook()`, and
  `createEncryptedNotebook()` throw `SiYuanApiError` with `code: undefined`
  instead of the misleading `code: 0` — the kernel _did_ report success there;
  the failure was client-side, so a handler branching on `err.code === 0` routed
  it into the success/soft path. Breaking only for callers that match
  `err.code === 0` on these errors. The guards now also catch a nested JSON
  `null` field (not just a missing one). As part of the same change,
  `SiYuanApiError`'s message includes its `msg` text even when `code` is
  `undefined` (previously such errors dropped the diagnostic text); the only
  messages that change shape are the three guarded-unwrap errors themselves,
  which drop `, code 0` while keeping their `msg`.

### Fixed

- `query()` resolves `[]` instead of `null` when the kernel flushes a `code: 0`
  / `data: null` success envelope, so a nil result can no longer surface as
  `null` against the non-nullable array signature (a latent `TypeError` at the
  call site).

## [0.2.0] - 2026-09-14

### Added

- **Notebook lifecycle and doc-rename endpoints** — `createNotebook(name)`
  (returns the new notebook row, symmetric with `listNotebooks()`),
  `removeNotebook(id)`, `renameNotebook(id, name)`, `openNotebook(id)` /
  `closeNotebook(id)` (the recovery path for writing into a notebook closed in
  the UI, which fails kernel-side with `ErrBoxClosed`), and
  `renameDocByID(id, title)` (updates the hpath's last segment; renaming the box
  doc renames the notebook when box-doc is enabled). An empty or whitespace-only
  name gets the kernel's default "untitled" name. Also
  `listInvalidBlockRefs({page?, pageSize?})`, the only detection route for block
  references orphaned by `removeDocByID`/`deleteBlock`: a paginated read (kernel
  defaults 1/32, `page` is 1-based) that resolves `null` for a page past the
  kernel's range and an empty page at the exact-multiple boundary.

### Changed

- **Breaking:** `SearchBlock` gained a required `content: string` field; the
  kernel always sets it. Only consumers that construct `SearchBlock` literals
  (test fixtures, mocks) are affected.
- `search()` accepts optional `page` and `pageSize` (kernel defaults 1/32;
  `page` is 1-based). 0.1.0 required `pageSize` and never sent `page`, so every
  search was silently page 1 and `pageCount` pages ≥ 2 were unreachable through
  the typed client.

### Fixed

- `listNotebooks()` and `createNotebook()` throw a typed `SiYuanApiError`
  instead of a raw `TypeError` if the kernel returns a `code: 0` / `data: null`
  envelope, so every error extends `SiYuanKernelError`.
- A response body that stalls past the 30 s timeout now surfaces as
  `SiYuanTimeoutError` (retried once on reads) instead of `SiYuanApiError`.

## [0.1.0] - 2026-09-12

### Added

- **Initial release of `siyuan-kernel-api`** — a typed, zero-runtime-dependency
  client for the [SiYuan](https://github.com/siyuan-note/siyuan) kernel HTTP
  API. Ships raw `.ts` sources with no build step (`main`/`types` point directly
  at `index.ts`), uses native `fetch` only, and is deliberately policy-free:
  base URL and API token are injected per constructor, and the client holds no
  pinned version constant, no write gate, and no result budgets — all policy
  (version gating, budgets, scoping) belongs to the caller. Types are
  hand-rolled over only the fields the methods consume, with unknown kernel
  fields passed through via `Record<string, unknown>` intersections.
- **Endpoint surface** — `getVersion()`, `listNotebooks()`, `query(stmt)`
  (always sends `mode: "readonly"`, kernel-enforced via
  `sqlite3_stmt_readonly`), `search({query, paths, pageSize})` (hardcoded
  keyword `method: 0`; the admin-only `method: 2` SQL search is not exposed, so
  raw SQL is reachable only through `query()`), `exportMarkdown(id)`,
  `getChildBlocks(id)`, `createDocWithMarkdown()`, `insertBlock()` /
  `appendBlock()` / `updateBlock()` / `deleteBlock()` / `moveBlock()`,
  `removeDocByID()`, and `moveDocsByID()`.
- **Content writes always send `dataType: "markdown"`.** The kernel's block
  write endpoints silently no-op (`code: 0`, `data: null`) when the field is
  missing, so it is hardcoded rather than exposed. For the same reason
  `createDocWithMarkdown`'s `tags` parameter is typed as a plain string — an
  array would panic into the same silent no-op.
- **Total error hierarchy under `SiYuanKernelError`.** Callers branch with
  `instanceof`: `SiYuanAuthError` (HTTP 401/403), `SiYuanRateLimitError` (HTTP
  429, carrying `retryAfterSeconds` from `Retry-After`), `SiYuanTimeoutError`,
  `SiYuanNetworkError` (with `cause`), and `SiYuanApiError` (any other non-2xx,
  or a 2xx whose body is not a valid `code`/`msg`/`data` envelope with
  `code === 0`). `SiYuanRateLimitError` is a _sibling_ of `SiYuanAuthError`,
  never a subclass: the kernel's per-IP auth throttle can return 429 with a
  perfectly correct token, so the error never tells the caller to fix the token.
- **Built-in retry and timeout policy.** Every attempt carries a hard 30 s
  timeout. 401/403/429 are never retried — the kernel rate-locks IPs after
  repeated bad-token attempts, so retrying with a bad token locks the caller out
  entirely. Reads get a single retry on network error, timeout, or 5xx; writes
  are never retried.
- **Opt-in live integration suite** (`integration.si.test.ts`), enabled with
  `SIYUAN_INTEGRATION=1` plus `SIYUAN_BASE_URL` / `SIYUAN_API_TOKEN`, with a
  separate `SIYUAN_INTEGRATION_THROTTLE=1` opt-in for the 429 throttle case (it
  locks the caller's IP out of the kernel). Pins the two endpoints absent from
  SiYuan's API.md — `/api/search/fullTextSearchBlock` and `mode: "readonly"` on
  `/api/query/sql` — whose behavior is nonetheless backed by kernel functions
  SiYuan's own MCP server relies on.
