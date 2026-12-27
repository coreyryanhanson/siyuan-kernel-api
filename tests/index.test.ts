import { describe, expect, it } from "vitest";
import { SiYuanKernelClient as ClientClass } from "../client.js";
import { SiYuanKernelClient } from "../index.js";

describe("SiYuanKernelClient constructor", () => {
	it("index.ts re-exports the client class unchanged", () => {
		expect(SiYuanKernelClient).toBe(ClientClass);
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
