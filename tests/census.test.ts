import { describe, expect, it } from "vitest";
import { SiYuanKernelClient } from "../client.js";
import { client, mockFetch, successEnvelope } from "./helpers.js";

/**
 * The public client surface, pinned. Every public client method except
 * `getVersion()` (a public route) targets an authenticated kernel route —
 * downstream consumers rely on that, and the client sends the token header
 * on all calls. A method may join this list only after its route's
 * kernel-side auth posture is verified: adding a method to the class without
 * updating this list fails the census, and the per-method table below forces
 * the same conscious pass.
 */
const PINNED_PUBLIC_METHODS = [
	"appendBlock",
	"closeNotebook",
	"createDocByParent",
	"createDocWithMarkdown",
	"createEncryptedNotebook",
	"createNotebook",
	"deleteBlock",
	"exportMarkdown",
	"fullTextSearch",
	"getBlockAttrs",
	"getChildBlocks",
	"getEncryptedNotebookStatus",
	"getHPathByID",
	"getNotebookConf",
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
	"setBlockAttrs",
	"transact",
	"unlockAndOpenNotebook",
	"updateBlock",
] as const;

/**
 * TS-`private` methods stay runtime-reachable on the prototype (TypeScript
 * privacy is compile-time only), so they are pinned separately: adding one
 * is a conscious edit too, though typed downstream code cannot invoke them.
 */
const PINNED_PRIVATE_METHODS = [
	"createNotebookRow",
	"read",
	"request",
	"write",
] as const;

type PublicMethod = (typeof PINNED_PUBLIC_METHODS)[number];

/**
 * Per-method call args (signature-checked), route, expected wire body, and
 * expected fetch attempts when every response is a bare 500: reads retry
 * once, writes never retry. A missing entry is a compile error, so a new
 * method cannot join the surface without stating its route, body, and retry
 * policy.
 */
const METHODS: {
	[M in PublicMethod]: {
		args: Parameters<SiYuanKernelClient[M]>;
		path: string;
		body: Record<string, unknown>;
		fetchesOn500: 1 | 2;
	};
} = {
	appendBlock: {
		args: [{ data: "x", parentID: "x" }],
		path: "/api/block/appendBlock",
		body: { data: "x", parentID: "x", dataType: "markdown" },
		fetchesOn500: 1,
	},
	closeNotebook: {
		args: ["x"],
		path: "/api/notebook/closeNotebook",
		body: { notebook: "x" },
		fetchesOn500: 1,
	},
	createDocByParent: {
		args: [
			{
				notebook: "x",
				parentID: null,
				id: "x",
				title: { format: "plain", text: "x" },
				markdown: "x",
			},
		],
		path: "/api/filetree/createDocByParent",
		body: {
			notebook: "x",
			parentID: null,
			id: "x",
			title: { format: "plain", text: "x" },
			markdown: "x",
		},
		fetchesOn500: 1,
	},
	createDocWithMarkdown: {
		args: [{ notebook: "x", path: "/x", markdown: "x" }],
		path: "/api/filetree/createDocWithMd",
		body: { notebook: "x", path: "/x", markdown: "x" },
		fetchesOn500: 1,
	},
	createEncryptedNotebook: {
		args: ["x", "x"],
		path: "/api/notebook/createEncryptedNotebook",
		body: { name: "x", password: "x" },
		fetchesOn500: 1,
	},
	createNotebook: {
		args: ["x"],
		path: "/api/notebook/createNotebook",
		body: { name: "x" },
		fetchesOn500: 1,
	},
	deleteBlock: {
		args: ["x"],
		path: "/api/block/deleteBlock",
		body: { id: "x" },
		fetchesOn500: 1,
	},
	exportMarkdown: {
		args: ["x"],
		path: "/api/export/exportMdContent",
		body: { id: "x" },
		fetchesOn500: 2,
	},
	fullTextSearch: {
		args: [{ query: "x", paths: ["x"] }],
		path: "/api/search/fullTextSearchBlock",
		body: { query: "x", paths: ["x"], method: 0 },
		fetchesOn500: 2,
	},
	getBlockAttrs: {
		args: ["x"],
		path: "/api/attr/getBlockAttrs",
		body: { id: "x" },
		fetchesOn500: 2,
	},
	getChildBlocks: {
		args: ["x"],
		path: "/api/block/getChildBlocks",
		body: { id: "x" },
		fetchesOn500: 2,
	},
	getEncryptedNotebookStatus: {
		args: [],
		path: "/api/notebook/getEncryptedNotebookStatus",
		body: {},
		fetchesOn500: 2,
	},
	getHPathByID: {
		args: ["x"],
		path: "/api/filetree/getHPathByID",
		body: { id: "x" },
		fetchesOn500: 2,
	},
	getNotebookConf: {
		args: ["x"],
		path: "/api/notebook/getNotebookConf",
		body: { notebook: "x" },
		fetchesOn500: 2,
	},
	getVersion: {
		args: [],
		path: "/api/system/version",
		body: {},
		fetchesOn500: 2,
	},
	insertBlock: {
		args: [{ data: "x", parentID: "x" }],
		path: "/api/block/insertBlock",
		body: { data: "x", parentID: "x", dataType: "markdown" },
		fetchesOn500: 1,
	},
	listInvalidBlockRefs: {
		args: [{}],
		path: "/api/search/listInvalidBlockRefs",
		body: {},
		fetchesOn500: 2,
	},
	listNotebooks: {
		args: [],
		path: "/api/notebook/lsNotebooks",
		body: {},
		fetchesOn500: 2,
	},
	moveBlock: {
		args: [{ id: "x" }],
		path: "/api/block/moveBlock",
		body: { id: "x" },
		fetchesOn500: 1,
	},
	moveDocsByID: {
		args: [{ fromIDs: ["x"], toID: "x" }],
		path: "/api/filetree/moveDocsByID",
		body: { fromIDs: ["x"], toID: "x" },
		fetchesOn500: 1,
	},
	openNotebook: {
		args: ["x"],
		path: "/api/notebook/openNotebook",
		body: { notebook: "x" },
		fetchesOn500: 1,
	},
	query: {
		args: ["SELECT 1"],
		path: "/api/query/sql",
		body: { stmt: "SELECT 1", mode: "readonly" },
		fetchesOn500: 2,
	},
	removeDocByID: {
		args: ["x"],
		path: "/api/filetree/removeDocByID",
		body: { id: "x" },
		fetchesOn500: 1,
	},
	removeNotebook: {
		args: ["x"],
		path: "/api/notebook/removeNotebook",
		body: { notebook: "x" },
		fetchesOn500: 1,
	},
	renameDocByID: {
		args: ["x", "x"],
		path: "/api/filetree/renameDocByID",
		body: { id: "x", title: "x" },
		fetchesOn500: 1,
	},
	renameNotebook: {
		args: ["x", "x"],
		path: "/api/notebook/renameNotebook",
		body: { notebook: "x", name: "x" },
		fetchesOn500: 1,
	},
	setBlockAttrs: {
		args: ["x", { "custom-a": "v", removed: null }],
		path: "/api/attr/setBlockAttrs",
		body: { id: "x", attrs: { "custom-a": "v", removed: null } },
		fetchesOn500: 1,
	},
	// Wire op shape is verbatim; reqId is client-generated, not a call arg.
	transact: {
		args: [[{ doOperations: [{ action: "delete", id: "x" }] }]],
		path: "/api/transactions",
		body: {
			transactions: [{ doOperations: [{ action: "delete", id: "x" }] }],
			reqId: expect.any(Number),
		},
		fetchesOn500: 1,
	},
	unlockAndOpenNotebook: {
		args: ["x", "x"],
		path: "/api/notebook/unlockAndOpenNotebook",
		body: { notebook: "x", password: "x" },
		fetchesOn500: 1,
	},
	updateBlock: {
		args: [{ id: "x", data: "x" }],
		path: "/api/block/updateBlock",
		body: { id: "x", data: "x", dataType: "markdown" },
		fetchesOn500: 1,
	},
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

/** Drive one method against a stubbed fetch; post-response unwrap errors are fine — the transport was already observed. */
async function drive(
	method: PublicMethod,
	args: unknown[],
	respond: () => Response = successEnvelope,
) {
	const { fn, calls } = mockFetch(() => respond());
	const instance = client(fn);
	const invoke = (
		instance as unknown as Record<
			string,
			((...a: unknown[]) => Promise<unknown>) | undefined
		>
	)[method];
	if (!invoke) {
		throw new Error(`no prototype method ${method}`);
	}
	try {
		await invoke.apply(instance, args);
	} catch {
		// Envelope-shape errors land here; fetch was still captured.
	}
	return calls;
}

describe("public client surface census", () => {
	it("partitions the prototype surface into the pinned public and private lists", () => {
		// The union equality also enforces disjointness: a duplicate entry
		// would double-count against the duplicate-free prototype scan.
		const actual = prototypeMethodNames();
		const pinned = [...PINNED_PUBLIC_METHODS, ...PINNED_PRIVATE_METHODS].sort();
		expect(actual).toEqual(pinned);
	});

	it("every pinned method POSTs its route and wire body through the token-attaching request path", async () => {
		for (const method of PINNED_PUBLIC_METHODS) {
			const { args, path, body } = METHODS[method];
			const calls = await drive(method, args);
			expect(calls.length, `${method} fetch calls`).toBe(1);
			const call = calls[0]!;
			expect(call.url, `${method} route`).toBe(`http://127.0.0.1:6806${path}`);
			expect(call.init.method, `${method} method`).toBe("POST");
			const headers = new Headers(call.init.headers);
			expect(
				headers.get("authorization"),
				`${method} authorization header`,
			).toBe("Token secret-token");
			expect(headers.get("content-type"), `${method} content-type`).toBe(
				"application/json",
			);
			expect(
				JSON.parse(call.init.body as string),
				`${method} wire body`,
			).toEqual(body);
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
