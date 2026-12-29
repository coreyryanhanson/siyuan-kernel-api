# siyuan-kernel-api

Typed client for the [SiYuan](https://github.com/siyuan-note/siyuan) kernel HTTP
API. Zero runtime dependencies, native `fetch` only.

The client is deliberately policy-free: it calls the kernel API exactly as
specified, with hand-rolled types over the response shapes, and leaves all
policy (version gating, result budgets, scoping) to the caller.

## Install

```sh
npm install siyuan-kernel-api
```

Requires Node >= 20.

## Usage

The base URL and API token are always passed to the constructor; nothing is
hardcoded. The token is the one configured in SiYuan under _Settings → About →
API token_. Requests are sent as `Authorization: Token <key>`.

```ts
import { SiYuanKernelClient } from "siyuan-kernel-api";

const client = new SiYuanKernelClient("http://127.0.0.1:6806", "<api-token>");

const version = await client.getVersion();
const { notebooks } = await client.listNotebooks();

const rows = await client.query(
	"SELECT id, content, root_id FROM blocks WHERE type = 'd' LIMIT 10"
);

const result = await client.fullTextSearch({
	query: "docker networking",
	paths: [],
	pageSize: 64
});

const doc = await client.exportMarkdown("<doc-id>");
const children = await client.getChildBlocks("<block-id>");
```

### Endpoints

| Method                                                                | Kernel route                               | Notes                                                                                                                                                                                                                                                                                                                   |
| --------------------------------------------------------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getVersion()`                                                        | `/api/system/version`                      | Raw version string                                                                                                                                                                                                                                                                                                      |
| `listNotebooks()`                                                     | `/api/notebook/lsNotebooks`                | Returns `data`: `{ boxDocEnabled, notebooks }`. Rows carry `subFileCount` (optional — omitted by kernels without box-doc), which is 0 unless the workspace's box-doc setting is on and the notebook is open (also 0 for an empty or unreadable notebook)                                                                |
| `createNotebook(name)`                                                | `/api/notebook/createNotebook`             | Returns the new notebook row (`id`, `closed`, …); an empty/whitespace name gets the kernel's default name                                                                                                                                                                                                               |
| `createEncryptedNotebook(name, password)`                             | `/api/notebook/createEncryptedNotebook`    | The encrypted counterpart of `createNotebook`: returns the new notebook row, mounted and unlocked. Requires workspace encryption to already be enabled — check `getEncryptedNotebookStatus()` first. The password transits plaintext over HTTP                                                                          |
| `removeNotebook(id)`                                                  | `/api/notebook/removeNotebook`             | Posts the id as `notebook`; a well-formed but unknown id is a silent success                                                                                                                                                                                                                                            |
| `renameNotebook(id, name)`                                            | `/api/notebook/renameNotebook`             | Posts the id as `notebook`                                                                                                                                                                                                                                                                                              |
| `openNotebook(id)`                                                    | `/api/notebook/openNotebook`               | Posts the id as `notebook`; the recovery path for writes into a notebook closed in the UI                                                                                                                                                                                                                               |
| `closeNotebook(id)`                                                   | `/api/notebook/closeNotebook`              | Posts the id as `notebook`. On an encrypted notebook it also locks the box, so a later `openNotebook` fails with the lease error until `unlockAndOpenNotebook`                                                                                                                                                          |
| `unlockAndOpenNotebook(id, password)`                                 | `/api/notebook/unlockAndOpenNotebook`      | The encrypted counterpart of `openNotebook`: the recovery path out of the locked state that makes `openNotebook` fail with the lease error. Unlocked boxes auto-lock on idle                                                                                                                                            |
| `query(stmt)`                                                         | `/api/query/sql`                           | Readonly only: the kernel validates `"readonly"` for read-only safety; the unvalidated modes are a silent-corruption path on a derived index                                                                                                                                                                            |
| `getEncryptedNotebookStatus()`                                        | `/api/notebook/getEncryptedNotebookStatus` | The encrypted family's state read (works in read-only workspaces). A row's `name` is empty for a box that is not mounted/unlocked                                                                                                                                                                                       |
| `getNotebookConf(id)`                                                 | `/api/notebook/getNotebookConf`            | Posts the subject as `notebook`. The response's `documentCapabilities` (`indexState` — document-metadata readiness — plus `structuredPaths`, `literalSlash`, `titleFormats`, `revision`) is admin-only and omitted for non-admin responses; the client performs no readiness policy                                     |
| `fullTextSearch({query, paths, page?, pageSize?})`                    | `/api/search/fullTextSearchBlock`          | Keyword search only; `types`/`orderBy`/`groupBy` omitted (kernel defaults apply); kernel-default pagination 1/32, 1-based `page`. A `paths` entry is `boxId` or `boxId/hPath`; invalid entries are dropped silently                                                                                                     |
| `exportMarkdown(id)`                                                  | `/api/export/exportMdContent`              | Doc as GFM markdown                                                                                                                                                                                                                                                                                                     |
| `getHPathByID(id)`                                                    | `/api/filetree/getHPathByID`               | Hpath of the containing doc, from the live tree (fresh immediately after rename); the notebook name is not included; `/` for the box-doc virtual doc; unknown/invalid ids are kernel errors                                                                                                                             |
| `getChildBlocks(id)`                                                  | `/api/block/getChildBlocks`                | Children in document order                                                                                                                                                                                                                                                                                              |
| `getBlockAttrs(id)`                                                   | `/api/attr/getBlockAttrs`                  | Stored IAL map (`BlockAttrs`; non-null, `{}` for unknown/unindexed ids outside reader contexts); auth-only read, publish-gated and filtered in reader contexts. See `getBlockAttrs()`'s doc comment for the full contract                                                                                               |
| `setBlockAttrs(id, attrs)`                                            | `/api/attr/setBlockAttrs`                  | Merge patch (`BlockAttrPatch`; `null` or empty/whitespace-only value removes; absent keys untouched; the kernel validates/normalizes names and values; even `{}` persists and rebroadcasts). Admin+writable write, never retried. See `setBlockAttrs()`'s doc comment for the full contract                             |
| `createDocWithMarkdown({notebook, path, markdown, parentID?, tags?})` | `/api/filetree/createDocWithMd`            | Returns the new doc's ID. Path-addressed alternative to `createDocByParent`; rejection envelopes can carry a structured `data.reason` (`legacyPathUnsupported`, `pathAmbiguous`, or `indexUnavailable`, plus optional `cleanIDs`/`unsupportedIDs`), exposed on `SiYuanApiError.data`                                    |
| `createDocByParent({notebook, parentID, id, title, markdown})`        | `/api/filetree/createDocByParent`          | ID-addressed creation: `id` is the caller-supplied `YYYYMMDDHHMMSS-xxxxxxx` document ID, `parentID` is required and `null` for notebook root, `title` is `{ format: "plain", text }`. Strict five-key wire, no `dataType`; admin+writable, never retried; rejection `data` varies — see `DocumentCreateFailure`         |
| `insertBlock({data, nextID?, previousID?, parentID?})`                | `/api/block/insertBlock`                   |                                                                                                                                                                                                                                                                                                                         |
| `appendBlock({data, parentID})`                                       | `/api/block/appendBlock`                   |                                                                                                                                                                                                                                                                                                                         |
| `updateBlock({id, data, lockType?})`                                  | `/api/block/updateBlock`                   |                                                                                                                                                                                                                                                                                                                         |
| `deleteBlock(id)`                                                     | `/api/block/deleteBlock`                   |                                                                                                                                                                                                                                                                                                                         |
| `moveBlock({id, previousID?, parentID?})`                             | `/api/block/moveBlock`                     | Returns `null` (the kernel sets no `data` here)                                                                                                                                                                                                                                                                         |
| `renameDocByID(id, title)`                                            | `/api/filetree/renameDocByID`              | Updates the hpath's last segment; renaming the box doc renames the notebook (when box-doc is enabled)                                                                                                                                                                                                                   |
| `removeDocByID(id)`                                                   | `/api/filetree/removeDocByID`              |                                                                                                                                                                                                                                                                                                                         |
| `moveDocsByID({fromIDs, toID})`                                       | `/api/filetree/moveDocsByID`               |                                                                                                                                                                                                                                                                                                                         |
| `transact(transactions)`                                              | `/api/transactions`                        | Enqueues kernel transactions of block ops in array order. Each array element is its own atomic unit. Never retried; stamps a strictly monotonic `reqId`. See `transact()`'s doc comment for the full contract                                                                                                           |
| `listInvalidBlockRefs({page?, pageSize?})`                            | `/api/search/listInvalidBlockRefs`         | Paginated; an out-of-range `page` rejects with `SiYuanApiError` (the kernel's pagination slice panics and recovery answers HTTP 500 with a `code: -1` envelope, preserved after the read's single retry), and a page at the exact-multiple boundary resolves to an empty page object — the benign end-of-results signal |

All requests are `POST` with JSON bodies. Block-content writes (`insertBlock`,
`appendBlock`, `updateBlock`) send `dataType: "markdown"` — the kernel silently
no-ops (`code: 0`, `data: null`) without it. `deleteBlock` and `moveBlock` carry
no content and send no `dataType`; `setBlockAttrs` carries attributes and also
sends no `dataType`. The content-carrying endpoints that take no `dataType` are
`createDocWithMarkdown`, `createDocByParent`, and `transact`;
`createDocByParent`'s strict decoder rejects unknown fields including
`dataType`, and `transact`'s op `data` is block DOM, never markdown.

The encrypted-notebook family is a lifecycle subset: `fullTextSearch()` and
`query()` are not box-scoped and read the global plaintext index, so a created
encrypted notebook is reachable by id-based reads once unlocked, not by those
two.

## Error handling

Every error extends `SiYuanKernelError`; branch with `instanceof`. All classes
are exported from the package root:

```ts
import {
	SiYuanKernelError,
	SiYuanAuthError,
	SiYuanRateLimitError,
	SiYuanTimeoutError,
	SiYuanNetworkError,
	SiYuanApiError
} from "siyuan-kernel-api";
```

| Class                  | Thrown when                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SiYuanAuthError`      | HTTP 401 or 403                                                                                                                                                                                                                                                                                                                                                                                                    |
| `SiYuanRateLimitError` | HTTP 429 from the kernel's per-IP auth throttle. Carries `retryAfterSeconds` (from `Retry-After`). A 429 can arrive with a _correct_ token because the lock is per-IP, so it is a sibling of `SiYuanAuthError`, never a subclass.                                                                                                                                                                                  |
| `SiYuanTimeoutError`   | An attempt exceeded the per-attempt timeout. Carries `timeoutMs`.                                                                                                                                                                                                                                                                                                                                                  |
| `SiYuanNetworkError`   | Transport failure: `fetch` rejected (DNS, connection refused, …) or the response body stream broke mid-read                                                                                                                                                                                                                                                                                                        |
| `SiYuanApiError`       | Any other non-2xx (the body's `code`/`msg`/`data` are preserved when it is a rejecting envelope; otherwise only `status` is set); a 2xx whose body is not a `code`/`msg`/`data` envelope with `code === 0`; or a 2xx success envelope whose guarded unwrap failed. Carries `status`; `code`/`msg`/`data` from a rejecting envelope, or the client's own `msg` with `code: undefined` when a guarded unwrap failed. |

Retry policy, built in:

- **Never retried:** 401/403/429. The kernel rate-locks IPs after repeated
  bad-token attempts, and a retry loop with a bad token locks the caller out
  entirely.
- **Single retry, reads only:** network errors, timeouts, and 5xx on idempotent
  read endpoints (including recovered kernel panics). Writes are never retried.
  Non-5xx responses are never retried; for any non-2xx response other than
  401/403/429, a rejecting envelope keeps its `code`/`msg`/`data` when it
  surfaces.
- **Every call carries a hard 30 s timeout** per attempt (native `fetch` waits
  forever by default).

## Scope notes

- **Documented endpoints only, with a few named exceptions** — five routes
  absent from SiYuan's API references, the `mode: "readonly"` flag on
  `/api/query/sql` (kernel-enforced `sqlite3_stmt_readonly` check), and
  `/api/transactions`, which the reference names only to declare it internal (no
  dedicated section, no stability guarantee):
  - `/api/search/fullTextSearchBlock` — keyword search; the same kernel function
    SiYuan's own MCP server exposes.
  - `/api/search/listInvalidBlockRefs`.
  - `/api/notebook/createEncryptedNotebook` — creates an encrypted notebook and
    returns its row, mounted and unlocked.
  - `/api/notebook/unlockAndOpenNotebook` — unlocks and mounts an encrypted
    notebook; the recovery path out of the locked state produced by
    `closeNotebook`.
  - `/api/notebook/getEncryptedNotebookStatus` — workspace encryption state and
    the list of encrypted boxes with their lock states.
  - `/api/transactions` — the kernel's real multi-op transaction endpoint and
    the frontend sync protocol; the reference names it internal with no
    stability guarantee. The full contract (echo semantics, rejection phases,
    the ≥32-op bulk path, monotonic `reqId`) lives in `transact()`'s doc comment
    and the manual probe suite. Verified against kernel 3.9.1 — build on it only
    with a pinned kernel version.

  The three encrypted routes require a kernel that ships them: on an older
  kernel the call surfaces as `SiYuanApiError`, with no promised transport
  shape.

  The five undocumented routes are pinned by integration tests, the
  `mode: "readonly"` flag is pinned by unit tests, and `/api/transactions` is
  pinned by the manual probe suite (`tests/transactions.probe.si.test.ts`,
  opt-in via `SIYUAN_INTEGRATION_PROBE=1` against a live kernel — never runs in
  CI).

- **Intentionally unexposed:** `batchGetBlockAttrs` / `batchSetBlockAttrs` —
  batch reads silently omit inaccessible ids in read-only role contexts (where
  `getBlockAttrs` rejects) and missing/invalid ids in every context — a
  different publish contract — while batch writes can partially commit on
  disk-write failure and skip dynamic-reference refresh.
- The search method hardcodes `method: 0` (keyword). The route also accepts
  `method: 2` (SQL search), which is an admin-only capability; not exposing it
  keeps raw SQL reachable only through `query()`.
- `getVersion()` fetches and returns the version string; it holds no pinned
  constant and enforces nothing.
- Types cover only the fields these methods consume; unknown fields pass through
  via `Record<string, unknown>` intersections.

## Development

```sh
npm run typecheck   # tsc --noEmit
npm test            # vitest unit tests (integration self-skips)
npm run lint        # oxlint --deny-warnings
npm run fmt:check   # oxfmt --check
npm run lint:md     # prettier --check markdown + markdownlint-cli2
npm run lint:json   # prettier --check json/jsonc/yml/yaml
node scripts/check-pack.mjs   # tarball contents == tracked root .ts files + CHANGELOG.md (tests/ never ships)
```

Run one test file: `npx vitest run tests/client.test.ts`. CI (Node 22, shared
node-repo-tooling workflow) runs lint, fmt:check, lint:md, lint:json, typecheck,
and `test:ci` (vitest + check-pack) — run all six before pushing.

`tests/integration.si.test.ts` runs against a live SiYuan kernel: enabled with
`SIYUAN_INTEGRATION=1`, configured via `SIYUAN_BASE_URL` / `SIYUAN_API_TOKEN`.
`SIYUAN_INTEGRATION_THROTTLE=1` opts into the 429 throttle case (locks the
caller's IP out of the kernel); `SIYUAN_MASTER_PASSWORD` plus an
encryption-enabled workspace is required for the encrypted-notebook round-trip.
The transactions probe (`tests/transactions.probe.si.test.ts`) has its own
opt-in flag, `SIYUAN_INTEGRATION_PROBE=1`, and must run alone
(`npx vitest run tests/transactions.probe.si.test.ts`) — its queue measurements
must not race the integration suite's writes. Unit tests mock `fetch`.

Developing this repo requires Node >=22.22.1 for the tooling; the published
library supports Node >=20.

Releases: `npm run release:patch|minor|major` (the shared `node-repo-tooling`
release flow: bumps, promotes `CHANGELOG.md`, tags, publishes, and pushes;
`prepublishOnly` gates on tests, typecheck, and a pack-content check).

## License

[AGPL-3.0-or-later](LICENSE)
