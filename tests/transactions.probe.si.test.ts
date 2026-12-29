/**
 * Live probe suite for `/api/transactions` — opt-in, host-only, manual.
 *
 * Runs only when SIYUAN_BASE_URL + SIYUAN_API_TOKEN are set AND
 * SIYUAN_INTEGRATION_PROBE=1; otherwise it self-skips so `vitest run` stays
 * green without a kernel. The dedicated flag keeps this suite out of a
 * plain SIYUAN_INTEGRATION=1 run — vitest executes files in parallel, and
 * this suite's queue measurements must not race `integration.si.test.ts`'s
 * kernel writes. Never wire this into CI: it mutates the live kernel.
 *
 * Run this file ALONE (`npx vitest run tests/transactions.probe.si.test.ts`) —
 * the commit-wait case measures the transaction queue and must not race
 * other suites' kernel writes. It does not arm the kernel's per-IP
 * throttle (no 429 is provoked), but it shares the lockout with any other
 * suite that does: a 429 in beforeAll means a lock is still held — stop.
 *
 * Expect an "Abnormal State" dialog in any open SiYuan GUI during the run:
 * the stale-id bulk-path cases make the kernel panic and recover inside a
 * transaction (recover → rollback → `txerr` push), and the frontend pops
 * the dialog on every `txerr`. The dialog is the kernel's `txerr` broadcast;
 * the batch still rolls back, restoring the document source and its derived
 * blocktree/SQL indexes.
 *
 * Every batch goes through the client's `transact()` method and assertion
 * reads use the client except three raw probe instruments whose routes are
 * deliberately absent from its surface: `getBlockKramdown` (by-id resolution
 * through the blocktree index), `undoState`, and `flushTransaction`. Fixture
 * readiness uses the raw `getNotebookConf` helper in `support.ts`, keeping
 * fixture setup isolated from the client. No drain runs before a synchronous post-ack
 * assertion; direct visibility of source/blocktree state after the ack is
 * itself part of what is pinned. The SQL convergence assertion explicitly
 * drains first because SQL-index reads are documented as asynchronous.
 *
 * Cases run in declaration order; each `it()` documents the behavior it
 * pins.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SiYuanKernelClient } from "../client.js";
import { SiYuanRateLimitError } from "../errors.js";
import {
	BASE_URL,
	EXPECTED_VERSION,
	TOKEN,
	rawPost,
	sleep,
	sqlString,
	waitFor,
	waitNotebookReady,
} from "./support.js";

const ENABLED = process.env.SIYUAN_INTEGRATION_PROBE === "1";
const CONFIGURED = BASE_URL !== "" && TOKEN !== "" && ENABLED;

/**
 * Parsed envelope of a raw instrument call. Unlike the integration suite's
 * fixture unwraps it does NOT throw on `code: -1`: several legs assert the
 * failure envelope itself.
 */
async function rawEnvelope(
	path: string,
	body: unknown,
): Promise<{ code: number; data: unknown; msg?: string }> {
	const res = await rawPost(path, body);
	return (await res.json()) as { code: number; data: unknown; msg?: string };
}

/** Notebook name prefix for the stray pre-clean and this run's box name. */
const BOX_PREFIX = "tx-probe-";

describe.skipIf(!CONFIGURED)(
	"`/api/transactions` live probe suite",
	// Sequential execution is load-bearing: each case's doc state and the
	// transaction-queue measurements assume no concurrent kernel writes.
	{ concurrent: false },
	() => {
		let client: SiYuanKernelClient;
		const ts = Date.now();
		let box = "";

		// --- op builders ---------------------------------------------------
		/** A `delete` op carries only its id. */
		const del = (id: string) => ({ action: "delete", id });
		/**
		 * A self-anchored move (`previousID` = the moved id itself) is a
		 * skip-class rejection: it aborts and rolls back the whole batch
		 * while the HTTP ack reads success.
		 */
		const skipMove = (id: string) => ({ action: "move", id, previousID: id });
		/** A real move: place `id` directly after `previousID`. */
		const moveAfter = (id: string, previousID: string) => ({
			action: "move",
			id,
			previousID,
		});

		// --- doc helpers ---------------------------------------------------
		/** Paragraph token: the paragraph's whole content is the token. */
		const token = (tag: string, i: number) =>
			`txprobe-${tag}-${String(i).padStart(2, "0")}`;

		/**
		 * Create an n-paragraph doc (content of paragraph i is exactly
		 * `token(tag, i)`) and return the content→id map read off the
		 * doc-root walk.
		 *
		 * Doc indexing runs asynchronously after creation, and the batched
		 * delete resolves ids through the blocktrees index — batching before
		 * the index catches up would measure the not-found no-op arm, not the
		 * behavior under test. So the fixture polls the by-id detector until
		 * every paragraph resolves — the same resolution path the deletes
		 * use. Fixture-setup wait only: the suite itself still issues no
		 * drain.
		 */
		async function paraDoc(
			tag: string,
			n: number,
		): Promise<{ docId: string; ids: Map<string, string> }> {
			const docId = await client.createDocWithMarkdown({
				notebook: box,
				path: `/${tag}`,
				markdown: Array.from({ length: n }, (_, i) => token(tag, i)).join(
					"\n\n",
				),
			});
			const walk = await client.getChildBlocks(docId);
			const ids = new Map<string, string>();
			for (const child of walk) {
				const content = String(child.content ?? "").trim();
				if (content.startsWith("txprobe-")) {
					ids.set(content, child.id as string);
				}
			}
			expect(ids.size).toBe(n);
			await waitFor(
				() => Promise.all([...ids.values()].map((id) => kramdown(id))),
				(codes) => codes.every((c) => c === 0),
			);
			return { docId, ids };
		}

		/** Map lookup that fails loudly instead of feeding `undefined` onward. */
		function pick(ids: Map<string, string>, key: string): string {
			const id = ids.get(key);
			if (id === undefined) {
				throw new Error(`fixture block missing for token ${key}`);
			}
			return id;
		}

		/** Doc-root walk as a plain id list, in document order — paragraph
		 * rows only: a fully-deleted doc keeps a content-less IAL row in
		 * the walk, which would otherwise read as a survivor. */
		const childIds = async (docId: string) =>
			(await client.getChildBlocks(docId))
				.filter((b) => b.type === "p")
				.map((b) => b.id as string);

		// --- probe instruments (raw; routes off the client surface) ---------
		/**
		 * By-id resolution through the blocktrees index (no reindexing): live
		 * ids answer `code: 0`, deleted/unknown ids `code: -1`. An empty `mode`
		 * string fails every id — send no `mode` field.
		 */
		async function kramdown(id: string): Promise<number> {
			return (await rawEnvelope("/api/block/getBlockKramdown", { id })).code;
		}

		/**
		 * Create a 40-paragraph doc, then roll back 30 deletes + a skip-class
		 * move (31 ops, per-op path) and assert the shared restored state.
		 */
		async function exhaustedRollback(tag: string) {
			const { docId, ids } = await paraDoc(tag, 40);
			const p = (i: number) => pick(ids, token(tag, i));
			const thirty = Array.from({ length: 30 }, (_, i) => del(p(i)));
			await client.transact([{ doOperations: [...thirty, skipMove(p(35))] }]);
			expect(await childIds(docId)).toHaveLength(40);
			expect(await kramdown(p(0))).toBe(0);
			expect(await kramdown(p(29))).toBe(0);
			expect(await kramdown(p(35))).toBe(0);
			return { docId, p, thirty };
		}

		/**
		 * Whether the editor undo log has a record for this root doc;
		 * API-marked transactions leave none.
		 */
		async function undoState(rootID: string): Promise<boolean> {
			const res = await rawEnvelope("/api/transactions/undoState", { rootID });
			expect(res.code).toBe(0);
			return (res.data as { canUndo?: boolean } | null)?.canUndo === true;
		}

		beforeAll(async () => {
			client = new SiYuanKernelClient(BASE_URL, TOKEN);

			// Residual-lock diagnostic: a 429 here means a previous run's
			// throttle lock is still held — stop instead of running into it.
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
			expect(await client.getVersion()).toBe(EXPECTED_VERSION);

			// Pre-clean stray probe notebooks from earlier failed runs.
			const boxes = (await client.listNotebooks()).notebooks;
			for (const stray of boxes.filter((b) => b.name.startsWith(BOX_PREFIX))) {
				await client.removeNotebook(stray.id);
			}

			box = (await client.createNotebook(`${BOX_PREFIX}${ts}`)).id;
			await waitNotebookReady(box);
		});

		afterAll(async () => {
			if (box === "") return;
			try {
				await client.removeNotebook(box);
				const after = (await client.listNotebooks()).notebooks;
				expect(after.some((b) => b.id === box)).toBe(false);
			} catch (err) {
				console.warn(`fixture teardown failed for ${box}:`, err);
			}
		});

		it(
			"skip-class op mid-batch: the whole batch rolls back behind a success ack",
			{ timeout: 30_000 },
			async () => {
				const { docId, ids } = await paraDoc("rollback", 3);
				const b1 = pick(ids, token("rollback", 0));
				const b3 = pick(ids, token("rollback", 2));

				// Resolving without throwing IS the success-ack observation:
				// any `code: -1` envelope surfaces as an error from transact.
				await client.transact([
					{ doOperations: [del(b1), skipMove(b3), del(b3)] },
				]);

				const after = await childIds(docId);
				expect(after).toContain(b1);
				expect(after).toContain(b3);
				expect(after).toHaveLength(3);
			},
		);

		it(
			"array-order execution: op 2 sees op 1's in-tx effects",
			{ timeout: 30_000 },
			async () => {
				const { docId, ids } = await paraDoc("order", 3);
				const p1 = pick(ids, token("order", 0));
				const p2 = pick(ids, token("order", 1));
				const p3 = pick(ids, token("order", 2));

				// op 1 moves p2 after p3 → [p1, p3, p2]; op 2 then moves p1
				// after p2's NEW position → [p3, p2, p1]. Run in any other
				// order the final arrangement differs — [p3, p2, p1] is only
				// reachable with in-tx sequential application.
				await client.transact([
					{ doOperations: [moveAfter(p2, p3), moveAfter(p1, p2)] },
				]);

				const after = await childIds(docId);
				expect(after).toEqual([p3, p2, p1]);
			},
		);

		it(
			"ack-time commit-wait: a 1-op batch behind a large queued batch acks only after the large batch committed",
			{ timeout: 60_000 },
			async () => {
				const { docId, ids } = await paraDoc("commitwait", 60);
				const all = [...ids.values()];

				// Fire the 45-op batch without awaiting, then send a 1-op
				// batch behind it after a short gap — short enough that the
				// big batch is still mid-queue, long enough that the client
				// transport cannot reorder two same-tick requests (at zero
				// gap it can, and then the queue FIFOs on the reversed
				// arrival order). The queue FIFOs on reqId, which the
				// client stamps monotonically at call time.
				let bigError: unknown;
				const big = client
					.transact([{ doOperations: all.slice(0, 45).map(del) }])
					.catch((err: unknown) => {
						bigError = err;
					});
				await sleep(10);
				await client.transact([{ doOperations: [del(all[45]!)] }]);

				// No drain between ack and walk: at the 1-op batch's ack the
				// big batch's entire effect is already visible — 46 gone.
				const after = await childIds(docId);
				expect(after).toHaveLength(14);

				// also resolves — the big batch acked success too; the catch
				// above only disarms the interim unhandled-rejection window.
				await big;
				expect(bigError).toBeUndefined();
			},
		);

		it(
			"31 ops, stale id mid-batch: per-op path fails open — stale id silently skipped, the rest applies",
			{ timeout: 60_000 },
			async () => {
				const { docId, ids } = await paraDoc("cliff31", 30);
				const present = [...ids.values()];
				const stale = "20261018120000-0000000000000";

				// 30 present ids + 1 stale mid-batch = 31 ops — per-op path.
				// All 30 deletes land; the stale id is silently skipped. The
				// walk may keep one content-less empty paragraph (a doc whose
				// every block is deleted gets an empty-paragraph residue), so
				// the assertion is that no ORIGINAL id survives.
				const ops = [...present];
				ops.splice(15, 0, stale);
				await client.transact([{ doOperations: ops.map(del) }]);

				const after = await childIds(docId);
				expect(after.some((id) => present.includes(id))).toBe(false);
			},
		);

		it(
			"32 ops, stale id mid-batch: bulk path fails closed — nothing lands behind a success ack",
			{ timeout: 60_000 },
			async () => {
				const { docId, ids } = await paraDoc("cliff32", 31);
				const present = [...ids.values()];
				const stale = "20261018120000-0000000000000";

				// 31 present ids + 1 stale mid-batch = 32 ops — bulk path.
				// Nothing lands; all 31 paragraphs survive.
				const ops = [...present];
				ops.splice(16, 0, stale);
				await client.transact([{ doOperations: ops.map(del) }]);

				const after = await childIds(docId);
				expect(after).toHaveLength(31);
			},
		);

		it(
			"32 ops, stale id first: bulk tree-load failure silently no-ops the whole batch",
			{ timeout: 60_000 },
			async () => {
				const { docId, ids } = await paraDoc("cliff32first", 31);
				const present = [...ids.values()];

				// Stale id first, 32 ops total: the bulk path loads one tree
				// from ops[0].ID — the stale id defeats the load, and the
				// whole batch silently no-ops.
				await client.transact([
					{
						doOperations: ["20261018120000-0000000000000", ...present].map(del),
					},
				]);

				const after = await childIds(docId);
				expect(after).toHaveLength(31);
			},
		);

		it(
			"rollback restores source, SQL, and by-id indexes; a retried delete lands immediately",
			{ timeout: 120_000 },
			async () => {
				const { docId, ids } = await paraDoc("restore", 8);
				const p = (i: number) => pick(ids, token("restore", i));

				// Wait for the baseline SQL rows before the rollback convergence
				// check below.
				await waitFor(
					() =>
						client.query(
							"SELECT id FROM blocks WHERE root_id = " +
								sqlString(docId) +
								" AND type = 'p'",
						),
					(rows) => rows.length === 8,
				);

				// Per-op path (<32 ops): both deletes execute, then the
				// skip-class move rolls the whole batch back.
				await client.transact([
					{ doOperations: [del(p(0)), del(p(1)), skipMove(p(2))] },
				]);

				// Rollback restores the source and blocktree index synchronously.
				expect(await childIds(docId)).toHaveLength(8);
				expect(await kramdown(p(0))).toBe(0);
				expect(await kramdown(p(1))).toBe(0);
				expect(await kramdown(p(4))).toBe(0);

				// SQL indexing is asynchronous, so drain the queue before checking
				// that it converged to the restored tree.
				const flushed = await rawEnvelope("/api/sqlite/flushTransaction", {});
				expect(flushed.code).toBe(0);
				const sqlP0 = await client.query(
					"SELECT id FROM blocks WHERE id = " + sqlString(p(0)),
				);
				expect(sqlP0).toHaveLength(1);

				// A retried delete now lands and removes the live id.
				await client.transact([{ doOperations: [del(p(0))] }]);
				expect(await childIds(docId)).toHaveLength(7);
				expect(await kramdown(p(0))).toBe(-1);
				expect(await kramdown(p(4))).toBe(0);
			},
		);

		it(
			"all-ops-executed rollback restores every deleted identity; the per-op re-issue lands",
			{ timeout: 120_000 },
			async () => {
				const { docId, p, thirty } = await exhaustedRollback("exhausted-perop");

				// The re-issued <32-op batch lands: all 30 deleted, 10 remain.
				await client.transact([{ doOperations: thirty }]);
				expect(await childIds(docId)).toHaveLength(10);
				expect(await kramdown(p(0))).toBe(-1);
				expect(await kramdown(p(30))).toBe(0);
			},
		);

		it(
			"re-issued ≥32-op batch lands through the bulk path after rollback",
			{ timeout: 120_000 },
			async () => {
				const { docId, p, thirty } = await exhaustedRollback("exhausted-bulk");

				// ≥32 ops takes the bulk path; the restored identities load and
				// all 32 deletes land, leaving 8 paragraphs.
				await client.transact([
					{
						doOperations: [...thirty, del(p(30)), del(p(31))],
					},
				]);
				expect(await childIds(docId)).toHaveLength(8);
				expect(await kramdown(p(0))).toBe(-1);
				expect(await kramdown(p(31))).toBe(-1);
				expect(await kramdown(p(32))).toBe(0);
			},
		);

		it(
			"undo state: a batch without caller-supplied undoOperations leaves no editor undo record",
			{ timeout: 60_000 },
			async () => {
				const { docId, ids } = await paraDoc("undo", 4);
				const p = (i: number) => pick(ids, token("undo", i));

				expect(await undoState(docId)).toBe(false);

				await client.transact([{ doOperations: [del(p(0))] }]);
				expect(await undoState(docId)).toBe(false);

				await client.transact([{ doOperations: [skipMove(p(1))] }]);
				expect(await undoState(docId)).toBe(false);

				await client.transact([
					{ doOperations: [del("20261018120000-0000000000000"), del(p(2))] },
				]);
				expect(await undoState(docId)).toBe(false);
			},
		);
	},
);
