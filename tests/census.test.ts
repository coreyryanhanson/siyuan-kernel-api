import { describe, expect, it } from "vitest";
import { SiYuanKernelClient } from "../client.js";

/**
 * The public client surface, pinned. Every public client method invocation
 * is authenticated kernel contact — downstream consumers rely on that. A
 * method may join this list only after its route's kernel-side auth posture is
 * verified: adding a method to the class without updating this list fails
 * the census, and the per-method table below forces the same conscious pass.
 */
const PINNED_PUBLIC_METHODS = [
	"appendBlock",
	"closeNotebook",
	"createDocWithMarkdown",
	"createEncryptedNotebook",
	"createNotebook",
	"deleteBlock",
	"exportMarkdown",
	"fullTextSearch",
	"getChildBlocks",
	"getEncryptedNotebookStatus",
	"getHPathByID",
	"getVersion",
	"insertBlock",
	"listInvalidBlockRefs",
	"listNotebooks",
	"moveBlock",
	"moveDocsByID",
	"openNotebook",
	"query",
	"removeDocByID",
	"removeNotebook",
	"renameDocByID",
	"renameNotebook",
	"transact",
	"unlockAndOpenNotebook",
	"updateBlock",
] as const;

/**
 * TS-`private` methods stay runtime-reachable on the prototype (TypeScript
 * privacy is compile-time only), so they are pinned separately: adding one
 * is a conscious edit too, though typed downstream code cannot invoke them.
 */
const PINNED_PRIVATE_METHODS = ["createNotebookRow", "request"] as const;

type PublicMethod = (typeof PINNED_PUBLIC_METHODS)[number];

/**
 * Per-method call args (signature-checked) and expected fetch attempts when
 * every response is a bare 500: reads retry once, writes never retry. A
 * missing entry is a compile error, so a new method cannot join the surface
 * without stating its args and its side of the retry policy.
 */
const METHODS: {
	[M in PublicMethod]: {
		args: Parameters<SiYuanKernelClient[M]>;
		fetchesOn500: 1 | 2;
	};
} = {
	appendBlock: { args: [{ data: "x", parentID: "x" }], fetchesOn500: 1 },
	closeNotebook: { args: ["x"], fetchesOn500: 1 },
	createDocWithMarkdown: {
		args: [{ notebook: "x", path: "/x", markdown: "x" }],
		fetchesOn500: 1,
	},
	createEncryptedNotebook: { args: ["x", "x"], fetchesOn500: 1 },
	createNotebook: { args: ["x"], fetchesOn500: 1 },
	deleteBlock: { args: ["x"], fetchesOn500: 1 },
	exportMarkdown: { args: ["x"], fetchesOn500: 2 },
	fullTextSearch: { args: [{ query: "x", paths: ["x"] }], fetchesOn500: 2 },
	getChildBlocks: { args: ["x"], fetchesOn500: 2 },
	getEncryptedNotebookStatus: { args: [], fetchesOn500: 2 },
	getHPathByID: { args: ["x"], fetchesOn500: 2 },
	getVersion: { args: [], fetchesOn500: 2 },
	insertBlock: { args: [{ data: "x", parentID: "x" }], fetchesOn500: 1 },
	listInvalidBlockRefs: { args: [{}], fetchesOn500: 2 },
	listNotebooks: { args: [], fetchesOn500: 2 },
	moveBlock: { args: [{ id: "x" }], fetchesOn500: 1 },
	moveDocsByID: { args: [{ fromIDs: ["x"], toID: "x" }], fetchesOn500: 1 },
	openNotebook: { args: ["x"], fetchesOn500: 1 },
	query: { args: ["SELECT 1"], fetchesOn500: 2 },
	removeDocByID: { args: ["x"], fetchesOn500: 1 },
	removeNotebook: { args: ["x"], fetchesOn500: 1 },
	renameDocByID: { args: ["x", "x"], fetchesOn500: 1 },
	renameNotebook: { args: ["x", "x"], fetchesOn500: 1 },
	// The wire op shape, verbatim: a `delete` op carries only its id — the
	// kernel ignores delete anchors; `reqId` is client-generated, so it is
	// not a call arg.
	transact: {
		args: [[{ doOperations: [{ action: "delete", id: "x" }] }]],
		fetchesOn500: 1,
	},
	unlockAndOpenNotebook: { args: ["x", "x"], fetchesOn500: 1 },
	updateBlock: { args: [{ id: "x", data: "x" }], fetchesOn500: 1 },
};

function prototypeMethodNames(): string[] {
	const proto = SiYuanKernelClient.prototype as unknown as Record<
		string,
		unknown
	>;
	return Object.getOwnPropertyNames(proto)
		.filter((k) => k !== "constructor" && typeof proto[k] === "function")
		.sort();
}

const successEnvelope = () =>
	({
		ok: true,
		status: 200,
		json: async () => ({ code: 0, data: {} }),
		headers: { get: () => null },
		body: null,
	}) as unknown as Response;

/** Drive one method against a stubbed fetch; post-response unwrap errors are fine — the transport was already observed. */
async function drive(
	method: string,
	args: unknown[],
	respond: () => Response = successEnvelope,
): Promise<RequestInit[]> {
	const inits: RequestInit[] = [];
	const fetchStub = (async (
		_url: string | URL,
		init?: RequestInit,
	): Promise<Response> => {
		inits.push(init ?? {});
		return respond();
	}) as typeof fetch;
	const client = new SiYuanKernelClient("http://kernel.test", "token", {
		fetch: fetchStub,
	});
	const fn = (
		client as unknown as Record<
			string,
			((...a: unknown[]) => Promise<unknown>) | undefined
		>
	)[method];
	if (!fn) {
		throw new Error(`no prototype method ${method}`);
	}
	try {
		await fn.apply(client, args);
	} catch {
		// Envelope-shape errors land here; fetch was still captured.
	}
	return inits;
}

describe("public client surface census", () => {
	it("partitions the prototype surface into the pinned public and private lists", () => {
		// The union equality also enforces disjointness: a duplicate entry
		// would double-count against the duplicate-free prototype scan.
		const actual = prototypeMethodNames();
		const pinned = [...PINNED_PUBLIC_METHODS, ...PINNED_PRIVATE_METHODS].sort();
		expect(actual).toEqual(pinned);
	});

	it("every pinned method reaches the kernel through the token-attaching request path", async () => {
		for (const method of PINNED_PUBLIC_METHODS) {
			const calls = await drive(method, METHODS[method].args);
			expect(calls.length, `${method} never reached fetch`).toBeGreaterThan(0);
			for (const init of calls) {
				const auth = new Headers(init.headers).get("authorization");
				expect(auth, `${method} authorization header`).toBe("Token token");
			}
		}
	});

	it("pins the retry policy: reads retry once on 500, writes never retry", async () => {
		for (const method of PINNED_PUBLIC_METHODS) {
			const calls = await drive(
				method,
				METHODS[method].args,
				() => new Response("err", { status: 500 }),
			);
			expect(calls.length, `${method} 500 fetch count`).toBe(
				METHODS[method].fetchesOn500,
			);
		}
	});
});
