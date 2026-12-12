// The Plaud library view's model: every recording in Plaud, and every note
// whose recording is gone, each with one status. Pure, so the classification,
// counts, filters and month groups are unit-tested without Obsidian.

import {
	classifyRecording,
	findImportedNote,
	isRecordingSourceAllowed,
	recordingAmbiguousKeys,
	type buildSourceFilter,
	type ImportedIndex,
	type ImportedRecord,
	type Recording,
	type RecordingId,
} from 'obsidian-recording-importer-core';

type SourceFilter = ReturnType<typeof buildSourceFilter>;

export type LibraryStatus =
	| 'missing'
	| 'update'
	| 'in-vault'
	| 'legacy'
	| 'processing'
	| 'ignored'
	| 'blocked'
	| 'trashed'
	| 'orphan';

/** Display order of the status filters, and their labels. */
export const LIBRARY_STATUSES: ReadonlyArray<{
	readonly status: LibraryStatus;
	readonly label: string;
}> = [
	{ status: 'missing', label: 'Not imported' },
	{ status: 'update', label: 'Update available' },
	{ status: 'in-vault', label: 'In vault' },
	{ status: 'legacy', label: 'Needs id migration' },
	{ status: 'processing', label: 'Processing in Plaud' },
	{ status: 'ignored', label: 'Ignored' },
	{ status: 'blocked', label: 'Source turned off' },
	{ status: 'trashed', label: 'In Plaud trash' },
	{ status: 'orphan', label: 'Not in Plaud' },
];

/** Statuses a background import can act on. */
export const IMPORTABLE: ReadonlySet<LibraryStatus> = new Set([
	'missing',
	'update',
]);

export interface LibraryEntry {
	/** The recording id, or the note path for a note with no recording. */
	readonly key: string;
	readonly status: LibraryStatus;
	readonly title: string;
	readonly recording?: Recording;
	readonly note?: ImportedRecord;
}

/**
 * One recording's status. Trash and the source filter come first, then the
 * auto-sync rules (classifyRecording in the core library): the ignore list,
 * the readiness check, and an update only for a note matched by its id.
 * The background import uses this too, so it acts on what the row shows.
 */
export function libraryStatus(
	recording: Recording,
	index: ImportedIndex,
	ignoredIds: ReadonlySet<RecordingId>,
	sourceFilter: SourceFilter,
	ambiguousKeys: ReadonlySet<string>,
): LibraryStatus {
	if (recording.isTrashed) return 'trashed';
	if (!isRecordingSourceAllowed(recording, sourceFilter)) return 'blocked';
	const kind = classifyRecording(recording, index, ignoredIds, ambiguousKeys);
	if (kind === 'ignored') return 'ignored';
	// The list says Plaud has no transcript and no summary yet: the import
	// would skip it (runImport in the core library). The 4.0 portal's list
	// does not say, so there it stays importable.
	if (
		!recording.contentAvailabilityUnknown &&
		!recording.transcriptAvailable &&
		!recording.summaryAvailable
	) {
		return 'processing';
	}
	switch (kind) {
		case 'skipped-wait-pull':
			return 'processing';
		case 'new':
			return 'missing';
		case 'changed':
			return 'update';
		default:
			// Current. A note matched by date and length has a stale id.
			return findImportedNote(index, recording, ambiguousKeys)
				?.matchedBy === 'id'
				? 'in-vault'
				: 'legacy';
	}
}

/** File name without folders or the `.md` extension. */
function noteTitle(path: string): string {
	const name = path.slice(path.lastIndexOf('/') + 1);
	return name.endsWith('.md') ? name.slice(0, -3) : name;
}

/**
 * Classify the full list against the vault. Notes the index knows by id whose
 * recording is not in the list come last, as `orphan`.
 */
export function classifyLibrary(
	recordings: readonly Recording[],
	index: ImportedIndex,
	ignoredIds: ReadonlySet<RecordingId>,
	sourceFilter: SourceFilter,
): LibraryEntry[] {
	const ambiguousKeys = recordingAmbiguousKeys(recordings);
	const matchedPaths = new Set<string>();
	const entries: LibraryEntry[] = recordings.map((recording) => {
		const match = findImportedNote(index, recording, ambiguousKeys);
		if (match !== null) matchedPaths.add(match.record.path);
		return {
			key: recording.id,
			status: libraryStatus(
				recording,
				index,
				ignoredIds,
				sourceFilter,
				ambiguousKeys,
			),
			title: recording.title,
			recording,
			note: match?.record,
		};
	});
	for (const note of index.byId.values()) {
		if (matchedPaths.has(note.path)) continue;
		matchedPaths.add(note.path);
		entries.push({
			key: note.path,
			status: 'orphan',
			title: noteTitle(note.path),
			note,
		});
	}
	return entries;
}

export function countByStatus(
	entries: readonly LibraryEntry[],
): ReadonlyMap<LibraryStatus, number> {
	const counts = new Map<LibraryStatus, number>();
	for (const e of entries)
		counts.set(e.status, (counts.get(e.status) ?? 0) + 1);
	return counts;
}

export interface LibraryFilter {
	/** Empty: every status. */
	readonly statuses: ReadonlySet<LibraryStatus>;
	/** Matched against the title, case ignored. */
	readonly query: string;
	/**
	 * Inclusive `YYYY-MM-DD` bounds on the recording's capture day; notes with
	 * no recording pass.
	 */
	readonly from?: string;
	readonly to?: string;
	/** A source label; empty: every source. */
	readonly source: string;
}

/**
 * The capture day of a recording as `YYYY-MM-DD`, in the time zone its date
 * is shown in, so filters and month groups match what each row says.
 */
export type DayOf = (recording: Recording) => string;

export function filterLibrary(
	entries: readonly LibraryEntry[],
	filter: LibraryFilter,
	sourceLabel: (entry: LibraryEntry) => string,
	dayOf: DayOf,
): LibraryEntry[] {
	const query = filter.query.trim().toLowerCase();
	return entries.filter((e) => {
		if (filter.statuses.size > 0 && !filter.statuses.has(e.status)) {
			return false;
		}
		if (query.length > 0 && !e.title.toLowerCase().includes(query)) {
			return false;
		}
		if (e.recording !== undefined) {
			const day = dayOf(e.recording);
			if (filter.from !== undefined && day < filter.from) return false;
			if (filter.to !== undefined && day > filter.to) return false;
		}
		if (filter.source.length > 0 && sourceLabel(e) !== filter.source) {
			return false;
		}
		return true;
	});
}

export interface LibraryGroup {
	/** `YYYY-MM` of the recording date, or `notes` for notes with no recording. */
	readonly key: string;
	/** The first day of the month, for a label; undefined for `notes`. */
	readonly month?: Date;
	readonly entries: readonly LibraryEntry[];
}

/** Newest month first, rows newest first; notes with no recording last. */
export function groupByMonth(
	entries: readonly LibraryEntry[],
	dayOf: DayOf,
): LibraryGroup[] {
	const byKey = new Map<string, LibraryEntry[]>();
	const months = new Map<string, Date>();
	for (const e of entries) {
		let key = 'notes';
		if (e.recording !== undefined) {
			key = dayOf(e.recording).slice(0, 7);
			const [y, m] = key.split('-').map(Number);
			months.set(key, new Date(y ?? 0, (m ?? 1) - 1, 1));
		}
		const list = byKey.get(key);
		if (list === undefined) byKey.set(key, [e]);
		else list.push(e);
	}
	const time = (e: LibraryEntry): number =>
		e.recording?.createdAt.getTime() ?? 0;
	return [...byKey.entries()]
		.map(([key, list]) => ({
			key,
			month: months.get(key),
			entries: list.sort((a, b) => time(b) - time(a)),
		}))
		.sort((a, b) => {
			if (a.key === 'notes') return 1;
			if (b.key === 'notes') return -1;
			return b.key.localeCompare(a.key);
		});
}
