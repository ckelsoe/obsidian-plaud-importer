// What auto-sync does about older recordings missing from the vault: recordings
// at or below its watermark that a full scan finds without a note, for example
// after time away while sync was paused, or a note the user deleted. Auto-sync
// always imports new recordings; these it only imports with the user's consent,
// because a user may have left them out on purpose.

/** The "Older recordings" setting: ask with a notice, import, or leave out. */
export type OlderRecordingsPolicy = 'ask' | 'always' | 'never';

export function isOlderRecordingsPolicy(
	value: unknown,
): value is OlderRecordingsPolicy {
	return value === 'ask' || value === 'always' || value === 'never';
}

/** What the scheduler does after a tick that ran a full scan. */
export type OlderCheckStep =
	/** Nothing older is missing: stop checking for this session. */
	| { readonly kind: 'done' }
	/** Importing and making progress: run another tick soon. */
	| { readonly kind: 'continue' }
	/** Not importing: ask the user with a notice. */
	| { readonly kind: 'ask'; readonly count: number }
	/** Importing, but this tick wrote nothing: stop and tell the user. */
	| { readonly kind: 'stalled'; readonly count: number };

export function nextOlderCheckStep(tick: {
	/** The tick imported older recordings (setting or the user's consent). */
	readonly importing: boolean;
	/** Older recordings still missing after the tick. */
	readonly olderMissing: number;
	/** Notes the tick wrote: new, older and updated together. */
	readonly written: number;
}): OlderCheckStep {
	if (tick.olderMissing <= 0) return { kind: 'done' };
	if (!tick.importing) return { kind: 'ask', count: tick.olderMissing };
	return tick.written > 0
		? { kind: 'continue' }
		: { kind: 'stalled', count: tick.olderMissing };
}

/**
 * Whether an older-recordings import is under way, so a catch-up tick that was
 * skipped or failed is tried again soon instead of at the next interval.
 */
export function isCatchUpPending(state: {
	readonly autoSyncEnabled: boolean;
	readonly paused: boolean;
	readonly olderCheckDue: boolean;
	readonly approved: boolean;
	readonly policy: OlderRecordingsPolicy;
}): boolean {
	return (
		state.autoSyncEnabled &&
		!state.paused &&
		state.olderCheckDue &&
		(state.approved || state.policy === 'always')
	);
}

/** The notice text for an `ask` step. */
export function olderMissingMessage(count: number): string {
	return count === 1
		? 'Plaud auto-sync: 1 older recording is not in your vault.'
		: `Plaud auto-sync: ${count} older recordings are not in your vault.`;
}
