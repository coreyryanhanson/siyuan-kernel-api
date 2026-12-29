/**
 * Shared fixtures for the two live, opt-in kernel suites
 * (`integration.si.test.ts`, `transactions.probe.si.test.ts`). Test-only:
 * `scripts/check-pack.mjs` excludes everything under `tests/` from the
 * publish tarball, so this file must never be imported from production code.
 */

import type { SiYuanKernelClient } from "../client.js";
import { SiYuanRateLimitError } from "../errors.js";
import type { NotebookConfData } from "../types.js";

export const BASE_URL = process.env.SIYUAN_BASE_URL ?? "";
export const TOKEN = process.env.SIYUAN_API_TOKEN ?? "";

/** Test constant, not a client constant — the client ships no pinned version. */
export const EXPECTED_VERSION = "3.9.1";

/** Kernel indexes may lag raw writes; bounded wait before giving up. */
const INDEX_WAIT_MS = 30_000;

export const sleep = (ms: number) =>
	new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Quote a fixture identifier as a SQL string literal — the kernel route has
 * no bind parameters.
 */
export function sqlString(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

/** Poll until `done` holds; throws once the index-wait budget is spent. */
export async function waitFor<T>(
	probe: () => Promise<T>,
	done: (value: T) => boolean,
): Promise<T> {
	const deadline = Date.now() + INDEX_WAIT_MS;
	let value = await probe();
	while (!done(value) && Date.now() <= deadline) {
		await sleep(1_000);
		value = await probe();
	}
	if (!done(value)) {
		const summary = (JSON.stringify(value) ?? String(value)).slice(0, 200);
		throw new Error(
			`waitFor timed out after ${INDEX_WAIT_MS}ms (last: ${summary})`,
		);
	}
	return value;
}

/**
 * Wait for a freshly created notebook's document metadata index to reach
 * `ready`; doc creation returns `indexUnavailable` while it is `building`.
 *
 * Reads `/api/notebook/getNotebookConf` raw to keep fixture setup isolated from
 * the client under test. Requires an admin-role request:
 * `documentCapabilities` is omitted for other roles (API-token auth grants
 * administrator).
 */
export async function waitNotebookReady(notebook: string): Promise<void> {
	await waitFor(
		async () => {
			const res = await rawPost("/api/notebook/getNotebookConf", { notebook });
			const body = (await res.json()) as {
				code: number;
				data?: NotebookConfData;
			};
			return body.code === 0
				? body.data?.documentCapabilities?.indexState
				: "error";
		},
		(state) => state === "ready",
	);
}

/**
 * Fail fast when a previous run's throttle lock is still held. Calls
 * `listNotebooks()` — a guarded endpoint; `/api/system/version` is
 * unauthenticated and never 429s.
 */
export async function assertNoResidualThrottleLock(
	client: SiYuanKernelClient,
): Promise<void> {
	try {
		await client.listNotebooks();
	} catch (err) {
		if (err instanceof SiYuanRateLimitError) {
			throw new Error(
				"Throttle lock still held from a previous run (self-heals in ≤15 min); rerun later.",
			);
		}
		throw err;
	}
}

/**
 * Raw documented-HTTP call, bypassing the client — instrument/fixture only.
 * Returns the Response untouched so each suite applies its own envelope
 * policy: the probe asserts `code: -1` bodies as-is, the integration
 * fixtures unwrap successes and throw otherwise.
 */
export function rawPost(
	path: string,
	body: unknown,
	token = TOKEN,
): Promise<Response> {
	return fetch(`${BASE_URL}${path}`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			...(token === "" ? {} : { Authorization: `Token ${token}` }),
		},
		body: JSON.stringify(body),
	});
}
