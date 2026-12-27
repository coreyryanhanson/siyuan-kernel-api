import { expect, vi } from "vitest";
import { SiYuanKernelClient } from "../client.js";

export type FetchCall = { url: string; init: RequestInit };

export function mockFetch(
	handler: (call: FetchCall, attempt: number) => Promise<Response> | Response,
) {
	const calls: FetchCall[] = [];
	const fn = vi.fn(
		async (
			url: string | URL | Request,
			init?: RequestInit,
		): Promise<Response> => {
			const call: FetchCall = { url: String(url), init: init ?? {} };
			calls.push(call);
			return handler(call, calls.length - 1);
		},
	);
	return { fn, calls };
}

export function client(
	fetchFn: typeof fetch,
	baseUrl = "http://127.0.0.1:6806",
	token = "secret-token",
): SiYuanKernelClient {
	return new SiYuanKernelClient(baseUrl, token, { fetch: fetchFn });
}

export function jsonResponse(
	status: number,
	body: unknown,
	headers?: Record<string, string>,
): Response {
	return new Response(typeof body === "string" ? body : JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json", ...headers },
	});
}

export const envelope = (data: unknown) => ({ code: 0, msg: "", data });

export const okBody = <T>(data: T) => jsonResponse(200, envelope(data));

/** One code-0 success response carrying a notebook row and list so every route unwraps cleanly. */
export const successEnvelope = () =>
	okBody({
		notebooks: [],
		notebook: {
			id: "x",
			name: "x",
			encrypted: false,
			unlocked: false,
			closed: false,
		},
	});

export async function expectRejects<E extends Error>(
	promise: Promise<unknown>,
	errorClass: new (...args: never[]) => E,
	props: Record<string, unknown> = {},
): Promise<E> {
	let caught: unknown;
	try {
		await promise;
	} catch (err) {
		caught = err;
	}
	expect(caught).toBeInstanceOf(errorClass);
	const error = caught as E;
	if (Object.keys(props).length > 0) {
		expect(error).toMatchObject(props);
	}
	return error;
}
