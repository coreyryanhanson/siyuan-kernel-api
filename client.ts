import {
	SiYuanApiError,
	SiYuanAuthError,
	SiYuanNetworkError,
	SiYuanRateLimitError,
	SiYuanTimeoutError,
} from "./errors.js";
import type {
	BlockAttrPatch,
	BlockAttrs,
	BlockTransaction,
	ChildBlock,
	CreatedDocumentData,
	EncryptedNotebookStatus,
	ExportMarkdownResult,
	NotebookConfData,
	NotebookInfo,
	NotebookList,
	SearchResult,
	Transaction,
} from "./types.js";

/** Hard per-attempt timeout; a read that exhausts its single retry worst-cases at ~60s wall clock. */
const TIMEOUT_MS = 30_000;

/**
 * Monotonic stamp backing transact()'s reqId; module-scoped so multiple
 * clients in one process cannot stamp ties.
 */
let lastReqId = 0;

export interface SiYuanKernelClientOptions {
	/** Injection seam for unit tests; defaults to globalThis.fetch. */
	fetch?: typeof fetch;
}

interface Envelope {
	code: number;
	msg: unknown;
	data: unknown;
}

function isEnvelope(value: unknown): value is Envelope {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as Envelope).code === "number"
	);
}

function isTimeoutError(err: unknown): boolean {
	return err instanceof Error && err.name === "TimeoutError";
}

function transportError(err: unknown): SiYuanTimeoutError | SiYuanNetworkError {
	if (isTimeoutError(err)) {
		return new SiYuanTimeoutError(TIMEOUT_MS);
	}
	return new SiYuanNetworkError(
		err instanceof Error ? { cause: err } : undefined,
	);
}

/**
 * Typed client for the SiYuan kernel HTTP API.
 * Zero runtime dependencies — native fetch only.
 * URL + token are injected by the caller; nothing is hardcoded here.
 * No version constant and no write gate live in this package.
 */
export class SiYuanKernelClient {
	/** Kernel origin without trailing slash, e.g. "http://127.0.0.1:6806". */
	readonly baseUrl: string;
	readonly token: string;
	private readonly doFetch: typeof fetch;

	constructor(
		baseUrl: string,
		token: string,
		options?: SiYuanKernelClientOptions,
	) {
		const url = baseUrl.trim();
		if (!url) {
			throw new TypeError("baseUrl must be a non-empty string");
		}
		const trimmedToken = token.trim();
		if (!trimmedToken) {
			throw new TypeError("token must be a non-empty string");
		}
		// Normalize once here so endpoint paths can be joined unconditionally.
		const normalized = url.replace(/\/+$/, "");
		if (!normalized) {
			throw new TypeError("baseUrl must contain a non-empty origin");
		}
		this.baseUrl = normalized;
		this.token = trimmedToken;
		this.doFetch = options?.fetch ?? globalThis.fetch;
	}

	/** `/api/system/version` — the raw version string. No gate, no pinned constant. */
	async getVersion(): Promise<string> {
		return this.read<string>("/api/system/version", {});
	}

	// Shared write-route note (applies to every write method below, and to the
	// filetree/doc writes): these routes carry `CheckAdminRole` and are blocked
	// in read-only workspaces by the `CheckReadonly` middleware (`code: -1`).

	/**
	 * `/api/notebook/createNotebook`. An empty or whitespace-only name is not
	 * an error — the kernel substitutes its default "untitled" name (names
	 * beyond 512 runes fail with `code: -1`); a missing `name` field is a hard
	 * error, unreachable through this typed signature.
	 *
	 * Unwraps `data.notebook` — the kernel returns the full new-notebook row,
	 * the same shape as an `lsNotebooks` row.
	 */
	async createNotebook(name: string): Promise<NotebookInfo> {
		return this.createNotebookRow("/api/notebook/createNotebook", {
			name,
		});
	}

	/**
	 * `/api/notebook/createEncryptedNotebook`. Creates an encrypted notebook
	 * and returns it mounted and unlocked — the locked state is reached via
	 * closeNotebook.
	 *
	 * Requires workspace encryption to be enabled already; check
	 * getEncryptedNotebookStatus().enabled first, otherwise the call fails
	 * with `code: -1` ("Encrypted notebook feature is not enabled"). Names
	 * beyond 512 runes fail with `code: -1`; an empty name gets the kernel's
	 * default "untitled" name. The password transits the request body in
	 * plaintext over HTTP.
	 *
	 * On a mount failure the kernel re-locks the box, so the notebook may
	 * remain created but locked.
	 */
	async createEncryptedNotebook(
		name: string,
		password: string,
	): Promise<NotebookInfo> {
		return this.createNotebookRow("/api/notebook/createEncryptedNotebook", {
			name,
			password,
		});
	}

	/**
	 * `/api/notebook/getEncryptedNotebookStatus` — the encrypted-notebook
	 * family's state read: whether workspace encryption is enabled (the
	 * precondition gate for createEncryptedNotebook) and which encrypted
	 * boxes exist, locked or unlocked. A pure read with no `CheckReadonly`,
	 * so it works in read-only workspaces. A row's `name` is empty for a box
	 * that is not mounted/unlocked.
	 */
	async getEncryptedNotebookStatus(): Promise<EncryptedNotebookStatus> {
		return this.read<EncryptedNotebookStatus>(
			"/api/notebook/getEncryptedNotebookStatus",
			{},
		);
	}

	/**
	 * `/api/notebook/removeNotebook` — posts the subject as `notebook` (the
	 * endpoint's real body field). Synchronous: the kernel deletes the
	 * directory and cleans indexes before responding.
	 *
	 * An empty or malformed id fails with `code: -1`. A well-formed but
	 * unknown id is a silent success (`code: 0` / `data: null`) — the kernel
	 * gives no signal to distinguish it from an existing notebook, and
	 * neither does this method.
	 */
	async removeNotebook(id: string): Promise<null> {
		return this.write<null>("/api/notebook/removeNotebook", {
			notebook: id,
		});
	}

	/**
	 * `/api/notebook/renameNotebook` — posts as `notebook` plus the new
	 * `name`. An empty or whitespace-only name is silently substituted with
	 * the kernel's default "untitled" name (same as createNotebook).
	 *
	 * An empty or malformed id fails with `code: -1`. Locked encrypted boxes
	 * fail with a `code: -1` lease error.
	 */
	async renameNotebook(id: string, name: string): Promise<null> {
		return this.write<null>("/api/notebook/renameNotebook", {
			notebook: id,
			name,
		});
	}

	/**
	 * `/api/notebook/openNotebook` — posts the subject as `notebook` (the
	 * endpoint's real body field). Re-mounts a closed notebook, the recovery
	 * path for doc writes that would otherwise fail with `ErrBoxClosed`.
	 * Synchronous: the kernel completes the mount before responding.
	 *
	 * An empty or malformed id fails with `code: -1`. Locked encrypted boxes
	 * fail with a `code: -1` lease error; the recovery path is
	 * unlockAndOpenNotebook.
	 */
	async openNotebook(id: string): Promise<null> {
		return this.write<null>("/api/notebook/openNotebook", {
			notebook: id,
		});
	}

	/**
	 * `/api/notebook/closeNotebook` — posts as `notebook` (the endpoint's
	 * real body field). The only failure path is an empty or malformed id
	 * (`code: -1`). On an encrypted notebook it also locks the box — the
	 * cached key is cleared and the encrypted db closed, so a later
	 * openNotebook fails with the lease error until unlockAndOpenNotebook.
	 */
	async closeNotebook(id: string): Promise<null> {
		return this.write<null>("/api/notebook/closeNotebook", {
			notebook: id,
		});
	}

	/**
	 * `/api/notebook/unlockAndOpenNotebook` — the recovery path for a locked
	 * encrypted notebook (closeNotebook on an encrypted box produces that
	 * state). Derives the box key from the master password and unlocks plus
	 * mounts the box; returns null on success.
	 *
	 * A wrong password is rejected with `code: -1` only on a locked box; an
	 * already-unlocked box re-mounts without re-verifying the password.
	 * An empty or whitespace-only id or password is rejected with `code: -1`
	 * before any crypto work. Unlocked boxes auto-lock on idle, so an
	 * unlock-then-work flow can hit a mid-flow auto-lock.
	 */
	async unlockAndOpenNotebook(id: string, password: string): Promise<null> {
		return this.write<null>("/api/notebook/unlockAndOpenNotebook", {
			notebook: id,
			password,
		});
	}

	/**
	 * `/api/notebook/lsNotebooks` — returns the `data` envelope, including the
	 * `boxDocEnabled` gate for `NotebookInfo.subFileCount`. The `notebooks`
	 * unwrap is guarded: a `code: 0` success envelope whose `data` carries no
	 * `notebooks` field (missing or `null`) surfaces as `SiYuanApiError`,
	 * never a raw `TypeError` (same as createNotebook).
	 */
	async listNotebooks(): Promise<NotebookList> {
		const data = await this.read<NotebookList>("/api/notebook/lsNotebooks", {});
		if (data?.notebooks == null) {
			throw new SiYuanApiError(
				200,
				undefined,
				"envelope data carries no notebooks",
			);
		}
		return data;
	}

	/**
	 * `/api/notebook/getNotebookConf` — posts the subject as `notebook`.
	 *
	 * Invalid/missing notebooks, hidden notebooks in reader contexts, and
	 * encrypted-box lease failures reject with the ordinary `code: -1` envelope
	 * (`SiYuanApiError`).
	 */
	async getNotebookConf(id: string): Promise<NotebookConfData> {
		return this.read<NotebookConfData>("/api/notebook/getNotebookConf", {
			notebook: id,
		});
	}

	/**
	 * `/api/query/sql` — sends `mode: "readonly"` hardcoded: it is the only
	 * mode the kernel validates for read-only safety (mode "" gets only a
	 * single-statement check and still permits writes), and the modes without
	 * that check offer a corruption path that reports success. Readonly
	 * forever — the block/doc write methods are the write surface. A
	 * `code: 0` / `data: null` envelope is normalized to `[]` so a nil result
	 * can never surface as `null` against the non-nullable signature.
	 */
	async query(stmt: string): Promise<Record<string, unknown>[]> {
		const data = await this.read<Record<string, unknown>[] | null>(
			"/api/query/sql",
			{ stmt, mode: "readonly" },
		);
		return data ?? [];
	}

	/**
	 * `/api/search/fullTextSearchBlock`. Only `query`/`paths` are required;
	 * `page` (1-based) and `pageSize` are optional and omitted from the wire
	 * body when unset — the kernel defaults are page 1 / pageSize 32, and
	 * `pageCount` in the response reveals the effective page size. `method: 0`
	 * is hardcoded and `types`/`orderBy`/`groupBy` are omitted entirely, so the
	 * SQL-smuggling bypass cannot be introduced by a caller. Pagination runs
	 * in SQL (LIMIT/OFFSET), so an out-of-range `page` is a benign empty page.
	 *
	 * The non-nullable return rests on a kernel invariant: `data` is provably
	 * non-null on a success envelope for this route (the kernel's null-data
	 * path fires only on a cancelled request context, which here surfaces as a
	 * transport error, not `null`).
	 */
	async fullTextSearch(params: {
		query: string;
		paths: string[];
		page?: number;
		pageSize?: number;
	}): Promise<SearchResult> {
		return this.read<SearchResult>("/api/search/fullTextSearchBlock", {
			query: params.query,
			paths: params.paths,
			page: params.page,
			pageSize: params.pageSize,
			method: 0,
		});
	}

	/**
	 * `/api/search/listInvalidBlockRefs` — blocks whose refs point at missing
	 * targets (e.g. after removeDocByID/deleteBlock). Paginated read: `page` is
	 * 1-based; omitted params are omitted from the wire body, so the kernel's
	 * 1/32 defaults apply.
	 *
	 * Out-of-range `page`: the pagination slice panics (`start > len`) and
	 * the recovery middleware answers HTTP 500 with a `code: -1` error
	 * envelope. As a read it gets the single 5xx retry, then surfaces as
	 * `SiYuanApiError` carrying `status: 500`, `code: -1`, and the kernel's
	 * localized `msg`. A page at the exact-multiple boundary returns an
	 * empty page object — the benign end-of-results signal; the panic path
	 * above is not one.
	 * (fullTextSearchBlock paginates in SQL instead, so the same params yield
	 * a benign empty page there — not a shared contract.)
	 */
	async listInvalidBlockRefs(params?: {
		page?: number;
		pageSize?: number;
	}): Promise<SearchResult> {
		return this.read<SearchResult>("/api/search/listInvalidBlockRefs", {
			page: params?.page,
			pageSize: params?.pageSize,
		});
	}

	/** `/api/export/exportMdContent`. */
	async exportMarkdown(id: string): Promise<ExportMarkdownResult> {
		return this.read<ExportMarkdownResult>("/api/export/exportMdContent", {
			id,
		});
	}

	/**
	 * `/api/filetree/getHPathByID`. Resolved from the live tree, not the
	 * blocks index. Any block id resolves to its containing doc's hpath; the
	 * hpath excludes the notebook name. The box-doc feature's virtual doc
	 * returns "/". Unknown or invalid ids are kernel errors (`code: -1`); a
	 * not-yet-indexed id during an active index task also rejects with
	 * `code: -1` (msg `indexing`). Route is auth-only; a read-only role
	 * context additionally passes a publish-access filter that can refuse
	 * with `code: -1`.
	 */
	async getHPathByID(id: string): Promise<string> {
		return this.read<string>("/api/filetree/getHPathByID", { id });
	}

	/**
	 * `/api/attr/getBlockAttrs` — reads the block's stored IAL attributes.
	 * Body is exactly `{ id }`; resolves a non-null `Record<string, string>`
	 * map. Cache-first: the block IAL cache, falling back to one tree-file
	 * read on a cache miss. A well-formed id for a missing or not-yet-indexed
	 * block resolves `{}` in non-reader contexts. The client adds no caching
	 * or normalization.
	 *
	 * A malformed id rejects with `code: -1` (`SiYuanApiError`). Auth-only
	 * read (works in read-only workspaces); in read-only role contexts the
	 * route is publish-gated — inaccessible or unknown blocks reject
	 * `code: -1`, and accessible maps are filtered (drops `memo`, narrows
	 * `custom-avs`).
	 */
	async getBlockAttrs(id: string): Promise<BlockAttrs> {
		return this.read<BlockAttrs>("/api/attr/getBlockAttrs", { id });
	}

	/**
	 * `/api/attr/setBlockAttrs` — merge-patches a block's IAL attributes.
	 * Body is exactly `{ id, attrs }`; resolves `null`.
	 *
	 * Admin+writable: a non-admin role receives HTTP 403
	 * (`SiYuanAuthError`), and a read-only workspace with an admin token
	 * returns HTTP 200 `code: -1` with `data: { closeTimeout: 5000 }`
	 * (`SiYuanApiError`). Writes are never retried.
	 *
	 * Merge patch: absent keys are untouched; an empty patch `{}` still
	 * persists the tree and rebroadcasts the unchanged attributes. `null`
	 * explicitly removes an attribute; an empty string (and a whitespace-only
	 * value after trimming) also removes, so prefer `null` for explicit
	 * removal.
	 *
	 * The client performs no attribute-name or value validation; the kernel
	 * lowercases names before validation (uppercase names are stored
	 * lowercase; `custom-*` must start lowercase after the prefix), trims and
	 * normalizes values, and rejects invalid names or values (reserved
	 * `data-task`, event-handler `on*`, invalid sort-mode values). Some keys
	 * (`tags`, `icon`, `fold`, document `title`/box-doc attributes) have
	 * dedicated kernel semantics. Stored values do not round-trip byte-verbatim.
	 * Every kernel rejection envelope surfaces as
	 * `SiYuanApiError` with its `code`/`msg`/`data` preserved.
	 *
	 * A malformed id or a well-formed id unknown to the block tree rejects
	 * with `code: -1`. The write persists and refreshes the block IAL cache
	 * synchronously; the SQL index and ordinary-path reference/AV refreshes
	 * are asynchronous, while attribute-view block-collection rules can update
	 * collection state and refresh synchronously before responding. The
	 * client adds no post-write verification; verify from a fresh read.
	 */
	async setBlockAttrs(id: string, attrs: BlockAttrPatch): Promise<null> {
		return this.write<null>("/api/attr/setBlockAttrs", { id, attrs });
	}

	/**
	 * `/api/block/getChildBlocks`. Kernel guard rails: a childless block
	 * returns `code: 0`/`data: []` (never null), and
	 * an unknown or locked-block id returns `code: -1` with null data, which
	 * surfaces as `SiYuanApiError`.
	 */
	async getChildBlocks(id: string): Promise<ChildBlock[]> {
		return this.read<ChildBlock[]>("/api/block/getChildBlocks", { id });
	}

	/**
	 * `/api/filetree/createDocWithMd`. `parentID`/`tags` pass through when set.
	 *
	 * Rejection envelopes can carry a structured `data.reason`
	 * (`legacyPathUnsupported`, `pathAmbiguous`, or `indexUnavailable`, with
	 * optional `cleanIDs`/`unsupportedIDs`), surfaced on `SiYuanApiError.data`.
	 */
	async createDocWithMarkdown(params: {
		notebook: string;
		path: string;
		markdown: string;
		parentID?: string;
		/** Plain string — the kernel does `tagsArg.(string)`; an array would panic into a silent `code: 0` / `data: null`. */
		tags?: string;
	}): Promise<string> {
		return this.write<string>("/api/filetree/createDocWithMd", {
			notebook: params.notebook,
			path: params.path,
			markdown: params.markdown,
			parentID: params.parentID,
			tags: params.tags,
		});
	}

	/**
	 * `/api/filetree/createDocByParent` — ID-addressed document creation.
	 *
	 * `id` is the new document's ID, which the caller must mint and pass,
	 * shaped `YYYYMMDDHHMMSS-xxxxxxx` (kernel-validated NodeID pattern). It is
	 * not an operation subject; the client forwards it verbatim and never
	 * synthesizes or defaults it. `parentID` is required and
	 * nullable: root creation must serialize literal `"parentID": null`
	 * (omitting the key fails strict decoding). The body is always built from the
	 * five required keys; unknown fields — including `dataType` — are rejected by
	 * the kernel's strict decoder and never sent.
	 *
	 * Success returns `{ id, document }` with the kernel's full `DocumentPath`
	 * projection. Writes are never retried; rejection envelopes preserve
	 * `code`/`msg`/`data` on `SiYuanApiError`. `data` is a structured
	 * `DocumentCreateFailure`, serialized `null` for bare handler errors, or the
	 * `CheckReadonly` middleware payload `{ closeTimeout }`; callers must narrow
	 * defensively. Non-admin HTTP 403 surfaces as `SiYuanAuthError`.
	 */
	async createDocByParent(params: {
		notebook: string;
		parentID: string | null;
		id: string;
		title: { format: "plain"; text: string };
		markdown: string;
	}): Promise<CreatedDocumentData> {
		return this.write<CreatedDocumentData>("/api/filetree/createDocByParent", {
			notebook: params.notebook,
			parentID: params.parentID,
			id: params.id,
			title: {
				format: params.title.format,
				text: params.title.text,
			},
			markdown: params.markdown,
		});
	}

	/** `/api/block/insertBlock`. `dataType: "markdown"` is hardcoded; see appendBlock. */
	async insertBlock(params: {
		data: string;
		nextID?: string;
		previousID?: string;
		parentID?: string;
	}): Promise<BlockTransaction[]> {
		return this.write<BlockTransaction[]>(
			"/api/block/insertBlock",
			blockWriteBody(params),
		);
	}

	/**
	 * `/api/block/appendBlock`. `dataType: "markdown"` is hardcoded rather than
	 * exposed: a missing value panics into a silent `code: 0` / `data: null`
	 * no-op and a non-markdown value is inserted raw as DOM — keeping callers
	 * off both paths.
	 */
	async appendBlock(params: {
		data: string;
		parentID: string;
	}): Promise<BlockTransaction[]> {
		return this.write<BlockTransaction[]>(
			"/api/block/appendBlock",
			blockWriteBody(params),
		);
	}

	/** `/api/block/updateBlock`. `dataType: "markdown"` is hardcoded; see appendBlock. */
	async updateBlock(params: {
		id: string;
		data: string;
		lockType?: boolean;
	}): Promise<BlockTransaction[]> {
		return this.write<BlockTransaction[]>(
			"/api/block/updateBlock",
			blockWriteBody(params),
		);
	}

	/** `/api/block/deleteBlock`. */
	async deleteBlock(id: string): Promise<BlockTransaction[]> {
		return this.write<BlockTransaction[]>("/api/block/deleteBlock", { id });
	}

	/** `/api/block/moveBlock` — the kernel never sets `ret.Data` here, so this returns `null`, unlike insert/append/update/delete. */
	async moveBlock(params: {
		id: string;
		previousID?: string;
		parentID?: string;
	}): Promise<null> {
		return this.write<null>("/api/block/moveBlock", params);
	}

	/**
	 * `/api/filetree/renameDocByID` — the hpath's last segment becomes the new
	 * title; the physical `.sy` path and block id are unchanged, and the kernel
	 * pushes a `rename` broadcast event. Titles beyond 512 runes fail with
	 * `code: -1`; an empty title is silently substituted with the kernel's
	 * default "untitled" title.
	 *
	 * Failure paths: a malformed id fails with `code: -1` ("invalid ID
	 * argument"); a well-formed but unresolvable id — including a
	 * locked/encrypted box — fails with `code: -1` and a `closeTimeout` payload.
	 * Renaming a notebook's box/root doc renames the notebook itself, but only
	 * when the box-doc feature is enabled; without it the box-doc id is
	 * unresolvable and hits the same failure path as any unknown id.
	 */
	async renameDocByID(id: string, title: string): Promise<null> {
		return this.write<null>("/api/filetree/renameDocByID", { id, title });
	}

	/** `/api/filetree/removeDocByID`. Takes the endpoint's real field `id`. */
	async removeDocByID(id: string): Promise<null> {
		return this.write<null>("/api/filetree/removeDocByID", { id });
	}

	/** `/api/filetree/moveDocsByID`. */
	async moveDocsByID(params: {
		fromIDs: string[];
		toID: string;
	}): Promise<null> {
		return this.write<null>("/api/filetree/moveDocsByID", params);
	}

	/**
	 * `/api/transactions` — enqueue one or more kernel transactions of block
	 * operations. Each element of
	 * `transactions` is its own atomic unit: the kernel queues and commits
	 * them independently, so `[A, B]` can commit A, roll B back, and still
	 * resolve. Pass a single element for all-or-nothing across its ops.
	 * Elements run in array order with nothing interleaved between them.
	 * Execution-phase rejections roll that transaction back — the kernel
	 * reports those failure reasons only on its editor websocket, and a
	 * rejected op is additionally pushed to every connected GUI, which pops
	 * its "Abnormal State" dialog. Rollback restores the document source and
	 * its blocktree index synchronously and queues SQL convergence to the
	 * restored tree, so retried operations see intact identities; SQL-index
	 * reads remain asynchronous. A `setDocTitle` revision conflict returns
	 * HTTP 200 with `code: -409` (not `-1`) — keep the draft and re-read the
	 * title. Other rejections throw as plain `SiYuanApiError`s (`code: -1`
	 * envelopes): an unbooted kernel, an unparseable or empty payload, failed
	 * flashcard validation, an encrypted-box lease rejection, a template-plan
	 * attach error, or a post-commit echo-marshalling failure. At ≥32 ops, a
	 * delete/insert transaction takes a whole-tree bulk path where one
	 * unresolvable id no-ops the entire transaction behind the success ack —
	 * chunk large deletes.
	 *
	 * Batching constraints: a transaction whose `doOperations` is empty is a
	 * silent no-op; a `convertList` op must be the only op of the only
	 * transaction.
	 *
	 * Op `data` is the kernel's own payload — a JSON string of inline block
	 * DOM for the content ops (`insert`/`update` and the append/prepend
	 * variants; the kernel parses it with BlockDOM2Tree), never markdown;
	 * markdown content writes go through the single-op endpoints. The kernel
	 * type-asserts that string unguarded, so a non-string `data` on a content
	 * op panics the transaction into a rollback behind a success ack.
	 *
	 * Returns the kernel's post-commit echo: a re-marshalled copy of the
	 * committed transactions. It is a hint, never evidence — delete and move
	 * ops set no per-op data, and an execution-phase rollback still acks
	 * success — so verify outcomes from a fresh read. Its one real payload
	 * is a batched insert's new block id (`doOperations[].id`). This method
	 * only guarantees the transactions have committed (or rolled back)
	 * before it resolves — the call blocks on the commit wait, so a tree
	 * read (`getChildBlocks`, `getHPathByID`) issued after it sees final
	 * state; SQL-index reads can lag behind the kernel's index queues.
	 *
	 * A rejection is not proof that nothing happened — the post-commit
	 * echo-marshalling failure above commits before it throws, and the
	 * request timeout can fire mid-commit — so treat a throw as
	 * outcome-unknown and verify from a fresh read.
	 *
	 * `reqId` is generated here, not a caller field: the kernel takes the
	 * transaction's timestamp from it and FIFOs the transaction queue on
	 * exactly that field, so this client stamps a strictly monotonic
	 * process-wide timestamp — a constant 0 would sort every batch ahead of
	 * already-queued transactions and jump the frontend's queue. The
	 * ordering is wall-clock and subject to client/kernel clock skew, which
	 * the client cannot see.
	 *
	 * Never retried: the route has no idempotency key, so a retried batch
	 * re-applies behind a fresh success ack.
	 */
	async transact(
		transactions: [Transaction, ...Transaction[]],
	): Promise<Transaction[]> {
		// Strictly monotonic even when calls land in the same millisecond.
		const reqId = Math.max(Date.now(), lastReqId + 1);
		lastReqId = reqId;
		return this.write<Transaction[]>("/api/transactions", {
			transactions,
			reqId,
		});
	}

	/**
	 * POST one of the notebook-create routes and unwrap its single `notebook`
	 * row. A `code: 0` success envelope whose `data` carries no `notebook`
	 * field (missing or `null`) surfaces as `SiYuanApiError`, never a raw
	 * `TypeError`.
	 */
	private async createNotebookRow(
		path: string,
		body: Record<string, unknown>,
	): Promise<NotebookInfo> {
		const data = await this.write<{ notebook?: NotebookInfo }>(path, body);
		if (data?.notebook == null) {
			throw new SiYuanApiError(
				200,
				undefined,
				"envelope data carries no notebook row",
			);
		}
		return data.notebook;
	}

	/** POST a read endpoint — retried once on network error, timeout, or 5xx. */
	private read<T>(path: string, body: unknown): Promise<T> {
		return this.request<T>(path, body, true);
	}

	/** POST a write endpoint — never retried. */
	private write<T>(path: string, body: unknown): Promise<T> {
		return this.request<T>(path, body, false);
	}

	/**
	 * Single transport path for every endpoint method; callers reach it via
	 * read()/write() so retry classification lives in one place. Classification
	 * runs on HTTP status first (401/403/429 also carry a `code: -1` envelope,
	 * so the envelope parse must not run before the status check), then on the
	 * envelope code. A read retries once on network error, timeout, or 5xx;
	 * writes never retry; 401/403/429 never retry. A non-2xx rejection envelope
	 * keeps its `code`/`msg`/`data` when the error surfaces. The timeout is per
	 * attempt.
	 */
	private async request<T>(
		path: string,
		body: unknown,
		retryable: boolean,
	): Promise<T> {
		const url = `${this.baseUrl}${path}`;
		const init: RequestInit = {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Token ${this.token}`,
			},
			body: JSON.stringify(body),
		};

		for (let attempt = 0; ; attempt++) {
			const canRetry = retryable && attempt === 0;
			let res: Response;
			try {
				res = await this.doFetch(url, {
					...init,
					signal: AbortSignal.timeout(TIMEOUT_MS),
				});
			} catch (err) {
				if (canRetry) {
					continue;
				}
				throw transportError(err);
			}

			// Unconsumed bodies pin the keep-alive connection; cancel before
			// abandoning the response on every early-exit path.
			if (res.status === 401 || res.status === 403) {
				cancelBody(res);
				throw new SiYuanAuthError(res.status);
			}
			if (res.status === 429) {
				cancelBody(res);
				throw new SiYuanRateLimitError(res.status, parseRetryAfter(res));
			}
			if (res.status >= 500 && canRetry) {
				cancelBody(res);
				continue;
			}
			let text: string;
			try {
				text = await res.text();
			} catch (err) {
				if (canRetry) {
					cancelBody(res);
					continue;
				}
				throw transportError(err);
			}
			let envelope: Envelope | undefined;
			try {
				const parsed: unknown = JSON.parse(text);
				if (isEnvelope(parsed)) {
					envelope = parsed;
				}
			} catch {
				// Proxy corruption, HTML error page, … — leave envelope undefined.
			}

			if (envelope && envelope.code !== 0) {
				throw new SiYuanApiError(
					res.status,
					envelope.code,
					typeof envelope.msg === "string" ? envelope.msg : undefined,
					envelope.data,
				);
			}
			if (!envelope || !res.ok) {
				throw new SiYuanApiError(res.status);
			}
			return envelope.data as T;
		}
	}
}

/**
 * Body for the content-bearing block writes (insert/append/update): caller
 * fields pass through, `dataType` is always markdown. Unset optional fields
 * need no manual drop — JSON.stringify omits `undefined`-valued properties.
 */
function blockWriteBody(
	params: Record<string, unknown>,
): Record<string, unknown> {
	return { ...params, dataType: "markdown" };
}

/** Cancel an abandoned body so it cannot pin the keep-alive connection. */
function cancelBody(res: Response): void {
	res.body?.cancel().catch(() => {});
}

function parseRetryAfter(res: Response): number | undefined {
	const raw = res.headers.get("Retry-After");
	if (!raw) {
		return undefined;
	}
	const seconds = Number(raw);
	return Number.isInteger(seconds) && seconds >= 0 ? seconds : undefined;
}
