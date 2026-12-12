import {
	enqueue,
	isLibraryQueue,
	LIBRARY_BATCH_SIZE,
	nextBatch,
	queueDoneMessage,
	queueProgressText,
	settleBatch,
} from '../library-queue';

describe('library queue', () => {
	it('starts a queue and skips ids already waiting', () => {
		const q = enqueue(enqueue(null, ['a', 'b']), ['b', 'c', 'c']);
		expect(q.ids).toEqual(['a', 'b', 'c']);
		expect(q.total).toBe(3);
	});

	it('takes batches of the batch size and settles them', () => {
		const ids = Array.from({ length: 25 }, (_, i) => `r${i}`);
		let q = enqueue(null, ids);
		const batch = nextBatch(q);
		expect(batch).toHaveLength(LIBRARY_BATCH_SIZE);
		q = settleBatch(q, batch, 8);
		expect(q.ids).toHaveLength(15);
		expect(q.done).toBe(8);
		expect(q.failed).toBe(2);
		expect(queueProgressText(q, false)).toBe('Plaud import: 10 of 25');
	});

	it('drops excluded ids from the total instead of counting them as failed', () => {
		const q = settleBatch(
			enqueue(null, ['a', 'b', 'c']),
			['a', 'b', 'c'],
			1,
			1,
		);
		expect(q).toMatchObject({ ids: [], total: 2, done: 1, failed: 1 });
	});

	it('reports paused and sign-in states', () => {
		const q = { ...enqueue(null, ['a']), paused: true };
		expect(queueProgressText(q, false)).toBe(
			'Plaud import: paused (0 of 1)',
		);
		expect(queueProgressText(q, true)).toBe(
			'Plaud import: sign in to continue (0 of 1)',
		);
	});

	it('says how many finished and how many failed', () => {
		const q = settleBatch(enqueue(null, ['a', 'b']), ['a', 'b'], 1);
		expect(queueDoneMessage(q)).toBe(
			'Plaud import: finished, 1 recording done, 1 could not be imported. Try those again from the library.',
		);
		expect(queueDoneMessage(settleBatch(q, [], 0))).toContain(
			'1 could not',
		);
	});

	it('validates the saved queue', () => {
		expect(isLibraryQueue(enqueue(null, ['a']))).toBe(true);
		expect(isLibraryQueue(null)).toBe(false);
		expect(
			isLibraryQueue({
				ids: [1],
				total: 1,
				done: 0,
				failed: 0,
				paused: false,
			}),
		).toBe(false);
		expect(
			isLibraryQueue({
				ids: [],
				total: -1,
				done: 0,
				failed: 0,
				paused: false,
			}),
		).toBe(false);
		expect(
			isLibraryQueue({
				ids: [],
				total: 0,
				done: 0,
				failed: 0,
				paused: 'no',
			}),
		).toBe(false);
	});
});
