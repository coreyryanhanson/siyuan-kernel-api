/**
 * Live integration profile for the SiYuan kernel — opt-in, host-only, manual.
 *
 * Runs only when SIYUAN_BASE_URL + SIYUAN_API_TOKEN are set AND
 * SIYUAN_INTEGRATION=1; otherwise the suite self-skips so `vitest run` in CI
 * stays green without a kernel. The token is a host-side secret. The auth
 * throttle pin additionally needs SIYUAN_INTEGRATION_THROTTLE=1 — it locks
 * the host IP out for ~4 min, so it is opt-in even within an enabled suite.
 * Never wire this into CI and never run the suite twice in quick succession.
 *
 * Execution order is load-bearing and equals this file's declaration order;
 * each `it()` documents the behavior it pins. The suite opts out of
 * concurrency (`concurrent: false`); the auth smoke matrix is kernel-dependent
 * but touches no fixtures, so the search shape pin runs first among asserted
 * cases, and the auth-throttle pin runs last because it arms the IP lockout.
 * Future fixtures and cases go above the throttle pin only when they must run
 * before the lockout arms; everything after it runs under the armed lock.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SiYuanKernelClient } from "../client.js";
import {
	SiYuanApiError,
	SiYuanAuthError,
	SiYuanRateLimitError,
} from "../errors.js";
import type {
	DocumentCreateFailure,
	DocumentCreateReason,
	SearchResult,
} from "../types.js";
import { expectRejects } from "./helpers.js";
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

const ENABLED = process.env.SIYUAN_INTEGRATION === "1";
const CONFIGURED = BASE_URL !== "" && TOKEN !== "" && ENABLED;
/** Throttle pin locks the host IP out for ~4 min — opt-in within the suite. */
const THROTTLE_ENABLED = process.env.SIYUAN_INTEGRATION_THROTTLE === "1";
/**
 * Encrypted round-trip unlocks and locks real encrypted boxes — the master
 * password is a host-side secret, so the pin is opt-in like the throttle.
 */
const MASTER_PASSWORD = process.env.SIYUAN_MASTER_PASSWORD ?? "";
const ENCRYPTED_ROUNDTRIP_ENABLED = ENABLED && MASTER_PASSWORD !== "";

/**
 * Throttle lockout math: locked requests recompute the lock deadline from
 * now — exponential backoff from a 30 s base, one doubling per failure
 * beyond the 5-failure threshold — so FailCount 8 after this suite's 8
 * requests → 240 s. The passive wait must cover the last extension, not the
 * sum.
 */
const THROTTLE_LOCK_MS = 240_000;
/** Lock is 240 s; the 15 s margin absorbs clock/timing skew. */
const SLEEP_MARGIN_MS = 15_000;

async function envelopeData(res: Response): Promise<unknown> {
	const body = (await res.json()) as {
		code: number;
		data: unknown;
		msg?: string;
	};
	if (!res.ok || body.code !== 0) {
		throw new Error(
			`raw kernel call failed (HTTP ${res.status}, code ${body.code}): ${body.msg ?? ""}`,
		);
	}
	return body.data;
}

async function rawCreateNotebook(name: string): Promise<string> {
	const res = await rawPost("/api/notebook/createNotebook", { name });
	// Kernel wraps the new notebook: data = { notebook: { id, ... } }.
	const data = (await envelopeData(res)) as { notebook?: { id?: unknown } };
	const id = data.notebook?.id;
	if (typeof id !== "string" || id === "") {
		throw new Error(
			`createNotebook returned no notebook id: ${JSON.stringify(data)}`,
		);
	}
	return id;
}

async function rawCreateDoc(
	notebook: string,
	path: string,
	markdown: string,
): Promise<string> {
	const res = await rawPost("/api/filetree/createDocWithMd", {
		notebook,
		path,
		markdown,
	});
	const data = await envelopeData(res);
	if (typeof data !== "string" || data === "") {
		throw new Error(
			`createDocWithMd returned no doc id: ${JSON.stringify(data)}`,
		);
	}
	return data;
}

function countingFetch(counter: { count: number }): typeof fetch {
	const fn: typeof fetch = (input, init) => {
		counter.count++;
		return globalThis.fetch(input, init);
	};
	return fn;
}

describe.skipIf(!CONFIGURED)(
	"SiYuan kernel integration profile",
	// Sequential execution is load-bearing: a concurrent run would re-arm the
	// throttle mid-suite. Tests already run sequentially by default; stated
	// explicitly so a global `concurrent` flip cannot break the throttle pin.
	{ concurrent: false },
	() => {
		let client: SiYuanKernelClient;
		const ts = Date.now();
		const fixtureAName = `pi-kb-test-fixture-a-${ts}`;
		const seedMarker = `pikb-seed-${ts}`;
		let fixtureABox = "";
		let fixtureBBox = "";
		let seedDocId = "";
		// Created and removed by the lifecycle case itself; still listed in
		// teardown so a mid-case failure leaks only as a recoverable stray.
		let lifecycleBox = "";
		// Same for the encrypted fixture. A mid-case failure after the
		// create leaves it in whatever lock state the case had reached.
		let encryptedBox = "";
		const idStamp = new Date(ts).toISOString().replace(/\D/g, "").slice(0, 14);
		let createDocIdSeq = 0;
		const nextCreateDocId = () =>
			`${idStamp}-${(++createDocIdSeq).toString(36).padStart(7, "0")}`;
		const removeDocQuietly = async (id: string) => {
			try {
				await client.removeDocByID(id);
			} catch (err) {
				console.warn(`fixture doc cleanup failed for ${id}:`, err);
			}
		};
		const expectCreateFailure = async (
			params: { parentID: string | null; id: string; title: string },
			reason: DocumentCreateReason,
		) => {
			const err = await expectRejects(
				client.createDocByParent({
					notebook: fixtureABox,
					parentID: params.parentID,
					id: params.id,
					title: { format: "plain", text: params.title },
					markdown: "",
				}),
				SiYuanApiError,
				{ code: -1 },
			);
			expect(err.data).toMatchObject({ reason, commitState: "none" });
		};

		beforeAll(async () => {
			client = new SiYuanKernelClient(BASE_URL, TOKEN);

			// Residual-lock diagnostic: a 429 here means a previous run's
			// throttle lock is still held (the throttle pin's abort path) —
			// stop instead of running the kernel-dependent cases into the lock.
			// Must be a guarded endpoint: /api/system/version is
			// unauthenticated, so it never 429s and
			// never touches the throttle counter.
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
			const version = await client.getVersion();
			expect(version).toBe(EXPECTED_VERSION);

			// Fixtures via documented endpoints, raw — not through the client.
			// Fixture-b satisfies the two-notebook policy (search pinning needs a
			// second box to prove path narrowing); no case asserts against it.
			fixtureABox = await rawCreateNotebook(fixtureAName);
			fixtureBBox = await rawCreateNotebook(`pi-kb-test-fixture-b-${ts}`);
			await waitNotebookReady(fixtureABox);

			// Seed fixture-a raw (isolates setup from client bugs and keeps the
			// verified-create raw-call contrast clean); the unique marker makes
			// search narrowing deterministic with no cross-box term needed.
			seedDocId = await rawCreateDoc(
				fixtureABox,
				"/seed",
				`# seed\n\n${seedMarker}\n`,
			);
		});

		afterAll(async () => {
			for (const box of [
				fixtureABox,
				fixtureBBox,
				lifecycleBox,
				encryptedBox,
			]) {
				if (box === "") continue;
				try {
					await envelopeData(
						await rawPost("/api/notebook/removeNotebook", { notebook: box }),
					);
				} catch (err) {
					// Teardown 429s while a lock from an aborted run is held — the
					// fixture then leaks as a recoverable stray (manual cleanup).
					console.warn(`fixture teardown failed for ${box}:`, err);
				}
			}
		});

		it(
			"search: correctly-shaped paths narrows to the fixture box",
			// The index wait needs far more than vitest's 5 s default.
			{ timeout: 60_000 },
			async () => {
				// Bounded wait — the FTS index may lag the raw seed.
				const hasMarker = (r: SearchResult) =>
					r.blocks.some((block) => String(block.content).includes(seedMarker));
				const result = await waitFor(
					() =>
						client.fullTextSearch({
							query: seedMarker,
							paths: [fixtureABox],
							pageSize: 100,
						}),
					hasMarker,
				);

				// An empty result must not pass.
				expect(hasMarker(result)).toBe(true);
				// Every returned row is scoped to the fixture box. The wrong-`boxes`
				// degradation half is not asserted live (no stable cross-box term).
				for (const block of result.blocks) {
					expect(block.box).toBe(fixtureABox);
				}
			},
		);

		it("auth smoke matrix: no token / bogus token / real token", async () => {
			// No-token leg is a raw request — the client constructor throws
			// TypeError on an empty token. An empty token is rejected before
			// AuthThrottleFail, so this leg never touches the throttle counter.
			const noToken = await rawPost("/api/notebook/lsNotebooks", {}, "");
			expect(noToken.ok).toBe(false);

			// Bogus-token leg through the client; the counter proves exactly one
			// request per attempt (no retry on auth).
			const counter = { count: 0 };
			const bogus = new SiYuanKernelClient(BASE_URL, `bogus-${ts}`, {
				fetch: countingFetch(counter),
			});
			await expect(bogus.listNotebooks()).rejects.toBeInstanceOf(
				SiYuanAuthError,
			);
			expect(counter.count).toBe(1);

			const { notebooks } = await client.listNotebooks();
			expect(Array.isArray(notebooks)).toBe(true);
		});

		it(
			"verified-create: re-creating an existing path keeps both docs",
			// The blocks-table wait needs far more than vitest's 5 s default.
			{ timeout: 60_000 },
			async () => {
				// Raw second create on the same path — the single riskiest kernel
				// contract. The marker term must be retrievable from the new doc;
				// literal content equality is unimplementable (the kernel re-parses
				// markdown and mints block IDs).
				const secondMarker = `pikb-second-${ts}`;
				const secondDocId = await rawCreateDoc(
					fixtureABox,
					"/seed",
					`# seed two\n\n${secondMarker}\n`,
				);
				expect(secondDocId).toBeTruthy();

				// Box-scoped re-lookup: exactly two type='d' rows (the fixture
				// notebook carries no other docs at that path). Bounded wait — the
				// blocks table lags doc creation by a few seconds.
				const rows = await waitFor(
					() =>
						client.query(
							"SELECT id, root_id, content FROM blocks WHERE type='d' AND box=" +
								sqlString(fixtureABox),
						),
					(queried) => queried.length >= 2,
				);
				expect(rows).toHaveLength(2);
				expect(rows.some((row) => row.id === secondDocId)).toBe(true);

				const newExport = await client.exportMarkdown(secondDocId);
				expect(newExport.content).toContain(secondMarker);
				const oldExport = await client.exportMarkdown(seedDocId);
				expect(oldExport.content).toContain(seedMarker);
				expect(oldExport.content).not.toContain(secondMarker);

				// One live block write through the client, pinning the
				// data[0].doOperations[0] transaction-array shape that the
				// extension's newBlockId extraction depends on.
				const appendMarker = `pikb-append-${ts}`;
				const transactions = await client.appendBlock({
					data: appendMarker,
					parentID: seedDocId,
				});
				expect(Array.isArray(transactions)).toBe(true);
				const opId = transactions[0]?.doOperations[0]?.id;
				expect(typeof opId).toBe("string");
				if (typeof opId !== "string")
					throw new Error("appendBlock returned no op id");
				// Bounded wait — the blocks table lags the append (~3 s, observed).
				const appended = await waitFor(
					() =>
						client.query("SELECT id FROM blocks WHERE id=" + sqlString(opId)),
					(queried) => queried.length >= 1,
				);
				expect(appended).toHaveLength(1);

				// Pin getChildBlocks on a freshly appended childless paragraph:
				// code 0 with data [] (never null), and an unknown id rejects
				// with code -1 (SiYuanApiError) rather than null data.
				const children = await client.getChildBlocks(opId);
				expect(children).toEqual([]);
				await expectRejects(
					client.getChildBlocks("99999999999999-zzzzzzz"),
					SiYuanApiError,
				);

				// Pin getHPathByID: any block id (here the appended paragraph)
				// resolves to its containing doc's hpath, which excludes the
				// notebook name, and an unknown id rejects with the same code -1
				// envelope.
				await expect(client.getHPathByID(opId)).resolves.toBe("/seed");
				await expectRejects(
					client.getHPathByID("99999999999999-zzzzzzz"),
					SiYuanApiError,
				);
			},
		);

		it(
			"createDocByParent: root and nested creation, duplicate titles accepted",
			{ timeout: 60_000 },
			async () => {
				const parentId = nextCreateDocId();
				const parentTitle = `pikb-parent-${ts}`;
				const parentMarker = `pikb-parent-body-${ts}`;
				const childIds: string[] = [];
				let parentCreated = false;
				try {
					const root = await client.createDocByParent({
						notebook: fixtureABox,
						parentID: null,
						id: parentId,
						title: { format: "plain", text: parentTitle },
						markdown: `${parentMarker}\n`,
					});
					parentCreated = true;
					expect(root.id).toBe(parentId);
					expect(root.document).toMatchObject({
						notebook: fixtureABox,
						id: parentId,
						parentID: null,
						depth: 1,
						title: { format: "plain", text: parentTitle, empty: false },
						displayPath: `/${parentTitle}`,
					});
					expect(root.document.segments).toEqual([
						{ id: parentId, text: parentTitle, empty: false },
					]);
					expect(typeof root.document.revision).toBe("string");
					expect(root.document.revision).not.toBe("");
					await expect(client.getHPathByID(parentId)).resolves.toBe(
						`/${parentTitle}`,
					);
					const exported = await client.exportMarkdown(parentId);
					expect(exported.content).toContain(parentMarker);

					const childTitle = `pikb-child-${ts}`;
					const childAId = nextCreateDocId();
					const childA = await client.createDocByParent({
						notebook: fixtureABox,
						parentID: parentId,
						id: childAId,
						title: { format: "plain", text: childTitle },
						markdown: `child a ${ts}\n`,
					});
					childIds.push(childAId);
					expect(childA.id).toBe(childAId);
					expect(childA.document.parentID).toBe(parentId);
					expect(childA.document.depth).toBe(2);
					expect(childA.document.displayPath).toBe(
						`/${parentTitle}/${childTitle}`,
					);
					expect(childA.document.segments.map((segment) => segment.id)).toEqual(
						[parentId, childAId],
					);
					await expect(client.getHPathByID(childAId)).resolves.toBe(
						`/${parentTitle}/${childTitle}`,
					);

					// Duplicate titles under the same parent are accepted.
					const childBId = nextCreateDocId();
					const childB = await client.createDocByParent({
						notebook: fixtureABox,
						parentID: parentId,
						id: childBId,
						title: { format: "plain", text: childTitle },
						markdown: `child b ${ts}\n`,
					});
					childIds.push(childBId);
					expect(childB.id).toBe(childBId);
					expect(childB.document.displayPath).toBe(childA.document.displayPath);
				} finally {
					for (const childId of childIds.reverse()) {
						await removeDocQuietly(childId);
					}
					if (parentCreated) await removeDocQuietly(parentId);
				}
			},
		);

		it(
			"createDocByParent: structured failures preserve code -1 payloads",
			{ timeout: 60_000 },
			async () => {
				// Readiness precedes conflict/parent checks and can lag prior writes.
				await waitNotebookReady(fixtureABox);

				// Duplicate existing document ID.
				await expectCreateFailure(
					{
						parentID: null,
						id: seedDocId,
						title: `pikb-conflict-${ts}`,
					},
					"documentIDConflict",
				);

				// Caller-supplied ID equal to the notebook ID is also a conflict.
				await expectCreateFailure(
					{
						parentID: null,
						id: fixtureABox,
						title: `pikb-conflict-nb-${ts}`,
					},
					"documentIDConflict",
				);

				// Valid-pattern unknown parent in the same notebook.
				await expectCreateFailure(
					{
						parentID: "20000101000000-zzzzzzz",
						id: nextCreateDocId(),
						title: `pikb-missing-parent-${ts}`,
					},
					"parentUnavailable",
				);

				// Plain-title validation rejects a bare dot without stripping.
				await expectCreateFailure(
					{
						parentID: null,
						id: nextCreateDocId(),
						title: ".",
					},
					"invalidTitle",
				);
			},
		);

		it(
			"createDocByParent: bare rejection and committed template failure cleanup",
			{ timeout: 60_000 },
			async () => {
				await waitNotebookReady(fixtureABox);

				// Handler-level invalid ID rejection carries literal null data.
				await expectRejects(
					client.createDocByParent({
						notebook: fixtureABox,
						parentID: null,
						id: "not-a-node-id",
						title: { format: "plain", text: `pikb-invalid-id-${ts}` },
						markdown: "",
					}),
					SiYuanApiError,
					{ code: -1, data: null },
				);

				// Omitting the required parentID key fails strict decoding.
				const omittedRes = await rawPost("/api/filetree/createDocByParent", {
					notebook: fixtureABox,
					id: nextCreateDocId(),
					title: { format: "plain", text: `pikb-omitted-parent-${ts}` },
					markdown: "",
				});
				const omittedBody = (await omittedRes.json()) as {
					code: number;
					data?: unknown;
				};
				expect(omittedBody.code).toBe(-1);
				expect(omittedBody.data).toBeNull();

				const candidateId = nextCreateDocId();
				try {
					const res = await rawPost("/api/filetree/createDocByParent", {
						notebook: fixtureABox,
						parentID: null,
						id: candidateId,
						title: {
							format: "plain",
							text: `pikb-template-fail-${ts}`,
						},
						markdown: "",
						docCreateTemplatePath: `pikb-missing-template-${ts}.md`,
					});
					const body = (await res.json()) as {
						code: number;
						data?: unknown;
						msg?: string;
					};
					const failure = body.data as DocumentCreateFailure | null;
					const id = failure?.id;
					expect(typeof id).toBe("string");
					if (typeof id !== "string") {
						throw new Error(
							`template failure returned no committed id: ${JSON.stringify(body)}`,
						);
					}
					expect(body.code).toBe(-1);
					expect(failure).toMatchObject({
						reason: "writeFailed",
						commitState: "committed",
						id: candidateId,
						stage: "template",
						completed: ["source", "sort"],
					});
				} finally {
					await removeDocQuietly(candidateId);
				}
			},
		);

		it(
			"getNotebookConf: admin capabilities and missing-invalid notebook rejection",
			{ timeout: 60_000 },
			async () => {
				const conf = await waitFor(
					() => client.getNotebookConf(fixtureABox),
					(value) => value.documentCapabilities?.indexState === "ready",
				);
				expect(conf.box).toBe(fixtureABox);
				expect(conf.name).toBe(fixtureAName);
				expect(conf.conf).toEqual(expect.any(Object));
				expect(conf.documentCapabilities).toMatchObject({
					structuredPaths: true,
					literalSlash: true,
					indexState: "ready",
				});
				expect(conf.documentCapabilities?.titleFormats).toEqual(
					expect.arrayContaining(["plain", "inline-ast"]),
				);
				expect(typeof conf.documentCapabilities?.revision).toBe("string");
				expect(conf.documentCapabilities?.revision).not.toBe("");

				await expectRejects(
					client.getNotebookConf("99999999999999-zzzzzzz"),
					SiYuanApiError,
					{ code: -1 },
				);
				await expectRejects(
					client.getNotebookConf("not-a-notebook-id"),
					SiYuanApiError,
					{ code: -1 },
				);
			},
		);

		it("notebook lifecycle: create/rename/close/open/remove round-trip", async () => {
			// Delta counts only — the shared kernel carries other notebooks.
			const notebookCount = async () =>
				(await client.listNotebooks()).notebooks.length;
			const baseline = await notebookCount();

			// Create through the client, pinning the data.notebook unwrap —
			// the method must return the full notebook row, not just the id.
			const name = `pi-kb-lifecycle-${ts}`;
			const created = await client.createNotebook(name);
			expect(created.id).toBeTruthy();
			expect(created.name).toBe(name);
			lifecycleBox = created.id;

			// Rename visible via lsNotebooks.
			const renamed = `pi-kb-lifecycle-renamed-${ts}`;
			await expect(
				client.renameNotebook(created.id, renamed),
			).resolves.toBeNull();
			let rows = (await client.listNotebooks()).notebooks;
			expect(rows.find((nb) => nb.id === created.id)?.name).toBe(renamed);

			// Close → open round-trip — the suite's only live assertion of
			// the `closed` field. Both transitions are synchronous.
			await expect(client.closeNotebook(created.id)).resolves.toBeNull();
			rows = (await client.listNotebooks()).notebooks;
			expect(rows.find((nb) => nb.id === created.id)?.closed).toBe(true);
			await expect(client.openNotebook(created.id)).resolves.toBeNull();
			rows = (await client.listNotebooks()).notebooks;
			expect(rows.find((nb) => nb.id === created.id)?.closed).toBe(false);

			// Remove drops the notebook: n → n+1 (create) → n.
			await expect(client.removeNotebook(created.id)).resolves.toBeNull();
			expect(await notebookCount()).toBe(baseline);
			lifecycleBox = "";
		});

		it(
			"renameDocByID: hPath's last segment follows the title; box-doc pin guarded on the live flag",
			{ timeout: 60_000 },
			async () => {
				const renamed = `pikb-renamed-${ts}`;
				await expect(
					client.renameDocByID(seedDocId, renamed),
				).resolves.toBeNull();
				const exported = await client.exportMarkdown(seedDocId);
				expect(exported.hPath).toBe(`/${renamed}`);

				// getHPathByID resolves from the live tree, not the blocks
				// index: immediately after the rename it already reflects the
				// new title.
				await expect(client.getHPathByID(seedDocId)).resolves.toBe(
					`/${renamed}`,
				);

				// Box-doc delegation is feature-gated: read the envelope-level
				// `boxDocEnabled` flag off the typed listNotebooks envelope. With
				// the flag off (the expected live state) the box-doc id is
				// unresolvable and hits the unknown-id failure path; with it on,
				// the same call would succeed and RENAME the notebook — a
				// destructive side effect — so the pin is skipped instead.
				const { boxDocEnabled } = await client.listNotebooks();
				if (boxDocEnabled) {
					console.warn("box-doc enabled — skipping unknown-id pin");
					// The box-doc feature's virtual doc answers getHPathByID
					// with the root hpath.
					await expect(client.getHPathByID(fixtureABox)).resolves.toBe("/");
					return;
				}
				// Single live call: assert the typed error, its envelope code,
				// and the structured closeTimeout data.
				await expectRejects(
					client.renameDocByID(fixtureABox, renamed),
					SiYuanApiError,
					{ code: -1, data: { closeTimeout: 7000 } },
				);
			},
		);

		it(
			"listInvalidBlockRefs: planted orphan appears then clears; out-of-range page rejects with SiYuanApiError",
			{ timeout: 120_000 },
			async () => {
				// Plant: a paragraph block, a doc referencing it, then delete the
				// target — orphaning the ref. Fixture creation stays raw.
				const targetMarker = `pikb-orphan-target-${ts}`;
				const targetDocId = await rawCreateDoc(
					fixtureABox,
					"/orphan-target",
					`# target\n\n${targetMarker}\n`,
				);
				const targetRows = await waitFor(
					() =>
						client.query(
							"SELECT id FROM blocks WHERE box=" +
								sqlString(fixtureABox) +
								" AND type='p' AND content=" +
								sqlString(targetMarker),
						),
					(queried) => queried.length >= 1,
				);
				const targetBlockId = targetRows[0]?.id;
				expect(typeof targetBlockId).toBe("string");

				const holderMarker = `pikb-orphan-holder-${ts}`;
				const holderDocId = await rawCreateDoc(
					fixtureABox,
					"/orphan-holder",
					`${holderMarker}\n\n((${targetBlockId} "${holderMarker} ref"))\n`,
				);
				await client.deleteBlock(String(targetBlockId));

				// The endpoint scans every notebook — assert contains, not counts.
				const mentionsHolder = (r: SearchResult | null) =>
					r !== null && r.blocks.some((b) => b.content.includes(holderMarker));
				const page = await waitFor(
					() => client.listInvalidBlockRefs(),
					mentionsHolder,
				);
				expect(mentionsHolder(page)).toBe(true);
				const row = page!.blocks.find((b) => b.content.includes(holderMarker));
				expect(typeof row?.content).toBe("string");
				expect(typeof row?.updated).toBe("string");

				// Page far beyond the result set: the pagination slice panics
				// (start > len) and recovery answers HTTP 500 with a code -1
				// envelope — the client retries the read once, then preserves
				// the envelope fields on the final failure.
				await expectRejects(
					client.listInvalidBlockRefs({ page: 9999 }),
					SiYuanApiError,
					{ status: 500, code: -1 },
				);

				// Clear: removing the referencing doc removes the refs entirely;
				// the planted marker must drop off the list.
				await client.removeDocByID(holderDocId);
				await client.removeDocByID(targetDocId);
				const cleared = await waitFor(
					() => client.listInvalidBlockRefs(),
					(r) => !mentionsHolder(r),
				);
				expect(mentionsHolder(cleared)).toBe(false);
			},
		);

		it("encrypted status: typed envelope shape (fixture-free, stateless)", async () => {
			// Shape only — never the workspace's actual values beyond the
			// guard reads — so the pin survives encryption being enabled
			// later. The per-box loop only executes when the workspace
			// already carries encrypted boxes; on a boxless one the row
			// shape is pinned by the encrypted round-trip instead. The kernel
			// provably always sets every field, but the passthrough fields
			// (migrationPending/migrationBoxes/
			// hasHistoryDependency) are deliberately not asserted here.
			const status = await client.getEncryptedNotebookStatus();
			expect(typeof status.enabled).toBe("boolean");
			expect(["Disabled", "Enabled", "RecoveryRequired"]).toContain(
				status.state,
			);
			expect(typeof status.count).toBe("number");
			expect(Array.isArray(status.boxes)).toBe(true);
			for (const row of status.boxes) {
				expect(typeof row.id).toBe("string");
				expect(typeof row.name).toBe("string");
				expect(typeof row.unlocked).toBe("boolean");
				expect([
					"Locked",
					"Unlocking",
					"Unlocked",
					"Locking",
					"Error",
				]).toContain(row.state);
			}
		});

		it("createEncryptedNotebook: precondition rejection on an encryption-off workspace", async (ctx) => {
			// Guard stays typed: the live workspace state is read through
			// getEncryptedNotebookStatus, not a raw envelope beside it.
			const status = await client.getEncryptedNotebookStatus();
			if (status.enabled) {
				// On an enabled workspace the same call would create a real
				// notebook; the client-side behavior (body shape, code:-1
				// surfacing as SiYuanApiError) is pinned by unit tests, so
				// this rejection is kernel deployment state, not client logic.
				ctx.skip();
				return;
			}
			await expectRejects(
				client.createEncryptedNotebook(`pi-kb-enc-${ts}`, "x"),
				SiYuanApiError,
				{ code: -1 },
			);
		});

		it("unlockAndOpenNotebook: well-formed unknown id rejects with code -1", async () => {
			// The id matches the kernel's node-ID pattern (14 digits + 7
			// lowercase alphanumerics) but exists nowhere: this pins the
			// unknown-id rejection path. A malformed id would fail earlier with
			// a different error, and a real encrypted-box id would fail later
			// with a different pin.
			await expectRejects(
				client.unlockAndOpenNotebook("99999999999999-zzzzzzz", "x"),
				SiYuanApiError,
				{ code: -1 },
			);
		});

		it.skipIf(!ENCRYPTED_ROUNDTRIP_ENABLED)(
			"encrypted lifecycle: create/close/unlock round-trip (self-cleaning)",
			// Argon2id KEK derivation costs ~1 s per unlock call.
			{ timeout: 60_000 },
			async (ctx) => {
				// The encrypted round-trip needs an encryption-enabled workspace
				// — the master password alone is not enough; enabling is a host
				// deployment action. On an off workspace the round-trip would
				// only hit the encryption-disabled rejection already pinned
				// above, so skip.
				const status = await client.getEncryptedNotebookStatus();
				if (!status.enabled) {
					console.warn(
						"workspace encryption disabled — skipping encrypted round-trip",
					);
					ctx.skip();
					return;
				}

				// Delta counts only — the shared kernel carries other notebooks.
				const notebookCount = async () =>
					(await client.listNotebooks()).notebooks.length;
				const baseline = await notebookCount();

				// Create → mounted and unlocked.
				const name = `pi-kb-enc-${ts}`;
				const created = await client.createEncryptedNotebook(
					name,
					MASTER_PASSWORD,
				);
				expect(created.id).toBeTruthy();
				expect(created.name).toBe(name);
				encryptedBox = created.id;

				// On an encrypted box, closeNotebook locks it.
				await expect(client.closeNotebook(created.id)).resolves.toBeNull();

				// Locked box, status row: locked, name empty — the kernel fills
				// the row's name from opened boxes only.
				const lockedStatus = await client.getEncryptedNotebookStatus();
				const lockedRow = lockedStatus.boxes.find((b) => b.id === created.id);
				expect(lockedRow?.unlocked).toBe(false);
				expect(lockedRow?.state).toBe("Locked");
				expect(lockedRow?.name).toBe("");

				// Wrong password on a LOCKED box is rejected (code-only — never
				// the localized msg). Only meaningful locked: an already-unlocked
				// box never re-verifies the password.
				await expectRejects(
					client.unlockAndOpenNotebook(created.id, `wrong-${ts}`),
					SiYuanApiError,
					{ code: -1 },
				);

				// Correct password unlocks and mounts the box again; the status
				// row now reports unlocked with the box's name filled in.
				await expect(
					client.unlockAndOpenNotebook(created.id, MASTER_PASSWORD),
				).resolves.toBeNull();
				const unlockedStatus = await client.getEncryptedNotebookStatus();
				const unlockedRow = unlockedStatus.boxes.find(
					(b) => b.id === created.id,
				);
				expect(unlockedRow?.unlocked).toBe(true);
				expect(unlockedRow?.state).toBe("Unlocked");
				expect(unlockedRow?.name).toBe(name);

				// While an encrypted box exists: the plain-notebook rejection.
				// fixtureABox is a real plain notebook, live at this point in the
				// ordered suite.
				await expectRejects(
					client.unlockAndOpenNotebook(fixtureABox, MASTER_PASSWORD),
					SiYuanApiError,
					{ code: -1 },
				);

				// Teardown through the shipped method: removeNotebook works on
				// encrypted boxes in either lock state.
				await expect(client.removeNotebook(created.id)).resolves.toBeNull();
				expect(await notebookCount()).toBe(baseline);
				encryptedBox = "";
				// The unlock did not disturb the plain fixture: still open.
				const rows = (await client.listNotebooks()).notebooks;
				expect(rows.find((nb) => nb.id === fixtureABox)?.closed).toBe(false);
			},
		);

		it(
			"block attributes: normalization, removals, and rejection shapes",
			{ timeout: 60_000 },
			async () => {
				// Dedicated empty fixture doc — indexed before the pins run, and
				// removed in finally so a failed assertion leaves no stray doc.
				const docId = await rawCreateDoc(
					fixtureABox,
					`/attr-fixture-${ts}`,
					"",
				);
				try {
					// Block-tree-backed readiness probe: an unindexed doc reads as {},
					// so wait for the doc's own id in its IAL map.
					await waitFor(
						() => client.getBlockAttrs(docId),
						(attrs) => attrs.id === docId,
					);

					// Mixed-case name and space-padded value: the kernel lowercases
					// the name before validation and trims the value.
					const key = `custom-pikb-${ts}`;
					await expect(
						client.setBlockAttrs(docId, {
							[`Custom-Pikb-${ts}`]: "  v  ",
						}),
					).resolves.toBeNull();
					const afterSet = await client.getBlockAttrs(docId);
					expect(afterSet[key]).toBe("v");

					// null, empty-string, and whitespace-only removal all delete the
					// stored attribute.
					const nullKey = `custom-pikb-null-${ts}`;
					const emptyKey = `custom-pikb-empty-${ts}`;
					const wsKey = `custom-pikb-ws-${ts}`;
					await client.setBlockAttrs(docId, {
						[nullKey]: "gone",
						[emptyKey]: "gone",
						[wsKey]: "gone",
					});
					await client.setBlockAttrs(docId, { [nullKey]: null });
					await client.setBlockAttrs(docId, { [emptyKey]: "" });
					await client.setBlockAttrs(docId, { [wsKey]: "   " });
					const afterRemove = await client.getBlockAttrs(docId);
					expect(afterRemove).not.toHaveProperty(nullKey);
					expect(afterRemove).not.toHaveProperty(emptyKey);
					expect(afterRemove).not.toHaveProperty(wsKey);
					expect(afterRemove[key]).toBe("v");

					// Reserved and event-handler names reject code -1.
					for (const invalid of [{ "data-task": "x" }, { "on-click": "x" }]) {
						await expectRejects(
							client.setBlockAttrs(docId, invalid),
							SiYuanApiError,
							{ code: -1 },
						);
					}

					// Malformed id rejects code -1; well-formed unknown id reads {}.
					await expectRejects(
						client.getBlockAttrs("not-a-node-id"),
						SiYuanApiError,
						{ code: -1 },
					);
					await expect(
						client.getBlockAttrs("99999999999999-zzzzzzz"),
					).resolves.toEqual({});

					// setBlockAttrs rejects code -1 on both malformed and missing ids.
					await expectRejects(
						client.setBlockAttrs("not-a-node-id", { [key]: "x" }),
						SiYuanApiError,
						{ code: -1 },
					);
					await expectRejects(
						client.setBlockAttrs("99999999999999-zzzzzzz", { [key]: "x" }),
						SiYuanApiError,
						{ code: -1 },
					);
				} finally {
					await removeDocQuietly(docId);
				}
			},
		);

		it.skipIf(!THROTTLE_ENABLED)(
			"auth throttle: 429 after the 6th bogus failure, shared per-IP lock",
			{ timeout: 600_000 },
			async () => {
				// Known-good call guarantees a clean throttle counter (the smoke
				// matrix's bogus leg incremented it; successes reset it). Guarded
				// endpoint — getVersion is unauthenticated and touches nothing.
				await client.listNotebooks();

				const counter = { count: 0 };
				const bogus = new SiYuanKernelClient(BASE_URL, `bogus-throttle-${ts}`, {
					fetch: countingFetch(counter),
				});

				// 6 bogus failures; the 6th arms the lock and returns 401. All
				// throttle legs use a guarded endpoint — getVersion is
				// unauthenticated and would succeed with a bogus token.
				for (let i = 0; i < 6; i++) {
					await expect(bogus.listNotebooks()).rejects.toBeInstanceOf(
						SiYuanAuthError,
					);
				}
				expect(counter.count).toBe(6);

				// 7th bogus call: the distinct 429. If a kernel version behaves
				// differently, record reality — the pass criterion is the
				// post-6th-failure 429, not the literal ordinal.
				const seventh = await expectRejects(
					bogus.listNotebooks(),
					SiYuanRateLimitError,
				);
				expect(seventh.retryAfterSeconds).toBeDefined();

				// 8th, correctly-authenticated call: 429 (shared per-IP lock) that
				// *extends* the lock — FailCount 8 → 240 s. Guarded endpoint, same
				// reason as the bogus legs.
				const eighth = await expectRejects(
					client.listNotebooks(),
					SiYuanRateLimitError,
				);
				const eighthRetryAfter = eighth.retryAfterSeconds ?? 0;

				// Passive wait ≥ the last lock extension with ZERO kernel calls —
				// any request during the lock re-enters AuthThrottleFail and
				// pushes the lock out, so a poll loop cannot terminate. The 240 s
				// floor covers the 8th call's own extension; its served
				// Retry-After was computed before that extension and is only a
				// lower bound.
				const waitMs =
					Math.max(THROTTLE_LOCK_MS, eighthRetryAfter * 1000) + SLEEP_MARGIN_MS;
				await sleep(waitMs);

				// Exactly one probe; it succeeds with no recovery step. Guarded
				// endpoint — an unauthenticated getVersion would succeed even
				// while the lock is held, proving nothing.
				await expect(client.listNotebooks()).resolves.toBeDefined();
			},
		);
	},
);
