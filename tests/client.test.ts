import { afterEach, describe, expect, it, vi } from "vitest";
import { SiYuanKernelClient } from "../client.js";
import type { Transaction } from "../types.js";
import {
	SiYuanApiError,
	SiYuanAuthError,
	SiYuanNetworkError,
	SiYuanRateLimitError,
	SiYuanTimeoutError,
} from "../errors.js";
import {
	client,
	envelope,
	expectRejects,
	jsonResponse,
	mockFetch,
	okBody,
} from "./helpers.js";

function failingBodyResponse(error: unknown): Response {
	const res = new Response("{", { status: 200 });
	Object.defineProperty(res, "text", {
		value: () => Promise.reject(error),
	});
	return res;
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("request core", () => {
	it("attaches a timeout signal to requests", async () => {
		const { fn, calls } = mockFetch(() => jsonResponse(200, envelope(null)));
		await client(fn).getVersion();
		const signal = calls[0]!.init.signal as AbortSignal;
		expect(signal).toBeInstanceOf(AbortSignal);
		expect(signal.aborted).toBe(false);
	});
});

describe("error mapping", () => {
	it("maps 401 to SiYuanAuthError, even inside a code -1 envelope", async () => {
		const { fn } = mockFetch(() =>
			jsonResponse(401, { code: -1, msg: "auth" }),
		);
		await expectRejects(client(fn).getVersion(), SiYuanAuthError);
	});

	it("maps 403 to SiYuanAuthError, including a bodyless response", async () => {
		const { fn } = mockFetch(() => new Response(null, { status: 403 }));
		await expectRejects(client(fn).getVersion(), SiYuanAuthError);
	});

	it.each([
		["60", 60],
		["0", 0],
		[undefined, undefined],
		["later", undefined],
	] as const)(
		"maps 429 to SiYuanRateLimitError with Retry-After %s parsed as %s",
		async (header, expected) => {
			const { fn } = mockFetch(() =>
				jsonResponse(
					429,
					{ code: -1, msg: "throttled" },
					header === undefined ? undefined : { "Retry-After": header },
				),
			);
			const err = await expectRejects(
				client(fn).getVersion(),
				SiYuanRateLimitError,
			);
			expect(err.retryAfterSeconds).toBe(expected);
		},
	);

	it("maps an envelope code != 0 on 200 to SiYuanApiError with code, msg, and data", async () => {
		const { fn } = mockFetch(() =>
			jsonResponse(200, {
				code: -1,
				msg: "boom",
				data: { reason: "indexUnavailable" },
			}),
		);
		await expectRejects(client(fn).getVersion(), SiYuanApiError, {
			status: 200,
			code: -1,
			msg: "boom",
			data: { reason: "indexUnavailable" },
		});
	});

	it("maps other non-2xx (400) to SiYuanApiError carrying the HTTP status", async () => {
		const { fn } = mockFetch(() => jsonResponse(400, "nope"));
		const err = await expectRejects(client(fn).getVersion(), SiYuanApiError, {
			status: 400,
		});
		expect(err.code).toBeUndefined();
	});

	it("retries a read on a 500 rejection envelope, then preserves its fields", async () => {
		const { fn } = mockFetch(() =>
			jsonResponse(500, {
				code: -1,
				msg: "panic recovered",
				data: { reason: "panic" },
			}),
		);
		await expectRejects(client(fn).getVersion(), SiYuanApiError, {
			status: 500,
			code: -1,
			msg: "panic recovered",
			data: { reason: "panic" },
		});
		expect(fn).toHaveBeenCalledTimes(2);
	});

	it("does not retry a write on a 500 rejection envelope and preserves its fields", async () => {
		const { fn } = mockFetch(() =>
			jsonResponse(500, {
				code: -1,
				msg: "panic recovered",
				data: { reason: "panic" },
			}),
		);
		await expectRejects(client(fn).removeDocByID("d1"), SiYuanApiError, {
			status: 500,
			code: -1,
			msg: "panic recovered",
			data: { reason: "panic" },
		});
		expect(fn).toHaveBeenCalledTimes(1);
	});

	it("preserves a 4xx rejection envelope without retrying", async () => {
		const { fn } = mockFetch(() =>
			jsonResponse(409, {
				code: -1,
				msg: "busy",
				data: { reason: "conflict" },
			}),
		);
		await expectRejects(client(fn).getVersion(), SiYuanApiError, {
			status: 409,
			code: -1,
			msg: "busy",
			data: { reason: "conflict" },
		});
		expect(fn).toHaveBeenCalledTimes(1);
	});

	it("maps a 5xx with a garbage body to SiYuanApiError with the status and no envelope fields", async () => {
		const { fn } = mockFetch(
			() => new Response("<html>boom</html>", { status: 502 }),
		);
		const err = await expectRejects(client(fn).getVersion(), SiYuanApiError, {
			status: 502,
		});
		expect(err.code).toBeUndefined();
		expect(err.msg).toBeUndefined();
	});

	it("maps a 2xx whose body is valid JSON but not an envelope to SiYuanApiError", async () => {
		const { fn } = mockFetch(() => jsonResponse(200, { foo: 1 }));
		const err = await expectRejects(client(fn).getVersion(), SiYuanApiError, {
			status: 200,
		});
		expect(err.code).toBeUndefined();
	});

	it("maps a non-string envelope msg to SiYuanApiError without the msg text", async () => {
		const { fn } = mockFetch(() =>
			jsonResponse(200, { code: -1, msg: 42, data: null }),
		);
		const err = await expectRejects(client(fn).getVersion(), SiYuanApiError, {
			status: 200,
			code: -1,
		});
		expect(err.msg).toBeUndefined();
	});

	it("maps a 2xx with a non-envelope body (HTML error page) to SiYuanApiError", async () => {
		const { fn } = mockFetch(
			() => new Response("<html>maintenance</html>", { status: 200 }),
		);
		await expectRejects(client(fn).getVersion(), SiYuanApiError, {
			status: 200,
		});
		expect(fn).toHaveBeenCalledTimes(1);
	});
});

describe("retry policy", () => {
	it("retries a read on 5xx (exactly 2 fetch calls) and succeeds", async () => {
		const { fn } = mockFetch((_, attempt) =>
			attempt === 0
				? new Response("err", { status: 500 })
				: jsonResponse(200, envelope("3.8.3")),
		);
		await expect(client(fn).getVersion()).resolves.toBe("3.8.3");
		expect(fn).toHaveBeenCalledTimes(2);
	});

	it("retries a read on network failure (exactly 2 calls), then throws SiYuanNetworkError", async () => {
		const { fn } = mockFetch(() => {
			throw new Error("ECONNREFUSED");
		});
		const err = await expectRejects(
			client(fn).getVersion(),
			SiYuanNetworkError,
		);
		expect(fn).toHaveBeenCalledTimes(2);
		expect(err.cause).toBeInstanceOf(Error);
	});

	it("retries a read on timeout (exactly 2 calls), then throws SiYuanTimeoutError", async () => {
		const { fn } = mockFetch(() => {
			throw new DOMException("The operation timed out.", "TimeoutError");
		});
		const err = await expectRejects(
			client(fn).getVersion(),
			SiYuanTimeoutError,
		);
		expect(fn).toHaveBeenCalledTimes(2);
		expect(err.timeoutMs).toBe(30_000);
	});

	it("throws SiYuanApiError after both read attempts fail with 5xx", async () => {
		const { fn } = mockFetch(() => new Response("err", { status: 503 }));
		await expectRejects(client(fn).getVersion(), SiYuanApiError, {
			status: 503,
		});
		expect(fn).toHaveBeenCalledTimes(2);
	});

	it("maps a non-Error fetch rejection to SiYuanNetworkError with no cause", async () => {
		const { fn } = mockFetch(() => {
			throw undefined;
		});
		const err = await expectRejects(
			client(fn).removeDocByID("d1"),
			SiYuanNetworkError,
		);
		expect(fn).toHaveBeenCalledTimes(1);
		expect(err.cause).toBeUndefined();
	});

	it("retries a read whose body stalls past the timeout, then throws SiYuanTimeoutError", async () => {
		// A stalled body trips the same signal as the fetch itself in real transports.
		const { fn } = mockFetch(() =>
			failingBodyResponse(
				new DOMException("The operation was aborted.", "TimeoutError"),
			),
		);
		await expectRejects(client(fn).getVersion(), SiYuanTimeoutError);
		expect(fn).toHaveBeenCalledTimes(2);
	});

	it("retries a read whose body stream breaks mid-transfer, then throws SiYuanNetworkError", async () => {
		const { fn } = mockFetch(() =>
			failingBodyResponse(new TypeError("terminated")),
		);
		const err = await expectRejects(
			client(fn).getVersion(),
			SiYuanNetworkError,
		);
		expect(fn).toHaveBeenCalledTimes(2);
		expect(err.cause).toBeInstanceOf(TypeError);
	});

	it("does not retry a write whose body stream breaks mid-transfer", async () => {
		const { fn } = mockFetch(() =>
			failingBodyResponse(new TypeError("terminated")),
		);
		const err = await expectRejects(
			client(fn).removeDocByID("d1"),
			SiYuanNetworkError,
		);
		expect(fn).toHaveBeenCalledTimes(1);
		expect(err.cause).toBeInstanceOf(TypeError);
	});

	it.each([401, 403, 429])(
		"never retries on %i (exactly 1 call)",
		async (status) => {
			const { fn: readFn } = mockFetch(() =>
				jsonResponse(status, { code: -1, msg: "x" }),
			);
			await expect(client(readFn).getVersion()).rejects.toThrow();
			expect(readFn).toHaveBeenCalledTimes(1);

			const { fn: writeFn } = mockFetch(() =>
				jsonResponse(status, { code: -1, msg: "x" }),
			);
			await expect(client(writeFn).removeDocByID("d1")).rejects.toThrow();
			expect(writeFn).toHaveBeenCalledTimes(1);
		},
	);
});

describe("endpoint surface", () => {
	it("listNotebooks returns the full envelope", async () => {
		const { fn } = mockFetch(() =>
			okBody({
				boxDocEnabled: false,
				notebooks: [
					{ id: "b1", name: "NB", subFileCount: 3 },
					{ id: "b2", name: "NB2" },
				],
			}),
		);
		const result = await client(fn).listNotebooks();
		expect(result.boxDocEnabled).toBe(false);
		expect(result.notebooks[0]!.subFileCount).toBe(3);
		// Rows missing the optional field still round-trip (kernels without
		// box-doc omit it).
		expect(result.notebooks[1]).toEqual({ id: "b2", name: "NB2" });
	});

	it("createNotebook unwraps data.notebook", async () => {
		const notebookRow = {
			id: "nb1",
			name: "NB",
			closed: false,
		};
		const { fn } = mockFetch(() => okBody({ notebook: notebookRow }));
		await expect(client(fn).createNotebook("NB")).resolves.toEqual(notebookRow);
	});

	it.each([
		[
			"listNotebooks",
			(c: SiYuanKernelClient) => c.listNotebooks(),
			"envelope data carries no notebooks",
			{ notebooks: null },
		],
		[
			"createNotebook",
			(c: SiYuanKernelClient) => c.createNotebook("NB"),
			"envelope data carries no notebook row",
			{ notebook: null },
		],
		[
			"createEncryptedNotebook",
			(c: SiYuanKernelClient) => c.createEncryptedNotebook("NB", "pw"),
			"envelope data carries no notebook row",
			{ notebook: null },
		],
	] as const)(
		"%s throws SiYuanApiError, not TypeError, when guarded data is missing",
		async (_method, call, msg, nested) => {
			// The guarded unwrap treats a missing or null field on a code 0
			// success envelope as failure, never an unguarded property chain.
			const { fn } = mockFetch(() => okBody(null));
			const err = await expectRejects(call(client(fn)), SiYuanApiError, {
				status: 200,
				msg,
			});
			expect(err.code).toBeUndefined();
			expect(err.message).toContain(msg);
			// A nested null field is caught by the same guard.
			const { fn: fnNull } = mockFetch(() => okBody(nested));
			await expectRejects(call(client(fnNull)), SiYuanApiError);
		},
	);

	it.each([
		["removeNotebook", (c: SiYuanKernelClient) => c.removeNotebook("nb1")],
		["moveBlock", (c: SiYuanKernelClient) => c.moveBlock({ id: "blk" })],
		[
			"renameDocByID",
			(c: SiYuanKernelClient) => c.renameDocByID("d1", "New Title"),
		],
		[
			"setBlockAttrs",
			(c: SiYuanKernelClient) =>
				c.setBlockAttrs("blk", { "custom-a": "v", removed: null }),
		],
	] as const)("%s resolves null data", async (_method, call) => {
		const { fn } = mockFetch(() => okBody(null));
		await expect(call(client(fn))).resolves.toBeNull();
	});

	it("query normalizes a kernel null on the success envelope to []", async () => {
		const { fn } = mockFetch(() => okBody(null));
		await expect(client(fn).query("SELECT 1")).resolves.toEqual([]);
	});

	it("forwards only documented fields on search, doc-create, and refs params", async () => {
		const { fn, calls } = mockFetch(() => okBody({}));
		const searchParams = {
			query: "marker",
			paths: ["box1"],
			method: 2,
			types: ["p"],
			orderBy: 1,
			groupBy: 1,
		};
		const docParams = {
			notebook: "b1",
			path: "/a",
			markdown: "x",
			parentID: "p1",
			tags: "t1,t2",
			dataType: "dom",
			extra: true,
		};
		const refsParams = { page: 1, pageSize: 5, extra: "x" };
		await client(fn).fullTextSearch(searchParams);
		await client(fn).createDocWithMarkdown(docParams);
		await client(fn).listInvalidBlockRefs(refsParams);
		expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
			query: "marker",
			paths: ["box1"],
			method: 0,
		});
		expect(JSON.parse(calls[1]!.init.body as string)).toEqual({
			notebook: "b1",
			path: "/a",
			markdown: "x",
			parentID: "p1",
			tags: "t1,t2",
		});
		expect(JSON.parse(calls[2]!.init.body as string)).toEqual({
			page: 1,
			pageSize: 5,
		});
	});

	it.each([
		[{ page: 2, pageSize: 10 }],
		[{ page: 2 }],
		[{ pageSize: 10 }],
	] as const)(
		"fullTextSearch sends exactly the page/pageSize keys that are set: %o",
		async (pageParams) => {
			const { fn, calls } = mockFetch(() =>
				okBody({
					blocks: [],
					matchedBlockCount: 0,
					matchedRootCount: 0,
					pageCount: 1,
				}),
			);
			await client(fn).fullTextSearch({
				query: "marker",
				paths: ["box1"],
				...pageParams,
			});
			expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
				query: "marker",
				paths: ["box1"],
				...pageParams,
				method: 0,
			});
		},
	);

	it("listInvalidBlockRefs resolves null when a success envelope carries null data", async () => {
		const { fn } = mockFetch(() => okBody(null));
		await expect(client(fn).listInvalidBlockRefs()).resolves.toBeNull();
	});

	it("insertBlock/updateBlock pass through their optional fields when set", async () => {
		const { fn, calls } = mockFetch(() => okBody([]));
		await client(fn).insertBlock({
			data: "x",
			parentID: "p1",
			nextID: "n1",
			previousID: "pr1",
		});
		await client(fn).updateBlock({ id: "blk", data: "y", lockType: "single" });
		expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
			data: "x",
			parentID: "p1",
			nextID: "n1",
			previousID: "pr1",
			dataType: "markdown",
		});
		expect(JSON.parse(calls[1]!.init.body as string)).toEqual({
			id: "blk",
			data: "y",
			lockType: "single",
			dataType: "markdown",
		});
	});
});

describe("createDocByParent", () => {
	const created = {
		id: "20240101000001-hijklmn",
		document: {
			notebook: "nb1",
			id: "20240101000001-hijklmn",
			parentID: null,
			path: "/20240101000001-hijklmn.sy",
			title: { format: "plain", text: "Title", empty: false },
			segments: [{ id: "20240101000001-hijklmn", text: "Title", empty: false }],
			depth: 1,
			displayPath: "/Title",
			revision: "rev-1",
		},
	};

	const params = {
		notebook: "nb1",
		parentID: null as string | null,
		id: "20240101000001-hijklmn",
		title: { format: "plain" as const, text: "Title" },
		markdown: "body",
	};

	it.each([
		{
			label: "root",
			params: {
				...params,
				title: { format: "plain" as const, text: "Title", extra: true },
				dataType: "markdown",
				extra: true,
			},
		},
		{
			label: "nested",
			params: {
				...params,
				parentID: "20240101000000-parent1",
				title: { format: "plain" as const, text: "Child Title" },
			},
		},
	])(
		"$label create sends exactly the five keys and strips unknown fields",
		async ({ params: input }) => {
			const { fn, calls } = mockFetch(() => okBody(created));
			const result = await client(fn).createDocByParent(input);
			expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
				notebook: input.notebook,
				parentID: input.parentID,
				id: input.id,
				title: { format: input.title.format, text: input.title.text },
				markdown: input.markdown,
			});
			expect(result).toEqual(created);
		},
	);
});

describe("transact", () => {
	const batch: [Transaction, ...Transaction[]] = [
		{ doOperations: [{ action: "delete", id: "blk-1" }] },
	];

	it("posts { transactions, reqId } and nothing else, returning the post-commit echo", async () => {
		const echo = [{ doOperations: [{ id: "blk-1" }] }];
		const { fn, calls } = mockFetch(() => jsonResponse(200, envelope(echo)));
		await expect(client(fn).transact(batch)).resolves.toEqual(echo);
		const body = JSON.parse(calls[0]!.init.body as string) as Record<
			string,
			unknown
		>;
		expect(Object.keys(body).sort()).toEqual(["reqId", "transactions"]);
		expect(body.transactions).toEqual(batch);
	});

	it("stamps a strictly increasing reqId — same-millisecond ties and a backwards clock both order after the previous stamp", async () => {
		vi.useFakeTimers();
		try {
			const start = Date.now() + 10_000;
			vi.setSystemTime(start);
			const { fn, calls } = mockFetch(() => jsonResponse(200, envelope([])));
			const c = client(fn);
			await c.transact(batch);
			// Same millisecond: the Math.max arm breaks the tie with +1.
			vi.setSystemTime(start);
			await c.transact(batch);
			// Clock steps backwards: the stamp still cannot regress.
			vi.setSystemTime(start - 100_000);
			await c.transact(batch);
			const reqIds = calls.map(
				(call) =>
					(JSON.parse(call.init.body as string) as { reqId: number }).reqId,
			);
			expect(reqIds[0]).toBeGreaterThanOrEqual(start);
			expect(reqIds[1]!).toBe(reqIds[0]! + 1);
			expect(reqIds[2]!).toBe(reqIds[1]! + 1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps reqId monotonic across client instances in one process", async () => {
		vi.useFakeTimers();
		try {
			const start = Date.now() + 20_000;
			vi.setSystemTime(start);
			const { fn, calls } = mockFetch(() => jsonResponse(200, envelope([])));
			await client(fn).transact(batch);
			await client(fn).transact(batch);
			const reqIds = calls.map(
				(call) =>
					(JSON.parse(call.init.body as string) as { reqId: number }).reqId,
			);
			expect(reqIds[1]!).toBe(reqIds[0]! + 1);
		} finally {
			vi.useRealTimers();
		}
	});
});
