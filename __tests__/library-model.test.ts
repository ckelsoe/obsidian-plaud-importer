import type {
	ImportedIndex,
	ImportedRecord,
	Recording,
	RecordingId,
} from 'obsidian-recording-importer-core';
import {
	buildSourceFilter,
	formatDate,
} from 'obsidian-recording-importer-core';
import {
	classifyLibrary,
	countByStatus,
	filterLibrary,
	groupByMonth,
	type DayOf,
	type LibraryEntry,
} from '../library-model';

// Capture day in UTC; the dates below are at UTC noon so every zone agrees.
const utcDay: DayOf = (r) => formatDate(r.createdAt, 0).slice(0, 10);
const noonUtc = (y: number, m: number, d: number): Date =>
	new Date(Date.UTC(y, m, d, 12));

function rec(id: string, over: Partial<Recording> = {}): Recording {
	return {
		id: id as RecordingId,
		title: `Title ${id}`,
		createdAt: new Date(2026, 5, 10, 9, 0),
		endsAt: new Date(2026, 5, 10, 9, 1),
		durationSeconds: 60,
		captureOffsetMinutes: null,
		transcriptAvailable: true,
		summaryAvailable: true,
		isTrashed: false,
		versionMs: 100,
		...over,
	};
}

function index(
	notes: ReadonlyArray<[string, ImportedRecord]>,
	fuzzy?: ImportedRecord,
): ImportedIndex {
	// Answers every fuzzy key with `fuzzy`, to stand for a legacy note.
	class AnyKey extends Map<string, ImportedRecord | null> {
		override get(): ImportedRecord | null | undefined {
			return fuzzy;
		}
	}
	return {
		byId: new Map(notes.map(([id, r]) => [id as RecordingId, r])),
		byInstant: new AnyKey(),
		byDay: new Map(),
		canonicalId: (id) => id,
	};
}

const noFilter = buildSourceFilter({
	sourceFilterEnabled: false,
	blockedDeviceSerials: [],
	blockAppRecordings: false,
});

describe('classifyLibrary', () => {
	it('gives each recording and each orphan note one status', () => {
		const entries = classifyLibrary(
			[
				rec('missing'),
				rec('current'),
				rec('stale', { versionMs: 500 }),
				rec('ignored'),
				rec('processing', {
					waitPull: true,
					transcriptAvailable: false,
					summaryAvailable: false,
				}),
				// waitPull tracks the audio copy, not the transcript: ready to import.
				rec('audio-pending', { waitPull: true }),
				// The list says there is no content yet: the import would skip it.
				rec('empty', {
					transcriptAvailable: false,
					summaryAvailable: false,
				}),
				// The 4.0 list does not say: importable.
				rec('unknown', {
					transcriptAvailable: false,
					summaryAvailable: false,
					contentAvailabilityUnknown: true,
				}),
				rec('trashed', { isTrashed: true }),
			],
			index([
				['current', { path: 'P/current.md', versionMs: 100 }],
				['stale', { path: 'P/stale.md', versionMs: 100 }],
				['gone', { path: 'P/Old talk.md', versionMs: 100 }],
			]),
			new Set(['ignored' as RecordingId]),
			noFilter,
		);
		expect(entries.map((e) => [e.key, e.status])).toEqual([
			['missing', 'missing'],
			['current', 'in-vault'],
			['stale', 'update'],
			['ignored', 'ignored'],
			['processing', 'processing'],
			['audio-pending', 'missing'],
			['empty', 'processing'],
			['unknown', 'missing'],
			['trashed', 'trashed'],
			['P/Old talk.md', 'orphan'],
		]);
		expect(entries[entries.length - 1]?.title).toBe('Old talk');
	});

	it('marks a note matched only by date and length as needing id migration, never as an update', () => {
		const entries = classifyLibrary(
			[rec('a'), rec('b', { versionMs: 900, durationSeconds: 120 })],
			index([], { path: 'P/a.md', versionMs: 100 }),
			new Set(),
			noFilter,
		);
		expect(entries.map((e) => e.status)).toEqual(['legacy', 'legacy']);
	});

	it('marks a recording from a turned-off source as blocked, even with an update', () => {
		const app = { source: { kind: 'app' } as Recording['source'] };
		const entries = classifyLibrary(
			[rec('app', app), rec('old', { ...app, versionMs: 900 })],
			index([['old', { path: 'P/old.md', versionMs: 100 }]]),
			new Set(),
			buildSourceFilter({
				sourceFilterEnabled: true,
				blockedDeviceSerials: [],
				blockAppRecordings: true,
			}),
		);
		expect(entries.map((e) => e.status)).toEqual(['blocked', 'blocked']);
	});
});

describe('countByStatus and filterLibrary', () => {
	const entries: LibraryEntry[] = [
		{
			key: 'a',
			status: 'missing',
			title: 'Team sync',
			recording: rec('a'),
		},
		{
			key: 'b',
			status: 'missing',
			title: 'Budget review',
			recording: rec('b', { createdAt: noonUtc(2026, 0, 5) }),
		},
		{
			key: 'c',
			status: 'in-vault',
			title: 'Team lunch',
			recording: rec('c'),
		},
		{ key: 'P/x.md', status: 'orphan', title: 'x' },
	];
	const label = (e: LibraryEntry): string =>
		e.key === 'a' ? 'NotePin' : 'App';

	it('counts each status', () => {
		const counts = countByStatus(entries);
		expect(counts.get('missing')).toBe(2);
		expect(counts.get('in-vault')).toBe(1);
		expect(counts.get('orphan')).toBe(1);
	});

	it('filters by status, title, date range and source', () => {
		const all = { statuses: new Set<never>(), query: '', source: '' };
		expect(
			filterLibrary(
				entries,
				{ ...all, statuses: new Set(['missing'] as const) },
				label,
				utcDay,
			).map((e) => e.key),
		).toEqual(['a', 'b']);
		expect(
			filterLibrary(
				entries,
				{ ...all, query: 'TEAM' },
				label,
				utcDay,
			).map((e) => e.key),
		).toEqual(['a', 'c']);
		expect(
			filterLibrary(
				entries,
				{
					...all,
					from: '2026-01-01',
					to: '2026-01-05',
				},
				label,
				utcDay,
			).map((e) => e.key),
		).toEqual(['b', 'P/x.md']);
		expect(
			filterLibrary(
				entries,
				{ ...all, source: 'NotePin' },
				label,
				utcDay,
			).map((e) => e.key),
		).toEqual(['a']);
	});
});

describe('groupByMonth', () => {
	it('puts the newest month first, newest rows first, and notes last', () => {
		const groups = groupByMonth(
			[
				{ key: 'P/x.md', status: 'orphan', title: 'x' },
				{
					key: 'jan',
					status: 'missing',
					title: 'jan',
					recording: rec('jan', { createdAt: noonUtc(2026, 0, 3) }),
				},
				{
					key: 'jun-early',
					status: 'missing',
					title: 'jun-early',
					recording: rec('e', { createdAt: noonUtc(2026, 5, 1) }),
				},
				{
					key: 'jun-late',
					status: 'missing',
					title: 'jun-late',
					recording: rec('l', { createdAt: noonUtc(2026, 5, 20) }),
				},
			],
			utcDay,
		);
		expect(groups.map((g) => g.key)).toEqual([
			'2026-06',
			'2026-01',
			'notes',
		]);
		expect(groups[0]?.entries.map((e) => e.key)).toEqual([
			'jun-late',
			'jun-early',
		]);
		expect(groups[2]?.month).toBeUndefined();
	});
});

describe('capture day', () => {
	it('groups and filters by the day each row shows, not the device zone', () => {
		// 00:30 UTC on January 1 is still December 31 in New York (UTC-5).
		const newYork: DayOf = (r) =>
			formatDate(r.createdAt, -300).slice(0, 10);
		const entries: LibraryEntry[] = [
			{
				key: 'a',
				status: 'missing',
				title: 'a',
				recording: rec('a', {
					createdAt: new Date(Date.UTC(2026, 0, 1, 0, 30)),
				}),
			},
		];
		expect(groupByMonth(entries, newYork).map((g) => g.key)).toEqual([
			'2025-12',
		]);
		const filter = {
			statuses: new Set<never>(),
			query: '',
			source: '',
			from: '2025-12-31',
			to: '2025-12-31',
		};
		expect(filterLibrary(entries, filter, () => '', newYork)).toHaveLength(
			1,
		);
		expect(filterLibrary(entries, filter, () => '', utcDay)).toHaveLength(
			0,
		);
	});
});
