# siyuan-kernel-api

Single-package TypeScript library: a typed, zero-runtime-dependency client for
the SiYuan kernel HTTP API. No build step — the package ships raw `.ts` sources
(`main: ./index.ts`), so every file must stay valid both as source and as
published artifact. Development tooling requires Node >=22.22.1; the published
library supports Node >=20.

## Commands and integration tests

Commands, CI gate, and integration environment: see
[README Development](README.md#development). `tests/integration.si.test.ts` is
opt-in via `SIYUAN_INTEGRATION=1`; the 429-throttle pin additionally needs
`SIYUAN_INTEGRATION_THROTTLE=1` and locks the caller's IP out of the kernel. The
`/api/transactions` probe (`tests/transactions.probe.si.test.ts`) needs
`SIYUAN_INTEGRATION_PROBE=1` and must run alone — its queue measurements must
not race the integration suite's kernel writes.

## Toolchain quirks

- Tool configs and pinned tool versions are owned by the `node-repo-tooling`
  devDependency; change them there and `npx node-repo-tooling sync`. oxfmt owns
  JS/TS (tabs, width 2, print width 80), prettier owns markdown/JSON/YAML, and
  markdownlint-cli2 lints markdown.
- Pre-commit runs lint-staged: `oxfmt` + `oxlint --fix --deny-warnings` on
  staged JS/TS, prettier + markdownlint-cli2 on markdown, prettier on JSON.
- tsconfig has `verbatimModuleSyntax` (use `import type` for type-only imports),
  `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `strict`.
- `check-pack.mjs` uses `--ignore-scripts` deliberately (husky pollutes pack
  JSON otherwise). Don't "fix" that.

## Design constraints (don't undo these)

- **Public-surface census.** `tests/census.test.ts` pins the full prototype
  inventory (public + TS-private methods), and for every public method pins its
  route, POST/auth/content-type headers, exact wire body, and retry count on
  500; a new public method must join the pinned list with a signature-checked
  args/path/body/retry entry, and have its route's kernel-side auth posture
  verified — the census pins the client-side surface, not route tokenlessness.
- **Test ownership.** The census owns route/body/retry pins; per-method unit
  tests own only client-side transformations and validation; live integration
  tests own kernel-contract pins.
- The client is **policy-free**: no version gating, budgets, or scoping — that
  belongs to callers.
- Every error extends `SiYuanKernelError`. `SiYuanRateLimitError` (429) is a
  _sibling_ of `SiYuanAuthError`, never a subclass — a 429 can arrive with a
  correct token.
- Retry policy: never retry 401/403/429 (bad-token retries lock the IP out);
  single retry for network/timeout/5xx on reads only (a non-2xx rejection
  envelope keeps its `code`/`msg`/`data` when the error surfaces); writes are
  never retried; hard 30 s timeout per attempt.
- Block-content writes (`insertBlock`/`appendBlock`/`updateBlock`) always send
  `dataType: "markdown"` — the kernel endpoints silently no-op (`code: 0`,
  `data: null`) without it. `deleteBlock`/`moveBlock` carry no content and send
  no `dataType`; `setBlockAttrs` carries attributes and also sends no
  `dataType`. Content-carrying endpoints that take no `dataType` are
  `createDocWithMarkdown`, `createDocByParent`, and `transact` (its ops are
  block DOM, never markdown).
- `transact()` stamps a strictly monotonic `reqId` per process — the kernel
  FIFOs its transaction queue on exactly that field, so a caller-chosen constant
  would reorder the queue.
- `fullTextSearch()` hardcodes `method: 0`; `method: 2` (SQL search) is
  admin-only and deliberately not exposed — raw SQL goes through `query()` only.
- **Subject-`id` naming rule.** The _subject_ of an operation is always the
  method's `id` parameter (as in `removeDocByID(id)`, `getNotebookConf(id)` —
  posted as `notebook` — `renameNotebook(id, …)`); params that scope an
  operation keep their kernel body field names (as in
  `createDocWithMarkdown({ notebook, … })` and
  `createDocByParent({ notebook, parentID, id, title, markdown })`, where `id`
  is the new document's ID, not an operation subject); display-name params stay
  domain-faithful — a notebook takes `name`, a doc takes `title`.
- **`createDocByParent` strict wire.** The body is always built from the five
  required keys; `parentID` is required and nullable (root creation serializes
  literal `"parentID": null`), and unknown fields are never sent — the kernel's
  strict decoder rejects them. The write path is never retried. Rejection `data`
  has no single shape; callers narrow defensively (see `DocumentCreateFailure`).
- **Encrypted-notebook failure contract.** Every kernel-level rejection across
  the encrypted family (`createEncryptedNotebook`, `unlockAndOpenNotebook`,
  `getEncryptedNotebookStatus`) arrives as an HTTP 200 `code: -1` envelope — a
  plain `SiYuanApiError` with the kernel's localized `msg` — and the client
  attempts no code-level discrimination. Transport/5xx failures surface as the
  ordinary `SiYuanNetworkError`/`SiYuanTimeoutError`/`SiYuanApiError` like every
  other method.
- **Block-attribute methods** (`getBlockAttrs(id)` / `setBlockAttrs(id, attrs)`)
  post `{ id }` and `{ id, attrs }` under the subject-`id` naming rule and
  perform no client-side attribute validation or normalization. `getBlockAttrs`
  is a non-null read; `setBlockAttrs` is an admin+writable write, never retried,
  and is a merge patch (`null` or empty/whitespace-only removes; even `{}` still
  persists and rebroadcasts). See both methods' doc comments for kernel
  behavior.
- **Intentionally unexposed endpoints** (revisit only on consumer demand; see
  README "Scope notes" for per-route caveats): `batchGetBlockAttrs` /
  `batchSetBlockAttrs` (different publish/commit contract — see README),
  `lockNotebook` (alias of `closeNotebook`), `unlockNotebook` (subsumed by
  `unlockAndOpenNotebook`), `setNotebookConf`,
  `changeSortNotebook`/`reorderNotebooks`/`setNotebookIcon`/`getNotebookInfo`,
  the remaining `notebook/*` crypto family, `touchEncryptedNotebooks`, the
  `/api/transactions/undo*|redo|clearHistory` family, and the `batch*`
  block-write verbs (`transact()` covers their semantics; the batch verbs
  uniquely convert markdown server-side).
- Five routes are absent from SiYuan's API references and pinned by integration
  tests; `/api/transactions` is named there only as an internal route (no
  stability guarantee) and is pinned by the manual probe suite (see README
  "Scope notes" for the list and per-route caveats); don't remove those tests.

## Releases

`npm run release:patch|minor|major` runs `node-repo-tooling release . <bump>`:
bumps, promotes `CHANGELOG.md`'s `[Unreleased]` entries, commits, tags, packs,
publishes, and pushes. `prepublishOnly` (tests, typecheck, pack check) is the
quality gate; the flow refuses an empty or non-conforming `[Unreleased]`.
