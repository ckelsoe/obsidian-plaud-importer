/**
 * The settings tab: every control the user sees, declared through
 * getSettingDefinitions() (Obsidian 1.13.1+). The top level shows the
 * connection status and one sub-page per area; long reference text sits in a
 * collapsed "How it works" block under its row.
 *
 * Extracted from main.ts, where it was the largest single thing in a 5,684
 * line file. The copy constants come with it: the token reference tables and
 * description strings are settings-tab content, held in consts rather than
 * inline literals so the obsidianmd sentence-case lint (which only inspects
 * literals written at the call site) accepts product names mid-sentence.
 */
import {
	App,
	type DropdownComponent,
	Notice,
	type Plugin,
	PluginSettingTab,
	SecretComponent,
	Setting,
	type TextComponent,
	type SettingDefinitionItem,
	setIcon,
} from 'obsidian';
import { describeTokenLifetime, readTokenLifetime } from './plaud-token';
import { deviceModelLabel } from './plaud-client';
import { isTrustedPlaudUrl } from './plaud-hosts';
import { PLAUD_PROFILE } from './plaud-profile';
import {
	DEFAULT_NOTE_NAME_TEMPLATE,
	isValidNoteNameTemplate,
	resolveSubfolder,
	buildNoteName,
	formatDatetime,
	zoneOffsetMinutes,
	isValidReplacementChar,
	TEMPLATE_PREVIEW_DATE,
	TEMPLATE_PREVIEW_DATETIME,
	TEMPLATE_PREVIEW_TITLE,
	TEMPLATE_PREVIEW_FOLDER,
	renderCustomFrontmatterPreview,
	isTranscriptPlacement,
	previewNoteFileName,
	coerceIntervalMinutes,
	type BufferedDebugLogger,
	folderToken,
} from 'obsidian-recording-importer-core';
import { BrowserSignInModal } from './modals';
import {
	CAPTURED_SECRET_ID,
	CAPTURE_SAVE_FAILED_NOTICE,
	type ReauthOutcome,
} from './capture-store';
import {
	DEFAULT_SETTINGS,
	RIBBON_ICON_CHOICES,
	resolveRibbonIconId,
	type PlaudImporterSettings,
	type StoredDevice,
} from './settings-types';
import type { SignInMethod } from './reconnect-routing';
import { describeSignInMethod } from './reconnect-routing';
import { isOlderRecordingsPolicy } from './auto-sync-older';
import {
	isPlaudVersionOverride,
	plaudVersionLabel,
	type PlaudVersion,
	type PlaudVersionOverride,
} from './plaud-version';

/**
 * What the tab needs from the plugin, named one member at a time rather than
 * imported as the plugin class. Importing PlaudImporterPlugin would make
 * main.ts and this file mutually dependent for no benefit; this way the
 * dependency runs one way and the list doubles as the tab's actual contract.
 *
 * It extends Plugin because PluginSettingTab's constructor takes a real one:
 * `super(app, plugin)` needs the base class, not a structural stand-in.
 */
export interface SettingsTabHost extends Plugin {
	settings: PlaudImporterSettings;
	/** Redraw hook the tab installs for itself; see the tab's hide(). */
	settingsRefresh: (() => void) | null;
	debugLogger: BufferedDebugLogger;
	/** True when a renewable session exists but renewal is currently paused. */
	readonly sessionRenewalPaused: boolean;
	saveSettings(): Promise<void>;
	readStoredTokenValue(): string;
	testPlaudConnection(): Promise<{ ok: boolean; message: string }>;
	loadPlaudDevices(): Promise<readonly StoredDevice[]>;
	plaudVersionStatus(): { auto: PlaudVersion; detected: PlaudVersion | '' };
	/** True on Plaud 4.0, whose recording list never includes trash. */
	usesV4Portal(): boolean;
	setPlaudVersionOverride(value: PlaudVersionOverride): Promise<void>;
	syncClientToPlaudVersion(): void;
	reauthenticate(): Promise<ReauthOutcome>;
	pasteTokenFromClipboard(canStore?: () => boolean): Promise<boolean>;
	clearSignIn(): Promise<{ sessionCleared: boolean }>;
	rebuildClientForHostChange(): void;
	openPlaudInBrowser(): void;
	openBookmarkSetupPage(): Promise<void>;
	updateRibbonIcon(): void;
	resumeAutoSyncIfPaused(): void;
	requestOlderCheck(): void;
	openLibrary(): Promise<void>;
	reconcileAutoSync(): void;
	reconcileSessionRefresh(): void;
	reconcileSessionExpiryWarning(): void;
	canRenewCredential(token: string, signInMethod?: SignInMethod): boolean;
}

// Explanatory note shown under the "Sign in" heading. Held in a const so it can
// name Plaud/Google/Apple plainly: the sentence-case lint only inspects string
// literals written directly at a setText/createEl call, not a referenced const.
const SIGN_IN_NOTE =
	"Plaud has no official API, so this plugin relies on their internal one. That makes sign-in fragile, and it may stop working when Plaud changes that internal API. We expect this whole process to get much simpler once Plaud releases an official API. There are two ways to sign in, depending on how you log in to Plaud. Use 'Sign in with email' if you log in with an email address and password. Use 'Sign in with Google or Apple' if you use single sign-on (SSO) through a Google or Apple account. How long you stay signed in depends on the method and which Plaud portal your account is on. An email sign-in renews itself in the background for about 30 days before asking you to sign in again. A Google or Apple sign-in is less reliable: on the new portal the plugin tries to renew it in the background but Plaud can still end it early, and on the current portal the plugin cannot renew it at all and it usually lasts about 24 hours, so if your Plaud account also has a password, the email sign-in is the steadier choice. Plaud cannot add a password to an account that was created with Google or Apple. The status line under Plaud token shows your session's actual expiry and whether background renewal is active for it. When the session lapses the plugin shows a one-click Reconnect that reopens the sign-in matching your account.";

// Automatic-sync toggle. Wording (issue #78): session length is set by Plaud
// and varies by account, so this promises no specific lifetime.
const AUTO_SYNC_DESC =
	'Off by default. Desktop only. Imports new recordings and re-imports changed ones on a schedule, without asking.';
const OLDER_RECORDINGS_DESC =
	'Recordings older than the last sync that are missing from your vault, for example after time away. New recordings are always imported. Checked each time Obsidian starts and after you sign in.';
const LIBRARY_DESC =
	'Every recording in Plaud and whether it is in your vault. Import any of them in the background, for example everything from a stretch of time away.';
const AUTO_SYNC_DETAIL =
	"A re-import overwrites the imported section of the note and its downloaded files with Plaud's current version, so edits inside that section are lost. Text you write above or below the section is kept, except on the first re-import of a note imported before version 0.46.0. Unchanged notes are never touched. Sync runs for as long as your Plaud session lasts and pauses for a one-click reconnect when it ends.";

// Transcript rendering rows.
const TRANSCRIPT_PLACEMENT_NAME = 'Transcript layout';
const TRANSCRIPT_PLACEMENT_DESC =
	"Where each note's transcript goes. A callout keeps it out of the note's headings; a separate file goes in the note's attachments folder. Applies to new imports and re-imports.";
const TRANSCRIPT_PLACEMENT_OPTIONS: Record<string, string> = {
	heading: 'In the note, under a heading',
	callout: 'In the note, in a collapsed callout',
	'file-embed': 'Separate file, embedded in the note',
	'file-link': 'Separate file, linked from the note',
};
const FOLD_TRANSCRIPT_DESC =
	'Collapse the transcript heading in new notes. Not done when you have written text below the imported section.';
const TRANSCRIPT_HEADING_LEVEL_DESC =
	'Level of the transcript heading. Chapter headings use the next level down.';

const RECORDING_SOURCES_DESC =
	'Off by default. Import only from the sources checked below, in manual imports and automatic sync.';

const RECORDING_SOURCES_CONTROL_DESC =
	'Load your devices, then uncheck the ones to skip. A device you add later is included until you uncheck it.';

// Subfolder template documentation, shown in the row's collapsed reference.
// Strings are held in consts (not inline literals at createEl/setDesc) so the
// obsidianmd sentence-case lint, which inspects literal arguments, leaves the
// token examples and proper nouns alone.
const SUBFOLDER_TEMPLATE_INTRO =
	"Optional. Files each imported note into a subfolder of the output folder, built from the recording's own date. Leave empty to keep every note in one folder. Text inside {{ }} is a date format written in Moment style (the same syntax core Daily Notes uses); text outside the braces is kept as-is, and a forward slash (/) starts a new nested folder level, so {{YYYY}}/{{MM}} makes a year folder holding month folders. Separators like dashes and spaces are fine inside the braces; keep your own words (plain letters) outside them, since letters inside are read as date tokens. You can also use {{title}}, the recording title (with a leading date removed, the same as in the note name), to build folder-note layouts like {{YYYY}}/{{title}}. A slash inside a title is turned into your forbidden-character replacement so the title stays a single folder. {{plaud-folder}} is the recording's Plaud folder name, so {{plaud-folder}}/{{YYYY}} mirrors your Plaud folders into the vault; a recording with no Plaud folder files under _unfiled.";

// [token, what it expands to] pairs. Real Moment format tokens (case matters).
// The date and {{title}} tokens also work in the note-name field, so a user
// learns them once; {{plaud-folder}} is subfolder-only (a folder name in a
// per-note file name is surprising).
const SUBFOLDER_TEMPLATE_TOKENS: ReadonlyArray<readonly [string, string]> = [
	['{{YYYY}}', 'year, for example 2026'],
	['{{MM}}', 'month, 01 to 12'],
	['{{MMMM}}', 'month name, for example June'],
	['{{DD}}', 'day, 01 to 31'],
	['{{dddd}}', 'weekday name, for example Monday'],
	['{{WW}}', 'ISO week number, 01 to 53'],
	['{{Q}}', 'quarter, 1 to 4'],
	[
		'{{title}}',
		'the recording title, with a leading numeric date removed (for folder-note layouts)',
	],
	[
		'{{plaud-folder}}',
		"the recording's Plaud folder name (or _unfiled when it has none)",
	],
];

// [template, resulting folder] pairs for a June 4 2026 recording titled Team
// sync. Covers nesting, a custom separator, a day-first order, week foldering,
// two tokens inside one {{ }}, and a folder-note title layout. Outputs verified
// against Moment 2.29.
const SUBFOLDER_TEMPLATE_EXAMPLES: ReadonlyArray<readonly [string, string]> = [
	['{{YYYY-MM}}', '2026-06 (one folder)'],
	['{{YYYY}}/{{MM}}', '2026/06 (a 2026 folder holding a 06 folder)'],
	['{{DD}}-{{MM}}-{{YYYY}}', '04-06-2026 (day-first order)'],
	['{{YYYY}}/W{{WW}}', '2026/W23 (by week)'],
	['{{YYYY}}/{{MM MMMM}}', '2026/06 June (two tokens in one {{ }})'],
	['{{YYYY}}/{{title}}', '2026/Team sync (a folder per recording)'],
	['{{plaud-folder}}/{{YYYY}}', 'Meetings/2026 (mirror the Plaud folder)'],
];

const SUBFOLDER_TEMPLATE_TOKENS_HEADING =
	'Tokens (case matters; combine them with separators inside the braces):';
const SUBFOLDER_TEMPLATE_EXAMPLES_HEADING = 'Examples:';
const SUBFOLDER_TEMPLATE_FOOTNOTE =
	'Applies to new imports. A note you already imported stays where it is until a re-import overwrites it, and then it moves into the subfolder this template gives it, along with its attachments folder.';

// Note-name template documentation, shown in the row's collapsed reference.
// Held in consts (not inline
// literals at createEl/setDesc) for the same reason as the subfolder strings
// above: the sentence-case lint inspects literal arguments, so the token
// examples and proper nouns stay untouched.
const NOTE_NAME_TEMPLATE_INTRO =
	"Sets each note's name from a template, using the same {{ }} Moment date formats as the subfolder setting plus a {{title}} token. The recording's date fills the date tokens, and {{title}} is the recording title with a leading numeric date removed (the MM-DD and YYYY-MM-DD style forms Plaud uses), so the recording's date takes the place of the one Plaud put in the title. Put the date wherever you like, before or after {{title}}, and keep your own words outside the braces. The date property inside the note stays YYYY-MM-DD for Dataview. The whole name has to work as a note file name, so a template that would put a character a file name cannot contain (a slash, colon, square bracket, asterisk, question mark, angle bracket, pipe, or double quote) into it is rejected. A # or ^ in the name, for example from a recording title, is replaced with your replacement character, because Obsidian cannot link to a file whose name contains them.";

// [token, what it expands to] pairs for a July 3 2026 recording. Real Moment
// tokens (case matters), the same set the subfolder field uses plus {{title}}.
const NOTE_NAME_TEMPLATE_TOKENS: ReadonlyArray<readonly [string, string]> = [
	['{{YYYY}}', 'year, for example 2026'],
	['{{YY}}', '2-digit year, for example 26'],
	['{{MMMM}}', 'month name, for example July'],
	['{{MMM}}', 'short month, for example Jul'],
	['{{MM}}', 'month, 01 to 12'],
	['{{M}}', 'month, 1 to 12'],
	['{{DD}}', 'day, 01 to 31'],
	['{{D}}', 'day, 1 to 31'],
	['{{dddd}}', 'weekday name, for example Friday'],
	['{{WW}}', 'ISO week number, 01 to 53'],
	['{{Q}}', 'quarter, 1 to 4'],
	[
		'{{title}}',
		'the recording title, with a leading numeric date (MM-DD, YYYY-MM-DD, and similar) removed',
	],
];

// [template, resulting name] pairs for a July 3 2026 recording titled Team sync.
// Covers date-first, date-last, a combined date in one {{ }}, and US order.
// Outputs verified against Moment 2.29.
const NOTE_NAME_TEMPLATE_EXAMPLES: ReadonlyArray<readonly [string, string]> = [
	['{{YYYY}}-{{MM}}-{{DD}} {{title}}', '2026-07-03 Team sync'],
	[
		'{{title}} {{YYYY}}-{{MM}}-{{DD}}',
		'Team sync 2026-07-03 (date at the end)',
	],
	[
		'{{MMM D, YYYY}} - {{title}}',
		'Jul 3, 2026 - Team sync (one combined date token)',
	],
	['{{MM}}-{{DD}}-{{YYYY}} {{title}}', '07-03-2026 Team sync (US order)'],
];

const NOTE_NAME_TEMPLATE_TOKENS_HEADING =
	'Tokens (case matters; combine them with separators inside the braces):';
const NOTE_NAME_TEMPLATE_EXAMPLES_HEADING = 'Examples:';
const NOTE_NAME_TEMPLATE_FOOTNOTE =
	'Applies to new imports. A note you already imported keeps its name until a re-import overwrites it, and then it moves to the name this template gives it, along with its attachments folder.';

// Description for the forbidden-character replacement setting.
const FORBIDDEN_CHAR_REPLACEMENT_DESC =
	'One character that replaces a slash, colon or other character a file or folder name cannot contain. The default is a dash.';

// Description for the preserve-unknown-frontmatter toggle (#58).
const PRESERVE_UNKNOWN_FRONTMATTER_DESC =
	'On by default. A re-import keeps properties that you or another tool added. To have the plugin refresh one, add it under extra frontmatter with preserve off.';

// The wording scopes the setting to manual imports: background auto-sync runs
// headless with skip-for-new / overwrite-for-changed and never prompts, so
// 'Ask each time' has no dialog to answer during a sync tick (issue #43).
const DUPLICATE_HANDLING_NAME = 'Duplicate handling for manual imports';
const DUPLICATE_HANDLING_DESC =
	'What Import recent recordings does when a note already exists. Overwrite replaces only the imported section. Automatic sync never asks.';

// [label, template] preset buttons. All dashes, so every preset is filename-safe.
// ISO/US/EU cover the common date orders; putting the date after {{title}} (the
// "date at the end" example in the reference) is left to the user to type.
const NOTE_NAME_TEMPLATE_PRESETS: ReadonlyArray<readonly [string, string]> = [
	['ISO', '{{YYYY}}-{{MM}}-{{DD}} {{title}}'],
	['US', '{{MM}}-{{DD}}-{{YYYY}} {{title}}'],
	['EU', '{{DD}}-{{MM}}-{{YYYY}} {{title}}'],
];

// [label, inserted token] for the insert-token buttons above each template
// field. Labels are friendly names; clicking inserts the exact Moment token at
// the cursor so the common path is typo-proof (bare letters typed by hand would
// be read as tokens). Both the note-name and subfolder fields add Title; the
// subfolder uses it for folder-note layouts, flattening any slash in the title.
const DATE_INSERT_TOKENS: ReadonlyArray<readonly [string, string]> = [
	['Year', '{{YYYY}}'],
	['Month #', '{{MM}}'],
	['Month name', '{{MMMM}}'],
	['Day', '{{DD}}'],
	['Weekday', '{{dddd}}'],
	['Quarter', '{{Q}}'],
	['Week', '{{WW}}'],
	// Time tokens (issue #32). Available in every template field so a user can
	// compose a time however they like; most useful in the datetime frontmatter
	// field. Offset ({{Z}}) records the UTC offset so an ISO value is unambiguous.
	['Hour', '{{HH}}'],
	['Minute', '{{mm}}'],
	['Second', '{{ss}}'],
	['AM/PM', '{{A}}'],
	['Offset', '{{Z}}'],
];
const TITLE_INSERT_TOKEN: readonly [string, string] = ['Title', '{{title}}'];
// Subfolder-only: the recording's Plaud folder name, for mirroring Plaud folders
// into the vault tree. Not offered on the note-name field (a folder name in a
// per-note file name is surprising).
const FOLDER_INSERT_TOKEN: readonly [string, string] = [
	'Folder',
	'{{plaud-folder}}',
];

// Content tokens available only in the extra-frontmatter value field. They
// surface recording/summary data the plugin already parses; they are not offered
// on the note-name or subfolder fields, where a nullable value has no place in a
// path. The summary-derived ones are empty on a recording with no AI summary.
const CONTENT_INSERT_TOKENS: ReadonlyArray<readonly [string, string]> = [
	['Duration', '{{duration}}'],
	['Category', '{{category}}'],
	['Industry', '{{industry}}'],
	['Headline', '{{headline}}'],
	['Language', '{{language}}'],
	['Summary template', '{{template}}'],
	['Model', '{{model}}'],
];

// Extra-frontmatter documentation. Each row is a property; its value takes the
// same {{ }} tokens as the other fields plus the content tokens above. Held in
// consts so the sentence-case lint inspects the literal and leaves the token
// examples alone.
const CUSTOM_FRONTMATTER_INTRO =
	"Adds your own properties to each imported note's frontmatter. Each row is one property: a name, a value, and whether to preserve it. A value can be plain text or use the same {{ }} tokens as the other fields (the date set, {{title}}, {{plaud-folder}}) plus content tokens like {{category}} and {{duration}}. Leave a value empty to write the property with no value. Turn on preserve for a property you edit by hand (a status, a project) so a re-import keeps your value; leave it off for a value that should refresh from the recording each time.";

const CUSTOM_FRONTMATTER_TOKENS: ReadonlyArray<readonly [string, string]> = [
	['{{title}}', 'the recording title'],
	['{{plaud-folder}}', "the recording's Plaud folder name"],
	['{{duration}}', 'the recording length, for example 30m'],
	['{{category}}', "the summary's category (empty with no AI summary)"],
	[
		'{{industry}}',
		"the summary's industry or topic (empty with no AI summary)",
	],
	['{{headline}}', "the summary's one-line headline"],
	[
		'{{device}}',
		'the recording device name, or App for an app or imported recording',
	],
	[
		'{{YYYY}} {{MM}} {{DD}} {{Q}} {{WW}}',
		'the date set, same as the other fields',
	],
];

const CUSTOM_FRONTMATTER_EXAMPLES: ReadonlyArray<readonly [string, string]> = [
	['status: unprocessed', 'a fixed value you triage later (preserve on)'],
	[
		'quarter: Q{{Q}}-{{YYYY}}',
		'writes quarter: Q3-2026 for a July recording',
	],
	['type: {{category}}', "the recording's own category under your key name"],
	['device: {{device}}', 'the device the recording came from, or App'],
	['project:', 'writes project: with no value, to fill in by hand'],
];

const CUSTOM_FRONTMATTER_TOKENS_HEADING =
	'Tokens (same {{ }} syntax as the other fields, plus content tokens):';
const CUSTOM_FRONTMATTER_EXAMPLES_HEADING = 'Examples:';
const CUSTOM_FRONTMATTER_FOOTNOTE =
	"Applies to new imports. On a re-import, a preserved property keeps the note's current value; an unpreserved one is rewritten. A name that matches one of the plugin's own fields (like date, source, or plaud-id) is reserved and left to the plugin, so an extra property can only add a field, never override one.";

// Datetime-template documentation for the `datetime:` frontmatter field (issue
// #32). Mirrors the subfolder field's Moment-only shape (no {{title}}, no
// presets) but leads with the time tokens, which are the reason this field
// exists. Held in consts, like the other template strings, so the sentence-case
// lint inspects the literal arguments and leaves the token examples untouched.
const DATETIME_TEMPLATE_INTRO =
	"Adds a datetime property to each note's frontmatter, formatted with the same {{ }} Moment tokens as the other fields. Leave it empty to write no datetime property. The date property stays YYYY-MM-DD for Dataview; this separate field lets you record the recording time in any format. The value is in the recording's own capture time zone, so include {{Z}} to show that offset.";

const FALLBACK_TIMEZONE_INTRO =
	'Times are normally written in the recording\'s own capture time zone, which Plaud provides. This fallback is used only for older recordings that lack that information. Type an IANA zone name such as "America/New_York" or "UTC". Leave it empty to use this device\'s time zone instead.';

// Refusal notice for an unrecognized fallback zone. Bound to a constant so the
// sentence-case UI lint does not try to down-case the IANA example names.
const FALLBACK_TIMEZONE_INVALID_NOTICE =
	'Plaud importer: That is not a recognized time zone name (for example America/New_York or UTC). Keeping the previous value.';

// A real IANA zone name as the field placeholder. Bound to a constant rather
// than an inline string literal so the sentence-case UI lint does not try to
// down-case this proper identifier (same reason the desc strings are constants).
const FALLBACK_TIMEZONE_PLACEHOLDER = 'America/New_York';

// Format a UTC offset in minutes as a human label, for example "UTC-04:00",
// "UTC+05:30", or "UTC" for zero. Used by the fallback time-zone preview.
function formatUtcOffsetLabel(offsetMinutes: number): string {
	if (offsetMinutes === 0) return 'UTC';
	const sign = offsetMinutes < 0 ? '-' : '+';
	const abs = Math.abs(offsetMinutes);
	const hh = String(Math.floor(abs / 60)).padStart(2, '0');
	const mm = String(abs % 60).padStart(2, '0');
	return `UTC${sign}${hh}:${mm}`;
}

const DATETIME_TEMPLATE_TOKENS: ReadonlyArray<readonly [string, string]> = [
	['{{YYYY}}-{{MM}}-{{DD}}', 'the date, for example 2026-07-05'],
	['{{HH}}', 'hour, 00 to 23'],
	['{{mm}}', 'minute, 00 to 59'],
	['{{ss}}', 'second, 00 to 59'],
	['{{h}}', 'hour, 1 to 12'],
	['{{A}}', 'AM or PM'],
	['{{Z}}', 'UTC offset, for example +02:00'],
];

// [template, resulting value] pairs for the sample datetime 2026-07-05 14:30:00.
// The ISO example's offset depends on the user's own time zone; the live preview
// shows their real value, so the doc labels it rather than committing to one.
const DATETIME_TEMPLATE_EXAMPLES: ReadonlyArray<readonly [string, string]> = [
	['{{YYYY-MM-DD HH:mm}}', '2026-07-05 14:30 (24-hour)'],
	['{{YYYY-MM-DD h:mm A}}', '2026-07-05 2:30 PM (12-hour)'],
	[
		'{{YYYY-MM-DDTHH:mm:ssZ}}',
		'2026-07-05T14:30:00±hh:mm, your local UTC offset (ISO 8601)',
	],
];

const DATETIME_TEMPLATE_TOKENS_HEADING =
	'Tokens (case matters; combine them with separators inside the braces):';
const DATETIME_TEMPLATE_EXAMPLES_HEADING = 'Examples:';
const DATETIME_TEMPLATE_FOOTNOTE =
	'Applies to new imports. A note you already imported keeps its datetime property until a re-import overwrites it, and then the property is rewritten from this template, or removed if the template is empty.';

const PLAUD_VERSION_DESC =
	'Leave on Auto. Each sign-in detects whether your account is on Plaud 3.0 or Plaud 4.0.';

// Clearing is scoped to the calling vault since issue #87.
const CLEAR_SIGN_IN_DESC =
	"Sign out of this vault's Plaud window and remove the stored token, so the next sign-in starts fresh. Other vaults keep their own sign-ins.";

// Community discussion for this plugin. This must stay a never-expiring
// discord.gg invite. A discord.com/channels/... deep link only resolves for
// accounts already in the server, so it cannot get anyone in, and a default
// invite expires after 7 days and would rot in a shipped release.
const DISCORD_URL = 'https://discord.gg/gd6tKJDPj4';

const AI_KEYWORDS_PROPERTY_DESC =
	"Off by default. Write Plaud's AI keywords to a keywords property instead of the tags. The list can be long.";

// Short row descriptions. Held in consts so the sentence-case lint, which
// inspects literals written at the call site, leaves product names and
// {{ }} tokens alone.
const CONNECTION_DESC =
	"Whether you are connected to Plaud. The token stays in Obsidian's secret storage, never in data.json.";
const SIGN_IN_EMAIL_DESC =
	'For an email and password login. A Plaud window opens and saves the token for you.';
const SIGN_IN_BROWSER_DESC =
	'For a Google or Apple login, which needs your normal browser. You sign in there and send the token back.';
const TEST_CONNECTION_DESC =
	'Check that the stored token can reach Plaud. Use it when imports start to fail.';
const SIGN_IN_PORTAL_DESC =
	'The Plaud web address the sign-in window opens. Change it only to use a regional portal.';
const API_REGION_DESC =
	'The Plaud API address, detected at sign-in. Change it only for a regional host.';
const SUBFOLDER_TEMPLATE_DESC =
	'Optional. Puts notes in subfolders built from the date, title or Plaud folder, for example {{YYYY}}/{{MM}}.';
const NOTE_NAME_TEMPLATE_DESC =
	"Each note's name, built from the recording date and title.";
const DATETIME_TEMPLATE_DESC =
	'Optional. Adds a datetime property in the format you choose.';
const CUSTOM_FRONTMATTER_DESC =
	'Your own properties for each imported note, as fixed text or tokens.';
const TAG_MODE_DESC =
	"Which tags go in the note's tags property. AI keywords are Plaud's topic guesses and can be many.";
const PLACEHOLDER_DESC =
	'When Plaud has no transcript or summary yet, write a placeholder note. A later import replaces it.';
const SHOW_TRASHED_DESC =
	'Include recordings from your Plaud trash in the import list.';
const UPDATE_TITLE_DESC =
	'Off by default. Renaming an imported note also renames the recording in Plaud. This is the only change the plugin makes in Plaud.';
const DEBUG_LOGGING_DESC =
	'For troubleshooting. Logs API traffic, never credentials, to the console and a buffer you can copy with a command. The log can include transcript text.';

const SYNC_INTERVAL_OPTIONS: Record<string, string> = {
	'15': 'Every 15 minutes',
	'30': 'Every 30 minutes',
	'60': 'Every hour',
	'120': 'Every 2 hours',
	'240': 'Every 4 hours',
	'480': 'Every 8 hours',
	'1440': 'Once a day',
};

// The "Included by default" toggles, counted for the page's summary value.
const DEFAULT_CONTENT_KEYS = [
	'includeTranscript',
	'defaultIncludeSummary',
	'defaultIncludeAttachments',
	'defaultIncludeMindmap',
	'defaultIncludeCard',
	'defaultIncludeScreenshots',
	'defaultIncludeAudio',
];

// Settings that another row's `visible` predicate reads, so a change to one
// re-evaluates which rows show.
const VISIBILITY_PARENTS = new Set([
	'showRibbonIcon',
	'tagMode',
	'autoCloseSummary',
	'autoSyncEnabled',
	'sourceFilterEnabled',
	'transcriptPlacement',
	// Not visibility parents, but shown as a sub-page value.
	'autoSyncIntervalMinutes',
	'outputFolder',
	'debug',
	...DEFAULT_CONTENT_KEYS,
]);

// Exported for tests only (issue #90). The plugin registers this itself in
// onload; nothing outside main.ts constructs it.
export class PlaudImporterSettingsTab extends PluginSettingTab {
	plugin: SettingsTabHost;

	// Set by renderSigninControl() so the Clear sign-in button can refresh the
	// sign-in status line in place after wiping the token. Null until the
	// sign-in row has rendered.
	private signinRefresh: (() => void) | null = null;
	// Template previews to re-render when the replacement character changes.
	// Each one removes itself once its row leaves the DOM.
	private readonly previewRefreshers = new Set<() => void>();
	// Set by renderTokenControl() so the paste/sign-in flows can redraw the
	// secret picker to show a just-stored token as the selected secret. Null
	// until the token row has rendered.
	private tokenRefresh: (() => void) | null = null;
	// Set by renderPlaudVersionControl() so a sign-in, a sign-out, or a detected
	// account move can redraw the version row. Null until that row has rendered.
	private versionRefresh: (() => void) | null = null;
	// Set by renderTrashedToggle() so a Plaud version change can show or hide
	// the row. Null until that row has rendered.
	private expiryTimer: number | null = null;
	private trashRowRefresh: (() => void) | null = null;

	constructor(app: App, plugin: SettingsTabHost) {
		super(app, plugin);
		this.plugin = plugin;
	}

	// Obsidian calls this when the settings pane closes. Drop the redraw hook
	// and the row closures with it: they capture DOM that is about to be
	// discarded, so a later capture must not try to paint through them.
	hide(): void {
		if (this.plugin.settingsRefresh !== null) {
			this.plugin.settingsRefresh = null;
		}
		this.signinRefresh = null;
		this.tokenRefresh = null;
		this.versionRefresh = null;
		this.trashRowRefresh = null;
		this.previewRefreshers.clear();
		this.clearExpiryTimer();
		super.hide();
	}

	// Control bodies for the render callbacks. Each adds the row's control(s) to
	// a Setting whose name and description Obsidian has already set.
	private renderTokenControl(setting: Setting): void {
		// Method-agnostic connection status lives on the token row, not under a
		// specific sign-in method, since a token can be stored by either flow.
		const statusEl = setting.descEl.createDiv({
			cls: 'plaud-importer-signin-status',
		});
		// Which sign-in method this session came from, in plain English. Shown for
		// any stored token (including an expired one, so a user can see WHY a
		// Google/Apple session lapsed). Empty when nothing is stored or the method
		// was not recorded (a pre-0.32.0 session).
		const methodEl = setting.descEl.createDiv({
			cls: 'plaud-importer-signin-method',
		});
		// Second line, under the status: what renewal this session gets. Its
		// text is set by refreshStatus below, and is empty when nothing is
		// connected so an unconnected plugin makes no renewal promise at all.
		const renewalEl = setting.descEl.createDiv({
			cls: 'plaud-importer-signin-renewal',
		});
		const refreshStatus = (): void => {
			// Decode on demand from the currently linked secret rather than
			// caching a measurement: the picker below links arbitrary secret
			// ids with zero validation, so a cached number could describe the
			// wrong credential. Reports the measured lifetime (issue #78)
			// instead of just "a token is stored". A stored-but-expired token
			// must not read as "connected" or keep the ok styling.
			const { value, stored, life, unreadable, expired, connected } =
				this.readConnection();
			const desc = describeTokenLifetime(life);
			statusEl.setText(
				!stored
					? 'Status: not connected yet.'
					: unreadable
						? 'Status: the linked secret is not a readable Plaud token. Sign in again to replace it.'
						: expired
							? `Status: session ${desc.charAt(0).toLowerCase()}${desc.slice(1)}.`
							: `Status: connected. ${desc}.`,
			);
			statusEl.toggleClass(
				'plaud-importer-signin-ok',
				stored && !expired && !unreadable,
			);
			const methodLabel = describeSignInMethod(
				this.plugin.settings.signInMethod,
			);
			methodEl.setText(
				stored && methodLabel !== ''
					? `Signed in with ${methodLabel}.`
					: '',
			);
			const canRenew = this.plugin.canRenewCredential(value);
			// Three states, not two. Folding "renewal stopped after a failure"
			// into "this sign-in cannot renew" describes the wrong cause and
			// sends the user to the wrong remedy: the first is fixed by
			// reconnecting, the second is simply how that sign-in method works.
			renewalEl.setText(
				!connected
					? ''
					: !canRenew
						? 'This sign-in cannot renew itself in the background. Reconnect when the session lapses.'
						: this.plugin.sessionRenewalPaused
							? 'Automatic renewal stopped after a failed attempt. Reconnect to restart it.'
							: 'Renews itself in the background for about 30 days, then asks you to sign in again.',
			);
		};
		this.signinRefresh = refreshStatus;
		this.scheduleExpiryRefresh();
		// Publish the pair to the plugin so a capture that happens outside this
		// tab (a deep link landing while settings is open) can redraw it. Both
		// halves are optional-called, so this is safe before the token row has
		// rendered. Cleared in hide().
		this.plugin.settingsRefresh = () => {
			this.signinRefresh?.();
			this.tokenRefresh?.();
			this.versionRefresh?.();
			// Redraws the Account and sign-in entry's value and status.
			this.update();
		};
		setting.addComponent((el) => {
			// Rebuild the picker so it re-reads the secret list and reflects the
			// currently linked secretId. Recreating (rather than setValue) is
			// what makes a freshly stored secret appear selected. tokenRefresh
			// lets the paste/sign-in flows trigger this redraw.
			const build = (): SecretComponent =>
				new SecretComponent(this.app, el)
					.setValue(this.plugin.settings.secretId)
					.onChange(async (id) => {
						this.plugin.settings.secretId = id ?? '';
						// A manually linked secret has unknown provenance, so the
						// recorded sign-in method no longer describes the active
						// credential; clear it and let Reconnect fall back to the
						// legacy heuristic. Re-linking the plugin-captured secret
						// keeps its recorded method, which still describes that
						// token.
						if (id !== CAPTURED_SECRET_ID) {
							this.plugin.settings.signInMethod = '';
							// Same for the detected Plaud version: it described
							// the captured credential, not this one. Cleared, the
							// version falls back to what this token itself shows
							// until the next sign-in detects it.
							this.plugin.settings.plaudDetectedVersion = '';
						}
						await this.plugin.saveSettings();
						// The linked credential may be on the other platform.
						this.plugin.syncClientToPlaudVersion();
						this.versionRefresh?.();
						// A freshly stored token is a resume trigger for a paused
						// auto-sync.
						this.plugin.resumeAutoSyncIfPaused();
						// The linked credential changed, so the expiry warning
						// must re-derive (fifth mutation channel, issue #78),
						// and so must the refresh schedule.
						this.plugin.reconcileSessionExpiryWarning();
						this.plugin.reconcileSessionRefresh();
						refreshStatus();
						this.update();
					});
			this.tokenRefresh = () => {
				el.empty();
				build();
			};
			return build();
		});
		refreshStatus();
	}

	// Redraws the tab when the linked token expires, so the status row and the
	// Account and sign-in entry stop reading "Signed in". The redraw renders
	// the token row again, which schedules the next one.
	private scheduleExpiryRefresh(): void {
		this.clearExpiryTimer();
		const { connected, life } = this.readConnection();
		if (!connected || life === null) return;
		// setTimeout holds at most 2^31-1 ms (about 24 days).
		const delay = Math.min(life.remainingMs + 1000, 2_147_483_647);
		this.expiryTimer = window.setTimeout(() => {
			this.expiryTimer = null;
			this.plugin.settingsRefresh?.();
		}, delay);
	}

	private clearExpiryTimer(): void {
		if (this.expiryTimer !== null) {
			window.clearTimeout(this.expiryTimer);
			this.expiryTimer = null;
		}
	}

	// The linked credential's state, decoded on demand. Shared by the token
	// row's status and the Account and sign-in entry, so they always agree.
	private readConnection() {
		const value = this.plugin.readStoredTokenValue();
		const stored = value.length > 0;
		const life = stored ? readTokenLifetime(value) : null;
		// A linked secret that does not decode to a JWT with a numeric exp
		// (garbage, or the neighboring profile JWT) must not read as connected
		// either: the picker links arbitrary ids, so this state is reachable.
		// A workspace refresh token (WRT) has a future exp but the data API
		// rejects it, so it counts as unreadable too.
		const unreadable = stored && (life === null || life.typ === 'WRT');
		const expired = life !== null && life.remainingMs <= 0;
		const connected = stored && !expired && !unreadable;
		return { value, stored, life, unreadable, expired, connected };
	}

	private renderSignInIntro(setting: Setting): void {
		this.renderReference(setting, {
			summary: 'About sign-in',
			intro: SIGN_IN_NOTE,
		});
	}

	// A collapsed block under a row's description, closed by default, so the
	// row itself stays short and the detail is one click away.
	private createReferenceBlock(
		setting: Setting,
		summary: string,
	): HTMLElement {
		const details = setting.descEl.createEl('details', {
			cls: 'plaud-importer-reference',
		});
		details.createEl('summary', { text: summary });
		return details;
	}

	// Fills a reference block: the long explanation, then an optional token
	// table and examples, then a footnote.
	private renderReference(
		setting: Setting,
		ref: {
			summary?: string;
			intro: string;
			tokensHeading?: string;
			tokens?: ReadonlyArray<readonly [string, string]>;
			examplesHeading?: string;
			examples?: ReadonlyArray<readonly [string, string]>;
			footnote?: string;
		},
	): void {
		const docEl = this.createReferenceBlock(
			setting,
			ref.summary ?? 'How it works',
		);
		docEl.createEl('p', { text: ref.intro });
		if (ref.tokens !== undefined) {
			docEl.createDiv({ text: ref.tokensHeading ?? '' });
			const tokenList = docEl.createEl('ul');
			for (const [token, meaning] of ref.tokens) {
				const item = tokenList.createEl('li');
				item.createEl('code', { text: token });
				item.createSpan({ text: ` ${meaning}` });
			}
		}
		if (ref.examples !== undefined) {
			docEl.createDiv({ text: ref.examplesHeading ?? '' });
			const exampleList = docEl.createEl('ul');
			for (const [template, result] of ref.examples) {
				const item = exampleList.createEl('li');
				item.createEl('code', { text: template });
				item.createSpan({ text: ` → ${result}` });
			}
		}
		if (ref.footnote !== undefined) {
			docEl.createEl('p', { text: ref.footnote });
		}
	}

	private renderSigninControl(setting: Setting): void {
		setting.addButton((btn) =>
			btn
				.setButtonText('Sign in')
				.setCta()
				.onClick(async () => {
					btn.setDisabled(true);
					try {
						let outcome: ReauthOutcome;
						// Scoped to the capture call ALONE, deliberately. A settings
						// write the vault refuses no longer arrives here as a throw:
						// it comes back as "reported", with the specific reason
						// already on screen. The capture path can still throw for
						// other reasons, though, and without a catch here the async
						// click rejected unhandled: the button re-enabled and the user
						// was told nothing, which is the hardest version of this
						// failure to diagnose (issue #86). Widening it to cover the
						// success branch below would be worse than the bug: a redraw
						// that threw after a token was safely stored would show the
						// success notice AND a failure notice contradicting it.
						try {
							outcome = await this.plugin.reauthenticate();
						} catch (err) {
							console.error(
								'Plaud importer: sign-in failed',
								err,
							);
							new Notice(CAPTURE_SAVE_FAILED_NOTICE);
							return;
						}
						if (outcome === 'captured') {
							new Notice('Plaud token captured and saved.');
							this.signinRefresh?.();
							this.tokenRefresh?.();
						} else if (outcome === 'closed') {
							// "reported" gets nothing added: the reason is already on
							// screen, and this wording would claim the user closed the
							// window when they may have finished signing in and had the
							// vault refuse the save.
							new Notice(
								'Plaud sign-in closed — no token captured.',
							);
						}
					} finally {
						btn.setDisabled(false);
					}
				}),
		);
	}

	private renderBrowserSignInControl(setting: Setting): void {
		// Buttons sit below the description, side by side. See styles.css.
		setting.settingEl.addClass('plaud-importer-browser-signin');
		const steps = this.createReferenceBlock(setting, 'Steps').createEl(
			'ol',
			{ cls: 'plaud-importer-browser-steps' },
		);
		// Built from a variable array so the steps can name the buttons and
		// "Plaud" plainly; the sentence-case lint only inspects string literals
		// written directly at a createEl/setText call, not array contents.
		const stepLines = [
			"First time only: click 'Set up bookmark'. A web page opens. Drag the big button onto your browser's bookmarks bar (the strip near the top of the window). If you already have an older Plaud → Obsidian bookmark, replace it with this one.",
			"Click 'Launch sign-in to capture token'. A short reminder pops up, then your browser opens.",
			'In the browser: sign in to Plaud if needed, then click the bookmark you saved. Your browser asks to open Obsidian; allow it, and the token is saved for you.',
			"Only if Obsidian did not open: the bookmark shows a line of text in a box instead. Copy the whole line, come back to Obsidian, and click 'Paste token from clipboard'.",
			'Once the token is saved, close that Plaud browser tab so Obsidian holds the session on its own, and do not use Log Out in Plaud. Logging out ends the session for Obsidian too.',
		];
		for (const line of stepLines) {
			steps.createEl('li', { text: line });
		}
		setting.addButton((btn) =>
			btn.setButtonText('Set up bookmark').onClick(() => {
				void this.plugin.openBookmarkSetupPage();
			}),
		);
		setting.addButton((btn) =>
			btn
				.setButtonText('Launch sign-in to capture token')
				.setCta()
				.onClick(() => {
					new BrowserSignInModal(this.app, () =>
						this.plugin.openPlaudInBrowser(),
					).open();
				}),
		);
		setting.addButton((btn) =>
			btn
				.setButtonText('Paste token from clipboard')
				.onClick(async () => {
					let ok: boolean;
					// Scoped to the paste call alone, for the same reason as the Sign in
					// button above (issue #86). pasteTokenFromClipboard handles a
					// clipboard read failure itself and returns false after saying so,
					// but the store behind it can still reject on the settings write, and
					// that arrives here as a throw.
					try {
						ok = await this.plugin.pasteTokenFromClipboard();
					} catch (err) {
						console.error(
							'Plaud importer: paste failed to save',
							err,
						);
						new Notice(CAPTURE_SAVE_FAILED_NOTICE);
						return;
					}
					if (ok) {
						new Notice(
							'Token saved. Run a connection test to confirm it works.',
						);
						this.signinRefresh?.();
						this.tokenRefresh?.();
					}
				}),
		);
	}

	private renderTestControl(setting: Setting): void {
		const resultEl = setting.descEl.createDiv({
			cls: 'plaud-importer-test-status',
		});
		setting.addButton((btn) =>
			btn.setButtonText('Test connection').onClick(async () => {
				btn.setDisabled(true);
				resultEl.setText('Testing…');
				resultEl.toggleClass('plaud-importer-test-ok', false);
				resultEl.toggleClass('plaud-importer-test-err', false);
				try {
					const result = await this.plugin.testPlaudConnection();
					resultEl.setText(result.message);
					resultEl.toggleClass('plaud-importer-test-ok', result.ok);
					resultEl.toggleClass('plaud-importer-test-err', !result.ok);
				} finally {
					btn.setDisabled(false);
				}
			}),
		);
	}

	// Recording-source filter control (issue #110): a "Load devices" action, a
	// status line, then a checkbox per device plus the non-device bucket. A ticked
	// box means "import from this source"; unticking a device adds its serial to
	// the blocklist.
	private renderRecordingSourcesControl(setting: Setting): void {
		setting.settingEl.addClass('plaud-importer-stacked-row');

		// The button is added first so it sits above the status and list; the
		// status and list divs are created after so they stack below it.
		setting.addButton((btn) =>
			btn.setButtonText('Load devices').onClick(async () => {
				btn.setDisabled(true);
				statusEl.setText('Loading devices…');
				try {
					const devices = await this.plugin.loadPlaudDevices();
					statusEl.setText(
						devices.length === 1
							? 'Loaded 1 device.'
							: `Loaded ${devices.length} devices.`,
					);
					renderList();
				} catch (err) {
					statusEl.setText(
						err instanceof Error
							? err.message
							: 'Could not load devices.',
					);
				} finally {
					btn.setDisabled(false);
				}
			}),
		);

		const statusEl = setting.controlEl.createDiv({
			cls: 'plaud-importer-sources-status',
		});
		const listEl = setting.controlEl.createDiv({
			cls: 'plaud-importer-sources-list',
		});

		// One checkbox row. `imported` is the checked state; onToggle is called
		// with the new checked (imported) state.
		const addSourceRow = (
			name: string,
			sublabel: string,
			imported: boolean,
			ariaLabel: string,
			onToggle: (imported: boolean) => void,
		): void => {
			const row = listEl.createEl('label', {
				cls: 'plaud-importer-source-row',
			});
			const checkbox = row.createEl('input', {
				attr: { type: 'checkbox', 'aria-label': ariaLabel },
			});
			checkbox.checked = imported;
			const textEl = row.createDiv({
				cls: 'plaud-importer-source-text',
			});
			textEl.createDiv({
				cls: 'plaud-importer-source-name',
				text: name,
			});
			if (sublabel.length > 0) {
				textEl.createDiv({
					cls: 'plaud-importer-source-sub',
					text: sublabel,
				});
			}
			checkbox.addEventListener('change', () =>
				onToggle(checkbox.checked),
			);
		};

		const renderList = (): void => {
			listEl.empty();
			const blocked = new Set(this.plugin.settings.blockedDeviceSerials);

			// Show the remembered devices, plus any blocked serial we have no
			// remembered name for, so a block is always visible and reversible even
			// before the device list is loaded.
			const devices: StoredDevice[] = [
				...this.plugin.settings.knownDevices,
			];
			const knownSerials = new Set(devices.map((d) => d.sn));
			for (const sn of blocked) {
				if (!knownSerials.has(sn)) {
					devices.push({ sn, name: sn, model: '' });
				}
			}

			if (devices.length === 0) {
				listEl.createDiv({
					cls: 'plaud-importer-sources-empty',
					text: 'No devices loaded yet. Click Load devices to fetch the devices paired to your Plaud account.',
				});
			}

			for (const device of devices) {
				const name = device.name.length > 0 ? device.name : device.sn;
				addSourceRow(
					name,
					deviceModelLabel(device.model),
					!blocked.has(device.sn),
					`Import recordings from ${name}`,
					(imported) => {
						const next = new Set(
							this.plugin.settings.blockedDeviceSerials,
						);
						if (imported) {
							next.delete(device.sn);
						} else {
							next.add(device.sn);
						}
						this.plugin.settings.blockedDeviceSerials = [...next];
						void this.plugin.saveSettings();
					},
				);
			}

			// The non-device bucket (Plaud app / desktop / imported audio), always
			// shown since it needs no device list.
			addSourceRow(
				'App, desktop and imported recordings',
				'Recordings made in the Plaud app or imported, with no device',
				!this.plugin.settings.blockAppRecordings,
				'Import app, desktop and imported recordings',
				(imported) => {
					this.plugin.settings.blockAppRecordings = !imported;
					void this.plugin.saveSettings();
				},
			);
		};

		renderList();
	}

	/**
	 * The "Plaud version" dropdown (issue #143). Auto follows what the last
	 * sign-in detected and names it in the option label, so the user sees what
	 * is in use without changing anything. A pinned version is an escape hatch;
	 * when it disagrees with detection the status line says so.
	 */
	private renderPlaudVersionControl(setting: Setting): void {
		const statusEl = setting.descEl.createDiv({
			cls: 'plaud-importer-version-status',
		});
		let dropdown: DropdownComponent | null = null;
		const refresh = (): void => {
			const { auto, detected } = this.plugin.plaudVersionStatus();
			const signedIn = this.plugin.readStoredTokenValue().length > 0;
			const override = this.plugin.settings.plaudVersionOverride;
			if (dropdown !== null) {
				const autoOption = dropdown.selectEl.querySelector(
					'option[value="auto"]',
				);
				autoOption?.setText(
					signedIn
						? `Auto (${plaudVersionLabel(auto)})`
						: 'Auto (not signed in yet)',
				);
				dropdown.setValue(override);
			}
			let status: string;
			if (detected !== '') {
				status = `Detected ${plaudVersionLabel(detected)}.`;
			} else if (signedIn) {
				status = `Not detected yet, so ${plaudVersionLabel(auto)} is assumed. Sign in again to detect it.`;
			} else {
				status = 'Detected when you sign in.';
			}
			const mismatch =
				override !== 'auto' && detected !== '' && detected !== override;
			if (mismatch) {
				status += ` Set to ${plaudVersionLabel(override)}, but this account looks like ${plaudVersionLabel(detected)}. Imports may fail.`;
			}
			statusEl.setText(status);
			statusEl.toggleClass('plaud-importer-version-mismatch', mismatch);
			// The version decides whether the trash row applies at all.
			this.trashRowRefresh?.();
		};
		this.versionRefresh = refresh;
		setting.addDropdown((dd) => {
			dropdown = dd;
			dd.addOption('auto', 'Auto');
			dd.addOption('v3', plaudVersionLabel('v3'));
			dd.addOption('v4', plaudVersionLabel('v4'));
			// The <select> gets no accessible name from the row's text.
			dd.selectEl.setAttribute('aria-label', 'Plaud version');
			dd.onChange(async (value) => {
				if (!isPlaudVersionOverride(value)) {
					return;
				}
				await this.plugin.setPlaudVersionOverride(value);
				refresh();
			});
		});
		refresh();
	}

	private renderClearSignInControl(setting: Setting): void {
		const resultEl = setting.descEl.createDiv({
			cls: 'plaud-importer-clear-status',
		});
		setting.addButton((btn) => {
			btn.setDestructive();
			btn.setButtonText('Clear sign-in').onClick(async () => {
				btn.setDisabled(true);
				resultEl.setText('Clearing…');
				try {
					const { sessionCleared } = await this.plugin.clearSignIn();
					resultEl.setText(
						sessionCleared
							? 'Cleared. The embedded browser is signed out and the stored token is unlinked. Click Sign in to start fresh.'
							: 'Token unlinked, but the embedded browser session could NOT be cleared on this build (the Electron session API is unavailable), so Sign in may still open already logged in.',
					);
					new Notice('Plaud sign-in cleared.');
					this.signinRefresh?.();
					this.tokenRefresh?.();
					this.versionRefresh?.();
				} finally {
					btn.setDisabled(false);
				}
			});
		});
	}

	// Shared editable-URL field for the sign-in portal and the API region. Both
	// take an https URL on a trusted Plaud host (isTrustedPlaudUrl, which also
	// rejects an embedded credential); a blank resets to `fallback`, and an
	// untrusted value flags the field without saving. Extracted because the two
	// controls were byte-for-byte the same but for the setting they bind.
	private renderTrustedUrlField(
		setting: Setting,
		opts: {
			placeholder: string;
			read: () => string;
			write: (value: string) => void;
			fallback: string;
		},
	): void {
		setting.addText((text) => {
			text.setPlaceholder(opts.placeholder);
			text.setValue(opts.read());
			text.onChange(async (value) => {
				let url = value.trim();
				while (url.endsWith('/')) {
					url = url.slice(0, -1);
				}
				if (url === '') {
					opts.write(opts.fallback);
					await this.plugin.saveSettings();
					text.inputEl.removeClass('plaud-importer-input-error');
					return;
				}
				if (isTrustedPlaudUrl(url)) {
					opts.write(url);
					await this.plugin.saveSettings();
					text.inputEl.removeClass('plaud-importer-input-error');
				} else {
					text.inputEl.addClass('plaud-importer-input-error');
				}
			});
		});
	}

	private renderRegionControl(setting: Setting): void {
		// Editable so a portal whose API lives on another host (beta.plaud.ai
		// uses api-test.plaud.ai) can be pointed at it when sign-in did not
		// capture it.
		// The v4 client reads apiBaseUrl fresh per request, but the prod client
		// snapshots it, so rebuild the client on change to take effect at once.
		this.renderTrustedUrlField(setting, {
			placeholder: DEFAULT_SETTINGS.apiBaseUrl,
			read: () => this.plugin.settings.apiBaseUrl,
			write: (value) => {
				this.plugin.settings.apiBaseUrl = value;
				this.plugin.rebuildClientForHostChange();
			},
			fallback: DEFAULT_SETTINGS.apiBaseUrl,
		});
	}

	private renderPortalControl(setting: Setting): void {
		// The portal the sign-in window loads. Editable so a user on a regional
		// portal (or another Plaud portal) signs in there, and the token, workspace,
		// region, and API domain are all captured from whichever portal they use.
		// Takes effect on the next sign-in.
		this.renderTrustedUrlField(setting, {
			placeholder: DEFAULT_SETTINGS.signInPortalUrl,
			read: () => this.plugin.settings.signInPortalUrl,
			write: (value) => {
				this.plugin.settings.signInPortalUrl = value;
			},
			fallback: DEFAULT_SETTINGS.signInPortalUrl,
		});
	}

	private renderRibbonControl(setting: Setting): void {
		const previewEl = setting.controlEl.createDiv({
			cls: 'plaud-importer-ribbon-preview',
		});
		setIcon(
			previewEl,
			resolveRibbonIconId(this.plugin.settings.ribbonIcon),
		);
		setting.addDropdown((dropdown) => {
			for (const choice of RIBBON_ICON_CHOICES) {
				dropdown.addOption(choice.id, choice.label);
			}
			dropdown
				.setValue(resolveRibbonIconId(this.plugin.settings.ribbonIcon))
				.onChange(async (value) => {
					this.plugin.settings.ribbonIcon = value;
					await this.plugin.saveSettings();
					setIcon(previewEl, resolveRibbonIconId(value));
					this.plugin.updateRibbonIcon();
				});
		});
	}

	// Inserts a token at the text field's cursor (replacing any selection) and
	// keeps focus, so the insert-token buttons build a template without the user
	// hand-typing braces (bare letters typed inside braces would be read as Moment
	// tokens). TextComponent.setValue is programmatic and does not fire onChange,
	// so callers persist and refresh the preview explicitly after calling this.
	private insertTokenAtCursor(field: TextComponent, token: string): void {
		const input = field.inputEl;
		const value = input.value;
		const start = input.selectionStart ?? value.length;
		const end = input.selectionEnd ?? value.length;
		field.setValue(value.slice(0, start) + token + value.slice(end));
		const caret = start + token.length;
		input.focus();
		input.setSelectionRange(caret, caret);
	}

	// Adds a full-width live-preview line to a stacked template row and returns an
	// updater. The updater renders the given template against the shared sample
	// recording (TEMPLATE_PREVIEW_DATE) so a wrong token or an illegal character is
	// visible before any file is written. This is the real safety net now that
	// Moment does not throw on unknown tokens.
	private attachTemplatePreview(
		setting: Setting,
		render: (template: string) => string,
	): (template: string) => void {
		const previewEl = setting.controlEl.createDiv({
			cls: 'plaud-importer-template-preview',
		});
		let lastTemplate = '';
		// Re-render when a setting the preview depends on (the replacement
		// character) changes elsewhere; drops itself once the row is gone.
		const refresh = (): void => {
			if (!previewEl.isConnected) {
				this.previewRefreshers.delete(refresh);
				return;
			}
			previewEl.setText(render(lastTemplate));
		};
		this.previewRefreshers.add(refresh);
		return (template: string) => {
			lastTemplate = template;
			previewEl.setText(render(template));
		};
	}

	// Renders the subfolder-template row: appends the token reference (a list,
	// not a cramped one-line desc) into the description, then adds insert-token
	// buttons, the text control bound to subfolderTemplate, and a live preview.
	// Building the DOM fresh on each call avoids any DocumentFragment-reuse
	// pitfalls.
	private renderSubfolderTemplateControl(setting: Setting): void {
		// Stack the row: the token/example lists read full-width on top, the text
		// field full-width below, rather than crammed into a narrow left column.
		setting.settingEl.addClass('plaud-importer-stacked-row');
		this.renderReference(setting, {
			intro: SUBFOLDER_TEMPLATE_INTRO,
			tokensHeading: SUBFOLDER_TEMPLATE_TOKENS_HEADING,
			tokens: SUBFOLDER_TEMPLATE_TOKENS,
			examplesHeading: SUBFOLDER_TEMPLATE_EXAMPLES_HEADING,
			examples: SUBFOLDER_TEMPLATE_EXAMPLES,
			footnote: SUBFOLDER_TEMPLATE_FOOTNOTE,
		});

		// field is captured so an insert-token button can edit the visible field,
		// not just the saved value; updatePreview is assigned after the preview DOM
		// exists (created last so it sits below the field) but referenced earlier by
		// the button/field closures, which only run on later user interaction.
		let field: TextComponent | null = null;
		let updatePreview: (template: string) => void = () => {};
		// Date tokens plus Title and Folder: the subfolder supports {{title}} for
		// folder-note layouts (issue #30 follow-up) and {{plaud-folder}} for
		// mirroring Plaud folders (issue #16 follow-up), so it gets the date button
		// set plus both.
		for (const [label, token] of [
			...DATE_INSERT_TOKENS,
			TITLE_INSERT_TOKEN,
			FOLDER_INSERT_TOKEN,
		]) {
			setting.addButton((button) => {
				button
					.setButtonText(label)
					.setTooltip(`Insert ${token}`)
					.onClick(async () => {
						if (field === null) return;
						this.insertTokenAtCursor(field, token);
						const value = field.getValue();
						await this.applyControlChange(
							'subfolderTemplate',
							value,
						);
						updatePreview(value);
					});
				// Keep focus in the text field on click (mousedown default is to
				// move focus to the button) so the cursor position is preserved for
				// the insert.
				button.buttonEl.addEventListener('mousedown', (event) =>
					event.preventDefault(),
				);
			});
		}
		setting.addText((text) => {
			field = text;
			text.setPlaceholder('{{YYYY}}/{{MM}}')
				.setValue(this.readSettingString('subfolderTemplate'))
				.onChange(async (value) => {
					await this.applyControlChange('subfolderTemplate', value);
					updatePreview(value);
				});
		});
		updatePreview = this.attachTemplatePreview(setting, (template) => {
			if (template.trim() === '') {
				return 'Preview: no subfolder (every note in the output folder)';
			}
			try {
				// Pass the sample title and folder so {{title}} and {{plaud-folder}}
				// templates preview with real names, and the configured replacement
				// char so the preview matches what an import would actually write.
				return `Preview folder: ${resolveSubfolder(
					template,
					TEMPLATE_PREVIEW_DATE,
					TEMPLATE_PREVIEW_TITLE,
					this.plugin.settings.forbiddenCharReplacement,
					{
						token: folderToken(PLAUD_PROFILE),
						name: TEMPLATE_PREVIEW_FOLDER,
					},
				)}`;
			} catch (err) {
				return `Preview (not usable): ${
					err instanceof Error ? err.message : String(err)
				}`;
			}
		});
		updatePreview(this.readSettingString('subfolderTemplate'));
	}

	// Renders the datetime template row for the `datetime:` frontmatter property
	// (issue #32). Mirrors the subfolder row (Moment-only, per-keystroke persist,
	// no presets); the shared insert-token buttons now include the time tokens.
	// Empty is a valid value (writes no property), so unlike the note-name field
	// there is no blur-commit or invalid-template Notice — Moment never errors and
	// the preview is the only feedback needed.
	private renderDatetimeTemplateControl(setting: Setting): void {
		setting.settingEl.addClass('plaud-importer-stacked-row');
		this.renderReference(setting, {
			intro: DATETIME_TEMPLATE_INTRO,
			tokensHeading: DATETIME_TEMPLATE_TOKENS_HEADING,
			tokens: DATETIME_TEMPLATE_TOKENS,
			examplesHeading: DATETIME_TEMPLATE_EXAMPLES_HEADING,
			examples: DATETIME_TEMPLATE_EXAMPLES,
			footnote: DATETIME_TEMPLATE_FOOTNOTE,
		});

		let field: TextComponent | null = null;
		let updatePreview: (template: string) => void = () => {};
		for (const [label, token] of DATE_INSERT_TOKENS) {
			setting.addButton((button) => {
				button
					.setButtonText(label)
					.setTooltip(`Insert ${token}`)
					.onClick(async () => {
						if (field === null) return;
						this.insertTokenAtCursor(field, token);
						const value = field.getValue();
						await this.applyControlChange(
							'datetimeTemplate',
							value,
						);
						updatePreview(value);
					});
				button.buttonEl.addEventListener('mousedown', (event) =>
					event.preventDefault(),
				);
			});
		}
		setting.addText((text) => {
			field = text;
			text.setPlaceholder('{{YYYY-MM-DD HH:mm}}')
				.setValue(this.readSettingString('datetimeTemplate'))
				.onChange(async (value) => {
					await this.applyControlChange('datetimeTemplate', value);
					updatePreview(value);
				});
		});
		updatePreview = this.attachTemplatePreview(setting, (template) => {
			if (template.trim() === '') {
				return 'Preview: no datetime property';
			}
			return `Preview datetime: ${formatDatetime(template, TEMPLATE_PREVIEW_DATETIME)}`;
		});
		updatePreview(this.readSettingString('datetimeTemplate'));
	}

	// Renders the fallback time-zone row: a text field validated as an IANA zone,
	// with a live preview of the zone's current offset. Empty is valid and means
	// "use this device's zone". applyControlChange rejects an unrecognized name
	// and keeps the previous value, so the preview reflects the typed value's
	// validity while the saved value stays usable (like the subfolder row).
	private renderFallbackTimezoneControl(setting: Setting): void {
		setting.settingEl.addClass('plaud-importer-stacked-row');
		let updatePreview: (zone: string) => void = () => {};
		setting.addText((text) => {
			// The stacked-row layout drops the visible <label> association, so give
			// the input its own accessible name for screen readers.
			text.inputEl.setAttribute('aria-label', 'Fallback time zone');
			text.setPlaceholder(FALLBACK_TIMEZONE_PLACEHOLDER)
				.setValue(this.readSettingString('fallbackTimezone'))
				.onChange(async (value) => {
					await this.applyControlChange('fallbackTimezone', value);
					updatePreview(value);
				});
		});
		updatePreview = this.attachTemplatePreview(setting, (zone) => {
			const trimmed = zone.trim();
			if (trimmed === '') {
				return "Preview: automatic (this device's time zone)";
			}
			const offset = zoneOffsetMinutes(new Date(), trimmed);
			if (offset === null) {
				return 'Preview: not a recognized time zone name';
			}
			return `Preview: ${trimmed} (currently ${formatUtcOffsetLabel(offset)})`;
		});
		updatePreview(this.readSettingString('fallbackTimezone'));
	}

	// Renders the "Extra frontmatter" row: the token/example reference in the
	// description, then a dynamic list of key / value / preserve rows with a
	// token palette, an add-row button, and a live preview of the expanded
	// output. Structured (not a template string), so it persists directly to
	// settings.customFrontmatter rather than through applyControlChange.
	private renderCustomFrontmatterControl(setting: Setting): void {
		setting.settingEl.addClass('plaud-importer-stacked-row');
		this.renderReference(setting, {
			intro: CUSTOM_FRONTMATTER_INTRO,
			tokensHeading: CUSTOM_FRONTMATTER_TOKENS_HEADING,
			tokens: CUSTOM_FRONTMATTER_TOKENS,
			examplesHeading: CUSTOM_FRONTMATTER_EXAMPLES_HEADING,
			examples: CUSTOM_FRONTMATTER_EXAMPLES,
			footnote: CUSTOM_FRONTMATTER_FOOTNOTE,
		});

		// Working copy of the rows, persisted to settings on every edit. A mutable
		// shape (the stored CustomFrontmatterRow is readonly) so an in-place field
		// edit is allowed. Blank rows are dropped on persist, and one blank row is
		// always shown so there is somewhere to start typing.
		type EditableRow = { key: string; value: string; preserve: boolean };
		const rows: EditableRow[] = this.plugin.settings.customFrontmatter.map(
			(r) => ({ key: r.key, value: r.value, preserve: r.preserve }),
		);
		if (rows.length === 0) {
			rows.push({ key: '', value: '', preserve: true });
		}

		// Regions in fixed visual order: the property rows, the add-row button, the
		// token palette, then the live preview.
		const rowsEl = setting.controlEl.createDiv({
			cls: 'plaud-importer-frontmatter-rows',
		});
		const actionsEl = setting.controlEl.createDiv({
			cls: 'plaud-importer-frontmatter-actions',
		});
		const paletteEl = setting.controlEl.createDiv({
			cls: 'plaud-importer-frontmatter-controls',
		});
		const previewEl = setting.controlEl.createDiv({
			cls: 'plaud-importer-template-preview',
		});

		let lastFocusedValue: HTMLInputElement | null = null;

		const updatePreview = (): void => {
			const lines = renderCustomFrontmatterPreview(PLAUD_PROFILE, rows);
			previewEl.setText(
				lines.length > 0
					? `Preview:\n${lines.join('\n')}`
					: 'Preview: no extra frontmatter properties',
			);
		};
		const persist = async (): Promise<void> => {
			// Store only rows that name a property; the blank starter row is not saved.
			this.plugin.settings.customFrontmatter = rows
				.filter((r) => r.key.trim() !== '')
				.map((r) => ({
					key: r.key,
					value: r.value,
					preserve: r.preserve,
				}));
			await this.plugin.saveSettings();
			updatePreview();
		};

		const renderRows = (): void => {
			rowsEl.empty();
			// The old value inputs are about to be detached, so drop any reference to
			// one; a token button must target a currently-mounted field or no-op.
			lastFocusedValue = null;

			// Every cell (headings and each row's inputs) is a DIRECT child of the
			// one grid, so the columns are literally the same tracks and each heading
			// sits left-aligned over its column. Four cells per line; the header adds
			// an empty cell over the Remove column so auto-flow stays on the grid.
			rowsEl.createSpan({
				cls: 'plaud-importer-frontmatter-heading',
				text: 'Property',
			});
			rowsEl.createSpan({
				cls: 'plaud-importer-frontmatter-heading',
				text: 'Value',
			});
			rowsEl.createSpan({
				cls: 'plaud-importer-frontmatter-heading',
				text: 'Preserve',
			});
			rowsEl.createSpan({ cls: 'plaud-importer-frontmatter-heading' });

			rows.forEach((row, index) => {
				const keyInput = rowsEl.createEl('input', {
					cls: 'plaud-importer-frontmatter-key',
					attr: { type: 'text', 'aria-label': 'Property name' },
				});
				keyInput.value = row.key;
				keyInput.addEventListener('input', () => {
					row.key = keyInput.value;
					void persist();
				});

				const valueInput = rowsEl.createEl('input', {
					cls: 'plaud-importer-frontmatter-value',
					attr: { type: 'text', 'aria-label': 'Property value' },
				});
				valueInput.value = row.value;
				valueInput.addEventListener('focus', () => {
					lastFocusedValue = valueInput;
				});
				valueInput.addEventListener('input', () => {
					row.value = valueInput.value;
					void persist();
				});

				// Checkbox only; the "Preserve" column heading labels it.
				const preserveLabel = rowsEl.createEl('label', {
					cls: 'plaud-importer-frontmatter-preserve',
					attr: { 'aria-label': 'Preserve on re-import' },
				});
				const preserveInput = preserveLabel.createEl('input', {
					attr: {
						type: 'checkbox',
						'aria-label': 'Preserve on re-import',
					},
				});
				preserveInput.checked = row.preserve;
				preserveInput.addEventListener('change', () => {
					row.preserve = preserveInput.checked;
					void persist();
				});

				const removeButton = rowsEl.createEl('button', {
					cls: 'plaud-importer-frontmatter-remove',
					text: 'Remove',
					attr: { type: 'button', 'aria-label': 'Remove property' },
				});
				removeButton.addEventListener('click', () => {
					rows.splice(index, 1);
					if (rows.length === 0) {
						// Always leave one editable row so the control is never empty.
						rows.push({ key: '', value: '', preserve: true });
					}
					renderRows();
					void persist();
				});
			});
		};

		const addButton = actionsEl.createEl('button', {
			cls: 'plaud-importer-frontmatter-add mod-cta',
			text: 'Add property',
			attr: { type: 'button' },
		});
		addButton.addEventListener('click', () => {
			rows.push({ key: '', value: '', preserve: true });
			renderRows();
			void persist();
		});

		const insertToken = (token: string): void => {
			const input = lastFocusedValue;
			if (input === null) {
				return;
			}
			const start = input.selectionStart ?? input.value.length;
			const end = input.selectionEnd ?? input.value.length;
			input.value =
				input.value.slice(0, start) + token + input.value.slice(end);
			const caret = start + token.length;
			input.focus();
			input.setSelectionRange(caret, caret);
			// Route the edit through the input handler so the row updates and saves.
			input.dispatchEvent(new Event('input'));
		};
		paletteEl.createDiv({
			cls: 'plaud-importer-frontmatter-palette-label',
			text: 'Insert a token into the value field you last clicked in:',
		});
		for (const [label, token] of [
			...DATE_INSERT_TOKENS,
			TITLE_INSERT_TOKEN,
			FOLDER_INSERT_TOKEN,
			...CONTENT_INSERT_TOKENS,
		]) {
			const tokenButton = paletteEl.createEl('button', {
				cls: 'plaud-importer-frontmatter-token',
				text: label,
				attr: { type: 'button', title: `Insert ${token}` },
			});
			// Keep the caret in the focused value field when a token button is clicked.
			tokenButton.addEventListener('mousedown', (event) =>
				event.preventDefault(),
			);
			tokenButton.addEventListener('click', () => insertToken(token));
		}

		renderRows();
		updatePreview();
	}

	// Renders the note-name template row: the token reference and examples (lists,
	// so they read clearly) into the description, then a text control bound to
	// noteNameTemplate, then ISO/US/EU preset buttons that fill the field and
	// persist in one click. Stacked full-width (see the CSS class) so the doc block
	// and controls are not squeezed into narrow columns.
	private renderNoteNameTemplateControl(setting: Setting): void {
		setting.settingEl.addClass('plaud-importer-stacked-row');
		this.renderReference(setting, {
			intro: NOTE_NAME_TEMPLATE_INTRO,
			tokensHeading: NOTE_NAME_TEMPLATE_TOKENS_HEADING,
			tokens: NOTE_NAME_TEMPLATE_TOKENS,
			examplesHeading: NOTE_NAME_TEMPLATE_EXAMPLES_HEADING,
			examples: NOTE_NAME_TEMPLATE_EXAMPLES,
			footnote: NOTE_NAME_TEMPLATE_FOOTNOTE,
		});

		// field is captured so insert-token and preset buttons can edit the visible
		// field, not just the saved value; updatePreview is assigned after the
		// preview DOM exists (created last, so it sits below the field) but is
		// referenced by the earlier closures, which only run on user interaction.
		let field: TextComponent | null = null;
		let updatePreview: (template: string) => void = () => {};
		// Insert-token buttons (date set + Title). Unlike the subfolder field, the
		// note-name field persists on BLUR, so an insert only edits the field and
		// refreshes the preview; the blur listener commits and validates once. The
		// mousedown preventDefault is essential here, not just nice-to-have: without
		// it, clicking a button blurs the field, and commitNoteNameTemplate resets
		// the field to the saved value AFTER the insert runs, discarding the token.
		// Keeping focus in the field means no blur fires, so the inserted tokens
		// accumulate and the eventual real blur (clicking away) commits them.
		for (const [label, token] of [
			...DATE_INSERT_TOKENS,
			TITLE_INSERT_TOKEN,
		]) {
			setting.addButton((button) => {
				button
					.setButtonText(label)
					.setTooltip(`Insert ${token}`)
					.onClick(() => {
						if (field === null) return;
						this.insertTokenAtCursor(field, token);
						updatePreview(field.getValue());
					});
				button.buttonEl.addEventListener('mousedown', (event) =>
					event.preventDefault(),
				);
			});
		}
		setting.addText((text) => {
			field = text;
			text.setPlaceholder(DEFAULT_NOTE_NAME_TEMPLATE).setValue(
				this.readSettingString('noteNameTemplate'),
			);
			// Validate and persist on BLUR, not on every keystroke. Editing inside a
			// {{...}} token passes through invalid intermediate states (a half-typed
			// {{YYYY}}), and validating per keystroke would flash a Notice on each one.
			// On blur, commitNoteNameTemplate validates once and then reflects the
			// saved value, so a rejected or emptied entry does not linger as stale
			// text. Preset buttons remain an explicit commit. The preview updates
			// live on every keystroke, independent of when the value is persisted.
			text.inputEl.addEventListener('input', () => {
				updatePreview(text.getValue());
			});
			text.inputEl.addEventListener('blur', () => {
				void this.commitNoteNameTemplate(text, updatePreview);
			});
		});
		for (const [label, template] of NOTE_NAME_TEMPLATE_PRESETS) {
			setting.addButton((button) =>
				button.setButtonText(label).onClick(async () => {
					field?.setValue(template);
					await this.applyControlChange('noteNameTemplate', template);
					updatePreview(template);
				}),
			);
		}
		// Preview shows the rendered note name for a sample recording, plus a plain
		// warning when the template would produce an illegal file name (Moment no
		// longer rejects it, so the save-time guard would refuse it instead).
		updatePreview = this.attachTemplatePreview(setting, (template) => {
			const name = buildNoteName(
				TEMPLATE_PREVIEW_TITLE,
				TEMPLATE_PREVIEW_DATE,
				template,
			);
			if (template.trim() !== '' && !isValidNoteNameTemplate(template)) {
				return `Preview: ${name} (not a valid note name, so it will not be saved; a file name cannot contain a slash, colon, square bracket, or a character like * ? < > | ", cannot be a reserved name such as CON, cannot start or end with a dot or space, and cannot be over 200 characters)`;
			}
			// Show the file name the writer will actually use: a valid template can
			// still contain # or ^, which sanitizing swaps for the replacement.
			return `Preview: ${previewNoteFileName(
				template,
				this.plugin.settings.forbiddenCharReplacement,
			)}`;
		});
		updatePreview(this.readSettingString('noteNameTemplate'));
	}

	// Validates and persists the note-name template field on blur (see
	// renderNoteNameTemplateControl), then reflects the saved value back into the
	// field so a rejected or emptied entry does not linger as stale text, and
	// refreshes the preview to match the value that was actually saved.
	private async commitNoteNameTemplate(
		text: TextComponent,
		updatePreview: (template: string) => void,
	): Promise<void> {
		await this.applyControlChange('noteNameTemplate', text.getValue());
		text.setValue(this.readSettingString('noteNameTemplate'));
		updatePreview(text.getValue());
	}

	/**
	 * The "Show trashed recordings" toggle. Plaud
	 * 4.0 lists active recordings only, so the row is hidden there; the version
	 * row's refresh re-runs this check when the version changes.
	 */
	private renderTrashedToggle(setting: Setting): void {
		setting.addToggle((toggle) =>
			toggle
				.setValue(this.readSettingBool('showTrashedRecordings'))
				.onChange(async (value) => {
					await this.applyControlChange(
						'showTrashedRecordings',
						value,
					);
				}),
		);
		this.trashRowRefresh = () => {
			setting.settingEl.toggle(!this.plugin.usesV4Portal());
		};
		this.trashRowRefresh();
	}

	// Reads a settings value as a boolean for toggle rows.
	private readSettingBool(key: string): boolean {
		return Boolean(
			(this.plugin.settings as unknown as Record<string, unknown>)[key],
		);
	}

	// Reads a settings value as a display string for text/dropdown rows. Mirrors
	// getControlValue()'s number-to-string handling for the two numeric keys.
	private readSettingString(key: string): string {
		if (key === 'transcriptHeaderLevel') {
			return String(this.plugin.settings.transcriptHeaderLevel);
		}
		if (key === 'autoCloseSummarySeconds') {
			return String(this.plugin.settings.autoCloseSummarySeconds);
		}
		const value = (
			this.plugin.settings as unknown as Record<string, unknown>
		)[key];
		if (typeof value === 'string') {
			return value;
		}
		if (typeof value === 'number' || typeof value === 'boolean') {
			return String(value);
		}
		return '';
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		return [
			{
				name: 'Plaud token',
				desc: CONNECTION_DESC,
				// SecretComponent needs an App instance and is added via
				// Setting#addComponent, so it lives in a render callback rather
				// than a declarative control.
				aliases: ['secret', 'credential', 'connected', 'status'],
				render: (setting: Setting) => this.renderTokenControl(setting),
			},
			{
				type: 'page',
				name: 'Account and sign-in',
				desc: 'Sign in, test the connection, and the Plaud version and region.',
				displayValue: () => {
					const { stored, connected } = this.readConnection();
					return connected
						? 'Signed in'
						: stored
							? 'Sign in again'
							: 'Not signed in';
				},
				status: () =>
					this.readConnection().connected ? null : 'warning',
				items: [
					{
						type: 'group',
						heading: 'Sign in',
						items: [
							{
								name: '',
								searchable: false,
								render: (setting: Setting) =>
									this.renderSignInIntro(setting),
							},
							{
								name: 'Sign in with email',
								desc: SIGN_IN_EMAIL_DESC,
								aliases: [
									'login',
									'log in',
									'password',
									'token',
								],
								render: (setting: Setting) =>
									this.renderSigninControl(setting),
							},
							{
								name: 'Sign in with Google or Apple',
								desc: SIGN_IN_BROWSER_DESC,
								aliases: [
									'login',
									'log in',
									'browser',
									'bookmark',
									'bookmarklet',
									'token',
								],
								render: (setting: Setting) =>
									this.renderBrowserSignInControl(setting),
							},
							{
								name: 'Test connection',
								desc: TEST_CONNECTION_DESC,
								aliases: [
									'check',
									'verify',
									'token',
									'connected',
								],
								render: (setting: Setting) =>
									this.renderTestControl(setting),
							},
							{
								name: 'Clear sign-in',
								desc: CLEAR_SIGN_IN_DESC,
								aliases: [
									'sign out',
									'log out',
									'logout',
									'reset',
									'forget token',
								],
								render: (setting: Setting) =>
									this.renderClearSignInControl(setting),
							},
						],
					},
					{
						type: 'group',
						heading: 'Connection',
						items: [
							{
								name: 'Plaud version',
								desc: PLAUD_VERSION_DESC,
								aliases: [
									'plaud 3.0',
									'plaud 4.0',
									'platform',
									'auto detect',
								],
								render: (setting: Setting) =>
									this.renderPlaudVersionControl(setting),
							},
							{
								name: 'Sign-in portal',
								desc: SIGN_IN_PORTAL_DESC,
								aliases: [
									'portal',
									'web.plaud.ai',
									'region',
									'url',
								],
								render: (setting: Setting) =>
									this.renderPortalControl(setting),
							},
							{
								name: 'API region',
								desc: API_REGION_DESC,
								aliases: [
									'region',
									'host',
									'server',
									'api host',
								],
								render: (setting: Setting) =>
									this.renderRegionControl(setting),
							},
						],
					},
				],
			},
			{
				type: 'page',
				name: 'Notes and files',
				desc: 'Where notes go, how they are named, their properties and tags.',
				displayValue: () => this.plugin.settings.outputFolder,
				items: [
					{
						type: 'group',
						heading: 'Location and name',
						items: [
							{
								name: 'Output folder',
								desc: 'Folder for imported notes.',
								control: {
									type: 'text',
									key: 'outputFolder',
									placeholder: 'Plaud',
								},
							},
							{
								name: 'Subfolder template',
								desc: SUBFOLDER_TEMPLATE_DESC,
								aliases: [
									'folder',
									'date folder',
									'year',
									'month',
								],
								render: (setting: Setting) =>
									this.renderSubfolderTemplateControl(
										setting,
									),
							},
							{
								name: 'Note name template',
								desc: NOTE_NAME_TEMPLATE_DESC,
								aliases: [
									'file name',
									'filename',
									'title',
									'note title',
								],
								render: (setting: Setting) =>
									this.renderNoteNameTemplateControl(setting),
							},
							{
								name: 'Forbidden character replacement',
								desc: FORBIDDEN_CHAR_REPLACEMENT_DESC,
								control: {
									type: 'text',
									key: 'forbiddenCharReplacement',
									placeholder: '-',
								},
							},
						],
					},
					{
						type: 'group',
						heading: 'Properties',
						items: [
							{
								name: 'Datetime property',
								desc: DATETIME_TEMPLATE_DESC,
								aliases: [
									'date',
									'time',
									'timestamp',
									'moment',
									'frontmatter',
								],
								render: (setting: Setting) =>
									this.renderDatetimeTemplateControl(setting),
							},
							{
								name: 'Fallback time zone',
								desc: FALLBACK_TIMEZONE_INTRO,
								aliases: [
									'timezone',
									'time zone',
									'utc',
									'offset',
								],
								render: (setting: Setting) =>
									this.renderFallbackTimezoneControl(setting),
							},
							{
								name: 'Extra frontmatter',
								desc: CUSTOM_FRONTMATTER_DESC,
								aliases: [
									'custom frontmatter',
									'properties',
									'yaml',
									'metadata',
								],
								render: (setting: Setting) =>
									this.renderCustomFrontmatterControl(
										setting,
									),
							},
							{
								name: 'Preserve unknown frontmatter on re-import',
								desc: PRESERVE_UNKNOWN_FRONTMATTER_DESC,
								control: {
									type: 'toggle',
									key: 'preserveUnknownFrontmatter',
								},
							},
						],
					},
					{
						type: 'group',
						heading: 'Tags',
						items: [
							{
								name: 'Tag mode',
								desc: TAG_MODE_DESC,
								control: {
									type: 'dropdown',
									key: 'tagMode',
									options: {
										none: 'No tags',
										custom: 'Custom tags only',
										plaud: 'Plaud tags (no AI keywords)',
										all: 'All tags',
									},
								},
							},
							{
								name: 'Custom tags',
								desc: 'Comma-separated tags added to every imported note.',
								visible: () =>
									this.plugin.settings.tagMode !== 'none',
								control: {
									type: 'text',
									key: 'customTags',
									placeholder: 'plaud-meeting',
								},
							},
							{
								name: 'Keep AI keywords as note property',
								desc: AI_KEYWORDS_PROPERTY_DESC,
								// 'all' already puts AI keywords in tags (buildNoteTags).
								visible: () =>
									this.plugin.settings.tagMode !== 'all',
								control: {
									type: 'toggle',
									key: 'aiKeywordsAsProperty',
								},
							},
						],
					},
				],
			},
			{
				type: 'page',
				name: 'What to import',
				desc: 'What each import includes, the transcript layout, and which devices to import from.',
				displayValue: () => {
					const on = DEFAULT_CONTENT_KEYS.filter((key) =>
						this.readSettingBool(key),
					).length;
					return `${on} of ${DEFAULT_CONTENT_KEYS.length} on`;
				},
				items: [
					{
						type: 'group',
						heading: 'Included by default',
						items: [
							{
								name: 'Transcript',
								control: {
									type: 'toggle',
									key: 'includeTranscript',
								},
							},
							{
								name: 'Summary',
								control: {
									type: 'toggle',
									key: 'defaultIncludeSummary',
								},
							},
							{
								name: 'Attachments',
								control: {
									type: 'toggle',
									key: 'defaultIncludeAttachments',
								},
							},
							{
								name: 'Mindmap',
								control: {
									type: 'toggle',
									key: 'defaultIncludeMindmap',
								},
							},
							{
								name: 'Card',
								control: {
									type: 'toggle',
									key: 'defaultIncludeCard',
								},
							},
							{
								name: 'Screenshots',
								desc: 'Screenshots you took during a recording.',
								control: {
									type: 'toggle',
									key: 'defaultIncludeScreenshots',
								},
							},
							{
								name: 'Audio',
								desc: 'Off by default. About 15 MB per hour of recording, which adds up in your vault, sync and backups.',
								control: {
									type: 'toggle',
									key: 'defaultIncludeAudio',
								},
							},
						],
					},
					{
						type: 'group',
						heading: 'Transcript format',
						items: [
							{
								name: TRANSCRIPT_PLACEMENT_NAME,
								desc: TRANSCRIPT_PLACEMENT_DESC,
								control: {
									type: 'dropdown',
									key: 'transcriptPlacement',
									options: TRANSCRIPT_PLACEMENT_OPTIONS,
								},
							},
							{
								name: 'Fold transcript by default',
								desc: FOLD_TRANSCRIPT_DESC,
								visible: () => !this.usesCalloutTranscript(),
								control: {
									type: 'toggle',
									key: 'foldTranscript',
								},
							},
							{
								name: 'Transcript heading level',
								desc: TRANSCRIPT_HEADING_LEVEL_DESC,
								visible: () => !this.usesCalloutTranscript(),
								control: {
									type: 'dropdown',
									key: 'transcriptHeaderLevel',
									options: {
										'1': 'H1',
										'2': 'H2',
										'3': 'H3',
										'4': 'H4',
										'5': 'H5',
										'6': 'H6',
									},
								},
							},
						],
					},
					{
						type: 'group',
						heading: 'Recording sources',
						items: [
							{
								name: 'Only import from selected sources',
								desc: RECORDING_SOURCES_DESC,
								control: {
									type: 'toggle',
									key: 'sourceFilterEnabled',
								},
							},
							{
								name: 'Sources',
								desc: RECORDING_SOURCES_CONTROL_DESC,
								// Dynamic checkbox list backed by a network device fetch, so
								// it uses a render callback. Shown even while the filter is
								// off, so devices can be excluded before the filter goes on;
								// otherwise a sync could import them in between.
								aliases: [
									'devices',
									'device',
									'notepin',
									'filter',
									'source',
								],
								render: (setting: Setting) =>
									this.renderRecordingSourcesControl(setting),
							},
						],
					},
				],
			},
			{
				type: 'page',
				name: 'Import and sync',
				desc: 'The import window, automatic sync, and recording titles in Plaud.',
				displayValue: () =>
					this.plugin.settings.autoSyncEnabled
						? (SYNC_INTERVAL_OPTIONS[
								String(
									this.plugin.settings
										.autoSyncIntervalMinutes,
								)
							] ?? 'Sync on')
						: 'Sync off',
				items: [
					{
						type: 'group',
						heading: 'Import window',
						items: [
							{
								name: 'Library',
								desc: LIBRARY_DESC,
								aliases: [
									'all recordings',
									'import all',
									'backlog',
									'history',
								],
								render: (setting: Setting) => {
									setting.addButton((button) =>
										button
											.setButtonText('Open library')
											.onClick(() => {
												void this.plugin.openLibrary();
											}),
									);
								},
							},
							{
								name: DUPLICATE_HANDLING_NAME,
								desc: DUPLICATE_HANDLING_DESC,
								control: {
									type: 'dropdown',
									key: 'onDuplicate',
									options: {
										skip: 'Skip',
										overwrite: 'Overwrite',
										prompt: 'Ask each time',
									},
								},
							},
							{
								name: 'Auto-close summary',
								desc: 'Close the import window after a run with no errors. Clicking in the window stops the countdown.',
								control: {
									type: 'toggle',
									key: 'autoCloseSummary',
								},
							},
							{
								name: 'Auto-close delay',
								desc: 'Seconds before the window closes.',
								visible: () =>
									this.plugin.settings.autoCloseSummary,
								control: {
									type: 'text',
									key: 'autoCloseSummarySeconds',
									placeholder: '20',
								},
							},
							{
								name: 'Write placeholder for unprocessed recordings',
								desc: PLACEHOLDER_DESC,
								control: {
									type: 'toggle',
									key: 'writePlaceholderForUnprocessed',
								},
							},
							{
								name: 'Show trashed recordings',
								desc: SHOW_TRASHED_DESC,
								// The renderer applies `visible` after render callbacks run,
								// so it must agree with renderTrashedToggle's own check.
								visible: () => !this.plugin.usesV4Portal(),
								render: (setting: Setting) =>
									this.renderTrashedToggle(setting),
							},
						],
					},
					{
						type: 'group',
						heading: 'Automatic sync',
						items: [
							{
								name: 'Enable automatic sync',
								desc: AUTO_SYNC_DESC,
								aliases: [
									'background',
									'schedule',
									'auto sync',
								],
								render: (setting: Setting) =>
									this.renderAutoSyncToggle(setting),
							},
							{
								name: 'Sync interval',
								desc: 'How often to check Plaud for new and changed recordings.',
								visible: () =>
									this.plugin.settings.autoSyncEnabled,
								control: {
									type: 'dropdown',
									key: 'autoSyncIntervalMinutes',
									options: SYNC_INTERVAL_OPTIONS,
								},
							},
							{
								name: 'Older recordings',
								desc: OLDER_RECORDINGS_DESC,
								aliases: [
									'missing',
									'gap',
									'catch up',
									'backlog',
									'history',
								],
								visible: () =>
									this.plugin.settings.autoSyncEnabled,
								control: {
									type: 'dropdown',
									key: 'autoSyncOlderRecordings',
									options: {
										ask: 'Ask me',
										always: 'Import them',
										never: 'Leave them out',
									},
								},
							},
						],
					},
					{
						type: 'group',
						heading: 'Recording titles',
						items: [
							{
								name: 'Update the recording title on rename',
								desc: UPDATE_TITLE_DESC,
								control: {
									type: 'toggle',
									key: 'autoUpdatePlaudTitle',
								},
							},
						],
					},
				],
			},
			{
				type: 'page',
				name: 'Ribbon and debugging',
				desc: 'The ribbon button and debug logging.',
				displayValue: () =>
					this.plugin.settings.debug
						? 'Debug logging on'
						: this.plugin.settings.showRibbonIcon
							? 'Ribbon shown'
							: 'Ribbon hidden',
				items: [
					{
						type: 'group',
						heading: 'Ribbon',
						items: [
							{
								name: 'Show ribbon icon',
								desc: 'Show the import button in the left ribbon.',
								control: {
									type: 'toggle',
									key: 'showRibbonIcon',
								},
							},
							{
								name: 'Ribbon icon',
								desc: 'The icon on the ribbon button.',
								visible: () =>
									this.plugin.settings.showRibbonIcon,
								aliases: ['icon', 'left rail', 'ribbon'],
								render: (setting: Setting) =>
									this.renderRibbonControl(setting),
							},
						],
					},
					{
						type: 'group',
						heading: 'Troubleshooting',
						items: [
							{
								name: 'Debug logging',
								desc: DEBUG_LOGGING_DESC,
								control: { type: 'toggle', key: 'debug' },
							},
						],
					},
				],
			},
			{
				name: '',
				searchable: false,
				render: (setting: Setting) => {
					this.renderFooter(setting);
				},
			},
		];
	}

	// The automatic-sync toggle, with the overwrite details in a collapsed
	// block. Rendered by hand only for that block; the change goes through
	// applyControlChange like every other control.
	private renderAutoSyncToggle(setting: Setting): void {
		this.renderReference(setting, { intro: AUTO_SYNC_DETAIL });
		setting.addToggle((toggle) =>
			toggle
				.setValue(this.readSettingBool('autoSyncEnabled'))
				.onChange(async (value) => {
					await this.applyControlChange('autoSyncEnabled', value);
				}),
		);
	}

	// Binds declarative control definitions to the plugin's own settings store so
	// changes persist via saveSettings(). transcriptHeaderLevel is stored as a
	// number but the dropdown deals in string option keys, so it is converted at
	// the boundary. outputFolder snaps an empty value back to the "Plaud" default.
	getControlValue(key: string): unknown {
		if (key === 'transcriptHeaderLevel') {
			return String(this.plugin.settings.transcriptHeaderLevel);
		}
		if (key === 'autoCloseSummarySeconds') {
			return String(this.plugin.settings.autoCloseSummarySeconds);
		}
		return (this.plugin.settings as unknown as Record<string, unknown>)[
			key
		];
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		await this.applyControlChange(key, value);
	}

	// Coerces and persists a single settings change, then runs any side effect.
	// Used by setControlValue() and by the render callbacks' own controls, so
	// validation lives in one place.
	private async applyControlChange(
		key: string,
		value: unknown,
	): Promise<void> {
		if (key === 'outputFolder') {
			this.plugin.settings.outputFolder =
				(typeof value === 'string' ? value.trim() : '') || 'Plaud';
		} else if (key === 'subfolderTemplate') {
			const next = typeof value === 'string' ? value : '';
			try {
				// Rendering against a sample date surfaces the only case that throws
				// at import time, a ".." vault-escape (normalizeFolderPath's traversal
				// guard), so a value that would break every later import is not
				// persisted. No Notice here: this field persists per keystroke, so a
				// Notice would spam while ".." is mid-typed; the live preview already
				// shows "(not usable)", and the previous good value stays saved.
				resolveSubfolder(
					next,
					TEMPLATE_PREVIEW_DATE,
					TEMPLATE_PREVIEW_TITLE,
					this.plugin.settings.forbiddenCharReplacement,
					{
						token: folderToken(PLAUD_PROFILE),
						name: TEMPLATE_PREVIEW_FOLDER,
					},
				);
				this.plugin.settings.subfolderTemplate = next;
			} catch {
				return;
			}
		} else if (key === 'forbiddenCharReplacement') {
			// Coerce to a single safe character. Cleared field falls back to the
			// default dash; an unsafe entry (a forbidden char, a separator, a dot or
			// space, or more than one character) is refused with a Notice and the
			// previous value is kept, so sanitizing can never reintroduce a
			// forbidden character.
			const next = typeof value === 'string' ? value.trim() : '';
			if (next === '') {
				this.plugin.settings.forbiddenCharReplacement = '-';
			} else if (isValidReplacementChar(next)) {
				this.plugin.settings.forbiddenCharReplacement = next;
			} else {
				new Notice(
					'Plaud importer: The replacement must be a single character and cannot be a slash, backslash, colon, square bracket, asterisk, question mark, angle bracket, pipe, double quote, hash, caret, dot, space, or control character. Keeping the previous value.',
				);
				return;
			}
		} else if (key === 'noteNameTemplate') {
			const next = typeof value === 'string' ? value.trim() : '';
			if (next.length === 0) {
				// Never persist an empty template: every note name would render
				// blank. Snap back to the default template.
				this.plugin.settings.noteNameTemplate =
					DEFAULT_NOTE_NAME_TEMPLATE;
			} else if (isValidNoteNameTemplate(next)) {
				this.plugin.settings.noteNameTemplate = next;
			} else if (
				!isValidNoteNameTemplate(this.plugin.settings.noteNameTemplate)
			) {
				// The entered template is invalid AND the stored one is too (for
				// example a hand-edited data.json). Heal to the default so the UI
				// matches the writer, which already falls back to the default for an
				// invalid stored template, instead of looping the notice on blur.
				this.plugin.settings.noteNameTemplate =
					DEFAULT_NOTE_NAME_TEMPLATE;
			} else {
				// The stored template is still valid: keep it and say why the entry
				// was not applied, rather than saving one that would break imports or
				// write a mangled name.
				new Notice(
					'Plaud importer: That note name template is not valid, so it was not changed. A file name cannot contain a slash, colon, square bracket, asterisk, question mark, angle bracket, pipe, or double quote, cannot be a reserved device name, cannot start or end with a dot or space, and cannot be over 200 characters.',
				);
				return;
			}
		} else if (key === 'datetimeTemplate') {
			// Any {{ }} Moment template is accepted, empty included (which writes no
			// datetime property). Moment never throws on an unknown token, and there
			// is no path or filename safety concern here, so there is nothing to
			// reject and the live preview is the only feedback. Persisted as typed.
			this.plugin.settings.datetimeTemplate =
				typeof value === 'string' ? value : '';
		} else if (key === 'fallbackTimezone') {
			// Empty means "use this device's zone" and is valid. A non-empty value
			// must be an IANA zone name Intl recognizes; an unrecognized entry is
			// refused with a Notice and the previous value kept, so a typo can never
			// park a garbage zone that would silently misdate the rare recording
			// that needs the fallback.
			const next = typeof value === 'string' ? value.trim() : '';
			if (next === '') {
				this.plugin.settings.fallbackTimezone = '';
			} else if (zoneOffsetMinutes(new Date(), next) !== null) {
				this.plugin.settings.fallbackTimezone = next;
			} else {
				new Notice(FALLBACK_TIMEZONE_INVALID_NOTICE);
				return;
			}
		} else if (key === 'transcriptPlacement') {
			// Only a known layout is stored; anything else keeps the current one.
			if (!isTranscriptPlacement(value)) {
				return;
			}
			this.plugin.settings.transcriptPlacement = value;
		} else if (key === 'transcriptHeaderLevel') {
			const level = Number(value);
			if (level >= 1 && level <= 6) {
				this.plugin.settings.transcriptHeaderLevel = level as
					1 | 2 | 3 | 4 | 5 | 6;
			}
		} else if (key === 'autoCloseSummarySeconds') {
			// Text control delivers a string; store a sane integer. Blank or
			// non-numeric input snaps back to the 20s default; out-of-range
			// values clamp to 1..600 so a typo cannot park the modal open
			// for hours or close it instantly.
			const parsed = Number(
				typeof value === 'string' ? value.trim() : value,
			);
			this.plugin.settings.autoCloseSummarySeconds = Number.isFinite(
				parsed,
			)
				? Math.min(600, Math.max(1, Math.floor(parsed)))
				: 20;
		} else if (key === 'autoSyncOlderRecordings') {
			if (!isOlderRecordingsPolicy(value)) {
				return;
			}
			this.plugin.settings.autoSyncOlderRecordings = value;
		} else if (key === 'autoSyncIntervalMinutes') {
			// Dropdown delivers a string; coerce to a valid interval [15, 1440].
			this.plugin.settings.autoSyncIntervalMinutes =
				coerceIntervalMinutes(value);
		} else {
			(this.plugin.settings as unknown as Record<string, unknown>)[key] =
				value;
		}
		await this.plugin.saveSettings();

		if (VISIBILITY_PARENTS.has(key)) {
			this.refreshVisibility();
		}

		// Side effects of particular settings.
		if (key === 'forbiddenCharReplacement') {
			// The note-name and subfolder previews render with this character.
			for (const refresh of [...this.previewRefreshers]) {
				refresh();
			}
		} else if (key === 'showRibbonIcon') {
			this.plugin.updateRibbonIcon();
		} else if (
			key === 'autoSyncEnabled' ||
			key === 'autoSyncIntervalMinutes'
		) {
			// Start/stop/reschedule the timer to match the new setting. Enabling
			// is a deliberate action, so also clear any prior auth pause.
			this.plugin.reconcileAutoSync();
			if (
				key === 'autoSyncEnabled' &&
				this.plugin.settings.autoSyncEnabled
			) {
				this.plugin.resumeAutoSyncIfPaused();
			}
		} else if (key === 'autoSyncOlderRecordings') {
			this.plugin.requestOlderCheck();
		} else if (key === 'debug') {
			// Update the live logger's enabled flag in place so the change takes
			// effect on the next API call without reinstantiating the client.
			this.plugin.debugLogger.setEnabled(this.plugin.settings.debug);
			if (this.plugin.settings.debug) {
				new Notice(
					'Plaud importer: Debug logging enabled. Run a command to capture events.',
				);
			} else {
				new Notice(
					'Plaud importer: Debug logging disabled. The buffer is preserved — use the clear command to wipe it.',
				);
			}
		}
	}

	// The callout layout ignores the fold and heading-level settings.
	private usesCalloutTranscript(): boolean {
		return this.plugin.settings.transcriptPlacement === 'callout';
	}

	// Re-evaluates the `visible` predicates and the sub-page values in
	// getSettingDefinitions().
	private refreshVisibility(): void {
		this.update();
	}

	// Renders the version + support links footer into a trailing settings row
	// (matches the obsidian-shell-path-copy reference plugin's settings tab).
	private renderFooter(setting: Setting): void {
		const el = setting.settingEl;
		el.empty();
		el.addClass('plaud-importer-settings-footer');

		// Everything goes in one inner container. settingEl is a flex row, and a
		// flex item drops the whitespace at its own edges, which is what
		// collapsed the separators into "GitHub|Report issues". Spacing is a gap
		// now, so it no longer depends on text nodes surviving layout. Same fix
		// and same markup as the reference plugin's footer.
		const inner = el.createDiv({ cls: 'plaud-importer-footer-inner' });

		const manifestVersion = this.plugin.manifest.version || '0.0.0';
		inner.createSpan({ text: `Version ${manifestVersion}` });

		const createExternalLink = (
			text: string,
			url: string,
		): HTMLAnchorElement => {
			// Separator and its link are one nowrap item, so a narrow pane wraps
			// between whole "| Link" units and never strands a "|".
			const item = inner.createSpan({
				cls: 'plaud-importer-footer-link',
			});
			item.createSpan({
				cls: 'plaud-importer-footer-separator',
				text: '|',
			});
			return item.createEl('a', {
				text,
				href: url,
				attr: { target: '_blank', rel: 'noopener' },
			});
		};

		createExternalLink(
			'GitHub',
			'https://github.com/ckelsoe/obsidian-plaud-importer',
		);
		createExternalLink('Discord', DISCORD_URL);
		createExternalLink(
			'Report issues',
			'https://github.com/ckelsoe/obsidian-plaud-importer/issues',
		);
	}
}
