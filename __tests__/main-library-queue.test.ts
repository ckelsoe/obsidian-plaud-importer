/**
 * The library's background import runner in main.ts: batches, the shared
 * import lock, pause, and the wait for a sign-in. The plugin is built with
 * Object.create (see main-notice-lifecycle.test.ts) and the import itself is a
 * stub, so these cover the queue bookkeeping, not note writing.
 */
import type { Recording, RecordingId } from 'obsidian-recording-importer-core';
import { PlaudAuthError } from '../plaud-client-re';
import PlaudImporterPlugin from '../main';
import { enqueue, type LibraryQueue } from '../library-queue';
import { Notice } from './__mocks__/obsidian';

interface RunnerHost {
	app: unknown;
	client: unknown;
	disposed: boolean;
	importModalOpen: boolean;
	autoSyncTickInFlight: boolean;
	libraryWaitingForSignIn: boolean;
	libraryTimeoutId: number | undefined;
	libraryStatusEl: HTMLElement | null;
	libraryRecordings: Map<string, Recording>;
	libraryListeners: Set<() => void>;
	libraryScan: unknown;
	libraryScanGeneration: number;
	libraryQueueGeneration: number;
	librarySignIns: number;
	resetLibraryScan(): void;
	scanLibrary(
		onProgress: (count: number) => void,
		shouldStop?: () => boolean,
	): Promise<unknown>;
	captureStore: { whenIdle(): Promise<void> };
	settings: {
		outputFolder: string;
		libraryImportQueue: LibraryQueue | null;
		ignoredRecordingIds: string[];
		sourceFilterEnabled: boolean;
		blockedDeviceSerials: string[];
		blockAppRecordings: boolean;
	};
	saveSettings(): Promise<void>;
	importAutoSyncCandidates(
		newRecs: readonly Recording[],
		changedRecs: readonly Recording[],
		index: unknown,
		superseded: () => boolean,
	): Promise<{ imported: number; updated: number }>;
	runLibraryBatch(): Promise<void>;
	cancelLibraryImport(): void;
	enqueueLibraryImport(recordings: readonly Recording[]): void;
	resumeAutoSyncIfPaused(): void;
}

function rec(id: string): Recording {
	return {
		id: id as RecordingId,
		title: id,
		createdAt: new Date(2026, 0, 1),
		endsAt: new Date(2026, 0, 1),
		durationSeconds: 60,
		captureOffsetMinutes: null,
		transcriptAvailable: true,
		summaryAvailable: true,
		isTrashed: false,
		versionMs: 1,
	};
}

let timers: Array<() => void>;
let importCalls: ReturnType<
	typeof vi.fn<RunnerHost['importAutoSyncCandidates']>
>;

function makeHost(ids: readonly string[]): RunnerHost {
	const host = Object.create(PlaudImporterPlugin.prototype) as RunnerHost;
	// An empty vault: every queued recording is new.
	host.app = {
		vault: { getMarkdownFiles: () => [] },
		metadataCache: { getFileCache: () => null },
	};
	host.client = {};
	host.disposed = false;
	host.importModalOpen = false;
	host.autoSyncTickInFlight = false;
	host.libraryWaitingForSignIn = false;
	host.libraryTimeoutId = undefined;
	host.libraryStatusEl = null;
	host.libraryRecordings = new Map(ids.map((id) => [id, rec(id)]));
	host.libraryListeners = new Set();
	// A fresh list, so a batch does not read it again.
	host.libraryScan = { recordings: ids.map((id) => rec(id)), at: new Date() };
	host.libraryScanGeneration = 0;
	host.libraryQueueGeneration = 0;
	host.librarySignIns = 0;
	host.captureStore = { whenIdle: () => Promise.resolve() };
	host.settings = {
		outputFolder: 'Plaud',
		libraryImportQueue: enqueue(null, ids),
		ignoredRecordingIds: [],
		sourceFilterEnabled: false,
		blockedDeviceSerials: [],
		blockAppRecordings: false,
	};
	host.saveSettings = vi.fn(() => Promise.resolve());
	importCalls = vi.fn<RunnerHost['importAutoSyncCandidates']>((newRecs) =>
		Promise.resolve({ imported: newRecs.length, updated: 0 }),
	);
	host.importAutoSyncCandidates = importCalls;
	return host;
}

beforeEach(() => {
	Notice.reset();
	timers = [];
	vi.stubGlobal('window', {
		setTimeout: (fn: () => void) => timers.push(fn),
		clearTimeout: () => undefined,
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('library background import', () => {
	it('imports in batches of ten, then finishes and clears the queue', async () => {
		const ids = Array.from({ length: 12 }, (_, i) => `r${i}`);
		const host = makeHost(ids);

		await host.runLibraryBatch();
		expect(importCalls).toHaveBeenCalledTimes(1);
		expect(host.settings.libraryImportQueue?.ids).toEqual(['r10', 'r11']);
		expect(host.settings.libraryImportQueue?.done).toBe(10);
		expect(host.autoSyncTickInFlight).toBe(false);

		await host.runLibraryBatch();
		await host.runLibraryBatch();
		expect(host.settings.libraryImportQueue).toBeNull();
		expect(Notice.instances.map((n) => n.message)).toContain(
			'Plaud import: finished, 12 recordings done.',
		);
	});

	it('waits while the import window or auto-sync holds the lock', async () => {
		const host = makeHost(['a']);
		host.importModalOpen = true;
		await host.runLibraryBatch();
		host.importModalOpen = false;
		host.autoSyncTickInFlight = true;
		await host.runLibraryBatch();
		expect(importCalls).not.toHaveBeenCalled();
		expect(host.settings.libraryImportQueue?.ids).toEqual(['a']);
		expect(timers).toHaveLength(2);
	});

	it('keeps a batch queued when paused while it ran', async () => {
		const host = makeHost(['a', 'b']);
		host.importAutoSyncCandidates = vi.fn(() => {
			const queue = host.settings.libraryImportQueue;
			if (queue !== null) {
				host.settings.libraryImportQueue = { ...queue, paused: true };
			}
			return Promise.resolve({ imported: 1, updated: 0 });
		});
		await host.runLibraryBatch();
		expect(host.settings.libraryImportQueue?.ids).toEqual(['a', 'b']);
		expect(host.settings.libraryImportQueue?.done).toBe(0);
	});

	it('waits for a sign-in after an expired session, then continues', async () => {
		const host = makeHost(['a']);
		host.importAutoSyncCandidates = vi.fn(() =>
			Promise.reject(new PlaudAuthError('token_rejected', 'expired')),
		);
		await host.runLibraryBatch();
		expect(host.libraryWaitingForSignIn).toBe(true);
		expect(timers).toHaveLength(0);
		expect(host.settings.libraryImportQueue?.ids).toEqual(['a']);

		// A sign-in or renewal resumes it (resumeAutoSyncIfPaused).
		Object.assign(host, {
			autoSyncState: { paused: false, consecutiveTransientFailures: 0 },
			autoSyncPauseNotice: null,
		});
		host.resumeAutoSyncIfPaused();
		expect(host.libraryWaitingForSignIn).toBe(false);
		expect(timers).toHaveLength(1);
	});

	it('counts a queued id no longer in Plaud as failed', async () => {
		const host = makeHost(['a']);
		host.settings.libraryImportQueue = enqueue(null, ['a', 'gone']);
		// The scan that runs for an unknown id finds only "a".
		Object.assign(host, {
			scanLibrary: () =>
				Promise.resolve({ recordings: [], at: new Date() }),
		});
		await host.runLibraryBatch();
		expect(host.settings.libraryImportQueue?.done).toBe(1);
		expect(host.settings.libraryImportQueue?.failed).toBe(1);
	});

	it('leaves out a queued recording that was ignored after it was queued', async () => {
		const host = makeHost(['a', 'b']);
		host.settings.ignoredRecordingIds = ['b'];
		await host.runLibraryBatch();
		expect(importCalls.mock.calls[0]?.[0].map((r) => r.id)).toEqual(['a']);
		expect(host.settings.libraryImportQueue).toMatchObject({
			ids: [],
			total: 1,
			done: 1,
			failed: 0,
		});
	});

	it('stops a cancelled batch and never settles it into a newer queue', async () => {
		const host = makeHost(['a', 'b']);
		let stopped: boolean | undefined;
		host.importAutoSyncCandidates = vi.fn<
			RunnerHost['importAutoSyncCandidates']
		>((_n, _c, _i, stop) => {
			// The user cancels and queues something else mid-batch.
			host.cancelLibraryImport();
			host.enqueueLibraryImport([rec('c')]);
			stopped = stop();
			return Promise.resolve({ imported: 2, updated: 0 });
		});
		await host.runLibraryBatch();
		expect(stopped).toBe(true);
		expect(host.settings.libraryImportQueue).toMatchObject({
			ids: ['c'],
			total: 1,
			done: 0,
		});
	});

	it('keeps nothing from a scan that a sign-in change overtook', async () => {
		const host = makeHost([]);
		host.app = { workspace: { onLayoutReady: (cb: () => void) => cb() } };
		host.client = {
			listRecordings: () => {
				host.resetLibraryScan();
				return Promise.resolve([rec('x')]);
			},
		};
		expect(await host.scanLibrary(() => undefined)).toBeNull();
		expect(host.libraryScan).toBeNull();
		expect(host.libraryRecordings.size).toBe(0);
	});

	it('stops a scan when asked between pages', async () => {
		const host = makeHost([]);
		host.app = { workspace: { onLayoutReady: (cb: () => void) => cb() } };
		let pages = 0;
		host.client = {
			listRecordings: () => {
				pages += 1;
				return Promise.resolve(
					Array.from({ length: 50 }, (_, i) => rec(`p${pages}-${i}`)),
				);
			},
		};
		expect(
			await host.scanLibrary(
				() => undefined,
				() => pages >= 2,
			),
		).toBeNull();
		expect(pages).toBe(2);
		expect(host.libraryRecordings.size).toBe(0);
	});

	it("ignores an expired session reported by a cancelled queue's batch", async () => {
		const host = makeHost(['a']);
		host.importAutoSyncCandidates = vi.fn(() => {
			host.cancelLibraryImport();
			host.enqueueLibraryImport([rec('b')]);
			return Promise.reject(
				new PlaudAuthError('token_rejected', 'expired'),
			);
		});
		await host.runLibraryBatch();
		expect(host.libraryWaitingForSignIn).toBe(false);
		expect(host.settings.libraryImportQueue?.ids).toEqual(['b']);
	});

	it('retries instead of waiting when a sign-in landed while the batch ran', async () => {
		const host = makeHost(['a']);
		Object.assign(host, {
			autoSyncState: { paused: false, consecutiveTransientFailures: 0 },
			autoSyncPauseNotice: null,
		});
		host.importAutoSyncCandidates = vi.fn(() => {
			host.resumeAutoSyncIfPaused();
			return Promise.reject(
				new PlaudAuthError('token_rejected', 'expired'),
			);
		});
		await host.runLibraryBatch();
		expect(host.libraryWaitingForSignIn).toBe(false);
		expect(timers).toHaveLength(1);
	});

	it('finds a queued 3.0 id in a 4.0 list', async () => {
		const host = makeHost([]);
		host.settings.libraryImportQueue = enqueue(null, ['abc']);
		// The 4.0 list has the same recording as of_abc, keyed by canonical id.
		host.libraryRecordings.set('abc', rec('of_abc'));
		await host.runLibraryBatch();
		expect(importCalls.mock.calls[0]?.[0].map((r) => r.id)).toEqual([
			'of_abc',
		]);
		expect(host.settings.libraryImportQueue?.done).toBe(1);
	});

	it('queues a recording once when a 3.0 queue already holds it', () => {
		const host = makeHost(['abc']);
		host.enqueueLibraryImport([rec('of_abc'), rec('of_def')]);
		expect(host.settings.libraryImportQueue).toMatchObject({
			ids: ['abc', 'def'],
			total: 2,
		});
	});

	it('keeps the batch queued when the sign-in changes mid-batch', async () => {
		const host = makeHost(['a', 'b']);
		host.importAutoSyncCandidates = vi.fn<
			RunnerHost['importAutoSyncCandidates']
		>((_n, _c, _i, stop) => {
			host.resetLibraryScan();
			expect(stop()).toBe(true);
			return Promise.resolve({ imported: 0, updated: 0 });
		});
		await host.runLibraryBatch();
		expect(host.settings.libraryImportQueue).toMatchObject({
			ids: ['a', 'b'],
			done: 0,
			failed: 0,
		});
	});

	it('reads the notes again after a scan, in the folder set now', async () => {
		const host = makeHost([]);
		host.settings.libraryImportQueue = enqueue(null, ['a']);
		const folders: string[] = [];
		host.app = {
			vault: {
				getMarkdownFiles: () => {
					folders.push(host.settings.outputFolder);
					return [];
				},
			},
			metadataCache: { getFileCache: () => null },
		};
		host.scanLibrary = () => {
			host.settings.outputFolder = 'Elsewhere';
			host.libraryRecordings.set('a', rec('a'));
			return Promise.resolve({ recordings: [rec('a')], at: new Date() });
		};
		await host.runLibraryBatch();
		expect(folders[folders.length - 1]).toBe('Elsewhere');
		expect(importCalls).toHaveBeenCalledTimes(1);
	});

	it('lists a recording once when a page shift repeats it', async () => {
		const host = makeHost([]);
		host.app = { workspace: { onLayoutReady: (cb: () => void) => cb() } };
		// A new recording shifted the second page: it repeats the last row.
		const first = Array.from({ length: 50 }, (_, i) => rec(`r${i}`));
		const pages = [first, [rec('r49'), rec('r50')]];
		host.client = {
			listRecordings: () => Promise.resolve(pages.shift() ?? []),
		};
		const scan = (await host.scanLibrary(() => undefined)) as {
			recordings: Recording[];
		} | null;
		expect(scan?.recordings.map((r) => r.id)).toHaveLength(51);
	});

	it('reads the list again before a batch when it is old', async () => {
		const host = makeHost(['a']);
		host.libraryScan = {
			recordings: [rec('a')],
			at: new Date(Date.now() - 20 * 60 * 1000),
		};
		const scan = vi.fn(() => {
			// Trashed in Plaud since the list was read.
			host.libraryRecordings.set('a', { ...rec('a'), isTrashed: true });
			return Promise.resolve({ recordings: [], at: new Date() });
		});
		host.scanLibrary = scan;
		await host.runLibraryBatch();
		expect(scan).toHaveBeenCalledTimes(1);
		expect(importCalls.mock.calls[0]?.[0]).toEqual([]);
		expect(host.settings.libraryImportQueue).toMatchObject({
			ids: [],
			total: 0,
			failed: 0,
		});
	});

	it('ignores an expired session reported for an old portal or sign-in', async () => {
		const host = makeHost(['a']);
		host.importAutoSyncCandidates = vi.fn(() => {
			host.resetLibraryScan();
			return Promise.reject(
				new PlaudAuthError('token_rejected', 'expired'),
			);
		});
		await host.runLibraryBatch();
		expect(host.libraryWaitingForSignIn).toBe(false);
		expect(timers).toHaveLength(1);
	});
});
