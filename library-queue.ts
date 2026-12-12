// The library's background import queue: recording ids waiting to import, in
// batches, with progress. Saved in data.json so a restart resumes it. Pure, so
// the queue arithmetic and the validation of the saved value are unit-tested.

export const LIBRARY_BATCH_SIZE = 10;

export interface LibraryQueue {
	/** Recording ids still to import, in order. */
	readonly ids: readonly string[];
	/** Every id ever queued in this run, for "n of total". */
	readonly total: number;
	/** Ids that finished: imported, updated, or already up to date. */
	readonly done: number;
	/** Ids that could not be imported. */
	readonly failed: number;
	/** Paused by the user. */
	readonly paused: boolean;
}

function isCount(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/** Validate the saved queue from data.json. */
export function isLibraryQueue(value: unknown): value is LibraryQueue {
	if (typeof value !== 'object' || value === null) return false;
	const q = value as Record<string, unknown>;
	return (
		Array.isArray(q.ids) &&
		q.ids.every((id: unknown) => typeof id === 'string' && id.length > 0) &&
		isCount(q.total) &&
		isCount(q.done) &&
		isCount(q.failed) &&
		typeof q.paused === 'boolean'
	);
}

/** Add ids to the queue (or start one), skipping ids already waiting. */
export function enqueue(
	queue: LibraryQueue | null,
	ids: readonly string[],
): LibraryQueue {
	const base = queue ?? {
		ids: [],
		total: 0,
		done: 0,
		failed: 0,
		paused: false,
	};
	const waiting = new Set(base.ids);
	const added = ids.filter((id) => {
		if (waiting.has(id)) return false;
		waiting.add(id);
		return true;
	});
	return {
		...base,
		ids: [...base.ids, ...added],
		total: base.total + added.length,
	};
}

/** The next batch to import; the queue keeps it until `settleBatch`. */
export function nextBatch(queue: LibraryQueue): readonly string[] {
	return queue.ids.slice(0, LIBRARY_BATCH_SIZE);
}

/**
 * Remove a finished batch: `ok` of its ids landed and `excluded` were left
 * out (ignored, a source turned off, or moved to the trash after they were
 * queued), so they leave the count too. The rest failed.
 */
export function settleBatch(
	queue: LibraryQueue,
	batch: readonly string[],
	ok: number,
	excluded = 0,
): LibraryQueue {
	const settled = new Set(batch);
	const left = Math.min(Math.max(excluded, 0), batch.length);
	const landed = Math.min(Math.max(ok, 0), batch.length - left);
	return {
		...queue,
		ids: queue.ids.filter((id) => !settled.has(id)),
		total: queue.total - left,
		done: queue.done + landed,
		failed: queue.failed + batch.length - left - landed,
	};
}

/** Status bar text. */
export function queueProgressText(
	queue: LibraryQueue,
	waitingForSignIn: boolean,
): string {
	const at = `${queue.done + queue.failed} of ${queue.total}`;
	if (waitingForSignIn) return `Plaud import: sign in to continue (${at})`;
	if (queue.paused) return `Plaud import: paused (${at})`;
	return `Plaud import: ${at}`;
}

/** The notice when the queue empties. */
export function queueDoneMessage(queue: LibraryQueue): string {
	const imported = `${queue.done} ${queue.done === 1 ? 'recording' : 'recordings'}`;
	return queue.failed === 0
		? `Plaud import: finished, ${imported} done.`
		: `Plaud import: finished, ${imported} done, ${queue.failed} could not be imported. Try those again from the library.`;
}
