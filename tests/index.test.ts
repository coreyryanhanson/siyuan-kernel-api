import { describe, expect, expectTypeOf, it } from "vitest";
import { SiYuanKernelClient as ClientClass } from "../client.js";
import * as api from "../index.js";
import type * as ApiTypes from "../index.js";
import { SiYuanKernelClient } from "../index.js";

describe("SiYuanKernelClient constructor", () => {
	it("index.ts re-exports the client class unchanged", () => {
		expect(SiYuanKernelClient).toBe(ClientClass);
	});

	it("index.ts pins the runtime and type export surface", () => {
		expect(Object.keys(api).sort()).toEqual(
			[
				"SiYuanApiError",
				"SiYuanAuthError",
				"SiYuanKernelClient",
				"SiYuanKernelError",
				"SiYuanNetworkError",
				"SiYuanRateLimitError",
				"SiYuanTimeoutError",
			].sort(),
		);
		expectTypeOf<
			[
				ApiTypes.BlockAttrPatch,
				ApiTypes.BlockAttrs,
				ApiTypes.BlockTransaction,
				ApiTypes.ChildBlock,
				ApiTypes.CreatedDocumentData,
				ApiTypes.DocumentCapabilities,
				ApiTypes.DocumentCreateCommitState,
				ApiTypes.DocumentCreateFailure,
				ApiTypes.DocumentCreateReason,
				ApiTypes.DocumentPath,
				ApiTypes.DocumentPathSegment,
				ApiTypes.DocumentTitle,
				ApiTypes.DocumentTitleFormat,
				ApiTypes.EncryptedBoxStatus,
				ApiTypes.EncryptedNotebookStatus,
				ApiTypes.ExportMarkdownResult,
				ApiTypes.NotebookConfData,
				ApiTypes.NotebookInfo,
				ApiTypes.NotebookList,
				ApiTypes.SearchBlock,
				ApiTypes.SearchResult,
				ApiTypes.Transaction,
				ApiTypes.TransactionOperation,
				ApiTypes.SiYuanKernelClientOptions,
			]
		>().not.toBeNever();
	});

	it.each([
		["empty baseUrl", "", "token"],
		["whitespace-only baseUrl", "   ", "token"],
		["empty token", "http://127.0.0.1:6806", ""],
		["whitespace-only token", "http://127.0.0.1:6806", "  "],
	] as const)("rejects %s", (_label, baseUrl, token) => {
		expect(() => new SiYuanKernelClient(baseUrl, token)).toThrow(TypeError);
	});

	it("accepts valid inputs and trims them", () => {
		const client = new SiYuanKernelClient(
			"  http://127.0.0.1:6806  ",
			" token ",
		);
		expect(client.baseUrl).toBe("http://127.0.0.1:6806");
		expect(client.token).toBe("token");
	});

	it("strips a trailing slash from baseUrl", () => {
		const client = new SiYuanKernelClient("http://127.0.0.1:6806/", "token");
		expect(client.baseUrl).toBe("http://127.0.0.1:6806");
	});

	it("strips multiple trailing slashes from baseUrl", () => {
		const client = new SiYuanKernelClient("http://127.0.0.1:6806//", "token");
		expect(client.baseUrl).toBe("http://127.0.0.1:6806");
	});

	it("rejects a baseUrl that normalizes to empty", () => {
		expect(() => new SiYuanKernelClient("/", "token")).toThrow(TypeError);
	});
});
