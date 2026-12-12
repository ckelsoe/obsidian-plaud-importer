import {
	isCatchUpPending,
	isOlderRecordingsPolicy,
	nextOlderCheckStep,
	olderMissingMessage,
} from '../auto-sync-older';

describe('nextOlderCheckStep', () => {
	it('is done when nothing older is missing, importing or not', () => {
		expect(
			nextOlderCheckStep({
				importing: false,
				olderMissing: 0,
				written: 0,
			}),
		).toEqual({ kind: 'done' });
		expect(
			nextOlderCheckStep({
				importing: true,
				olderMissing: 0,
				written: 5,
			}),
		).toEqual({ kind: 'done' });
	});

	it('asks when older recordings are missing and the user has not agreed yet', () => {
		expect(
			nextOlderCheckStep({
				importing: false,
				olderMissing: 12,
				written: 3,
			}),
		).toEqual({ kind: 'ask', count: 12 });
	});

	it('continues while importing makes progress', () => {
		expect(
			nextOlderCheckStep({
				importing: true,
				olderMissing: 40,
				written: 25,
			}),
		).toEqual({ kind: 'continue' });
	});

	it('stops when importing writes nothing, so it cannot loop forever', () => {
		expect(
			nextOlderCheckStep({
				importing: true,
				olderMissing: 4,
				written: 0,
			}),
		).toEqual({ kind: 'stalled', count: 4 });
	});
});

describe('isOlderRecordingsPolicy', () => {
	it.each(['ask', 'always', 'never'])('accepts %s', (value) => {
		expect(isOlderRecordingsPolicy(value)).toBe(true);
	});

	it.each([['Ask'], [''], [null], [undefined], [1]])(
		'rejects %o',
		(value) => {
			expect(isOlderRecordingsPolicy(value)).toBe(false);
		},
	);
});

describe('isCatchUpPending', () => {
	const base = {
		autoSyncEnabled: true,
		paused: false,
		olderCheckDue: true,
		approved: true,
		policy: 'ask' as const,
	};

	it('is pending while an approved import has older recordings to check', () => {
		expect(isCatchUpPending(base)).toBe(true);
	});

	it('is pending under the import setting without an approval', () => {
		expect(
			isCatchUpPending({ ...base, approved: false, policy: 'always' }),
		).toBe(true);
	});

	it.each([
		['auto-sync is off', { autoSyncEnabled: false }],
		['sync is paused for sign-in', { paused: true }],
		['the check is finished', { olderCheckDue: false }],
		['the user has not approved', { approved: false }],
	])('is not pending when %s', (_label, change) => {
		expect(isCatchUpPending({ ...base, ...change })).toBe(false);
	});
});

describe('olderMissingMessage', () => {
	it('uses the singular for one recording', () => {
		expect(olderMissingMessage(1)).toBe(
			'Plaud auto-sync: 1 older recording is not in your vault.',
		);
	});

	it('counts several recordings', () => {
		expect(olderMissingMessage(212)).toBe(
			'Plaud auto-sync: 212 older recordings are not in your vault.',
		);
	});
});
