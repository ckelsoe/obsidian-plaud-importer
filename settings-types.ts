/**
 * The plugin's settings shape, its defaults, and the small helpers that coerce
 * a stored value back into range. Extracted from main.ts, which held them
 * beside both the settings UI that renders them and the plugin that consumes
 * them.
 *
 * Its own file because three places need it and none should have to import the
 * plugin to get it: the plugin itself, the settings tab, and the capture
 * store's generic parameter.
 */
import {
	DEFAULT_NOTE_NAME_TEMPLATE,
	trimTrailingChars,
	type CustomFrontmatterRow,
	type TagMode,
	type TranscriptPlacement,
} from 'obsidian-recording-importer-core';
import type { SignInMethod } from './reconnect-routing';
import type { OlderRecordingsPolicy } from './auto-sync-older';
import type { LibraryQueue } from './library-queue';
import type { PlaudVersion, PlaudVersionOverride } from './plaud-version';

// Curated list of Lucide icon IDs offered in the "Ribbon icon" setting.
// Each entry is a valid Lucide ID bundled with Obsidian's icon set. This
// list is intentionally short for now — a future upgrade can swap the
// dropdown for a full searchable picker without changing the settings
// schema (the stored value is a plain Lucide ID either way).
export const RIBBON_ICON_CHOICES: ReadonlyArray<{ id: string; label: string }> =
	[
		{ id: 'audio-lines', label: 'Audio waveform (default)' },
		{ id: 'mic', label: 'Microphone' },
		{ id: 'mic-vocal', label: 'Vocal mic' },
		{ id: 'headphones', label: 'Headphones' },
		{ id: 'file-audio-2', label: 'Audio file' },
		{ id: 'podcast', label: 'Podcast' },
		{ id: 'radio', label: 'Radio' },
		{ id: 'cassette-tape', label: 'Cassette tape' },
		{ id: 'volume-2', label: 'Speaker' },
		{ id: 'notebook-pen', label: 'Notebook' },
		{ id: 'captions', label: 'Captions' },
		{ id: 'users-round', label: 'Meeting participants' },
	];
const DEFAULT_RIBBON_ICON = 'audio-lines';

/**
 * Coerce a stored ribbon icon ID to a known-good value. Protects against
 * a hand-edited `data.json` or a setting left over from a future build
 * that drops an icon from the curated list — either would render an
 * empty ribbon slot otherwise.
 */
export function resolveRibbonIconId(stored: string | undefined): string {
	if (typeof stored !== 'string' || stored.length === 0) {
		return DEFAULT_RIBBON_ICON;
	}
	return RIBBON_ICON_CHOICES.some((choice) => choice.id === stored)
		? stored
		: DEFAULT_RIBBON_ICON;
}

/**
 * A paired Plaud device remembered for the recording-source filter (issue #110).
 * Snapshotted from `GET /device/list` when the user refreshes the device list in
 * settings, so the settings UI can label a device by name even offline, and a
 * blocked serial always has a friendly name. `sn` is the join key to a device
 * recording's `serial_number`.
 */
export interface StoredDevice {
	sn: string;
	name: string;
	model: string;
}

export interface PlaudImporterSettings {
	secretId: string;
	// Base host for the Plaud API. Defaults to the prod US host, but on the
	// alpha it is detected at sign-in from the portal's resolved workspace
	// domain (a theplaud.com regional staging host) and written here. Surfaced
	// in settings as the editable "API region" control for a manual override;
	// the client reads it fresh per request.
	apiBaseUrl: string;
	// v4 portal (alpha) scoping, captured at sign-in alongside apiBaseUrl.
	// The active workspace id (`ws_...`) is sent as the `x-scope-id` header on
	// every v4 data call; the device id, when present, as `x-device-id`. Empty
	// until the first sign-in captures them. Not surfaced in the settings UI.
	plaudWorkspaceId: string;
	plaudDeviceId: string;
	// Which Plaud platform to talk to (issue #143). 'auto' (the default) follows
	// plaudDetectedVersion; 'v3' or 'v4' pins one, as an escape hatch if
	// detection guesses wrong. Surfaced as the "Plaud version" dropdown.
	plaudVersionOverride: PlaudVersionOverride;
	// The platform the last sign-in's probe found Plaud accepting, or '' when no
	// sign-in has recorded one yet (an install upgraded from before detection
	// shipped, until its next sign-in, and after Clear sign-in). Written atomically with the token by the
	// capture store, and flipped to 'v4' when a 3.0 endpoint reports the account
	// has moved to Plaud 4.0. Not user-editable.
	plaudDetectedVersion: PlaudVersion | '';
	// The Plaud portal the sign-in window loads. Defaults to web.plaud.ai,
	// Plaud's production web app (see DEFAULT_SIGN_IN_PORTAL_URL).
	// A user on a different regional portal points the sign-in here, and the
	// token, workspace, region, and API domain are all detected from whatever
	// portal they log in to. Only an https URL on a trusted Plaud host is
	// honored; anything else falls back to the default at sign-in time.
	signInPortalUrl: string;
	outputFolder: string;
	subfolderTemplate: string;
	// {{...}} Moment template for each note's name (same syntax as
	// subfolderTemplate, plus {{title}}). Default "{{YYYY}}-{{MM}}-{{DD}} {{title}}"
	// reproduces the historical naming. Validated filename-safe before it is saved.
	noteNameTemplate: string;
	// {{...}} Moment template for a `datetime:` frontmatter property (issue #32).
	// Empty (the default) emits no property. Separate from the `date:` field, which
	// stays YYYY-MM-DD for Dataview, so the user can add the recording time in any
	// format (24h, 12h, ISO 8601) without disturbing existing date queries.
	datetimeTemplate: string;
	// IANA time-zone name (e.g. "America/New_York") used to render a recording's
	// times ONLY when Plaud's payload carried no capture offset for it (older
	// recordings; not seen on current accounts). Empty (the default) falls back to
	// the importing device's own zone. Normal recordings always render in their
	// own capture zone regardless of this.
	fallbackTimezone: string;
	// User-defined extra frontmatter properties (see CustomFrontmatterRow). Each
	// row's value may use {{ }} tokens; preserve keeps the note's existing value on
	// re-import. Empty (the default) writes no extra properties.
	customFrontmatter: CustomFrontmatterRow[];
	// When on, a re-import keeps any frontmatter property the user (or their
	// downstream automation) added that the plugin does not manage and that is not
	// a declared Extra frontmatter row, instead of dropping it on overwrite (#58).
	// Default on: silently losing user-written properties is the worse failure. To
	// let the plugin manage a specific property instead, declare it as an Extra
	// frontmatter row with preserve off.
	preserveUnknownFrontmatter: boolean;
	// Single character that replaces a forbidden filename/folder character (the
	// Windows-forbidden set, control codes, and brackets in a note name), and the
	// path separators inside a {{title}} folder token. Default "-". Validated to a
	// safe single char before saving (see isValidReplacementChar).
	forbiddenCharReplacement: string;
	onDuplicate: 'skip' | 'overwrite' | 'prompt';
	showRibbonIcon: boolean;
	ribbonIcon: string;
	debug: boolean;
	includeTranscript: boolean;
	defaultIncludeSummary: boolean;
	defaultIncludeAttachments: boolean;
	defaultIncludeMindmap: boolean;
	defaultIncludeCard: boolean;
	// Screenshots ("marks") the user captured during a recording (v4 MARK_MEMO).
	// On by default like the other image artifacts; only recordings that have
	// marks are affected.
	defaultIncludeScreenshots: boolean;
	// Download the original recording audio (Opus/Ogg) as a note attachment.
	// Off by default and the only default-false artifact: audio is large
	// (~15 MB per recording-hour) and grows the vault fast, so it is strictly
	// opt-in per import and per default.
	defaultIncludeAudio: boolean;
	foldTranscript: boolean;
	transcriptHeaderLevel: 1 | 2 | 3 | 4 | 5 | 6;
	// Where the transcript goes: under a heading, in a collapsed callout, or in
	// its own file (embedded or linked). See TranscriptPlacement.
	transcriptPlacement: TranscriptPlacement;
	tagMode: TagMode;
	customTags: string;
	aiKeywordsAsProperty: boolean;
	autoCloseSummary: boolean;
	autoCloseSummarySeconds: number;
	// When a recording exists in Plaud but Plaud reports it has no transcript
	// or summary yet (an in-band server error such as -12), write a placeholder
	// note carrying the recording ID and a Plaud link instead of recording a
	// bare failure. A later successful import replaces the stub automatically.
	writePlaceholderForUnprocessed: boolean;
	// Show recordings that are in Plaud's trash in the import list. Off by
	// default, matching the Plaud web UI which hides trash. Trashed recordings
	// are short accidental clips with no transcript more often than not.
	showTrashedRecordings: boolean;
	// Import-dialog view preference: hide recordings already imported AND
	// unchanged since import. New and changed (update-available) recordings
	// always show. Defaults on (issue #54: a "Skip" duplicate policy led users
	// to expect processed recordings to drop out of the list). Toggled from the
	// dialog filter bar, NOT the settings tab, so it stays out of the
	// imperative/declarative settings twin edit.
	hideProcessedRecordings: boolean;
	// Import-dialog view preference: hide imported recordings that CHANGED in
	// Plaud since import (an update is available). Defaults OFF: an update is
	// actionable (re-import overwrites the note), so those rows show unless the
	// user opts to collapse them too. Dialog-only.
	hideUpdatesRecordings: boolean;
	// Import-dialog view preference: hide recordings the user has ignored. Also
	// dialog-only, defaults on.
	hideIgnoredRecordings: boolean;
	// Plaud recording ids the user has permanently ignored (junk/personal
	// clips). Ignored recordings are dropped from the dialog list (when
	// hideIgnoredRecordings) and never pulled by auto-sync. Plugin state, not a
	// note tag: it must cover recordings that were never imported, so no note
	// exists to carry a marker. Keyed by the stable plaud-id.
	ignoredRecordingIds: string[];
	// Recording-source filter (issue #110). When on, recordings whose capture
	// source is blocked below are kept out of both manual import and, most
	// importantly, unattended auto-sync (a personal NotePin the user does not want
	// in the vault). OFF by default so existing installs keep importing everything
	// until the user opts in. Blocklist semantics: a source is imported unless it
	// is explicitly blocked, so a brand-new device is imported by default rather
	// than silently dropped.
	sourceFilterEnabled: boolean;
	// Hardware serials (device `sn`) whose recordings the user chose to skip.
	// Only consulted when sourceFilterEnabled is on. Matched against a device
	// recording's `serial_number`.
	blockedDeviceSerials: string[];
	// When on (and sourceFilterEnabled), skip non-device recordings: those made
	// through the Plaud desktop/phone app or imported, which carry no hardware
	// serial. Off by default.
	blockAppRecordings: boolean;
	// Remembered device list from the last "Refresh devices" in settings, so the
	// source filter UI can show a device's name even when offline and a blocked
	// serial always resolves to a friendly label. Not load-bearing for filtering
	// (the filter matches serials); purely for display.
	knownDevices: StoredDevice[];
	// Title write-back: when on, renaming an imported recording (via the Rename
	// recording command or a file-explorer rename) also updates that recording's
	// title in Plaud to match the new note name. OFF by default because it is the
	// only change the plugin writes back to Plaud. When off, the Rename command
	// asks each time whether to push, and a file-explorer rename stays local.
	autoUpdatePlaudTitle: boolean;
	// Auto-sync (issue #5): a background timer that imports new recordings and
	// re-imports (overwrites) changed ones on an interval, using the saved
	// default import options. OFF by default: the connection is reverse-
	// engineered, an expired session pauses it until a re-auth, and a detected
	// change OVERWRITES the note and its artifacts (Plaud wins over local
	// edits).
	autoSyncEnabled: boolean;
	// Minutes between auto-sync ticks. Coerced to [15, 1440]; default 60.
	autoSyncIntervalMinutes: number;
	// What auto-sync does with older recordings missing from the vault (see
	// auto-sync-older.ts): ask with a notice, import them, or leave them out.
	autoSyncOlderRecordings: OlderRecordingsPolicy;
	// Auto-sync's watermark (runAutoSyncTick in the core library): every
	// recording edited at or before it was seen by an earlier tick. null until
	// the first tick.
	autoSyncWatermarkMs: number | null;
	// The library's background import still to run (library-queue.ts), kept so
	// a restart resumes it. null when nothing is queued.
	libraryImportQueue: LibraryQueue | null;
	// How the current session was captured: the embedded email window or the
	// browser/bookmarklet flow. Routes Reconnect to the sign-in method that can
	// work for the account (Google/Apple cannot complete in the embedded
	// window). Empty for sessions from before 0.32.0; those fall back to the
	// legacy stored-WRT heuristic in reconnectPrefersWindow.
	signInMethod: SignInMethod;
	// One-shot stamp for the pre-expiry session warning (issue #78): the exact
	// exp (epoch ms) the user was already warned about, so a restart inside
	// the warn window does not re-nag. 0 = never warned. Additive key:
	// pre-0.34.0 settings read the default via the load-time spread, no
	// migration needed.
	sessionWarnedForExpMs: number;
	// Schema version for one-time settings migrations. Absent (pre-0.21.0) reads
	// as 0. Version 1 rewrote the subfolder/note-name date templates from the old
	// bespoke lowercase tokens to real Moment tokens (issue #30). Bumped only when
	// a stored-settings shape needs an output-preserving rewrite on load.
	settingsVersion: number;
}

// Current settings schema version. A fresh install is born at this version and
// runs no migrations; loadSettings compares the STORED version against it.
//   1 (issue #30): date templates moved to Moment tokens.
//   2 (issue #87): the sign-in partition became per-vault, so an existing window
//      session no longer lives where this vault looks for it. Nothing in
//      data.json changes; the bump exists to fire the one-time heads-up exactly
//      once per vault rather than on every load.
export const CURRENT_SETTINGS_VERSION = 2;

// The sign-in portal default: Plaud's production web app. It serves the 3.0
// or the 4.0 app by account and talks to the production API (api.plaud.ai).
// beta.plaud.ai, the previous default, is a pre-release build wired to
// Plaud's test API cluster (api-test.plaud.ai, and api-pre-* regionally);
// measured from both portals' bundles on 2026-10-15.
export const DEFAULT_SIGN_IN_PORTAL_URL = 'https://web.plaud.ai';

// Earlier defaults. A stored value that still equals one of these was almost
// certainly never chosen, only inherited, so it moves to the current default
// on load. A user who typed any other portal keeps it.
const RETIRED_PORTAL_DEFAULTS: readonly string[] = [
	'https://alpha.plaud.ai',
	'https://beta.plaud.ai',
];

const PRODUCTION_API_BASE_URL = 'https://api.plaud.ai';

/**
 * True for one of Plaud's pre-release API hosts, the ones beta.plaud.ai talks
 * to: `api-test.plaud.ai`, and regional `api-pre-<region>.plaud.ai` (an EU
 * beta account lands on `api-pre-euc1`, issue #148).
 */
export function isPreReleaseApiHost(host: string): boolean {
	const h = host.toLowerCase();
	if (h === 'api-test.plaud.ai') return true;
	const prefix = 'api-pre-';
	const suffix = '.plaud.ai';
	if (!h.startsWith(prefix) || !h.endsWith(suffix)) return false;
	const region = h.slice(prefix.length, h.length - suffix.length);
	return region.length > 0 && /^[a-z0-9-]+$/.test(region);
}

/**
 * The API host to use for a stored settings value. A pre-release host moves to
 * production: beta.plaud.ai is being retired, and its servers share accounts,
 * sign-in, and recordings with production (measured 2026-10-15: one token
 * lists the same recordings on api-test and api.plaud.ai, and the session
 * cookies are scoped to .plaud.ai, so renewal keeps working across the move).
 * A regional account then follows Plaud's -302 region redirect from
 * api.plaud.ai to its own production host, which every client path already
 * handles. Any other value, including a malformed one, is returned unchanged.
 */
export function migrateApiBaseUrl(stored: unknown): string {
	if (typeof stored !== 'string' || stored.trim().length === 0) {
		return PRODUCTION_API_BASE_URL;
	}
	try {
		return isPreReleaseApiHost(new URL(stored.trim()).hostname)
			? PRODUCTION_API_BASE_URL
			: stored;
	} catch {
		return stored;
	}
}

/**
 * The sign-in portal to use for a stored settings value: the current default
 * for a missing, blank, or retired-default value, else the stored value as is.
 */
export function migrateSignInPortalUrl(stored: unknown): string {
	if (
		typeof stored !== 'string' ||
		stored.trim().length === 0 ||
		RETIRED_PORTAL_DEFAULTS.includes(trimTrailingChars(stored.trim(), '/'))
	) {
		return DEFAULT_SIGN_IN_PORTAL_URL;
	}
	return stored;
}

export const DEFAULT_SETTINGS: PlaudImporterSettings = {
	secretId: '',
	apiBaseUrl: PRODUCTION_API_BASE_URL,
	plaudWorkspaceId: '',
	plaudDeviceId: '',
	plaudVersionOverride: 'auto',
	plaudDetectedVersion: '',
	signInPortalUrl: DEFAULT_SIGN_IN_PORTAL_URL,
	outputFolder: 'Plaud',
	subfolderTemplate: '{{YYYY}}/{{MM}}',
	noteNameTemplate: DEFAULT_NOTE_NAME_TEMPLATE,
	datetimeTemplate: '',
	fallbackTimezone: '',
	// A real, editable example so the setting is self-documenting on a fresh
	// install. Writes "Recording Source: Plaud Importer" to new imports until the
	// user edits or removes it. Existing configs (which already stored a value)
	// are unaffected.
	customFrontmatter: [
		{ key: 'Recording Source', value: 'Plaud Importer', preserve: true },
	],
	preserveUnknownFrontmatter: true,
	forbiddenCharReplacement: '-',
	onDuplicate: 'prompt',
	showRibbonIcon: true,
	ribbonIcon: DEFAULT_RIBBON_ICON,
	debug: false,
	includeTranscript: true,
	defaultIncludeSummary: true,
	defaultIncludeAttachments: true,
	defaultIncludeMindmap: true,
	defaultIncludeCard: true,
	defaultIncludeScreenshots: true,
	defaultIncludeAudio: false,
	foldTranscript: true,
	transcriptHeaderLevel: 4,
	transcriptPlacement: 'heading',
	// 'plaud' keeps human-set Plaud tags but drops the AI keyword guesses
	// that were flooding vaults with single-use tags. aiKeywordsAsProperty
	// is off by default because Plaud's keyword list can run to hundreds of
	// low-value entries per recording; users who want it can opt back in.
	tagMode: 'plaud',
	customTags: 'plaud-meeting',
	aiKeywordsAsProperty: false,
	autoCloseSummary: true,
	autoCloseSummarySeconds: 20,
	writePlaceholderForUnprocessed: true,
	showTrashedRecordings: false,
	hideProcessedRecordings: true,
	hideUpdatesRecordings: false,
	hideIgnoredRecordings: true,
	ignoredRecordingIds: [],
	sourceFilterEnabled: false,
	blockedDeviceSerials: [],
	blockAppRecordings: false,
	knownDevices: [],
	autoUpdatePlaudTitle: false,
	autoSyncEnabled: false,
	autoSyncIntervalMinutes: 60,
	autoSyncOlderRecordings: 'ask',
	autoSyncWatermarkMs: null,
	libraryImportQueue: null,
	signInMethod: '',
	sessionWarnedForExpMs: 0,
	settingsVersion: CURRENT_SETTINGS_VERSION,
};
