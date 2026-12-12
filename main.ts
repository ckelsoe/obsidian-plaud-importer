import {
	Menu,
	type Modal,
	Notice,
	Plugin,
	TFile,
	type ObsidianProtocolData,
	requestUrl,
} from 'obsidian';
import {
	PlaudAuthError,
	ReverseEngineeredPlaudClient,
	type PlaudHttpFetcher,
} from './plaud-client-re';
import { PlaudV4Client } from './plaud-client-v4';
import {
	createSequentialPageFetcher,
	BufferedDebugLogger,
	NoteWriter,
	migrateLegacyDateTemplate,
	renameRecordingNote,
	isValidReplacementChar,
	isTranscriptPlacement,
	sanitizeFilename,
	zoneOffsetMinutes,
	type RenameFileFn,
	buildImportedIndex,
	buildImportedIndexWithColdCheck,
	outputFolderCacheIsCold,
	type ImportedIndex,
	planMigration,
	type MigrationPlan,
	runImport,
	PAGE_SIZE,
	buildSourceFilter,
	categoryAllowsReauth,
	type ArtifactSelection,
	type ImportModalOptions,
	type ImportViewStatePatch,
	type RecordingId,
	type Recording,
	runAutoSyncTick,
	coerceIntervalMinutes,
	nextAutoSyncState,
	tickOutcomeForCategory,
	INITIAL_AUTO_SYNC_STATE,
	type AutoSyncState,
	trimTrailingChars,
	hideManagedMarkers,
	effectiveCaptureOffsetMinutes,
	formatDate,
	recordingAmbiguousKeys,
} from 'obsidian-recording-importer-core';
import { ImportModal, classifyError } from './import-modal';
import { libraryStatus, type LibraryStatus } from './library-model';
import { redactJwtLike } from './jwt-redact';
import {
	enqueue,
	isLibraryQueue,
	nextBatch,
	queueDoneMessage,
	queueProgressText,
	settleBatch,
} from './library-queue';
import {
	LIBRARY_VIEW_TYPE,
	LibraryView,
	type LibraryHost,
	type LibraryScan,
} from './library-view';
import {
	isCatchUpPending,
	isOlderRecordingsPolicy,
	nextOlderCheckStep,
	olderMissingMessage,
	type OlderCheckStep,
} from './auto-sync-older';
import { focusMainWindow } from './main-window';
import { PLAUD_ERROR_POLICY } from './plaud-errors';
import {
	formatPlaudWebUrl,
	PLAUD_PROFILE,
	PLAUD_WEB_URL_V3,
} from './plaud-profile';
import { clearPlaudLoginSession, openPlaudLogin } from './plaud-login';
import {
	describeTokenLifetime,
	formatSessionStatus,
	readTokenLifetime,
	workspaceIdFromToken,
} from './plaud-token';
import { isLegacyPartition } from './plaud-partition';
import {
	escapeHtmlAttribute,
	parseClipboardRefreshCandidates,
	parseClipboardTokens,
	parseClipboardV4Host,
	parseRefreshCandidates,
	parseTokenCandidates,
	parseV4Host,
	buildSignInBookmarklet,
} from './token-candidates';
import {
	AttachmentImporter,
	// DEPRECATED one-time #52 migration; remove with the repair command below.
	isLocalCardImage,
	repairLegacyCardEmbeds,
} from './attachment-importer';
import { MigrationPreviewModal } from './migration-modal';
import { plaudFolderLoader } from './folder-catalog';
import type { PlaudClient, PlaudDevice } from './plaud-client';
import { recordingSourceLabel } from './plaud-client';
import {
	preferWindowForReconnect,
	ssoReconnectHint,
	type SignInMethod,
} from './reconnect-routing';
import {
	CaptureStore,
	CAPTURED_SECRET_ID,
	CAPTURED_REFRESH_SECRET_ID,
	type ReauthOutcome,
} from './capture-store';
import {
	CURRENT_SETTINGS_VERSION,
	DEFAULT_SETTINGS,
	DEFAULT_SIGN_IN_PORTAL_URL,
	migrateApiBaseUrl,
	migrateSignInPortalUrl,
	resolveRibbonIconId,
	type PlaudImporterSettings,
	type StoredDevice,
} from './settings-types';
import { PlaudImporterSettingsTab } from './settings-tab';
import { SessionRenewal, type RefreshOutcome } from './session-renewal';
import {
	BrowserSignInModal,
	ConfirmModal,
	RenameRecordingModal,
} from './modals';
import {
	isPlaudVersion,
	isPlaudVersionOverride,
	probeAcrossVersions,
	probeOrder,
	resolvePlaudVersion,
	type PlaudVersion,
	type PlaudVersionOverride,
} from './plaud-version';

// Legacy secret id for the paired refresh token (typ WRT) that pre-0.32.0
// email sign-ins stored. The refresh subsystem is gone; the secret is only
// ever blanked (sign-out, fresh captures) and read once as the migration
// signal for routing Reconnect (a stored WRT means an email-window session).
const LEGACY_REFRESH_SECRET_ID = 'plaud-importer-refresh-token';

// Plaud web app, opened in the system browser for the browser-based sign-in
// flow (where Google/Apple SSO work, unlike an embedded webview).
const PLAUD_WEB_URL = DEFAULT_SIGN_IN_PORTAL_URL;

// Vault-scoped localStorage key for plaudDeviceId. Plaud issues the device id
// per sign-in window, and each machine keeps its own tokens, so the id is
// per-device state: in data.json, a vault synced between machines carried one
// machine's id to the others and broke their session renewal.
const DEVICE_ID_STORAGE_KEY = 'plaud-importer-device-id';

// Auto-sync list paging: 50 is the 3.0 API's default page and 4.0 accepts it.
// 1,000 pages bound a full scan at 50,000 recordings per tick, far past any
// real account, so a full scan reads the whole list.
// shortcut: older recordings past 50,000 are not counted; page from an offset
// if an account ever gets near that.
const AUTO_SYNC_PAGE_SIZE = 50;
const AUTO_SYNC_MAX_PAGES = 1000;
// Gap between the ticks that import older recordings the user agreed to.
const OLDER_CATCH_UP_DELAY_MS = 60 * 1000;
// Library background import: the gap between batches, the wait when another
// import holds the lock or the notes are still loading, and the first resume
// after startup.
const LIBRARY_NEXT_BATCH_MS = 500;
const LIBRARY_RETRY_MS = 30 * 1000;
// Notes a batch just wrote are unread for a moment; check again soon.
const LIBRARY_COLD_RETRY_MS = 2 * 1000;
const LIBRARY_RESUME_DELAY_MS = 30 * 1000;
// A batch reads the list again when it is older than this, so a recording
// trashed or changed in Plaud since then is classified from fresh data.
const LIBRARY_SCAN_MAX_AGE_MS = 15 * 60 * 1000;

// Standalone HTML page opened in the system browser for one-time bookmark
// setup. It offers the sign-in bookmarklet (token-candidates.ts) as a
// draggable link so a non-technical user can drag it onto their bookmarks bar
// instead of pasting a javascript: URL into a new bookmark by hand.
//
// The href is escaped as a full HTML attribute value (escapeHtmlAttribute,
// where the ordering rule and the round-trip are pinned by tests), not just
// for `&`: the bookmarklet carries `&&`, comparison operators, and quotes, and
// escaping the quote characters is what keeps the value from being able to
// close the attribute at all.
function bookmarkSetupHtml(vaultName: string): string {
	const href = escapeHtmlAttribute(buildSignInBookmarklet(vaultName));
	return [
		'<!doctype html>',
		'<html lang="en"><head><meta charset="utf-8">',
		'<title>Plaud Importer bookmark setup</title>',
		'<style>',
		'body{font-family:system-ui,sans-serif;max-width:620px;margin:48px auto;padding:0 24px;line-height:1.55;color:#1a1a1a}',
		'h1{font-size:1.35rem}',
		'.bm{display:inline-block;padding:12px 22px;background:#5b46f2;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;font-size:1.05rem;cursor:grab}',
		'.note{color:#555;font-size:0.95rem}',
		'ol{color:#333}',
		'</style></head><body>',
		'<h1>Plaud Importer: one-time setup</h1>',
		"<p><strong>Drag this button up onto your browser's bookmarks bar:</strong></p>",
		'<p><a class="bm" href="' + href + '">Plaud → Obsidian (v2)</a></p>',
		'<p class="note">Bookmarks bar hidden? Press Ctrl+Shift+B (Cmd+Shift+B on Mac) to show it, then drag the button onto it.</p>',
		'<p class="note">Already have an older Plaud → Obsidian bookmark? Replace it with this one. The new bookmark sends the token to Obsidian for you instead of asking you to copy and paste it.</p>',
		// Names the target vault: the bookmark is built for ONE vault, and a
		// user with several open would otherwise have no way to tell which
		// bookmark belongs to which.
		'<p class="note">This bookmark delivers to your <strong>' +
			vaultName
				.replace(/&/g, '&amp;')
				.replace(/</g, '&lt;')
				.replace(/>/g, '&gt;') +
			'</strong> vault, so it works even when another vault has focus. Set it up again from a different vault to make a bookmark for that one.</p>',
		'<hr><p>After it is saved, each time you need to connect:</p>',
		'<ol>',
		'<li>Sign in to Plaud in this browser.</li>',
		'<li>Click the bookmark you just added. Obsidian opens and saves your token.</li>',
		'</ol>',
		'<p class="note">If Obsidian does not open, the bookmark falls back to showing a line of text in a box. Copy the whole line, switch to Obsidian, and click the paste button in the plugin settings.</p>',
		'</body></html>',
	].join('');
}

// Adapt Obsidian's requestUrl to the PlaudHttpFetcher shape the client
// depends on. Using requestUrl (not fetch) is required to avoid CORS and
// certificate issues on Electron. `throw: false` lets us map status codes
// in the client rather than Obsidian's implicit throw.
const obsidianFetcher: PlaudHttpFetcher = async ({
	url,
	method,
	headers,
	body,
}) => {
	const response = await requestUrl({
		url,
		method,
		headers: { ...headers },
		body,
		throw: false,
	});
	return {
		status: response.status,
		json: safeJson(response),
		text: response.text ?? '',
	};
};

// requestUrl's `json` is a getter that parses `text` lazily and throws a
// SyntaxError on invalid JSON. Catch ONLY SyntaxError and return null — the
// client will then produce a PlaudParseError with the raw body snippet.
// Any other exception type is a genuine bug (e.g. an internal Obsidian API
// change) and should propagate so it can be surfaced loudly instead of
// silently misclassified as "unexpected shape from Plaud."
function safeJson(response: { readonly json: unknown }): unknown {
	try {
		return response.json;
	} catch (err) {
		if (err instanceof SyntaxError) {
			return null;
		}
		throw err;
	}
}

// Clipboard write with a user-visible fallback Notice if the platform
// blocks the clipboard API. Kept here rather than in a shared util because
// main.ts is the only caller — import-modal.ts has its own copy for the
// error-details flow.
async function copyToClipboard(
	text: string,
	onSuccess: () => void,
): Promise<void> {
	try {
		await navigator.clipboard.writeText(text);
		onSuccess();
	} catch (err) {
		console.error('Plaud Importer: clipboard write failed', err);
		new Notice(
			'Plaud Importer: could not copy to clipboard — see the developer console (Ctrl+Shift+I) for the full error.',
		);
	}
}

export default class PlaudImporterPlugin extends Plugin {
	settings!: PlaudImporterSettings;
	private client?: PlaudClient;
	// Single logger instance shared by the client and the settings tab.
	// The `enabled` flag is toggled in place by the settings toggle so
	// changes take effect immediately without reinstantiating the client.
	debugLogger!: BufferedDebugLogger;
	// Live reference to the ribbon icon element so the settings toggle
	// can add or remove it without reloading the plugin. Null when the
	// icon is currently hidden per the user's preference.
	private ribbonIconEl: HTMLElement | null = null;
	// The Lucide icon ID currently rendered on `ribbonIconEl`. Tracked
	// separately from the setting so updateRibbonIcon() knows when a
	// pure icon swap requires detach + re-add vs. a no-op.
	private ribbonIconId: string | null = null;

	// Auto-sync timers and state. The interval id and the deferred first-run
	// timeout id are kept so an interval/toggle change can clear and re-create
	// them; onunload clears both.
	private autoSyncIntervalId: number | undefined;
	private autoSyncFirstRunTimeoutId: number | undefined;
	private autoSyncState: AutoSyncState = INITIAL_AUTO_SYNC_STATE;
	// Older-recordings check (auto-sync-older.ts). The first tick of each session
	// runs a full scan; while an approved import of older recordings runs, every
	// tick does, spaced by olderCatchUpTimeoutId instead of the interval.
	private olderCheckDue = true;
	private olderImportApproved = false;
	private olderCatchUpTimeoutId: number | undefined;
	private olderCheckGeneration = 0;
	// The last tick saw work only a full scan is sure to reach (core `rescan`).
	private rescanDue = false;
	private olderAskNotice: Notice | null = null;
	// The library view (library-view.ts) and its background import. The scan
	// lasts for the session and is never saved; the queue is in settings.
	private libraryScan: LibraryScan | null = null;
	private readonly libraryRecordings = new Map<string, Recording>();
	private libraryInitialStatus: LibraryStatus | null = null;
	private readonly libraryListeners = new Set<() => void>();
	private libraryTimeoutId: number | undefined;
	// Bumped when the user cancels, so a batch still running for the cancelled
	// queue stops and never settles into a queue started after it.
	private libraryQueueGeneration = 0;
	// Bumped when the account or portal changes, so a scan still reading the
	// old one never fills the cache.
	private libraryScanGeneration = 0;
	// Counts sign-ins and renewals, so a batch that started before one does
	// not report the old session's expiry after it.
	private librarySignIns = 0;
	// The linked secret the library list was read with.
	private librarySecretId = '';
	private libraryWaitingForSignIn = false;
	private libraryStatusEl: HTMLElement | null = null;
	// Pre-expiry session warning timer (issue #78). A real scheduled timeout,
	// deliberately NOT an auto-sync tick hook: auto-sync defaults off and its
	// cadence misses short warn windows. Armed by
	// reconcileSessionExpiryWarning(); cleared there and in onunload.
	// The pre-expiry warning and the silent session refresh, with the two
	// timers, the two notices and the in-flight/failed flags they need. All of
	// that used to sit here among the plugin's other fields, where nothing
	// stopped an unrelated method reaching into it; it is one object with one
	// teardown now. Every dependency below is read at call time, so none of
	// them has to be ready when this runs.
	private readonly sessionRenewal = new SessionRenewal({
		getSettings: () => this.settings,
		isDisposed: () => this.disposed,
		getAppId: () => this.app.appId,
		readStoredTokenValue: () => this.readStoredTokenValue(),
		readStoredRefreshTokenValue: () => this.readStoredRefreshTokenValue(),
		httpFetch: obsidianFetcher,
		saveSettings: () => this.saveSettings(),
		debugLog: (entry) => this.debugLogger.log(entry),
		showActionNotice: (message, actionLabel, run) =>
			this.showActionNotice(message, actionLabel, run),
		forgetActionNotice: (notice) => this.actionNotices.delete(notice),
		redrawSettings: () => this.settingsRefresh?.(),
		isReauthInFlight: () => this.reauthInFlight,
		reconnectPrefersWindow: () => this.reconnectPrefersWindow(),
		reconnectFromNotice: () => this.reconnectFromNotice(),
		clearLoginSession: async () => {
			await clearPlaudLoginSession(this.app);
		},
		resumeAutoSyncIfPaused: () => this.resumeAutoSyncIfPaused(),
		storeAccessToken: (
			raw,
			method,
			baseUrl,
			background,
			stillOwns,
			refreshToken,
		) =>
			this.captureStore.storeAccessToken(
				raw,
				method,
				baseUrl,
				background,
				stillOwns,
				// No v4 scope change on a background refresh (v4 has no region
				// redirect and the workspace rides in the token); pass the rotated
				// refresh token through as the last argument.
				undefined,
				refreshToken,
			),
	});
	// The auto-sync auth-pause "Reconnect" prompt, held for the same reason as
	// the two notices above (issue #88). It also has no duration, and a paused
	// session can now heal with NO user action: a background refresh finishing
	// after a tick already paused. Without a handle nothing can take the prompt
	// down, so it outlives the pause it describes and invites a reconnect the
	// plugin no longer needs. Cleared by clearAutoSyncPauseNotice().
	private autoSyncPauseNotice: Notice | null = null;
	/**
	 * True when unattended renewal has stopped for the current credential and
	 * will not resume without a reconnect. Read by the settings tab so its
	 * renewal line cannot keep promising a renewal that is no longer running.
	 */
	get sessionRenewalPaused(): boolean {
		return this.sessionRenewal.paused;
	}
	// Single-flight coordination between the manual modal and background ticks.
	// Two independent flags rather than one shared boolean, so the modal's
	// open/close never clobbers a tick's in-flight state and vice versa. An
	// auto-sync tick starts only when BOTH are clear.
	private importModalOpen = false;
	// Pending wait for the main window to take focus before the import window
	// opens; aborted on unload.
	private importFocusWait: AbortController | null = null;
	private autoSyncTickInFlight = false;
	// Set once in onunload. A tick or backfill captures `this.client` in a local
	// before its awaits, so clearing the client alone does not stop an in-flight
	// loop; the loops poll this flag and abort so a disable/re-enable cannot leave
	// the old instance writing while the new instance starts a tick.
	private disposed = false;
	// A sign-in window is open. Blocks a second concurrent sign-in from any
	// entry point (settings, the auth-pause notice, the backfill retry), so
	// stacked stale notices cannot launch clobbering capture sessions.
	private reauthInFlight = false;
	// Turns a candidate credential into a stored one, and owns the capture queue
	// that keeps concurrent captures in call order (#86). Built here rather than
	// in onload so it exists before any deep link can arrive; every dependency
	// below is read at call time, so none of them need to be ready yet.
	private readonly captureStore = new CaptureStore<PlaudImporterSettings>({
		// Re-read on every use: loadSettings REPLACES the settings object, so a
		// reference taken here would be the pre-load default forever after.
		getSettings: () => this.settings,
		setSecret: (id, secret) => this.app.secretStorage.setSecret(id, secret),
		saveData: (data) => this.persistSettings(data),
		isDisposed: () => this.disposed,
		clearStoredRefreshToken: () => this.clearStoredRefreshToken(),
		clearRefreshFailure: () => {
			this.sessionRenewal.clearFailure();
		},
		noteShortLifetimeOnCapture: (token, signInMethod) =>
			this.sessionRenewal.noteShortLifetimeOnCapture(token, signInMethod),
		// A sign-in can be to another account: check its older recordings too.
		// Only ever sets the check, so the session's first full scan is kept.
		noteUserSignIn: () => {
			// The new sign-in may be another account.
			this.resetLibraryScan();
			this.resumeLibraryAfterSignIn();
			if (this.settings.autoSyncOlderRecordings !== 'never') {
				this.olderCheckDue = true;
				// A tick already running belongs to the old sign-in: it must not
				// consume this check.
				this.olderCheckGeneration += 1;
			}
		},
		reconcileSessionExpiryWarning: () =>
			this.sessionRenewal.reconcileExpiryWarning(),
		reconcileSessionRefresh: () => this.sessionRenewal.reconcileRefresh(),
		// Read at call time, so a tab closed mid-store is simply null.
		redrawSettings: () => this.settingsRefresh?.(),
		// A THROWAWAY client per probe, built around a closure returning that one
		// candidate: the real client reads secretStorage, and nothing may be
		// written to storage before it is validated.
		probeCandidate: async (token, baseUrl, onBaseUrlChanged, v4Scope) => {
			// Probe the SAME portal the capture came from. The v4 workspace comes
			// from THIS capture's scope, or from the token's own `wid` claim (a v4
			// token embeds it), which is what lets an external-browser / paste /
			// deep-link token probe as v4 even though it did not scrape the
			// portal. Deciding from the capture and the token (not stored
			// settings) avoids a stale prior scope misrouting a fresh sign-in.
			const probeWorkspaceId =
				(v4Scope.workspaceId ?? '').trim() ||
				workspaceIdFromToken(token) ||
				'';
			// A workspace no longer proves Plaud 4.0: Plaud issues workspace
			// tokens to 3.0 accounts too (issue #143). So it only decides which
			// platform to TRY first; on auto the other one is the fallback, and
			// the one Plaud accepts is recorded with the token. A pinned
			// "Plaud version" setting probes only that platform.
			return probeAcrossVersions(
				probeOrder(
					this.settings.plaudVersionOverride,
					probeWorkspaceId.length > 0,
				),
				async (version) => {
					if (version === 'v4') {
						const probe = new PlaudV4Client(
							() => token,
							obsidianFetcher,
							{
								debugLogger: this.debugLogger,
								baseUrl,
								workspaceId: () => probeWorkspaceId,
								deviceId: () => {
									// Match commitCapturedToken's null/undefined
									// rule: undefined = "not observed" (fall back to
									// the stored id); null = "observed absent" (this
									// sign-in confirmed no device, so send none
									// rather than a stale id that could get a valid
									// token's probe rejected); a string is used.
									const d =
										v4Scope.deviceId === undefined
											? this.settings.plaudDeviceId
											: (v4Scope.deviceId ?? '');
									return d.length > 0 ? d : undefined;
								},
							},
						);
						await probe.listRecordings({ limit: 1 });
						return;
					}
					// The 3.0 client can learn a regional host via
					// onBaseUrlChanged.
					const probe = new ReverseEngineeredPlaudClient(
						() => token,
						obsidianFetcher,
						{
							debugLogger: this.debugLogger,
							baseUrl,
							onBaseUrlChanged,
						},
					);
					await probe.listRecordings({ limit: 1 });
				},
			);
		},
	});
	// Redraws the open settings tab's sign-in status and secret picker. Set by
	// the tab's display() (the pre-1.13 imperative path; 1.13+ renders
	// declaratively and re-reads on its own) and cleared by its hide(), so it
	// is null whenever no tab is mounted. Lets a credential stored from OUTSIDE
	// the tab — a bookmarklet deep link arriving while settings sits open —
	// update what the user is looking at.
	settingsRefresh: (() => void) | null = null;
	// The browser-reconnect flow currently awaiting a token, if any. A token can
	// come back through the modal's paste button OR the obsidian:// deep link;
	// deliveryInFlight serializes those channels per flow (the second one
	// no-ops instead of starting a concurrent token store), and completion is
	// keyed to this exact object so a delivery that outlives a cancelled flow
	// can never complete a newer one. Null when no browser reconnect is open;
	// cleared by the modal's onClose on every path (completion, cancel,
	// dismiss) and by onunload.
	private browserReconnect: {
		modal: Modal;
		onReconnected?: () => unknown;
		deliveryInFlight: boolean;
		// Idempotent gate release, shared with the modal's onClose. Exposed on
		// the flow so completion and onunload can restore the single-flight
		// state even when Modal.close() itself throws.
		release: () => void;
	} | null = null;
	// DEPRECATED one-time #52 repair: guards against a double-invoke running two
	// bulk vault scans at once. REMOVE with the repair command.
	private repairInFlight = false;
	// Single-flight guard for the id-migration command (bulk frontmatter writes).
	private migrateIdsInFlight = false;
	// Sticky action notices (e.g. the auth-pause "Reconnect") tracked so
	// onunload can hide any still on screen before their click handlers can run
	// plugin work after the plugin is gone.
	private readonly actionNotices = new Set<Notice>();
	// Loop guard for the rename cascade. Nonzero while WE rename a note or its
	// assets folder (auto-migration or the local rename command). Suppresses the
	// vault.on('rename') listener so our own rename is not treated as a
	// user-initiated one and cascaded a second time, and disables the rename
	// command and menu item so a user rename cannot start while our cascade is
	// running. A depth counter, not a boolean: if two self-renames overlap, the
	// guard stays set until the LAST one finishes, so an outer rename's later
	// events cannot leak when an inner rename's finally runs first.
	private selfRenameDepth = 0;

	async onload() {
		await this.loadSettings();

		this.debugLogger = new BufferedDebugLogger(this.settings.debug, {
			headerLines: [`Plugin version: ${this.manifest.version}`],
		});

		this.addSettingTab(new PlaudImporterSettingsTab(this.app, this));

		// Live Preview shows the managed-block marker comments (#59); hide them
		// there the way reading view does.
		this.registerEditorExtension(hideManagedMarkers(PLAUD_PROFILE));

		// Receive tokens handed back from the user's external browser (the
		// browser sign-in flow) via obsidian://plaud-importer-token?tokens=…
		// The handler now makes network calls to pick the working candidate, so
		// its rejection is caught here: an unhandled one would leave the user
		// with a clicked bookmark and no feedback at all.
		this.registerObsidianProtocolHandler(
			'plaud-importer-token',
			(params) => {
				void this.handleTokenDeepLink(params).catch((err: unknown) => {
					console.error(
						'Plaud importer: token deep link failed',
						err,
					);
					new Notice(
						'Plaud: could not save the token from your browser. Try again, or paste it in settings.',
					);
				});
			},
		);

		this.registerView(
			LIBRARY_VIEW_TYPE,
			(leaf) => new LibraryView(leaf, this.libraryHost()),
		);
		this.addCommand({
			id: 'open-library',
			name: 'Open library',
			callback: () => void this.openLibrary(),
		});
		this.libraryStatusEl = this.addStatusBarItem();
		this.libraryStatusEl.addClass('plaud-importer-library-status-bar');
		this.libraryStatusEl.addEventListener('click', (evt) =>
			this.showLibraryMenu(evt),
		);
		this.updateLibraryStatus();

		this.addCommand({
			id: 'import-recent',
			name: 'Import recent recordings',
			callback: () => this.launchImportModal('command'),
		});

		this.addCommand({
			id: 'backfill-version-markers',
			name: 'Backfill version markers for auto-sync',
			callback: () => {
				void this.backfillVersionMarkers();
			},
		});

		this.addCommand({
			id: 'migrate-recording-ids',
			name: 'Migrate recording ids after a portal change',
			callback: () => {
				new MigrationPreviewModal(this.app, {
					computePlan: () => this.computeMigrationPlan(),
					applyPlan: (plan) => this.applyMigrationPlan(plan),
					savePlan: (plan) => this.saveMigrationPlan(plan),
				}).open();
			},
		});

		// Render the left-rail ribbon icon only when the user has opted
		// in via settings. updateRibbonIcon() is idempotent and is also
		// called from the settings toggle so enabling/disabling takes
		// effect without reloading the plugin.
		this.updateRibbonIcon();

		this.addCommand({
			id: 'debug-copy-log',
			name: 'Debug: copy debug log to clipboard',
			callback: () => {
				const formatted = this.debugLogger.format();
				void copyToClipboard(formatted, () => {
					const count = this.debugLogger.snapshot().length;
					new Notice(
						`Plaud Importer: copied ${count} debug event${
							count === 1 ? '' : 's'
						} to clipboard.`,
					);
				});
			},
		});

		this.addCommand({
			id: 'debug-clear-log',
			name: 'Debug: clear debug log',
			callback: () => {
				const count = this.debugLogger.snapshot().length;
				this.debugLogger.clear();
				new Notice(
					`Plaud Importer: cleared ${count} debug event${
						count === 1 ? '' : 's'
					}.`,
				);
			},
		});

		this.addCommand({
			id: 'debug-copy-session-status',
			name: 'Debug: copy session status to clipboard',
			callback: () => {
				void copyToClipboard(this.formatSessionStatus(), () => {
					new Notice(
						'Session status copied. It contains no token value and is safe to paste into a public issue.',
					);
				});
			},
		});

		// Forces the silent refresh instead of waiting out the ~22 hour cadence.
		// Kept rather than removed after the release verification, because the
		// refresh is a background path whose failures are otherwise invisible:
		// this is the only way a user on a support thread can produce a debug
		// log showing what it actually did. checkCallback hides it entirely
		// unless debug logging is on AND this session is one the refresh can
		// serve (canRenewCredential), so it appears for a renewable session (an
		// email window session, or a new-portal browser session with a captured
		// refresh token) and never for one that cannot renew.
		this.addCommand({
			id: 'debug-refresh-session',
			name: 'Debug: refresh the session now',
			checkCallback: (checking) => {
				// Shown only when this session can actually be renewed in the
				// background: a v3 window session with the cookie transport, or a
				// v4 browser session with a captured refresh token. canRenewCredential
				// owns that decision, so the command never advertises a renewal an
				// SSO or bookmarklet session cannot perform.
				if (
					!this.settings.debug ||
					!this.canRenewCredential(this.readStoredTokenValue())
				) {
					return false;
				}
				if (!checking) {
					void this.sessionRenewal
						.refreshNow()
						.then((outcome) => {
							new Notice(
								outcome === 'refreshed'
									? 'Plaud session refreshed. A fresh token is stored.'
									: outcome === 'busy'
										? 'A session refresh is already running.'
										: outcome === 'superseded'
											? 'Session refresh skipped: the stored sign-in changed while it ran.'
											: outcome === 'retrying'
												? 'Could not reach Plaud. The plugin will try again in a few minutes.'
												: outcome === 'unsupported'
													? 'This session cannot be refreshed in the background. Reconnect to sign in again.'
													: 'Session refresh failed. See the debug log, then reconnect.',
							);
						})
						.catch((err: unknown) => {
							// A command the user pressed must always answer. The
							// scheduled path has its own catch; without one here a
							// rejection would be swallowed as an unhandled promise
							// and the palette entry would look like it did nothing.
							console.error(
								'Plaud importer: manual session refresh failed',
								err,
							);
							new Notice(
								'Session refresh failed. See the debug log, then reconnect.',
							);
						});
				}
				return true;
			},
		});

		// DEPRECATED ONE-TIME MIGRATION (issue #52) — REMOVE IN A FUTURE VERSION.
		// The import-time fix only repoints card embeds on (re)import; notes
		// imported before it keep the broken inline embed. This user-invoked
		// (never automatic) command repairs those existing notes in place.
		this.addCommand({
			id: 'repair-legacy-card-links',
			name: 'Repair card image links from older imports (one-time)',
			callback: () => {
				void this.repairLegacyCardLinks();
			},
		});

		// Issue B: let the user rename an imported recording from Obsidian and
		// keep its `<base>-assets` folder in sync. A palette command and a note
		// context-menu item both open the rename prompt; a vault rename listener
		// cascades a user rename (from Obsidian's own rename UI) to the assets
		// folder. All local: no write back to Plaud (that is a later feature).
		this.addCommand({
			id: 'rename-recording',
			name: 'Rename recording',
			checkCallback: (checking) => {
				// Disable while a plugin-owned rename is in flight so a user
				// rename cannot race our own cascade (the listener is already
				// suppressed the same way).
				const file = this.app.workspace.getActiveFile();
				if (this.selfRenameDepth > 0 || !this.isPlaudNote(file)) {
					return false;
				}
				if (!checking) {
					this.promptRenameRecording(file);
				}
				return true;
			},
		});

		this.registerEvent(
			this.app.workspace.on('file-menu', (menu, file) => {
				// Same suppression as the command: no user rename entry point
				// while our own rename cascade is running.
				if (this.selfRenameDepth > 0 || !this.isPlaudNote(file)) {
					return;
				}
				menu.addItem((item) =>
					item
						.setTitle('Rename imported recording')
						.setIcon('pencil')
						.onClick(() => this.promptRenameRecording(file)),
				);
			}),
		);

		// Cascade a user's rename of a Plaud note to its assets folder. Obsidian
		// has already renamed the note by the time this fires, so the note step
		// is a no-op inside renameRecordingNote and only the folder moves. The
		// self-rename guard skips our OWN renames (auto-migration and the command
		// above) so they do not double-cascade.
		this.registerEvent(
			this.app.vault.on('rename', (file, oldPath) => {
				if (this.selfRenameDepth > 0) {
					return;
				}
				if (!this.isPlaudNote(file)) {
					return;
				}
				void this.cascadeUserRename(oldPath, file.path);
			}),
		);

		this.app.workspace.onLayoutReady(() => {
			// Construct the client once. It reads the token fresh on every
			// API call via the provider, so settings changes take effect
			// immediately with no reinstantiation.
			// Construct the client for this account's portal (see buildClient).
			this.buildClient();
			// The client exists now, so a scheduled tick can run. Starts the
			// timer only when auto-sync is enabled; deferred first run is inside.
			this.reconcileAutoSync();
			// Resume a background import saved before the last restart.
			this.scheduleLibraryBatch(LIBRARY_RESUME_DELAY_MS);
			// Arm the pre-expiry session warning for the stored credential
			// (issue #78). Runs regardless of auto-sync state.
			this.sessionRenewal.reconcileExpiryWarning();
			// And the silent refresh, for window sessions that can use it.
			this.sessionRenewal.reconcileRefresh();
			// Verify the stored session is still accepted by Plaud, not just that
			// its token decodes: an SSO session revoked early otherwise looks
			// healthy until the first import fails. Fire-and-forget (one read-only
			// call); it prompts a reconnect only on a real auth rejection.
			void this.validateStoredSessionOnStartup();
			// One-time heads-up when this vault's sign-in moved partitions (#87).
			this.notePerVaultSignInChange();
			// A vault whose id the host did not supply falls back to the old
			// shared partition. Behavior is the pre-#87 one, which is survivable,
			// but it means this vault can still race another, so say so where a
			// debug log will show it rather than failing silently.
			if (isLegacyPartition(this.sessionRenewal.signInPartition())) {
				this.debugLogger.log({
					kind: 'error',
					message:
						'per-vault sign-in unavailable: no usable vault id, using the shared partition',
				});
			}
		});
	}

	/**
	 * The active v4 workspace id: the one captured at sign-in when present, else
	 * the `wid` the current v4 token carries. The v4 API scopes every call to a
	 * workspace via `x-scope-id`, and a v4 token embeds its own workspace, so the
	 * token fallback is what lets a sign-in that did NOT scrape the portal's
	 * localStorage (external browser for Google/Apple SSO, paste, deep link) run
	 * on the v4 client. Empty for a legacy user token, which has no `wid`. A
	 * `wid` does NOT mean Plaud 4.0 on its own: 3.0 accounts get workspace
	 * tokens too (issue #143), so plaudVersion() decides the platform.
	 */
	private resolvedWorkspaceId(): string {
		const token = this.app.secretStorage.getSecret(this.settings.secretId);
		if (token !== null && token.length > 0) {
			// The token is authoritative for its own session: a workspace token
			// carries its workspace (`wid`); a legacy user token has none, which
			// means no workspace even if a stale one from a prior session is still
			// stored. This is what keeps a reconnect with a legacy token from
			// routing it through the v4 client on the leftover scope.
			return workspaceIdFromToken(token) ?? '';
		}
		// No token to read (e.g. before a capture commits): fall back to the
		// stored workspace so a legacy session that stored one is still known.
		return this.settings.plaudWorkspaceId.trim();
	}

	/**
	 * The Plaud platform this vault talks to: a pinned "Plaud version" setting,
	 * else the version the last sign-in detected, else (an install that has not
	 * signed in since detection shipped) the old inference from the workspace.
	 * See plaud-version.ts for why a workspace alone no longer decides it.
	 */
	private plaudVersion(): PlaudVersion {
		return resolvePlaudVersion(
			this.settings.plaudVersionOverride,
			this.settings.plaudDetectedVersion,
			this.resolvedWorkspaceId().length > 0,
		);
	}

	/**
	 * True when this account is on the new Plaud portal (v4). Used to pick the
	 * client. Clearing sign-in clears the detected version, the workspace, and
	 * the token, so this returns false unless v4 is pinned.
	 */
	usesV4Portal(): boolean {
		return this.plaudVersion() === 'v4';
	}

	/**
	 * What the "Plaud version" settings row shows: the version Auto would use
	 * (whatever the override is), and what the last sign-in detected.
	 */
	plaudVersionStatus(): { auto: PlaudVersion; detected: PlaudVersion | '' } {
		return {
			auto: resolvePlaudVersion(
				'auto',
				this.settings.plaudDetectedVersion,
				this.resolvedWorkspaceId().length > 0,
			),
			detected: this.settings.plaudDetectedVersion,
		};
	}

	/**
	 * Sets the "Plaud version" setting and switches the client to match, so a
	 * change takes effect on the next request with no reload.
	 */
	async setPlaudVersionOverride(value: PlaudVersionOverride): Promise<void> {
		this.settings.plaudVersionOverride = value;
		await this.saveSettings();
		this.syncClientToPlaudVersion();
	}

	/**
	 * Rebuilds the client when the platform it was built for no longer matches
	 * plaudVersion(), for a change made outside a capture (the version setting,
	 * or a secret linked by hand in the token picker). The client class is
	 * fixed at construction, so without this the old one would run until a
	 * reload.
	 */
	syncClientToPlaudVersion(): void {
		// Callers reach this after an awaited save. Never build a client onto a
		// plugin that unloaded meanwhile.
		if (this.disposed) {
			return;
		}
		if (this.usesV4Portal() !== this.clientIsV4) {
			this.buildClient();
		}
	}

	/**
	 * A 3.0 endpoint answered that this account has moved to Plaud 4.0. On auto,
	 * record it and switch clients so the next request goes to the 4.0 API; a
	 * pinned version is the user's call, so it is left alone and the settings
	 * row shows the mismatch. Says so once per switch, and says to sign in again
	 * when there is no workspace for the 4.0 client to use. `token` is the
	 * bearer the request carried: a response for a credential the user has
	 * since replaced says nothing about the current account, so it is ignored.
	 */
	private handleAccountOnV4(token: string): void {
		if (this.disposed || this.settings.plaudDetectedVersion === 'v4') {
			return;
		}
		const current = this.readStoredTokenValue()
			.trim()
			.replace(/^bearer\s+/i, '');
		if (current !== token) {
			return;
		}
		this.settings.plaudDetectedVersion = 'v4';
		void this.saveSettings();
		if (this.settings.plaudVersionOverride !== 'auto') {
			this.settingsRefresh?.();
			return;
		}
		this.buildClient();
		this.settingsRefresh?.();
		new Notice(
			this.resolvedWorkspaceId().length > 0
				? 'Your Plaud account has moved to Plaud 4.0. The plugin has switched to it; run the import again.'
				: 'Your Plaud account has moved to Plaud 4.0. Sign in again in the plugin settings to keep importing.',
		);
	}

	/**
	 * Origin of the web app for this account's recording permalinks
	 * (`plaud-url`, the "Open in Plaud" link). A v3 account links to the prod
	 * portal; a v4 account links to the same web app it signs into, so the link
	 * opens the recording in the portal that actually hosts it. Falls back to the
	 * configured default portal if the stored sign-in URL is unparseable.
	 */
	private webBaseUrl(): string {
		if (!this.usesV4Portal()) {
			return PLAUD_WEB_URL_V3;
		}
		try {
			return new URL(this.settings.signInPortalUrl).origin;
		} catch {
			return PLAUD_WEB_URL;
		}
	}

	// Portal type of the currently constructed client, so buildClient can rebuild
	// only when a sign-in flips v3<->v4.
	private clientIsV4 = false;

	/**
	 * Construct this.client for the account's current portal (see usesV4Portal).
	 * Called at startup and again after a sign-in whose capture flips the portal,
	 * so a fresh install that signs in to the new portal uses the v4 client at
	 * once, with no reload. Both clients read the token, host, and scope fresh
	 * each call via providers.
	 */
	private buildClient(): void {
		// A new client may read another portal, where ids differ.
		this.resetLibraryScan();
		const tokenProvider = () =>
			this.app.secretStorage.getSecret(this.settings.secretId);
		this.clientIsV4 = this.usesV4Portal();
		if (this.clientIsV4) {
			// v4 has no region redirect, so no onBaseUrlChanged: the host comes
			// from the captured domain, read fresh each call.
			this.client = new PlaudV4Client(tokenProvider, obsidianFetcher, {
				debugLogger: this.debugLogger,
				baseUrl: () => this.settings.apiBaseUrl,
				workspaceId: () => this.resolvedWorkspaceId(),
				deviceId: () =>
					this.settings.plaudDeviceId.length > 0
						? this.settings.plaudDeviceId
						: undefined,
			});
			return;
		}
		this.client = new ReverseEngineeredPlaudClient(
			tokenProvider,
			obsidianFetcher,
			{
				debugLogger: this.debugLogger,
				baseUrl: this.settings.apiBaseUrl,
				// Persist the regional host the first time Plaud redirects us, so
				// later sessions skip the round-trip.
				onBaseUrlChanged: (url) => {
					this.settings.apiBaseUrl = url;
					void this.saveSettings();
				},
				onAccountOnV4: (token) => this.handleAccountOnV4(token),
			},
		);
	}

	/**
	 * Rebuild the client after the API region setting changes. The v4 client
	 * reads the host fresh via a provider, but the prod (v3) client snapshots it
	 * at construction, so an edited region would not take effect until a reload
	 * without this. No-op safe before the client is first built.
	 */
	rebuildClientForHostChange(): void {
		this.buildClient();
	}

	onunload() {
		// Signal any in-flight tick/backfill loop to stop between iterations. Set
		// before clearing the client so a loop that already captured the client
		// still sees the abort.
		this.disposed = true;
		this.client = undefined;
		// Settle a pending import-window focus wait so its timer and listener go.
		this.importFocusWait?.abort();
		this.importFocusWait = null;
		// Clear the auto-sync timers. Both the interval and the deferred first-run
		// timeout are ours (plain setInterval/setTimeout), so we clear both here.
		if (this.autoSyncIntervalId !== undefined) {
			window.clearInterval(this.autoSyncIntervalId);
			this.autoSyncIntervalId = undefined;
		}
		if (this.autoSyncFirstRunTimeoutId !== undefined) {
			window.clearTimeout(this.autoSyncFirstRunTimeoutId);
			this.autoSyncFirstRunTimeoutId = undefined;
		}
		if (this.olderCatchUpTimeoutId !== undefined) {
			window.clearTimeout(this.olderCatchUpTimeoutId);
			this.olderCatchUpTimeoutId = undefined;
		}
		if (this.libraryTimeoutId !== undefined) {
			window.clearTimeout(this.libraryTimeoutId);
			this.libraryTimeoutId = undefined;
		}
		// Both renewal timers and the notices they own, in one teardown.
		this.sessionRenewal.dispose();
		// Close any waiting browser-reconnect modal. Plain Modal instances are
		// not plugin-owned components, so Obsidian does not close them on
		// unload; a stale one would stay interactive and write tokens and
		// settings through this dead instance. Clear the state first so the
		// modal's onClose callback (and any in-flight delivery) sees the flow
		// as gone.
		if (this.browserReconnect !== null) {
			const staleFlow = this.browserReconnect;
			this.browserReconnect = null;
			try {
				staleFlow.modal.close();
			} catch (err) {
				console.error(
					'Plaud importer: failed to close reconnect modal',
					err,
				);
			}
			staleFlow.release();
		}
		// Hide any sticky action notice (e.g. an auth-pause "Reconnect") so its
		// click handler cannot open sign-in or save settings after unload.
		for (const notice of this.actionNotices) {
			notice.hide();
		}
		this.actionNotices.clear();
		this.autoSyncPauseNotice = null;
		// Obsidian auto-detaches ribbon icons on unload; clear our
		// state so a subsequent onload starts from a known baseline.
		this.ribbonIconEl = null;
		this.ribbonIconId = null;
	}

	// Reads the linked secret's raw stored value, or "" when none is linked.
	// Shared by the settings status line, Test connection, and the
	// session-status command, so they always describe the same credential.
	readStoredTokenValue(): string {
		const id = this.settings.secretId;
		return id.length > 0
			? (this.app.secretStorage.getSecret(id) ?? '')
			: '';
	}

	// Reads the stored v4 workspace refresh token (the bearer the cookieless v4
	// renewal uses), or '' when none is stored. Its own fixed secret id, unlike
	// the WT which is addressed through the user-selectable secretId picker: the
	// refresh token is never something the user links by hand.
	readStoredRefreshTokenValue(): string {
		return (
			this.app.secretStorage.getSecret(CAPTURED_REFRESH_SECRET_ID) ?? ''
		);
	}

	// Thin wrapper over the pure formatSessionStatus in plaud-token.ts (where
	// its never-leak contract is pinned by tests): supplies the live plugin
	// version, settings, and stored secret value.
	private formatSessionStatus(): string {
		return formatSessionStatus({
			pluginVersion: this.manifest.version,
			apiBaseUrl: this.settings.apiBaseUrl,
			signInMethod: this.settings.signInMethod,
			tokenValue: this.readStoredTokenValue(),
		});
	}

	// ---- Session renewal, delegated ---------------------------------------
	//
	// The subsystem lives in session-renewal.ts. These three stay on the plugin
	// because they are its published surface: the settings tab reaches them
	// through SettingsTabHost, and the capture store reconciles both timers
	// after every credential write. Forwarding here rather than handing either
	// caller the renewal object keeps that object's state private to it.

	reconcileSessionExpiryWarning(): void {
		this.sessionRenewal.reconcileExpiryWarning();
	}

	reconcileSessionRefresh(): void {
		this.sessionRenewal.reconcileRefresh();
	}

	/** True when reconcileSessionRefresh would arm renewal for this credential. */
	canRenewCredential(
		token: string,
		signInMethod: SignInMethod = this.settings.signInMethod,
	): boolean {
		return this.sessionRenewal.canRenewCredential(token, signInMethod);
	}

	/** One renewal attempt. Reached only from the debug command. */
	async refreshSessionNow(): Promise<RefreshOutcome> {
		return this.sessionRenewal.refreshNow();
	}

	/**
	 * Make one lightweight authenticated call so the user can confirm their
	 * stored token actually reaches Plaud, without running a full import. Maps
	 * any failure through the same classifier the import modal uses, so an
	 * expired or wrong-type token reports the exact remediation (e.g. sign in
	 * again) instead of a generic failure.
	 */
	async testPlaudConnection(): Promise<{ ok: boolean; message: string }> {
		const client = this.client;
		if (client === undefined) {
			return {
				ok: false,
				message:
					'Plaud Importer is still starting up. Wait a moment and try again.',
			};
		}
		try {
			const recordings = await client.listRecordings({ limit: 1 });
			// A working token is a valid resume trigger for a paused auto-sync.
			this.resumeAutoSyncIfPaused();
			// Append the measured session status (issue #78): this button is
			// what users press when imports start failing, so it should say
			// how long the session was issued for and when it runs out.
			const value = this.readStoredTokenValue();
			const lifeSentence =
				value.length > 0
					? ` ${describeTokenLifetime(readTokenLifetime(value))}.`
					: '';
			return {
				ok: true,
				message:
					(recordings.length > 0
						? 'Connected to Plaud. Your token works and recordings are reachable.'
						: 'Connected to Plaud. Your token works (no recordings found yet).') +
					lifeSentence,
			};
		} catch (err) {
			return { ok: false, message: classifyError(err).message };
		}
	}

	/**
	 * Fetch the account's paired devices and remember them for the recording-
	 * source filter UI (issue #110). Persists the list to `knownDevices` so the
	 * settings checkboxes can label each device by name. Throws a user-facing
	 * Error when no client is ready or the fetch fails; the settings control
	 * catches it and shows the message.
	 */
	async loadPlaudDevices(): Promise<readonly StoredDevice[]> {
		const client = this.client;
		if (client === undefined) {
			throw new Error('Sign in to Plaud first, then load your devices.');
		}
		let devices: readonly PlaudDevice[];
		try {
			devices = await client.getDeviceCatalog();
		} catch (err) {
			throw new Error(classifyError(err).message);
		}
		const stored: StoredDevice[] = devices.map((d) => ({
			sn: d.sn,
			name: d.name,
			model: d.model,
		}));
		// Persist only when the list actually changed: the import modal calls this
		// on every open to freshen source labels, and an unconditional save would
		// rewrite data.json each time for no change.
		const unchanged =
			stored.length === this.settings.knownDevices.length &&
			stored.every((d, i) => {
				const prev = this.settings.knownDevices[i];
				return (
					prev !== undefined &&
					prev.sn === d.sn &&
					prev.name === d.name &&
					prev.model === d.model
				);
			});
		this.settings.knownDevices = stored;
		if (!unchanged) {
			await this.saveSettings();
		}
		return stored;
	}

	/** Serial -> device name map from the remembered device list (issue #110). */
	private deviceNameMap(): ReadonlyMap<string, string> {
		return new Map(this.settings.knownDevices.map((d) => [d.sn, d.name]));
	}

	// ---- Auto-sync (issue #5) -------------------------------------------

	private logAutoSync(message: string, payload?: unknown): void {
		if (!this.debugLogger.enabled) return;
		this.debugLogger.log({
			kind: 'note',
			endpoint: '/auto-sync',
			message,
			payload,
		});
	}

	/**
	 * Runtime import options shared by the manual modal and the headless
	 * auto-sync path, built from the current settings. Single-sourced so the two
	 * import paths never drift as settings are added.
	 */
	private buildImportRuntimeOptions(): ImportModalOptions {
		return {
			errorPolicy: PLAUD_ERROR_POLICY,
			profile: PLAUD_PROFILE,
			outputFolder: this.settings.outputFolder,
			subfolderTemplate: this.settings.subfolderTemplate,
			noteNameTemplate: this.settings.noteNameTemplate,
			datetimeTemplate: this.settings.datetimeTemplate,
			fallbackTimezone: this.settings.fallbackTimezone,
			customFrontmatter: this.settings.customFrontmatter,
			preserveUnknownFrontmatter:
				this.settings.preserveUnknownFrontmatter,
			forbiddenCharReplacement: this.settings.forbiddenCharReplacement,
			onDuplicate: this.settings.onDuplicate,
			includeTranscript: this.settings.includeTranscript,
			includeSummary: this.settings.defaultIncludeSummary,
			foldTranscript: this.settings.foldTranscript,
			transcriptHeaderLevel: this.settings.transcriptHeaderLevel,
			transcriptPlacement: this.settings.transcriptPlacement,
			defaultIncludeSummary: this.settings.defaultIncludeSummary,
			defaultIncludeAttachments: this.settings.defaultIncludeAttachments,
			defaultIncludeMindmap: this.settings.defaultIncludeMindmap,
			defaultIncludeCard: this.settings.defaultIncludeCard,
			defaultIncludeScreenshots: this.settings.defaultIncludeScreenshots,
			defaultIncludeAudio: this.settings.defaultIncludeAudio,
			tagMode: this.settings.tagMode,
			customTags: this.settings.customTags,
			aiKeywordsAsProperty: this.settings.aiKeywordsAsProperty,
			autoCloseSummary: this.settings.autoCloseSummary,
			autoCloseSummarySeconds: this.settings.autoCloseSummarySeconds,
			writePlaceholderForUnprocessed:
				this.settings.writePlaceholderForUnprocessed,
			showTrashedRecordings: this.settings.showTrashedRecordings,
			hideProcessedRecordings: this.settings.hideProcessedRecordings,
			hideUpdatesRecordings: this.settings.hideUpdatesRecordings,
			hideIgnoredRecordings: this.settings.hideIgnoredRecordings,
			// data.json stores plain strings; RecordingId is a compile-time
			// brand over string. Re-tag each id at this boundary (a per-element
			// cast is legal where an array cast is not).
			ignoredRecordingIds: this.settings.ignoredRecordingIds.map(
				(id) => id as RecordingId,
			),
			// Recording-source filter (issue #110): the same filter auto-sync
			// applies, so a blocked source is hidden from the manual import list
			// too. Built here so the modal needs no settings access of its own.
			sourceFilter: buildSourceFilter(this.settings),
			// Device-name resolution for the {{device}} token and the import list
			// badge (issue #110 follow-up). A live getter so it reflects the latest
			// remembered device list; the refresh is best-effort and only persists
			// when the list changed.
			getDeviceNames: () => this.deviceNameMap(),
			refreshDeviceNames: async () => {
				await this.loadPlaudDevices();
			},
			debugLogger: this.debugLogger,
			getAuthToken: () =>
				this.settings.secretId.length > 0
					? this.app.secretStorage.getSecret(this.settings.secretId)
					: null,
			getApiBaseUrl: () => this.settings.apiBaseUrl,
			// Issue A: when a re-import lands a recording whose target name/path
			// differs from its existing note (a title or subfolder change), move
			// the note + its assets folder instead of overwriting stale-named
			// content in place. Wrapped with the self-rename loop guard so the
			// cascade does not re-fire the vault rename listener.
			migrateExistingNote: (oldPath, newPath) =>
				this.migrateRecordingNote(oldPath, newPath),
			// Lets the writer drop a stale separate-file transcript once the note
			// no longer references it. Obsidian's trash, so it is recoverable.
			trashFile: async (path) => {
				const file = this.app.vault.getFileByPath(path);
				if (file !== null) {
					await this.app.fileManager.trashFile(file);
				}
			},
		};
	}

	/**
	 * Rename an existing note and its `<base>-assets` folder to `newNotePath` as
	 * a unit, guarding the whole cascade with the self-rename flag so our own
	 * rename does not trigger the vault rename listener. Backs both the
	 * auto-migration (Issue A) and the local rename command (Issue B).
	 */
	private async migrateRecordingNote(
		oldNotePath: string,
		newNotePath: string,
	): Promise<void> {
		const renameFile: RenameFileFn = async (from, to) => {
			const item = this.app.vault.getAbstractFileByPath(from);
			if (item === null) {
				throw new Error(`Nothing to rename at ${from}`);
			}
			await this.app.fileManager.renameFile(item, to);
		};
		this.selfRenameDepth += 1;
		try {
			await renameRecordingNote(
				PLAUD_PROFILE,
				this.app.vault,
				renameFile,
				oldNotePath,
				newNotePath,
			);
		} finally {
			this.selfRenameDepth -= 1;
		}
	}

	/**
	 * True when `file` is a markdown note this plugin imported, identified by a
	 * non-empty `plaud-id` in its frontmatter (read from the metadata cache).
	 * The rename command, context-menu item, and rename listener all gate on
	 * this so they never act on an unrelated note.
	 */
	private isPlaudNote(file: unknown): file is TFile {
		return (
			file instanceof TFile &&
			file.extension === 'md' &&
			this.plaudIdOf(file) !== null
		);
	}

	// DEPRECATED ONE-TIME MIGRATION (issue #52) — REMOVE IN A FUTURE VERSION.
	// Scans this plugin's imported notes for Plaud's broken inline card-poster
	// embed and repoints each at the card image already in the note's `-assets`
	// folder. User-invoked only, idempotent (a repointed wikilink is not matched
	// again), and never touches non-Plaud notes. Notes whose card was never
	// downloaded are left for a re-import and counted in the report.
	private async repairLegacyCardLinks(): Promise<void> {
		if (this.disposed) {
			return;
		}
		if (this.repairInFlight) {
			new Notice('Plaud importer: card link repair is already running.');
			return;
		}
		this.repairInFlight = true;
		let notesRepaired = 0;
		let linksRepointed = 0;
		let notesNeedingReimport = 0;
		try {
			for (const file of this.app.vault.getMarkdownFiles()) {
				// Stop cleanly if the plugin unloads mid-scan.
				if (this.disposed) {
					return;
				}
				if (!this.isPlaudNote(file)) {
					continue;
				}
				let content: string;
				try {
					content = await this.app.vault.read(file);
				} catch {
					continue;
				}
				if (this.disposed) {
					return;
				}
				// Cheap prefilter: Plaud's card poster path always carries this marker.
				if (!content.includes('summary_poster')) {
					continue;
				}
				const assetsPath = file.path.replace(/\.md$/i, '-assets');
				const folder = this.app.vault.getFolderByPath(assetsPath);
				const cardPaths: string[] = [];
				if (folder !== null) {
					for (const child of folder.children) {
						if (
							child instanceof TFile &&
							isLocalCardImage(child.name)
						) {
							cardPaths.push(child.path);
						}
					}
				}
				// Gate the write on the read content, but recompute inside process on
				// the FRESH content so a concurrent edit is never clobbered.
				const preview = repairLegacyCardEmbeds(content, cardPaths);
				if (preview.repointed === 0) {
					if (preview.unrepairable > 0) {
						notesNeedingReimport += 1;
					}
					continue;
				}
				let written = { repointed: 0, unrepairable: 0 };
				try {
					await this.app.vault.process(file, (fresh) => {
						const r = repairLegacyCardEmbeds(fresh, cardPaths);
						written = {
							repointed: r.repointed,
							unrepairable: r.unrepairable,
						};
						return r.content;
					});
				} catch {
					// A single-note write failure must not abort the whole batch.
					continue;
				}
				if (written.repointed > 0) {
					notesRepaired += 1;
					linksRepointed += written.repointed;
				}
				if (written.unrepairable > 0) {
					notesNeedingReimport += 1;
				}
			}
		} finally {
			this.repairInFlight = false;
		}
		const tail =
			notesNeedingReimport > 0
				? ` ${notesNeedingReimport} note${notesNeedingReimport === 1 ? '' : 's'} had a broken card with no local copy; re-import those.`
				: '';
		new Notice(
			`Plaud Importer: repaired ${linksRepointed} card link${linksRepointed === 1 ? '' : 's'} in ${notesRepaired} note${notesRepaired === 1 ? '' : 's'}.${tail}`,
		);
	}

	/**
	 * Ask for a new name for `file`, then rename the note and its assets folder
	 * together (same folder, new base name). Local only; no write back to Plaud.
	 */
	private promptRenameRecording(file: TFile): void {
		new RenameRecordingModal(this.app, file.basename, (rawName) => {
			// sanitizeFilename never returns empty (it falls back to "Untitled"),
			// and the modal already rejects an empty entry, so there is no
			// unusable-name case to handle here. Uses the configured replacement
			// character so a manual rename matches how imports sanitize names.
			const sanitized = sanitizeFilename(
				rawName,
				this.settings.forbiddenCharReplacement,
			);
			// Obsidian represents the vault root as either "" or "/" depending on
			// the call site; treat both as no-dir so a root note does not produce
			// a leading-slash path like "/New name.md".
			const parentPath = file.parent?.path ?? '';
			const dir =
				parentPath === '' || parentPath === '/' ? '' : `${parentPath}/`;
			const newPath = `${dir}${sanitized}.md`;
			if (newPath === file.path) {
				return;
			}
			void this.runLocalRename(file.path, newPath, sanitized);
		}).open();
	}

	/** Perform the command-driven rename and report success/failure to the user. */
	private async runLocalRename(
		oldPath: string,
		newPath: string,
		displayName: string,
	): Promise<void> {
		try {
			await this.migrateRecordingNote(oldPath, newPath);
			new Notice(`Plaud importer: renamed to "${displayName}".`);
		} catch (err) {
			console.error('Plaud importer: rename failed', err);
			new Notice(
				`Plaud importer: rename failed. ${
					err instanceof Error ? err.message : String(err)
				}`,
			);
			return;
		}
		// Offer/do the Plaud title write-back only after a successful local rename.
		await this.maybeUpdatePlaudTitle(newPath, true);
	}

	/**
	 * Cascade a user's note rename (from Obsidian's own UI) to the note's assets
	 * folder. The note is already at `newPath`; renameRecordingNote moves only
	 * the folder. Silent when there is no assets folder; surfaces a Notice only
	 * when the folder move fails (which would otherwise leave embeds broken).
	 */
	private async cascadeUserRename(
		oldPath: string,
		newPath: string,
	): Promise<void> {
		try {
			await this.migrateRecordingNote(oldPath, newPath);
		} catch (err) {
			console.error(
				'Plaud importer: attachments-folder rename cascade failed',
				err,
			);
			new Notice(
				`Plaud importer: could not rename the attachments folder. ${
					err instanceof Error ? err.message : String(err)
				}`,
			);
			return;
		}
		// A file-explorer rename pushes to Plaud only when auto-update is on
		// (fromCommand = false means no prompt; the setting is the sole gate).
		await this.maybeUpdatePlaudTitle(newPath, false);
	}

	/**
	 * Read a note's `plaud-id` from the metadata cache, or null when the note is
	 * not a Plaud import. Widened through unknown to avoid an unsafe any.
	 */
	private plaudIdOf(file: TFile): string | null {
		const fm: unknown =
			this.app.metadataCache.getFileCache(file)?.frontmatter;
		if (fm === null || typeof fm !== 'object') {
			return null;
		}
		const id = (fm as Record<string, unknown>)['plaud-id'];
		return typeof id === 'string' && id.trim().length > 0
			? id.trim()
			: null;
	}

	/**
	 * After a local rename, optionally update the recording's title in Plaud.
	 * With autoUpdatePlaudTitle ON, pushes automatically. With it OFF, asks first,
	 * but only for a rename started from the plugin command (`fromCommand`); a
	 * file-explorer rename with the setting OFF stays local. No-op for a note
	 * without a plaud-id or when the client is not ready. The pushed title is the
	 * new note base name exactly (including any date prefix), so Plaud matches
	 * what the user set in Obsidian.
	 */
	private async maybeUpdatePlaudTitle(
		newNotePath: string,
		fromCommand: boolean,
	): Promise<void> {
		const file = this.app.vault.getFileByPath(newNotePath);
		if (!(file instanceof TFile)) {
			return;
		}
		const plaudId = this.plaudIdOf(file);
		if (plaudId === null) {
			return;
		}
		const title = file.basename;
		if (title.length === 0) {
			return;
		}
		const client = this.client;
		if (client === undefined) {
			if (fromCommand && this.settings.autoUpdatePlaudTitle) {
				new Notice(
					'Plaud importer: not connected, so the recording title was not updated.',
				);
			}
			return;
		}

		if (this.settings.autoUpdatePlaudTitle) {
			await this.pushPlaudTitle(client, file, plaudId, title);
			return;
		}
		if (!fromCommand) {
			return;
		}
		// Setting off and the user renamed via the command: confirm before any
		// cloud write.
		new ConfirmModal(this.app, {
			title: 'Update the recording title?',
			body: `Also update this recording's title in Plaud to "${title}"? This changes your Plaud account.`,
			confirmText: 'Update',
			cancelText: 'Keep local',
			onConfirm: () => {
				// Re-read at confirm time: the note may have been renamed again, or
				// removed, while the prompt was open. Push the note's current name,
				// and skip entirely if it is gone.
				const current = this.app.vault.getFileByPath(file.path);
				if (current instanceof TFile) {
					void this.pushPlaudTitle(
						client,
						current,
						plaudId,
						current.basename,
					);
				}
			},
		}).open();
	}

	/**
	 * Push the title to Plaud and, on success, refresh the note's stored version
	 * marker so auto-sync does not treat our own write as a changed recording.
	 * A failure surfaces a Notice but never throws to the caller.
	 */
	private async pushPlaudTitle(
		client: PlaudClient,
		file: TFile,
		plaudId: string,
		title: string,
		alreadyReauthed = false,
	): Promise<void> {
		// The confirm-modal path defers this call, so the plugin may have unloaded
		// between the prompt and the click; do not start a cloud write if so.
		if (this.disposed) {
			return;
		}
		try {
			await client.updateTitle(plaudId as RecordingId, title);
			// The plugin can unload during the network await; do not run the
			// follow-up re-list and frontmatter write against a torn-down state.
			// The title was already updated in Plaud, so skipping the marker
			// refresh only risks one benign re-import on the next sync.
			if (this.disposed) {
				return;
			}
			new Notice(
				`Plaud importer: recording title updated to "${title}".`,
			);
			await this.refreshPlaudVersionMarker(client, file, plaudId);
		} catch (err) {
			// An expired or rejected session must not silently drop the write-back.
			// The local rename already succeeded; offer to sign in and retry the
			// push once (not a loop) so the title update is not lost. Guard on
			// alreadyReauthed so a still-failing token after sign-in falls through
			// to the plain error rather than re-prompting forever.
			if (err instanceof PlaudAuthError && !alreadyReauthed) {
				this.promptReauthAndRetryTitle(file, plaudId, title);
				return;
			}
			console.error('Plaud importer: Plaud title update failed', err);
			new Notice(
				`Plaud importer: could not update the recording title. ${
					err instanceof Error ? err.message : String(err)
				}`,
			);
		}
	}

	/**
	 * After an expired-session failure on the title push, ask the user to sign in
	 * and, on success, retry the push once with the note's current name. Keeps
	 * the rename's Plaud sync from being lost to a stale token.
	 */
	private promptReauthAndRetryTitle(
		file: TFile,
		plaudId: string,
		title: string,
	): void {
		new ConfirmModal(this.app, {
			title: 'Sign in to update the title?',
			body: `Your Plaud session expired, so the title was not updated to "${title}". Your note is already renamed. Sign in to Plaud and finish updating the title there?`,
			confirmText: 'Sign in',
			cancelText: 'Not now',
			onConfirm: () => {
				void this.reauthAndRetryTitle(file, plaudId);
			},
		}).open();
	}

	private async reauthAndRetryTitle(
		file: TFile,
		plaudId: string,
	): Promise<void> {
		try {
			const outcome = await this.reauthenticate();
			if (outcome !== 'captured') {
				// Shown for "reported" too: it adds the consequence rather than
				// restating the cause, so it reads as a follow-on, not a contradiction.
				new Notice(
					'Plaud importer: sign-in was not completed, so the recording title was not updated.',
				);
				return;
			}
			// The browser sign-in can take a while; re-validate everything after it.
			if (this.disposed) {
				return;
			}
			const client = this.client;
			if (client === undefined) {
				return;
			}
			// Re-read the note at its path and confirm it is STILL the same
			// recording (same plaud-id). During sign-in the file could have been
			// moved, deleted, or replaced, and we must not push an unrelated file's
			// name to this recording. alreadyReauthed = true so a second auth
			// failure does not loop back into another sign-in prompt.
			const current = this.app.vault.getFileByPath(file.path);
			if (
				!(current instanceof TFile) ||
				this.plaudIdOf(current) !== plaudId
			) {
				return;
			}
			await this.pushPlaudTitle(
				client,
				current,
				plaudId,
				current.basename,
				true,
			);
		} catch (err) {
			// reauthenticate() and its token persistence can throw; keep this
			// fire-and-forget path from becoming an unhandled rejection.
			console.error(
				'Plaud importer: sign-in retry for the title update failed',
				err,
			);
			new Notice(
				'Plaud importer: sign-in failed, so the recording title was not updated.',
			);
		}
	}

	/**
	 * Best-effort: after a title push, re-read the recording's new version_ms
	 * (the title edit bumps its edit_time, so it sorts to the top of an
	 * edit-time list) and store it in the note's `plaud-version-ms` frontmatter.
	 * Without this, the next auto-sync would see our own write as a changed
	 * recording and re-import it. A failure here is benign (one redundant
	 * re-import at worst, with the title already matching so no rename), so it is
	 * logged and swallowed.
	 */
	private async refreshPlaudVersionMarker(
		client: PlaudClient,
		file: TFile,
		plaudId: string,
	): Promise<void> {
		try {
			const recent = await client.listRecordings({
				sortBy: 'edit_time',
				limit: 10,
			});
			const updated = recent.find((r) => r.id === plaudId);
			if (updated?.versionMs === undefined) {
				return;
			}
			const versionMs = updated.versionMs;
			await this.app.fileManager.processFrontMatter(
				file,
				(fm: Record<string, unknown>) => {
					fm['plaud-version-ms'] = versionMs;
				},
			);
		} catch (err) {
			console.error(
				'Plaud importer: version marker refresh after title update failed',
				err,
			);
		}
	}

	/** Artifact selection for a headless auto-sync import, from settings. */
	private autoSyncSelection(): ArtifactSelection {
		return {
			includeSummary: this.settings.defaultIncludeSummary !== false,
			includeTranscript: this.settings.includeTranscript !== false,
			includeAttachments:
				this.settings.defaultIncludeAttachments !== false,
			includeMindmap: this.settings.defaultIncludeMindmap !== false,
			includeCard: this.settings.defaultIncludeCard !== false,
			includeScreenshots:
				this.settings.defaultIncludeScreenshots !== false,
			includeAudio: this.settings.defaultIncludeAudio === true,
		};
	}

	/**
	 * Headless import of a tick's candidates. New recordings are created
	 * (skip-for-new); changed recordings overwrite the matched note
	 * (overwrite-for-changed). Never a blanket-overwrite writer. Throws a
	 * PlaudAuthError when a batch stops on a mid-run auth failure so the tick's
	 * state machine pauses; other per-recording failures stay non-fatal.
	 */
	private async importAutoSyncCandidates(
		newRecs: readonly Recording[],
		changedRecs: readonly Recording[],
		index: ImportedIndex,
		// True once the older-recordings choice this tick started with is
		// replaced: stop, and let the follow-up tick import under the new one.
		superseded: () => boolean = () => false,
	): Promise<{ imported: number; updated: number }> {
		if (superseded()) return { imported: 0, updated: 0 };
		const client = this.client;
		if (client === undefined) return { imported: 0, updated: 0 };
		const options = this.buildImportRuntimeOptions();
		const selection = this.autoSyncSelection();
		// Reuse the tick's index (passed in) rather than rebuilding: one snapshot
		// backs both classification and the writer's cross-folder dedup, and a
		// cold/partial metadataCache cannot diverge between the two.
		const attachments = new AttachmentImporter({
			app: this.app,
			profile: options.profile,
			getAuthToken: options.getAuthToken,
			getApiBaseUrl: options.getApiBaseUrl,
			debugLogger: this.debugLogger,
		});
		const fetchArtifacts = (id: RecordingId) =>
			client.getTranscriptAndSummary(id);
		const fetchAudioUrl = selection.includeAudio
			? (id: RecordingId) => client.getAudioTempUrl(id)
			: undefined;
		// policy is constrained to skip | overwrite (never 'prompt'): a background
		// tick has no dialog, so 'Ask each time' would have nothing to answer it.
		// options.onDuplicate (which may be 'prompt' from settings) is spread in but
		// overridden here, so the user's manual-import setting can never reach the
		// headless writer. This is the #43 safe fallback; keep the override even
		// when refactoring, or a background run could stall. NoteWriter's
		// constructor also throws on 'prompt' without a callback, so a regression
		// fails loud rather than hanging (see __tests__/note-writer.test.ts).
		const makeWriter = (policy: 'skip' | 'overwrite'): NoteWriter =>
			new NoteWriter(this.app.vault, {
				...options,
				onDuplicate: policy,
				webBaseUrl: this.webBaseUrl(),
				// Canonicalize the lookup: byId is keyed by canonical id (of_
				// stripped), so a v4 `of_<id>` recording matches its v3-imported
				// note. Matches findImportedNote and the byId keying.
				existingPathForRecordingId: (id) =>
					index.byId.get(index.canonicalId(id) as RecordingId)
						?.path ?? null,
			});
		const runBatch = async (
			recordings: readonly Recording[],
			policy: 'skip' | 'overwrite',
		): Promise<number> => {
			if (recordings.length === 0) return 0;
			const outcome = await runImport({
				recordings,
				selection,
				writer: makeWriter(policy),
				attachments,
				options,
				fetchArtifacts,
				fetchAudioUrl,
				loadFolders: plaudFolderLoader(() => client.getFolderCatalog()),
				// Stop between recordings if the plugin unloads mid-tick, so a
				// disable/re-enable cannot leave this loop writing while a fresh
				// instance starts its own tick.
				observer: { shouldAbort: () => this.disposed || superseded() },
			});
			if (outcome.stop === 'auth-failed') {
				// token_rejected (not not_configured) is correct here: this batch
				// only runs after listPage already fetched a page with the stored
				// token, so a mid-import auth failure is a rejected/expired token,
				// not a missing one. Either way the state machine maps it to a
				// pause via categoryAllowsReauth; the reason only sharpens the log.
				throw new PlaudAuthError(
					'token_rejected',
					'Plaud session expired during auto-sync',
					'/auto-sync',
				);
			}
			// Count only real writes. A 'written' result whose writeOutcome is
			// 'skipped' is a duplicate-policy skip (a note already existed), not a
			// created/overwritten note, and must not inflate the notice counts.
			// A 'placeholder-written' result is a real stub write too, so it must
			// count; but its 'kept-existing' status means a real note already
			// existed and nothing was written, so it is excluded on the same
			// principle as a 'skipped' write.
			return outcome.results.filter(
				(r) =>
					(r.kind === 'written' &&
						r.writeOutcome.status !== 'skipped') ||
					(r.kind === 'placeholder-written' &&
						r.outcome.status !== 'kept-existing'),
			).length;
		};
		const imported = await runBatch(newRecs, 'skip');
		const updated = await runBatch(changedRecs, 'overwrite');
		return { imported, updated };
	}

	/**
	 * One auto-sync tick, wrapped so it never throws into the timer. Skips when
	 * disabled, paused for re-auth, or an import is already in flight. Maps a
	 * failure through the state machine (auth pauses; transient retries).
	 */
	private async runAutoSyncTickSafe(): Promise<void> {
		if (!this.settings.autoSyncEnabled) return;
		if (this.autoSyncState.paused) {
			this.logAutoSync('tick skipped: paused for re-auth');
			return;
		}
		if (this.importModalOpen || this.autoSyncTickInFlight) {
			this.logAutoSync('tick skipped: an import is already running');
			return;
		}
		const client = this.client;
		if (client === undefined) return;

		// Claim the single-flight gate BEFORE the (potentially expensive) index
		// scan below. The scan can take a while on a large vault, and a manual
		// import modal opened mid-scan checks this same flag; setting it only
		// after the scan would let that modal slip past the gate and overlap this
		// tick. Every early return from here runs through the finally that clears
		// the flag.
		this.autoSyncTickInFlight = true;
		// A setting change or an Import click during this tick bumps the
		// generation: this tick then leaves the older check to a fresh tick.
		const olderGeneration = this.olderCheckGeneration;
		try {
			// One pass: cold-cache guard and index build fused (see
			// buildImportedIndexWithColdCheck). A cold cache would make the index
			// incomplete and every existing note look new, so skip; a later tick
			// with a warm cache proceeds.
			const indexState = buildImportedIndexWithColdCheck(
				PLAUD_PROFILE,
				this.app,
				this.settings.outputFolder,
			);
			if (indexState.isCold) {
				this.logAutoSync(
					'tick skipped: output-folder metadata cache is cold',
				);
				return;
			}
			const index = indexState.index;

			const policy = this.settings.autoSyncOlderRecordings;
			// The session's first tick always reads the whole list: it also
			// repairs changed notes an earlier tick passed by.
			const olderCheck = this.olderCheckDue;
			const fullScan = olderCheck || this.rescanDue;
			const importOlder =
				olderCheck && (policy === 'always' || this.olderImportApproved);
			const result = await runAutoSyncTick({
				pageSize: AUTO_SYNC_PAGE_SIZE,
				maxImportsPerTick: 25,
				maxPagesPerTick: AUTO_SYNC_MAX_PAGES,
				watermarkMs: this.settings.autoSyncWatermarkMs,
				fullScan,
				importOlder,
				// Honor the ignore set: an ignored recording is never pulled in the
				// background. Rebuilt each tick so an ignore/unignore mid-session
				// takes effect on the next run. Per-element re-tag (branded id).
				ignoredIds: new Set(
					this.settings.ignoredRecordingIds.map(
						(id) => id as RecordingId,
					),
				),
				// Honor the recording-source filter in the background. Rebuilt each
				// tick from settings so a device blocked/unblocked mid-session takes
				// effect on the next run, matching the ignore set above.
				sourceFilter: buildSourceFilter(this.settings),
				// Feature-detects the client: cursor paging on v4, offset on prod.
				listPage: createSequentialPageFetcher(client, 'edit_time'),
				buildIndex: () => index,
				// Reuse the index this tick already built (and cold-cache-guarded)
				// so classification and the writer's dedup share one snapshot.
				importCandidates: (n, c) =>
					this.importAutoSyncCandidates(
						n,
						c,
						index,
						() => olderGeneration !== this.olderCheckGeneration,
					),
				log: (m, p) => this.logAutoSync(m, p),
			});
			// Unloaded mid-tick: saving now could overwrite a newer instance's data.
			if (this.disposed) return;
			this.rescanDue = result.rescan;
			this.autoSyncState = nextAutoSyncState(this.autoSyncState, 'ok');
			if (
				result.watermarkMs !== undefined &&
				result.watermarkMs !== this.settings.autoSyncWatermarkMs
			) {
				// A sign-in being saved applies its fields after its own write;
				// wait, so this write does not carry the old ones over it.
				await this.captureStore.whenIdle();
				if (this.disposed) return;
				const saved = this.settings.autoSyncWatermarkMs;
				this.settings.autoSyncWatermarkMs = result.watermarkMs;
				try {
					await this.saveSettings();
				} catch (err) {
					// Keep the saved value in memory so the next tick saves again.
					this.settings.autoSyncWatermarkMs = saved;
					throw err;
				}
			}
			if (result.imported + result.updated > 0) {
				new Notice(
					`Plaud auto-sync: imported ${result.imported} new, updated ${result.updated}.`,
				);
			}
			this.logAutoSync('tick complete', result);
			if (olderCheck && olderGeneration === this.olderCheckGeneration) {
				this.applyOlderCheckStep(
					policy === 'never'
						? { kind: 'done' }
						: nextOlderCheckStep({
								importing: importOlder,
								olderMissing: result.olderMissing,
								written: result.imported + result.updated,
							}),
				);
			}
		} catch (err) {
			const classification = classifyError(err);
			const outcome = tickOutcomeForCategory(classification.category);
			this.autoSyncState = nextAutoSyncState(this.autoSyncState, outcome);
			if (outcome === 'auth') {
				// The auth outcome covers both a rejected/expired token and a
				// missing one; word the pause Notice for the actual category so a
				// user who never configured a token is not told it "expired". A
				// one-click Reconnect action runs the sign-in flow and resumes,
				// so the user does not have to hunt through settings. Signing in
				// sets the token in the not-configured case too.
				const lead =
					classification.category === 'not-configured'
						? 'Plaud auto-sync paused: no Plaud token is configured.'
						: 'Plaud auto-sync paused: your session expired.' +
							ssoReconnectHint(this.settings.signInMethod);
				// Lifecycle re-check AFTER this method's awaits, not just at its
				// top: onunload hides every sticky action notice and clears the
				// set, so a duration-0 prompt created after that sweep is
				// untracked, outlives the plugin, and sits on screen until the
				// user clicks it away. The log below still runs either way, so an
				// unload race stays visible in a debug capture.
				if (!this.disposed) {
					// Held so a session that heals itself can take this down
					// (issue #88). Clearing first keeps the field the single
					// owner of whatever is on screen: a tick short-circuits
					// while paused, so today there is nothing to replace, but
					// that is the tick guard's property rather than this call
					// site's.
					this.clearAutoSyncPauseNotice();
					this.autoSyncPauseNotice = this.showActionNotice(
						lead,
						'Reconnect',
						() => this.reconnectFromNotice(),
					);
				}
			}
			this.logAutoSync('tick failed', {
				outcome,
				message: classification.message,
			});
		} finally {
			this.autoSyncTickInFlight = false;
			if (
				olderGeneration !== this.olderCheckGeneration &&
				!this.disposed
			) {
				void this.runAutoSyncTickSafe();
			}
		}
	}

	/** Act on a full-scan tick's older-recordings result (auto-sync-older.ts). */
	private applyOlderCheckStep(step: OlderCheckStep): void {
		if (this.disposed) return;
		if (step.kind === 'continue') {
			if (this.olderCatchUpTimeoutId !== undefined) {
				window.clearTimeout(this.olderCatchUpTimeoutId);
			}
			this.olderCatchUpTimeoutId = window.setTimeout(() => {
				this.olderCatchUpTimeoutId = undefined;
				void this.runCatchUpTick();
			}, OLDER_CATCH_UP_DELAY_MS);
			return;
		}
		const wasImporting = this.olderImportApproved;
		this.olderCheckDue = false;
		this.olderImportApproved = false;
		if (step.kind === 'done') {
			if (wasImporting) {
				new Notice(
					'Plaud auto-sync: all older recordings are in your vault.',
				);
			}
		} else if (step.kind === 'stalled') {
			new Notice(
				`Plaud auto-sync: ${step.count} older recordings could not be imported. Use the import window to import them.`,
			);
		} else {
			this.clearOlderAskNotice();
			this.olderAskNotice = this.showActionNotice(
				olderMissingMessage(step.count),
				'Import',
				() => this.approveOlderImport(),
				'Not now',
				{
					label: 'Review',
					onAction: () => this.openLibrary('missing'),
				},
			);
		}
	}

	// ----- Library view and background import -----------------------------

	/** Open the library in a tab, or bring it forward, showing `status` if given. */
	async openLibrary(status?: LibraryStatus): Promise<void> {
		const existing =
			this.app.workspace.getLeavesOfType(LIBRARY_VIEW_TYPE)[0];
		if (existing !== undefined) {
			await this.app.workspace.revealLeaf(existing);
			if (status !== undefined && existing.view instanceof LibraryView) {
				existing.view.showStatus(status);
			}
			return;
		}
		this.libraryInitialStatus = status ?? null;
		await this.app.workspace
			.getLeaf('tab')
			.setViewState({ type: LIBRARY_VIEW_TYPE, active: true });
	}

	private libraryHost(): LibraryHost {
		return {
			cachedScan: () => this.libraryScan,
			scanGeneration: () => this.libraryScanGeneration,
			scan: async (onProgress) => {
				const scan = await this.scanLibrary(onProgress);
				if (scan === null) {
					throw new Error(
						'The list was not loaded because your Plaud sign-in changed. Select refresh to load it.',
					);
				}
				return scan;
			},
			buildIndex: () => {
				const state = buildImportedIndexWithColdCheck(
					PLAUD_PROFILE,
					this.app,
					this.settings.outputFolder,
				);
				return state.isCold ? null : state.index;
			},
			ignoredIds: () =>
				new Set(
					this.settings.ignoredRecordingIds.map(
						(id) => id as RecordingId,
					),
				),
			sourceFilter: () => buildSourceFilter(this.settings),
			sourceLabel: (r) =>
				recordingSourceLabel(r.source, this.deviceNameMap()),
			formatWhen: (r) =>
				formatDate(
					r.createdAt,
					effectiveCaptureOffsetMinutes(
						r,
						this.settings.fallbackTimezone,
					),
				),
			captureDay: (r) =>
				formatDate(
					r.createdAt,
					effectiveCaptureOffsetMinutes(
						r,
						this.settings.fallbackTimezone,
					),
				).slice(0, 10),
			describeError: (err) =>
				redactJwtLike(classifyError(err).message, '[redacted-token]'),
			setIgnored: (id, ignored) => this.setRecordingIgnored(id, ignored),
			importInBackground: (recordings) =>
				this.enqueueLibraryImport(recordings),
			openNote: (path) =>
				void this.app.workspace.openLinkText(path, '', 'tab'),
			onChange: (listener) => {
				this.libraryListeners.add(listener);
				return () => this.libraryListeners.delete(listener);
			},
			takeInitialStatus: () => {
				const status = this.libraryInitialStatus;
				this.libraryInitialStatus = null;
				return status;
			},
		};
	}

	/** Read the whole list, newest first, and keep it for the session. */
	/** A sign-in or session renewal landed: a queue waiting for one goes on. */
	private resumeLibraryAfterSignIn(): void {
		this.librarySignIns += 1;
		if (this.libraryWaitingForSignIn) {
			this.libraryWaitingForSignIn = false;
			this.scheduleLibraryBatch(0);
		}
	}

	/** Forget this session's list, after a sign-in or portal change. */
	private resetLibraryScan(): void {
		this.libraryScanGeneration += 1;
		this.libraryScan = null;
		this.libraryRecordings.clear();
		this.notifyLibrary();
	}

	/**
	 * Read the whole list and keep it for the session. Null when `shouldStop`
	 * turns true, the plugin unloads, or the sign-in changes partway: then
	 * nothing is kept.
	 */
	private async scanLibrary(
		onProgress: (count: number) => void,
		shouldStop: () => boolean = () => false,
	): Promise<LibraryScan | null> {
		// A library tab restored at startup opens before onLayoutReady builds
		// the client; wait for it.
		await new Promise<void>((resolve) =>
			this.app.workspace.onLayoutReady(resolve),
		);
		const client = this.client;
		if (client === undefined) {
			throw new Error(
				'Plaud Importer is still starting up. Try again in a moment.',
			);
		}
		const generation = this.libraryScanGeneration;
		const stopped = (): boolean =>
			this.disposed ||
			shouldStop() ||
			generation !== this.libraryScanGeneration;
		const listPage = createSequentialPageFetcher(client, 'start_time');
		const recordings: Recording[] = [];
		for (let page = 0; page < AUTO_SYNC_MAX_PAGES; page++) {
			if (stopped()) return null;
			const recs = await listPage(recordings.length, AUTO_SYNC_PAGE_SIZE);
			if (stopped()) return null;
			recordings.push(...recs);
			onProgress(recordings.length);
			if (recs.length < AUTO_SYNC_PAGE_SIZE) break;
		}
		this.libraryRecordings.clear();
		for (const r of recordings) {
			this.libraryRecordings.set(PLAUD_PROFILE.canonicalId(r.id), r);
		}
		// From the map, so a recording that a page shift repeated is listed once.
		this.libraryScan = {
			recordings: [...this.libraryRecordings.values()],
			at: new Date(),
		};
		return this.libraryScan;
	}

	private async setRecordingIgnored(
		id: RecordingId,
		ignored: boolean,
	): Promise<void> {
		const ids = new Set(
			this.settings.ignoredRecordingIds.map((i) => i as RecordingId),
		);
		if (ignored) ids.add(id);
		else ids.delete(id);
		await this.applyImportViewState({ ignoredRecordingIds: [...ids] });
	}

	private notifyLibrary(): void {
		for (const listener of this.libraryListeners) listener();
	}

	/** Save settings from a background task, after any sign-in being saved. */
	private async saveSettingsInBackground(): Promise<void> {
		await this.captureStore.whenIdle();
		if (this.disposed) return;
		await this.saveSettings();
	}

	private enqueueLibraryImport(recordings: readonly Recording[]): void {
		for (const r of recordings) {
			this.libraryRecordings.set(PLAUD_PROFILE.canonicalId(r.id), r);
		}
		this.settings.libraryImportQueue = {
			// Canonical ids, so the same recording queued on 3.0 and on 4.0
			// (abc and of_abc) is queued once.
			...enqueue(
				this.settings.libraryImportQueue,
				recordings.map((r) => PLAUD_PROFILE.canonicalId(r.id)),
			),
			paused: false,
		};
		void this.saveSettingsInBackground();
		this.updateLibraryStatus();
		this.scheduleLibraryBatch(0);
	}

	private scheduleLibraryBatch(delayMs: number): void {
		if (this.disposed) return;
		if (this.libraryTimeoutId !== undefined) {
			window.clearTimeout(this.libraryTimeoutId);
		}
		this.libraryTimeoutId = window.setTimeout(() => {
			this.libraryTimeoutId = undefined;
			void this.runLibraryBatch();
		}, delayMs);
	}

	/**
	 * True when the running batch should stop: unloaded, paused, cancelled, or
	 * the sign-in or portal changed (its ids and client are then stale).
	 */
	private libraryStopRequested(
		generation: number,
		scanGeneration: number,
	): boolean {
		const queue = this.settings.libraryImportQueue;
		return (
			this.disposed ||
			generation !== this.libraryQueueGeneration ||
			scanGeneration !== this.libraryScanGeneration ||
			queue === null ||
			queue.paused
		);
	}

	/**
	 * Import the next batch of the library queue. Shares the single-flight
	 * lock (autoSyncTickInFlight) with auto-sync and the import window, so only
	 * one import writes at a time; it waits while either holds it.
	 */
	private async runLibraryBatch(): Promise<void> {
		const queue = this.settings.libraryImportQueue;
		if (
			this.disposed ||
			queue === null ||
			queue.paused ||
			this.libraryWaitingForSignIn
		) {
			this.updateLibraryStatus();
			return;
		}
		if (queue.ids.length === 0) {
			await this.finishLibraryQueue();
			return;
		}
		if (
			this.client === undefined ||
			this.importModalOpen ||
			this.autoSyncTickInFlight
		) {
			this.scheduleLibraryBatch(LIBRARY_RETRY_MS);
			return;
		}
		const indexState = buildImportedIndexWithColdCheck(
			PLAUD_PROFILE,
			this.app,
			this.settings.outputFolder,
		);
		if (indexState.isCold) {
			this.scheduleLibraryBatch(LIBRARY_COLD_RETRY_MS);
			return;
		}
		const batch = nextBatch(queue);
		const generation = this.libraryQueueGeneration;
		const scanGeneration = this.libraryScanGeneration;
		const stopRequested = (): boolean =>
			this.libraryStopRequested(generation, scanGeneration);
		const signIns = this.librarySignIns;
		let retryMs = LIBRARY_NEXT_BATCH_MS;
		this.autoSyncTickInFlight = true;
		try {
			// The recordings come from this session's scan; after a restart the
			// queue holds only ids, so read the list first.
			// Keyed by canonical id: a queue saved on the 3.0 portal still finds
			// its recordings on 4.0, where the ids carry a prefix.
			const recordingOf = (id: string): Recording | undefined =>
				this.libraryRecordings.get(PLAUD_PROFILE.canonicalId(id));
			let index = indexState.index;
			const scanAt = this.libraryScan?.at.getTime();
			if (
				scanAt === undefined ||
				Date.now() - scanAt > LIBRARY_SCAN_MAX_AGE_MS ||
				batch.some((id) => recordingOf(id) === undefined)
			) {
				const scan = await this.scanLibrary(
					() => undefined,
					stopRequested,
				);
				// Stopped, or the sign-in changed: try again on the next run.
				if (scan === null) return;
				// The output folder may have changed during the scan: read the
				// notes again so updates only touch notes in the current folder.
				const fresh = buildImportedIndexWithColdCheck(
					PLAUD_PROFILE,
					this.app,
					this.settings.outputFolder,
				);
				if (fresh.isCold) {
					retryMs = LIBRARY_COLD_RETRY_MS;
					return;
				}
				index = fresh.index;
			}
			const ambiguousKeys = recordingAmbiguousKeys([
				...this.libraryRecordings.values(),
			]);
			// Classify again now: the ignore list, the source filter or Plaud
			// may have changed since these were queued.
			const ignoredIds = new Set(
				this.settings.ignoredRecordingIds.map(
					(id) => id as RecordingId,
				),
			);
			const sourceFilter = buildSourceFilter(this.settings);
			const newRecs: Recording[] = [];
			const changedRecs: Recording[] = [];
			let current = 0;
			let excluded = 0;
			for (const id of batch) {
				// An id no longer in Plaud has nothing to import: it counts as failed.
				const r = recordingOf(id);
				if (r === undefined) continue;
				const status = libraryStatus(
					r,
					index,
					ignoredIds,
					sourceFilter,
					ambiguousKeys,
				);
				if (status === 'missing') newRecs.push(r);
				else if (status === 'update') changedRecs.push(r);
				else if (status === 'in-vault') current += 1;
				else excluded += 1;
			}
			const result = await this.importAutoSyncCandidates(
				newRecs,
				changedRecs,
				index,
				stopRequested,
			);
			if (this.disposed) return;
			const latest = this.settings.libraryImportQueue;
			// Cancelled, or paused mid-batch: the batch stays queued and is
			// checked again on resume, so notes it already wrote count as done.
			if (stopRequested() || latest === null) {
				return;
			}
			this.settings.libraryImportQueue = settleBatch(
				latest,
				batch,
				current + result.imported + result.updated,
				excluded,
			);
			await this.saveSettingsInBackground();
		} catch (err) {
			const classification = classifyError(err);
			if (
				generation !== this.libraryQueueGeneration ||
				scanGeneration !== this.libraryScanGeneration
			) {
				// A cancelled queue's batch, or one for the old sign-in or portal:
				// its failure is not the current session's.
			} else if (categoryAllowsReauth(classification.category)) {
				if (signIns !== this.librarySignIns) {
					// Signed in again while this batch ran: retry with the new session.
				} else {
					// Wait for a sign-in or a session renewal (resumeAutoSyncIfPaused).
					this.libraryWaitingForSignIn = true;
					new Notice(
						'Plaud import: your Plaud session expired. Sign in again to continue the import.',
					);
				}
			} else {
				console.error(
					'Plaud importer: library import batch failed',
					redactJwtLike(String(err), '[redacted-token]'),
				);
				retryMs = LIBRARY_RETRY_MS;
			}
		} finally {
			this.autoSyncTickInFlight = false;
			this.updateLibraryStatus();
			if (!this.disposed && !this.libraryWaitingForSignIn) {
				this.scheduleLibraryBatch(retryMs);
			}
		}
	}

	private async finishLibraryQueue(): Promise<void> {
		const queue = this.settings.libraryImportQueue;
		if (queue === null) return;
		new Notice(queueDoneMessage(queue));
		this.settings.libraryImportQueue = null;
		this.updateLibraryStatus();
		await this.saveSettingsInBackground();
	}

	private setLibraryPaused(paused: boolean): void {
		const queue = this.settings.libraryImportQueue;
		if (queue === null) return;
		// Resume tries again even if the last batch was waiting for a sign-in.
		if (!paused) this.libraryWaitingForSignIn = false;
		this.settings.libraryImportQueue = { ...queue, paused };
		void this.saveSettingsInBackground();
		this.updateLibraryStatus();
		if (!paused) this.scheduleLibraryBatch(0);
	}

	private cancelLibraryImport(): void {
		const queue = this.settings.libraryImportQueue;
		if (queue === null) return;
		this.settings.libraryImportQueue = null;
		this.libraryQueueGeneration += 1;
		this.libraryWaitingForSignIn = false;
		void this.saveSettingsInBackground();
		this.updateLibraryStatus();
		new Notice(
			`Plaud import: cancelled. ${queue.done} ${queue.done === 1 ? 'recording was' : 'recordings were'} done.`,
		);
	}

	private updateLibraryStatus(): void {
		const el = this.libraryStatusEl;
		if (el === null) return;
		const queue = this.settings.libraryImportQueue;
		el.toggleClass('plaud-importer-hidden', queue === null);
		if (queue !== null) {
			el.setText(queueProgressText(queue, this.libraryWaitingForSignIn));
		}
	}

	private showLibraryMenu(evt: MouseEvent): void {
		const queue = this.settings.libraryImportQueue;
		if (queue === null) return;
		const menu = new Menu();
		menu.addItem((item) =>
			queue.paused
				? item
						.setTitle('Resume import')
						.setIcon('play')
						.onClick(() => this.setLibraryPaused(false))
				: item
						.setTitle('Pause import')
						.setIcon('pause')
						.onClick(() => this.setLibraryPaused(true)),
		);
		menu.addItem((item) =>
			item
				.setTitle('Cancel import')
				.setIcon('x')
				.onClick(() => this.cancelLibraryImport()),
		);
		menu.addItem((item) =>
			item
				.setTitle('Open library')
				.setIcon('library')
				.onClick(() => void this.openLibrary()),
		);
		menu.showAtMouseEvent(evt);
	}

	/** Take down the older-recordings Import notice, if one is on screen. */
	private clearOlderAskNotice(): void {
		if (this.olderAskNotice === null) return;
		this.olderAskNotice.hide();
		this.actionNotices.delete(this.olderAskNotice);
		this.olderAskNotice = null;
	}

	/** The user agreed to import the older recordings: start now. */
	private approveOlderImport(): void {
		this.clearOlderAskNotice();
		this.olderImportApproved = true;
		this.olderCheckDue = true;
		this.olderCheckGeneration += 1;
		void this.runCatchUpTick();
	}

	/**
	 * Run a tick. While an older-recordings import is under way, a tick that was
	 * skipped (an import window open) or failed sets no next step, so try again
	 * soon instead of at the next interval.
	 */
	private async runCatchUpTick(): Promise<void> {
		await this.runAutoSyncTickSafe();
		if (
			!this.disposed &&
			this.olderCatchUpTimeoutId === undefined &&
			isCatchUpPending({
				autoSyncEnabled: this.settings.autoSyncEnabled,
				paused: this.autoSyncState.paused,
				olderCheckDue: this.olderCheckDue,
				approved: this.olderImportApproved,
				policy: this.settings.autoSyncOlderRecordings,
			})
		) {
			this.applyOlderCheckStep({ kind: 'continue' });
		}
	}

	/**
	 * Check for older recordings again, for a change to the "Older recordings"
	 * setting. Leaving them out turns the check off for this session.
	 */
	requestOlderCheck(): void {
		this.olderCheckDue = this.settings.autoSyncOlderRecordings !== 'never';
		// A new choice replaces an earlier Import click and its notice.
		this.olderImportApproved = false;
		this.clearOlderAskNotice();
		this.olderCheckGeneration += 1;
		if (this.olderCheckDue) void this.runCatchUpTick();
	}

	/**
	 * Start, stop, or reschedule the auto-sync timer to match settings.
	 * Idempotent: clears the existing interval and deferred first-run timeout
	 * before (re)creating them. Called from onLayoutReady and on any auto-sync
	 * settings change.
	 */
	reconcileAutoSync(): void {
		if (this.autoSyncIntervalId !== undefined) {
			window.clearInterval(this.autoSyncIntervalId);
			this.autoSyncIntervalId = undefined;
		}
		if (this.autoSyncFirstRunTimeoutId !== undefined) {
			window.clearTimeout(this.autoSyncFirstRunTimeoutId);
			this.autoSyncFirstRunTimeoutId = undefined;
		}
		if (!this.settings.autoSyncEnabled) return;
		const minutes = coerceIntervalMinutes(
			this.settings.autoSyncIntervalMinutes,
		);
		// Plain setInterval, not registerInterval: this method reschedules on every
		// settings change and clears the previous id itself (above) and on unload.
		// registerInterval would push each id onto the component's cleanup list
		// without ever removing the cleared ones, so they would accumulate.
		this.autoSyncIntervalId = window.setInterval(
			() => {
				void this.runCatchUpTick();
			},
			minutes * 60 * 1000,
		);
		// Deferred first tick (~2 min) so startup is not blocked and the vault
		// metadata cache is warm before the first index build.
		this.autoSyncFirstRunTimeoutId = window.setTimeout(
			() => {
				this.autoSyncFirstRunTimeoutId = undefined;
				void this.runCatchUpTick();
			},
			2 * 60 * 1000,
		);
		this.logAutoSync('auto-sync scheduled', { minutes });
	}

	/**
	 * Take down the auth-pause "Reconnect" prompt if one is on screen (issue
	 * #88). Same three steps reconcileSessionExpiryWarning() uses for the expiry
	 * and renewal-failure notices: hide it, drop it from the onunload sweep set
	 * so dismissed notices do not accumulate there, and null the handle.
	 */
	private clearAutoSyncPauseNotice(): void {
		if (this.autoSyncPauseNotice === null) return;
		this.autoSyncPauseNotice.hide();
		this.actionNotices.delete(this.autoSyncPauseNotice);
		this.autoSyncPauseNotice = null;
	}

	/** Clear an auth pause and run a tick soon. Called on token re-save / test / toggle. */
	resumeAutoSyncIfPaused(): void {
		// Above the paused check on purpose. The prompt and the pause state can
		// come apart: a resume that already ran, or a path that cleared the pause
		// without coming through here, leaves state un-paused with the prompt
		// still up. Behind the early return that prompt would be stranded on
		// screen for the rest of the session.
		this.clearAutoSyncPauseNotice();
		this.resumeLibraryAfterSignIn();
		if (!this.autoSyncState.paused) return;
		this.autoSyncState = nextAutoSyncState(this.autoSyncState, 'ok');
		this.logAutoSync('auto-sync resumed after re-auth');
		this.scheduleFollowUpTick();
	}

	/**
	 * On startup, verify the stored session is actually accepted by Plaud, not
	 * just that the token still decodes as valid. A Google or Apple (SSO) session
	 * can be revoked server-side while the token looks fine, and the
	 * claim-based expiry warning does not fire until ~2h before the 24h exp, so
	 * without this a user opens Obsidian to a dead session and only learns of it
	 * when an import fails. One read-only call: a still-good session clears any
	 * stale auth pause, an auth rejection surfaces the same SSO-aware Reconnect
	 * prompt the auto-sync pause uses (one click re-signs and resumes), and a
	 * transient error is ignored so a network blip does not nag on launch.
	 */
	private async validateStoredSessionOnStartup(): Promise<void> {
		if (this.disposed || this.client === undefined) return;
		// Never race an in-flight sign-in, and do not spend a call on a token
		// that already drives its own prompt: a missing, unreadable, or
		// claim-expired token is owned by the sign-in control and expiry warning.
		if (this.reauthInFlight) return;
		const value = this.readStoredTokenValue();
		if (value.length === 0) return;
		const life = readTokenLifetime(value);
		if (life === null || life.remainingMs <= 0) return;

		let outcome: 'ok' | 'reauth' | 'other';
		try {
			await this.client.listRecordings({ limit: 1 });
			outcome = 'ok';
		} catch (err) {
			outcome = categoryAllowsReauth(classifyError(err).category)
				? 'reauth'
				: 'other';
		}
		// State can change across the await: a reconnect, a sign-in, unload, or a
		// background refresh (which runs under sessionRefreshInFlight, NOT
		// reauthInFlight) may have replaced the credential. If the stored token is
		// no longer the one this call validated, the result is stale: ignore it so
		// a -419 from a now-superseded token cannot false-prompt a reconnect over a
		// session that just healed.
		if (
			this.disposed ||
			this.reauthInFlight ||
			this.readStoredTokenValue() !== value
		) {
			return;
		}
		if (outcome === 'ok') {
			// Genuinely live: lift any stale auth pause left by a prior run.
			this.resumeAutoSyncIfPaused();
			return;
		}
		// Only an auth rejection is actionable; a transient error retries on next
		// use rather than prompting a reconnect the user does not need.
		if (outcome === 'other') return;
		this.clearAutoSyncPauseNotice();
		this.autoSyncPauseNotice = this.showActionNotice(
			'Your Plaud session has ended. Reconnect to keep importing.' +
				ssoReconnectHint(this.settings.signInMethod),
			'Reconnect',
			() => this.reconnectFromNotice(),
		);
	}

	/**
	 * Schedule one soon-ish auto-sync tick (~1s), reusing the first-run timeout
	 * slot so reconcileAutoSync() and onunload() clear it. No-op when auto-sync is
	 * disabled. Routed through one place so an untracked setTimeout can never
	 * fire after disable/reschedule/unload.
	 */
	private scheduleFollowUpTick(): void {
		if (!this.settings.autoSyncEnabled) return;
		if (this.autoSyncFirstRunTimeoutId !== undefined) {
			window.clearTimeout(this.autoSyncFirstRunTimeoutId);
		}
		this.autoSyncFirstRunTimeoutId = window.setTimeout(() => {
			this.autoSyncFirstRunTimeoutId = undefined;
			void this.runAutoSyncTickSafe();
		}, 1000);
	}

	// ---- Reconnect routing and legacy credential cleanup ----------------

	/**
	 * Blank the legacy stored refresh token (pre-0.32.0 sessions). Called on
	 * every fresh capture and on sign-out so the legacy WRT can never masquerade
	 * as the routing signal for a newer session.
	 */
	private clearStoredRefreshToken(): void {
		try {
			this.app.secretStorage.setSecret(LEGACY_REFRESH_SECRET_ID, '');
		} catch (err) {
			console.error('Plaud importer: failed to blank refresh token', err);
		}
	}

	/**
	 * Routes Reconnect to the sign-in surface that can re-auth this account.
	 * The decision logic lives in reconnect-routing.ts (pure, unit-tested);
	 * this wrapper only supplies the settings value and the legacy-secret
	 * reader.
	 */
	private reconnectPrefersWindow(): boolean {
		return preferWindowForReconnect(this.settings.signInMethod, () =>
			this.app.secretStorage.getSecret(LEGACY_REFRESH_SECRET_ID),
		);
	}

	/**
	 * Show a sticky notice carrying one inline action link. Used by the
	 * auth-pause path and the manual commands so a disconnected session offers
	 * a one-click fix instead of a dead-end error. The notice hides as soon as
	 * the action starts, so a slow sign-in window does not sit under a stale
	 * message; action errors are swallowed (each action shows its own result).
	 */
	private showActionNotice(
		message: string,
		actionLabel: string,
		onAction: () => unknown,
		// Optional second button that only closes the notice ("Not now").
		dismissLabel?: string,
		// Optional button between the two that runs its own action ("Review").
		extra?: { readonly label: string; readonly onAction: () => unknown },
	): Notice {
		const frag = createFragment();
		frag.createSpan({ text: `${message} ` });
		// role/tabindex + key handling so keyboard and screen-reader users can
		// activate the action, not just a mouse click.
		const actionEl = frag.createSpan({
			text: actionLabel,
			cls: 'plaud-importer-notice-action',
			attr: { role: 'button', tabindex: '0' },
		});
		const extraEl =
			extra === undefined
				? null
				: frag.createSpan({
						text: extra.label,
						cls: 'plaud-importer-notice-action',
						attr: { role: 'button', tabindex: '0' },
					});
		const dismissEl =
			dismissLabel === undefined
				? null
				: frag.createSpan({
						text: dismissLabel,
						cls: 'plaud-importer-notice-action',
						attr: { role: 'button', tabindex: '0' },
					});
		// 0 = stay until the user acts (or dismisses); an auth pause is not a
		// message to blink past.
		const notice = new Notice(frag, 0);
		this.actionNotices.add(notice);
		// Drop the reference whenever the notice is clicked away (manual dismiss
		// or the action itself), so dismissed notices do not accumulate in the
		// Set for the plugin's lifetime.
		notice.messageEl.addEventListener('click', () => {
			this.actionNotices.delete(notice);
		});
		const activateWith = (action: () => unknown) => (): void => {
			this.actionNotices.delete(notice);
			notice.hide();
			// If the plugin unloaded while the notice was on screen, do nothing.
			if (this.disposed) return;
			void (async () => {
				try {
					await action();
				} catch (err) {
					console.error('Plaud importer: notice action failed', err);
					new Notice(
						'Plaud: that action could not be completed. Try again from settings.',
					);
				}
			})();
		};
		const dismiss = (): void => {
			this.actionNotices.delete(notice);
			notice.hide();
		};
		for (const [el, run] of [
			[actionEl, activateWith(onAction)],
			[
				extraEl,
				extra === undefined ? dismiss : activateWith(extra.onAction),
			],
			[dismissEl, dismiss],
		] as const) {
			if (el === null) continue;
			el.addEventListener('click', run);
			el.addEventListener('keydown', (evt) => {
				if (evt.key === 'Enter' || evt.key === ' ') {
					evt.preventDefault();
					run();
				}
			});
		}
		// Returned so a caller can dismiss its own notice when it goes stale
		// (the pre-expiry warning does, on credential change). Most callers
		// ignore it.
		return notice;
	}

	/**
	 * Reconnect from an auth-pause surface: run the sign-in flow, and on success
	 * clear any auto-sync pause so the next tick runs. Owns its own result
	 * notice for every outcome (success, closed, error) so the user is never
	 * left with a hidden notice and no feedback. Returns whether a token was
	 * captured, so a caller (e.g. a failed command) can retry itself on success.
	 */
	async reconnectFromNotice(onReconnected?: () => unknown): Promise<boolean> {
		// A browser/bookmarklet (SSO) session cannot re-auth in the embedded
		// window (Google and Apple do not complete there), so routing it there
		// dead-ends. Open the browser + bookmarklet + paste flow instead. That
		// flow finishes asynchronously when the user pastes, so this returns
		// false now; the paste handler resumes any paused sync and runs
		// onReconnected (e.g. a backfill retry) itself.
		if (!this.reconnectPrefersWindow()) {
			this.openBrowserReconnect(onReconnected);
			return false;
		}
		try {
			const outcome = await this.reauthenticate();
			const captured = outcome === 'captured';
			// Plugin unloaded mid sign-in: skip side effects and messaging.
			if (this.disposed) return captured;
			if (captured) {
				new Notice('Plaud reconnected.');
				this.resumeAutoSyncIfPaused();
				if (onReconnected) await onReconnected();
			} else if (outcome === 'closed') {
				// Only when nothing else is on screen. This used to test
				// `!this.reauthInFlight`, which caught exactly one of the reasons
				// reauthenticate speaks for itself and let "sign-in closed"
				// contradict every other one, now including a failed save.
				new Notice('Plaud sign-in closed. Still disconnected.');
			}
			return captured;
		} catch (err) {
			console.error('Plaud importer: reconnect failed', err);
			if (!this.disposed) {
				new Notice('Plaud reconnect failed. Still disconnected.');
			}
			return false;
		}
	}

	/**
	 * Guided browser sign-in for SSO (Google/Apple) reconnect. Opens the same
	 * BrowserSignInModal the settings tab uses, but with an inline "Paste token"
	 * action so the whole reconnect completes from the modal: it opens Plaud in
	 * the system browser, the user runs the bookmarklet, and the token comes
	 * back through the paste button OR the bookmarklet's obsidian:// deep link;
	 * either channel stores it and runs completeBrowserReconnect (resume paused
	 * sync, close the modal, the optional onReconnected continuation such as a
	 * backfill retry), so a browser reconnect finishes the same follow-up the
	 * embedded flow does. Reuses openPlaudInBrowser and pasteTokenFromClipboard
	 * so there is one capture path.
	 */
	private openBrowserReconnect(onReconnected?: () => unknown): void {
		// One sign-in surface at a time, sharing the same gate as the embedded
		// window: two captures racing on the partition would clobber each
		// other's token write. Held for the modal's whole lifetime and
		// cleared when it closes; paste-success, deep-link success, cancel, and
		// dismiss all route through the modal's onClose.
		if (this.reauthInFlight) {
			new Notice('Plaud sign-in is already open.');
			return;
		}
		this.reauthInFlight = true;
		// Obsidian's Modal.close() runs onClose on EVERY call, and this modal
		// can legitimately be closed twice (completion closes it, then the
		// paste click handler's own close-on-success backstop fires after the
		// awaited continuation returns). Only the FIRST close may release the
		// single-flight gate: by the time a stale second close fires, a newer
		// sign-in may own it.
		let closeHandled = false;
		const releaseGate = (): void => {
			if (closeHandled) {
				return;
			}
			closeHandled = true;
			this.reauthInFlight = false;
			if (this.browserReconnect?.modal === modal) {
				this.browserReconnect = null;
			}
		};
		const modal = new BrowserSignInModal(
			this.app,
			() => this.openPlaudInBrowser(),
			async () => {
				// Deliver only for the flow this modal belongs to, one delivery
				// at a time: if the deep link is mid-store for the same flow,
				// this paste no-ops and lets that delivery finish.
				const flow = this.browserReconnect;
				if (flow === null || flow.modal !== modal) {
					return false;
				}
				if (flow.deliveryInFlight) {
					// Since 0.35.0 a deep-link delivery probes candidates against
					// Plaud, so this window is seconds rather than milliseconds.
					// Say so: a silent no-op reads as a broken button.
					new Notice(
						'Plaud sign-in from your browser is already being saved. Give it a moment.',
					);
					return false;
				}
				flow.deliveryInFlight = true;
				try {
					// The guard re-checks after the (possibly slow) clipboard
					// read: if this flow was cancelled meanwhile and a newer
					// sign-in stored its own token, the stale paste must not
					// overwrite it.
					const ok = await this.pasteTokenFromClipboard(
						() => !this.disposed && this.browserReconnect === flow,
					);
					if (ok) {
						const done = await this.completeBrowserReconnect(flow);
						// The flow was cancelled while the store ran; the token
						// is saved anyway, so a paused sync should still resume.
						if (!done && !this.disposed) {
							this.resumeAutoSyncIfPaused();
						}
					}
					return ok;
				} finally {
					flow.deliveryInFlight = false;
				}
			},
			releaseGate,
		);
		this.browserReconnect = {
			modal,
			onReconnected,
			deliveryInFlight: false,
			release: releaseGate,
		};
		try {
			modal.open();
		} catch (err) {
			// A modal that failed to open can never fire onClose; restore the
			// single-flight state here or every later sign-in would be refused.
			console.error(
				'Plaud importer: reconnect modal failed to open',
				err,
			);
			releaseGate();
		}
	}

	/**
	 * Follow-through for a browser reconnect whose token has just been stored,
	 * regardless of which channel delivered it (the modal's paste button or the
	 * obsidian:// deep link the bookmarklet fires): announce, resume any paused
	 * sync, close the modal (which releases the single-flight gate via its
	 * onClose), and run the optional onReconnected continuation. Runs at most
	 * once per flow: it claims the pending state first, and only for the exact
	 * flow the delivery started against, so a paste and a deep link landing
	 * together follow through once and a delivery that outlives a cancelled
	 * flow can never complete a newer one. Returns whether it ran.
	 */
	private async completeBrowserReconnect(
		flow: NonNullable<PlaudImporterPlugin['browserReconnect']>,
	): Promise<boolean> {
		if (this.disposed || this.browserReconnect !== flow) {
			return false;
		}
		this.browserReconnect = null;
		new Notice('Plaud reconnected.');
		this.resumeAutoSyncIfPaused();
		try {
			flow.modal.close();
		} catch (err) {
			console.error(
				'Plaud importer: failed to close reconnect modal',
				err,
			);
		}
		// close() normally releases the gate via the modal's onClose; if close
		// threw before onClose ran, release explicitly (idempotent) so the
		// continuation below never runs with the gate wedged.
		flow.release();
		if (flow.onReconnected) {
			try {
				await flow.onReconnected();
			} catch (err) {
				// The reconnect itself succeeded; only the follow-up (e.g. a
				// backfill retry) failed. Say so instead of letting the rejection
				// surface as an unhandled error with no context.
				console.error(
					'Plaud importer: post-reconnect follow-up failed',
					err,
				);
				new Notice(
					'Plaud reconnected, but the retried action failed. Run it again manually.',
				);
			}
		}
		return true;
	}

	/**
	 * One-time backfill of `plaud-version-ms` into notes imported before
	 * auto-sync existed. Reads each recording's current `version_ms` from the
	 * list and writes ONLY the frontmatter marker (no body rewrite), so those
	 * notes become edit-detectable. Without it, auto-sync treats a legacy note's
	 * edits as un-detectable (missing marker = current). Safe to re-run: notes
	 * that already have a marker are skipped.
	 */
	private async backfillVersionMarkers(): Promise<void> {
		const client = this.client;
		if (client === undefined) {
			new Notice(
				'Plaud importer: still starting up. Try again in a moment.',
			);
			return;
		}
		// Participate in the single-flight gate: the backfill writes frontmatter
		// across many notes, so it must not overlap a manual import or a tick.
		if (this.importModalOpen || this.autoSyncTickInFlight) {
			new Notice(
				'Plaud importer: an import is running. Try backfill again shortly.',
			);
			return;
		}
		if (outputFolderCacheIsCold(this.app, this.settings.outputFolder)) {
			// A cold cache would make buildImportedIndex return a partial map, so
			// the backfill would silently miss notes ("backfilled 0"). Ask the
			// user to retry once Obsidian has finished loading.
			new Notice(
				'Plaud importer: still loading notes. Try backfill again in a moment.',
			);
			return;
		}
		this.autoSyncTickInFlight = true;
		new Notice('Plaud importer: backfilling version markers...');
		try {
			// Build id -> version_ms from the full list (bounded page loop).
			const MAX_BACKFILL_PAGES = 500;
			const versionById = new Map<RecordingId, number>();
			const listPage = createSequentialPageFetcher(client, 'edit_time');
			let skip = 0;
			let reachedListEnd = false;
			for (let page = 0; page < MAX_BACKFILL_PAGES; page++) {
				// Stop if the plugin unloaded mid-scan (finally clears the gate).
				if (this.disposed) return;
				const recs = await listPage(skip, PAGE_SIZE);
				if (recs.length === 0) {
					reachedListEnd = true;
					break;
				}
				for (const r of recs) {
					// Key by canonical id: index.byId (queried below) is keyed by
					// PLAUD_PROFILE.canonicalId, so a v4 `of_<id>` recording must be stored
					// under the bare id or migrated notes never match.
					if (r.versionMs !== undefined)
						versionById.set(
							PLAUD_PROFILE.canonicalId(r.id) as RecordingId,
							r.versionMs,
						);
				}
				// A page shorter than the requested size marks the end of the
				// list. This holds for both clients: the offset client returns a
				// short final page, and createSequentialPageFetcher buffers the
				// cursor client so it too returns a short page only at the end.
				if (recs.length < PAGE_SIZE) {
					reachedListEnd = true;
					break;
				}
				skip += recs.length;
			}

			const index = buildImportedIndex(
				PLAUD_PROFILE,
				this.app,
				this.settings.outputFolder,
			);
			let written = 0;
			for (const [id, record] of index.byId) {
				// Stop writing frontmatter if the plugin unloaded mid-backfill.
				if (this.disposed) return;
				if (record.versionMs !== undefined) continue; // already has a marker
				const versionMs = versionById.get(id);
				if (versionMs === undefined) continue; // recording no longer listed
				const file = this.app.vault.getFileByPath(record.path);
				if (!(file instanceof TFile)) continue;
				await this.app.fileManager.processFrontMatter(
					file,
					(fm: Record<string, unknown>) => {
						fm['plaud-version-ms'] = versionMs;
					},
				);
				written += 1;
			}
			// The scan always restarts from the newest page, so re-running does not
			// advance past the cap; say what happened without promising a fix.
			const capNote = reachedListEnd
				? ''
				: ' Stopped at the scan limit; the least recently updated recordings were not checked, so a few legacy notes may still lack a marker.';
			new Notice(
				`Plaud importer: backfilled ${written} version marker${written === 1 ? '' : 's'}.${capNote}`,
			);
			this.logAutoSync('backfill complete', {
				written,
				listed: versionById.size,
				reachedListEnd,
			});
		} catch (err) {
			const classification = classifyError(err);
			// An expired/missing token used to dead-end here with a bare error.
			// Offer a one-click reconnect that retries the backfill on success,
			// matching the auth-pause notice, so a stale session is a single
			// click to fix rather than a trip to settings and back.
			if (categoryAllowsReauth(classification.category)) {
				this.showActionNotice(
					'Plaud importer: backfill needs a Plaud session.' +
						ssoReconnectHint(this.settings.signInMethod),
					'Reconnect and retry',
					// Pass the retry as the post-reconnect continuation so it runs on
					// BOTH the embedded (email) path and the async browser (SSO) path;
					// the SSO path returns false immediately (paste completes later), so
					// a caller that keyed the retry off the return value would skip it.
					() =>
						this.reconnectFromNotice(() =>
							this.backfillVersionMarkers(),
						),
				);
			} else {
				new Notice(
					`Plaud importer: backfill failed: ${classification.message}`,
				);
			}
		} finally {
			// Always release the gate so a failed or empty backfill never leaves
			// auto-sync permanently blocked.
			this.autoSyncTickInFlight = false;
		}
	}

	/**
	 * Heal stale recording ids after a portal change. The v4 portal re-issued
	 * every recording id, so a note imported under an older portal carries an id
	 * that no longer matches the same meeting in the current list. This walks the
	 * current recordings, matches each to an existing note by its id-INDEPENDENT
	 * stable key (see stable-key.ts), and rewrites that note's plaud-id /
	 * plaud-url / plaud-version-ms to the current values. After running, ordinary
	 * id dedup recognizes every note again, so a re-import skips instead of
	 * colliding or duplicating.
	 *
	 * A precise start-time match heals outright. An older note that stored only a
	 * date (no start-time) heals on a date+duration match, but ONLY when exactly
	 * one recording carries that day-key (the note index already guarantees one
	 * note per key), so it can never point a note at the wrong meeting. A note
	 * already on the current id is left alone, so the command is idempotent and
	 * safe to re-run. Only heals notes whose meeting is in the CURRENT recording
	 * list; a note whose meeting is not in the signed-in account is left as-is.
	 * User-invoked.
	 */
	private async computeMigrationPlan(): Promise<MigrationPlan> {
		const client = this.client;
		if (client === undefined) {
			throw new Error('Sign in to Plaud before migrating recording ids.');
		}
		// Pull the full current list (bounded page loop, like the backfill).
		const MAX_PAGES = 500;
		const recordings: Recording[] = [];
		const listPage = createSequentialPageFetcher(client, 'edit_time');
		let skip = 0;
		for (let page = 0; page < MAX_PAGES; page++) {
			if (this.disposed) break;
			const recs = await listPage(skip, PAGE_SIZE);
			if (recs.length === 0) break;
			recordings.push(...recs);
			if (recs.length < PAGE_SIZE) break;
			skip += recs.length;
		}
		const index = buildImportedIndex(
			PLAUD_PROFILE,
			this.app,
			this.settings.outputFolder,
		);
		const versionById = new Map<string, number>();
		for (const r of recordings) {
			if (r.versionMs !== undefined) versionById.set(r.id, r.versionMs);
		}
		return planMigration(recordings, index, (rec) =>
			versionById.get(rec.id),
		);
	}

	/**
	 * Apply a migration plan: rewrite each note's stale plaud-id (plus plaud-url
	 * and plaud-version-ms) to the current one, and stamp `plaud-migrated-from`
	 * with the old id so the note carries a durable record that it was migrated,
	 * and from what. Single-flight; returns how many notes were rewritten.
	 */
	private async applyMigrationPlan(plan: MigrationPlan): Promise<number> {
		if (this.migrateIdsInFlight) {
			new Notice('Plaud importer: id migration is already running.');
			return 0;
		}
		this.migrateIdsInFlight = true;
		let written = 0;
		// Migration heals v3 ids to their v4 form, so the account is on v4 and
		// the healed permalink points at the v4 web portal.
		const webBase = this.webBaseUrl();
		try {
			for (const heal of plan.heals) {
				if (this.disposed) break;
				const file = this.app.vault.getFileByPath(heal.notePath);
				if (!(file instanceof TFile)) continue;
				let applied = false;
				await this.app.fileManager.processFrontMatter(
					file,
					(fm: Record<string, unknown>) => {
						// Revalidate against the live frontmatter: if the note's
						// plaud-id changed since the preview was computed (a
						// re-import or auto-sync ran between preview and Apply),
						// the plan is stale for this note. Skip rather than
						// overwrite the newer id with the plan's target and stamp
						// a wrong migrated-from; the user can re-run for a fresh
						// plan.
						const currentId =
							typeof fm['plaud-id'] === 'string'
								? fm['plaud-id']
								: '';
						if (currentId !== heal.fromId) {
							return;
						}
						fm['plaud-migrated-from'] = heal.fromId;
						fm['plaud-id'] = heal.toId;
						fm['plaud-url'] = formatPlaudWebUrl(heal.toId, webBase);
						if (heal.versionMs !== undefined) {
							fm['plaud-version-ms'] = heal.versionMs;
						}
						applied = true;
					},
				);
				if (applied) written += 1;
			}
		} finally {
			this.migrateIdsInFlight = false;
		}
		return written;
	}

	/**
	 * Write the full migration plan to a markdown note so a user can review every
	 * matched note and recording (not just the first 200 the modal shows) before
	 * applying. Returns the note path. The note has no plaud-id, so the index
	 * never picks it up.
	 */
	private async saveMigrationPlan(plan: MigrationPlan): Promise<string> {
		// Escape backslash FIRST, then the table separator, so a title with a
		// literal backslash does not corrupt the markdown table cell.
		const esc = (s: string): string =>
			s.replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
		const lines: string[] = [
			'# Plaud recording id migration plan',
			'',
			`- Recordings in the signed-in account: ${plan.recordingCount}`,
			`- Imported notes in the output folder: ${plan.noteCount}`,
			`- Notes that would be updated: ${plan.heals.length}`,
			`- Already on the current id: ${plan.alreadyCurrent}`,
			`- Recordings that match no note here: ${plan.unmatchedRecordings}`,
			'',
			'| Note | Matched recording | When | Match | Old id | New id |',
			'| --- | --- | --- | --- | --- | --- |',
		];
		for (const h of plan.heals) {
			const noteName = esc(h.notePath.split('/').pop() ?? h.notePath);
			lines.push(
				`| ${noteName} | ${esc(h.recordingTitle)} | ${h.recordingWhen} | ${h.via} | \`${h.fromId}\` | \`${h.toId}\` |`,
			);
		}
		const stamp = new Date()
			.toISOString()
			.slice(0, 19)
			.replace(/[:T]/g, '-');
		const folder = trimTrailingChars(this.settings.outputFolder, '/');
		const path = `${folder}/plaud-migration-plan-${stamp}.md`;
		await this.app.vault.create(path, `${lines.join('\n')}\n`);
		return path;
	}

	/**
	 * Add, remove, or swap the left-rail ribbon icon based on the
	 * current settings. Safe to call repeatedly — no-ops when the DOM
	 * state already matches the setting. An icon ID change triggers a
	 * detach + re-add cycle since Obsidian has no "change icon in
	 * place" API on the ribbon element.
	 */
	updateRibbonIcon(): void {
		if (!this.settings.showRibbonIcon) {
			if (this.ribbonIconEl !== null) {
				this.ribbonIconEl.detach();
				this.ribbonIconEl = null;
				this.ribbonIconId = null;
			}
			return;
		}
		const desiredId = resolveRibbonIconId(this.settings.ribbonIcon);
		if (this.ribbonIconEl !== null && this.ribbonIconId === desiredId) {
			return;
		}
		if (this.ribbonIconEl !== null) {
			this.ribbonIconEl.detach();
		}
		this.ribbonIconEl = this.addRibbonIcon(
			desiredId,
			'Plaud importer: Import recordings',
			() => this.launchImportModal('ribbon'),
		);
		this.ribbonIconId = desiredId;
	}

	/**
	 * Common entry point for launching the Plaud import modal. Called
	 * from both the command palette and the left-rail ribbon icon so
	 * that initialization guards and debug-log breadcrumbs only live in
	 * one place. The `source` tag differentiates the two trigger paths
	 * in the debug log when it's enabled.
	 */
	private launchImportModal(source: 'command' | 'ribbon'): void {
		if (!this.client) {
			new Notice(
				'Plaud importer: Still initializing. Try again in a moment.',
			);
			return;
		}
		if (this.debugLogger.enabled) {
			this.debugLogger.log({
				kind: 'note',
				message: `user invoked 'Import recent recordings' via ${source}`,
			});
		}
		// Refuse to launch while another import is active: a second modal, or a
		// modal opened over an in-flight auto-sync/backfill, would clobber the
		// shared single-flight gate (importModalOpen / autoSyncTickInFlight).
		if (this.importModalOpen) {
			new Notice('Plaud importer: an import window is already open.');
			return;
		}
		if (this.autoSyncTickInFlight) {
			new Notice(
				'Plaud importer: auto-sync or a background import is running. Try again shortly.',
			);
			return;
		}
		// The imported-note index reads frontmatter from the metadata cache. While
		// Obsidian is still parsing the output folder (startup, a large sync or
		// git pull) it is incomplete and every recording would look new.
		if (outputFolderCacheIsCold(this.app, this.settings.outputFolder)) {
			new Notice(
				'Plaud importer: still loading notes. Try the import again in a moment.',
			);
			return;
		}
		// Mark the modal open for its whole lifetime so a background auto-sync
		// tick does not start alongside a manual import. Cleared from onClosed
		// below. Uses its own flag (not the tick's) so the two never clobber.
		this.importModalOpen = true;
		const client = this.client;
		const focusWait = new AbortController();
		this.importFocusWait = focusWait;
		void focusMainWindow(focusWait.signal)
			.then((mainActive) => {
				if (this.importFocusWait === focusWait)
					this.importFocusWait = null;
				// The plugin may have unloaded during the focus wait.
				if (this.disposed) {
					this.importModalOpen = false;
					return;
				}
				// Opening anywhere else would tie the import to a window that
				// closes it when it closes.
				if (!mainActive) {
					this.importModalOpen = false;
					new Notice(
						'Plaud importer: switch to the main Obsidian window, then start the import again.',
					);
					return;
				}
				this.openImportModal(client);
			})
			.catch((err: unknown) => {
				// onClosed never fires for a modal that failed to open; release
				// the flag so a background tick is not blocked forever.
				this.importModalOpen = false;
				console.error(
					'Plaud importer: could not open the import window',
					err,
				);
				new Notice(
					'Plaud importer: could not open the import window. See the developer console for details.',
				);
			});
	}

	private openImportModal(client: PlaudClient): void {
		// Snapshot settings at invocation time (via buildImportRuntimeOptions,
		// the same builder the headless auto-sync path uses) so changes in the
		// settings tab take effect on the next click without reinstantiation.
		new ImportModal(
			this.app,
			client,
			{
				...this.buildImportRuntimeOptions(),
				// Single-source the routing decision with reconnectFromNotice
				// (issue #78): a browser/bookmarklet (SSO) session must not be
				// pushed at the embedded email window on auth-error screens.
				prefersSsoReauth: !this.reconnectPrefersWindow(),
				// The 4.0 list never includes trash, so its Trashed filter
				// would do nothing.
				trashListed: !this.usesV4Portal(),
				// After a successful in-modal re-auth, clear any auth pause so
				// background sync resumes without waiting for the settings tab.
				onReauth: async () => {
					// The modal only needs to know whether to carry on, and
					// reauthenticate has already explained any failure it can.
					const captured =
						(await this.reauthenticate()) === 'captured';
					if (captured) this.resumeAutoSyncIfPaused();
					return captured;
				},
				onReauthSso: {
					setupBookmark: () => {
						void this.openBookmarkSetupPage();
					},
					signIn: () => {
						new BrowserSignInModal(this.app, () =>
							this.openPlaudInBrowser(),
						).open();
					},
					pasteToken: async () => {
						const ok = await this.pasteTokenFromClipboard();
						if (ok) this.resumeAutoSyncIfPaused();
						return ok;
					},
				},
				onClosed: () => {
					this.importModalOpen = false;
				},
				// Persist dialog filter toggles and ignore-set changes back to
				// settings so they survive reopen and auto-sync sees the updated
				// ignore set on its next tick. The modal owns its own in-memory
				// copy and calls this after each change.
				onViewStateChange: (patch) => {
					void this.applyImportViewState(patch);
				},
			},
			() => void this.openLibrary(),
		).open();
	}

	async loadSettings() {
		const stored =
			(await this.loadData()) as Partial<PlaudImporterSettings> | null;
		// Read the stored version BEFORE the merge: an existing pre-0.21.0
		// data.json has no settingsVersion field, and Object.assign would fill it
		// from DEFAULT_SETTINGS (1), hiding that a migration is due. An absent
		// field is version 0.
		const rawVersion = stored?.settingsVersion;
		// Treat a non-finite or non-numeric stored version as 0 (needs migration),
		// so a corrupted value cannot skip the migration and leave legacy tokens to
		// misrender under Moment. JSON parsing cannot itself produce NaN, but a
		// hand-edited file could carry a bad type; this is defense-in-depth.
		const storedVersion =
			typeof rawVersion === 'number' && Number.isFinite(rawVersion)
				? rawVersion
				: 0;
		// 0.32.0 removed the keepSessionAlive setting with the refresh
		// subsystem. Object.assign copies unknown stored keys through, so drop
		// the stale key here or it rides along in data.json forever.
		const merged: PlaudImporterSettings & { keepSessionAlive?: unknown } =
			Object.assign({}, DEFAULT_SETTINGS, stored ?? {});
		delete merged.keepSessionAlive;
		this.settings = merged;
		// The v4 scope fields come from user-editable data.json. A malformed
		// stored value (null, a number, an object) would survive the merge and
		// then crash workspaceId.trim() / deviceId.length on every v4 request,
		// so coerce anything non-string back to empty here.
		if (typeof this.settings.plaudWorkspaceId !== 'string') {
			this.settings.plaudWorkspaceId = '';
		}
		if (typeof this.settings.plaudDeviceId !== 'string') {
			this.settings.plaudDeviceId = '';
		}
		// The device id lives in this device's localStorage. A data.json value
		// is from a version that synced it: adopt it once (right on the machine
		// that last signed in; elsewhere a fresh sign-in replaces it), and the
		// next save drops it from data.json.
		const localDeviceId: unknown = this.app.loadLocalStorage(
			DEVICE_ID_STORAGE_KEY,
		);
		if (typeof localDeviceId === 'string') {
			this.settings.plaudDeviceId = localDeviceId;
		} else if (this.settings.plaudDeviceId.length > 0) {
			this.app.saveLocalStorage(
				DEVICE_ID_STORAGE_KEY,
				this.settings.plaudDeviceId,
			);
		}
		// A cleared secret picker reports null; a data.json saved before that was
		// handled can carry it, and secretId.length would then crash.
		if (typeof this.settings.secretId !== 'string') {
			this.settings.secretId = '';
		}
		// Same for the version fields: an unknown value reads as the default
		// (auto, nothing detected), which falls back to the old inference.
		if (!isPlaudVersionOverride(this.settings.plaudVersionOverride)) {
			this.settings.plaudVersionOverride = 'auto';
		}
		if (!isPlaudVersion(this.settings.plaudDetectedVersion)) {
			this.settings.plaudDetectedVersion = '';
		}
		// The sign-in portal default moved alpha.plaud.ai, then beta.plaud.ai,
		// then web.plaud.ai. A stored value that still pins a retired default (or
		// is malformed) moves to the current one; a custom portal is kept. Only
		// the next sign-in reads it.
		this.settings.signInPortalUrl = migrateSignInPortalUrl(
			this.settings.signInPortalUrl,
		);
		// And the API host: a session captured on the retiring beta portal
		// moves off Plaud's pre-release servers to production without a new
		// sign-in (see migrateApiBaseUrl for why that is safe).
		this.settings.apiBaseUrl = migrateApiBaseUrl(this.settings.apiBaseUrl);
		// Auto-sync's older-recordings setting and watermark come from editable
		// data.json: an unknown policy reads as the default (ask), and a watermark
		// that is not a finite number restarts from the vault's newest marker.
		if (!isOlderRecordingsPolicy(this.settings.autoSyncOlderRecordings)) {
			this.settings.autoSyncOlderRecordings = 'ask';
		}
		if (
			typeof this.settings.autoSyncWatermarkMs !== 'number' ||
			!Number.isFinite(this.settings.autoSyncWatermarkMs)
		) {
			this.settings.autoSyncWatermarkMs = null;
		}
		if (!isLibraryQueue(this.settings.libraryImportQueue)) {
			this.settings.libraryImportQueue = null;
		}
		this.librarySecretId = this.settings.secretId;
		// Repair a hand-edited or unknown transcript placement to the default, so
		// the dropdown and the writer agree on what is in effect.
		if (!isTranscriptPlacement(this.settings.transcriptPlacement)) {
			this.settings.transcriptPlacement = 'heading';
		}
		// Repair a blank stored output folder back to the default. The
		// declarative control can persist an empty string; consumers expect a
		// non-empty folder name.
		if (
			typeof this.settings.outputFolder !== 'string' ||
			this.settings.outputFolder.trim().length === 0
		) {
			this.settings.outputFolder = 'Plaud';
		}
		// Repair a hand-edited or malformed replacement character back to the
		// default dash, so every consumer (imports and the rename command) gets a
		// safe single character. The settings UI validates on entry, but data.json
		// could carry anything; an unsafe value (e.g. "/") would otherwise let
		// sanitizing produce a path separator. NoteWriter also guards defensively.
		if (
			typeof this.settings.forbiddenCharReplacement !== 'string' ||
			!isValidReplacementChar(this.settings.forbiddenCharReplacement)
		) {
			this.settings.forbiddenCharReplacement = '-';
		}
		// Repair a hand-edited or synced fallbackTimezone. It must be a string, and
		// if non-empty an IANA zone Intl recognizes; anything else resets to '' (use
		// the device zone) so a bad value cannot silently misdate the rare recording
		// that falls back to it. The settings UI validates on entry, but data.json
		// could carry a non-string, padded, or invalid value. The value is trimmed
		// so a padded-but-valid zone is normalized rather than rejected.
		if (typeof this.settings.fallbackTimezone !== 'string') {
			this.settings.fallbackTimezone = '';
		} else {
			const tz = this.settings.fallbackTimezone.trim();
			this.settings.fallbackTimezone =
				tz === '' || zoneOffsetMinutes(new Date(), tz) !== null
					? tz
					: '';
		}
		// v1 (issue #30): the date-template engine moved from bespoke lowercase
		// tokens to real Moment. Rewrite the two stored templates once, output-
		// preserving (see migrateLegacyDateTemplate), so an existing install's
		// filenames and folders do not change. Gated on an EXISTING install
		// (stored data present) so a fresh install writes nothing at startup: its
		// templates are already the Moment defaults, and skipping the save avoids
		// an unnecessary write and a load-time failure if saveData throws.
		if (stored !== null && storedVersion < 1) {
			this.settings.noteNameTemplate = migrateLegacyDateTemplate(
				this.settings.noteNameTemplate,
			);
			this.settings.subfolderTemplate = migrateLegacyDateTemplate(
				this.settings.subfolderTemplate,
			);
		}
		// v2 (issue #87): the sign-in partition is now derived from the vault's
		// own id, so a session captured before this upgrade sits in the old
		// installation-wide partition and this vault's renewal cannot see it.
		// Nothing is migrated between partitions, deliberately: two vaults holding
		// copies of one refresh token is one session in two jars, not two, and the
		// first to rotate would invalidate the other, reproducing the very bug
		// this change fixes. So the user signs in once more, per vault.
		//
		// Only vaults that HAD a window session are affected. SSO and bookmarklet
		// captures never populated a partition, and a vault with no stored
		// credential has nothing to lose, so neither gets a notice about a change
		// they cannot perceive. The flag is consumed at layout-ready rather than
		// shown here: loadSettings runs during onload, before the workspace can
		// render a Notice.
		if (stored !== null && storedVersion < 2) {
			this.perVaultSignInNoticePending =
				this.settings.signInMethod === 'window' &&
				this.settings.secretId.length > 0;
		}
		// One write covers every migration above, so an install arriving from
		// version 0 does not pay two saves.
		if (stored !== null && storedVersion < CURRENT_SETTINGS_VERSION) {
			this.settings.settingsVersion = CURRENT_SETTINGS_VERSION;
			await this.saveSettings();
		}
	}

	// Shown once per vault, at layout-ready, after the #87 partition change moved
	// where this vault's sign-in lives. Set by loadSettings' v2 migration.
	private perVaultSignInNoticePending = false;

	private notePerVaultSignInChange(): void {
		// Layout-ready can fire after the plugin was disabled (loadSettings runs
		// during onload and the callback is queued), and a notice from a
		// tearing-down plugin would outlive it on screen. Its neighbours in the
		// same callback guard on `disposed` for the same reason.
		//
		// Losing the notice here is accepted, not recovered: settingsVersion was
		// already written as 2, so a later enable reads a migrated install and
		// never re-arms this. The window is "disabled within a moment of the first
		// load after upgrading", and the cost is a heads-up the user does not see;
		// the behavior it describes is unaffected, and they still learn they need
		// to sign in from the reconnect prompt. Persisting a second flag purely to
		// survive that window would put a settings key on disk forever to protect
		// one cosmetic message.
		if (this.disposed) return;
		if (!this.perVaultSignInNoticePending) return;
		this.perVaultSignInNoticePending = false;
		new Notice(
			"Plaud sign-ins are now separate for each vault, so vaults no longer interrupt each other's sessions. Sign in again in this vault when convenient.",
			15000,
		);
	}

	async saveSettings() {
		await this.persistSettings(this.settings);
		if (this.settings.secretId !== this.librarySecretId) {
			// Another linked secret may be another account: read the list again.
			this.librarySecretId = this.settings.secretId;
			this.resetLibraryScan();
		} else {
			// The ignore list and source filter change what the library shows.
			this.notifyLibrary();
		}
	}

	// Every settings write goes through here: the device id goes to this
	// device's localStorage, everything else to data.json. An empty id is
	// stored as '' rather than removed, so a legacy id that an older version
	// on another device syncs back into data.json is never adopted again.
	private async persistSettings(data: PlaudImporterSettings): Promise<void> {
		const { plaudDeviceId, ...synced } = data;
		await this.saveData(synced);
		this.app.saveLocalStorage(DEVICE_ID_STORAGE_KEY, plaudDeviceId);
	}

	/**
	 * Persist a change to the import dialog's view state (the filter-bar toggles
	 * and the ignore set). Called by the modal after every toggle so the choice
	 * survives reopen and a background auto-sync tick, which reads
	 * `settings.ignoredRecordingIds` fresh each run, honors the updated ignore
	 * set. Stores a fresh plain-string array for the ignore set so the module-
	 * level DEFAULT_SETTINGS array is never mutated by reference.
	 */
	private async applyImportViewState(
		patch: ImportViewStatePatch,
	): Promise<void> {
		if (patch.showTrashedRecordings !== undefined) {
			this.settings.showTrashedRecordings = patch.showTrashedRecordings;
		}
		if (patch.hideProcessedRecordings !== undefined) {
			this.settings.hideProcessedRecordings =
				patch.hideProcessedRecordings;
		}
		if (patch.hideUpdatesRecordings !== undefined) {
			this.settings.hideUpdatesRecordings = patch.hideUpdatesRecordings;
		}
		if (patch.hideIgnoredRecordings !== undefined) {
			this.settings.hideIgnoredRecordings = patch.hideIgnoredRecordings;
		}
		if (patch.ignoredRecordingIds !== undefined) {
			this.settings.ignoredRecordingIds = [...patch.ignoredRecordingIds];
		}
		await this.saveSettings();
	}

	// Returns the plugin to a pre-sign-in state for a clean re-authentication:
	// clears the embedded browser's Plaud session (so the next sign-in starts
	// logged out) and unlinks the stored token by clearing secretId. The secret
	// value itself stays in Obsidian's SecretStorage, which exposes no delete
	// API; unlinking secretId means the plugin no longer reads or sends it, so
	// the plugin is effectively signed out. Region (apiBaseUrl) is left as-is;
	// it re-detects on the next import. Returns whether the browser session was
	// cleared, so the caller can tell the user if only the token was unlinked.
	async clearSignIn(): Promise<{ sessionCleared: boolean }> {
		this.resetLibraryScan();
		let sessionCleared = false;
		try {
			// Explicit sign-out, so it also removes the pre-#87 shared leftover.
			// The reconnect path deliberately does not: see the note in
			// clearPlaudLoginSession about not signing out a sibling vault as a
			// side effect of one vault recovering.
			sessionCleared = await clearPlaudLoginSession(this.app, {
				includeLegacyShared: true,
			});
		} catch (err) {
			console.error(
				'Plaud importer: failed to clear sign-in browser session',
				err,
			);
		}
		// Wipe the stored token value(s). Obsidian's SecretStorage exposes no
		// delete call (only set/get/list), so the secret entry itself cannot be
		// removed; blanking the value is the most thorough removal available. The
		// legacy refresh token is blanked too so no credential outlives sign-out.
		for (const id of new Set([
			this.settings.secretId,
			CAPTURED_SECRET_ID,
			CAPTURED_REFRESH_SECRET_ID,
			LEGACY_REFRESH_SECRET_ID,
		])) {
			if (id.length > 0) {
				try {
					this.app.secretStorage.setSecret(id, '');
				} catch (err) {
					console.error(
						'Plaud importer: failed to blank secret',
						err,
					);
				}
			}
		}
		this.settings.secretId = '';
		// Clear the captured v4 workspace scope too. Otherwise a signed-out
		// session still reads as being on the new portal (usesV4Portal) and a
		// later sign-in to a prod account would be misrouted to the v4 client by
		// the stale workspace id. Sign-out is the clean-slate boundary; a v4
		// reconnect that carries no scope keeps its scope via commitCapturedToken.
		this.settings.plaudWorkspaceId = '';
		this.settings.plaudDeviceId = '';
		// The detected platform belonged to the cleared account. The next
		// sign-in detects its own. A pinned override is a user preference and
		// stays.
		this.settings.plaudDetectedVersion = '';
		// A cleared plugin has no session, so there is no sign-in method to route
		// a Reconnect from until the next capture records one. The warn stamp
		// resets too: the next credential deserves its own warning.
		this.settings.signInMethod = '';
		this.settings.sessionWarnedForExpMs = 0;
		// A cleared session has nothing to refresh, and the next capture gets a
		// clean slate rather than inheriting this one's failure state.
		this.sessionRenewal.clearFailure();
		await this.saveSettings();
		this.sessionRenewal.reconcileExpiryWarning();
		this.sessionRenewal.reconcileRefresh();
		return { sessionCleared };
	}

	// Re-authenticates via the email/password login window and persists the
	// captured token with the FULL recipe: set the secret, link secretId, and
	// adopt the redirected region (apiBaseUrl) so a region-redirected user is not
	// stranded on a stale host. Shared by the settings tab and the import modal's
	// inline re-auth. Resolves "captured" once a token is stored, "closed" when
	// the user closed the window (or the login API is unavailable on this build)
	// and nothing is on screen, and "reported" when the failure has already been
	// named in a Notice here, so callers add consequences, never causes. On the
	// captured and closed paths it shows no Notice; each caller phrases its own.
	async reauthenticate(): Promise<ReauthOutcome> {
		// One sign-in window at a time. Concurrent windows share the same
		// Electron capture partition and would clobber each other's token
		// capture, so a second caller (a stacked notice, a repeated command)
		// no-ops with a hint instead of opening a rival window.
		if (this.reauthInFlight) {
			new Notice('Plaud sign-in is already open.');
			return 'reported';
		}
		// Both directions of this pairing have to be locked, not just one. The
		// refresh refuses to start under an open sign-in; this is the mirror.
		// Without it the sign-in window can capture the partition's CURRENT
		// localStorage, which still holds the near-expiry token, and store that
		// AFTER the refresh stored the fresh one, quietly putting the session
		// back where it was. The refresh's own supersede check cannot catch
		// this ordering, because at the moment it stores nothing has changed
		// yet. Seconds at most: the refresh POSTs are bounded by a 30s timeout.
		if (this.sessionRenewal.refreshInFlight) {
			new Notice(
				'Finishing a background session refresh. Try signing in again in a moment.',
			);
			return 'reported';
		}
		this.reauthInFlight = true;
		try {
			const result = await openPlaudLogin(this.app, {
				debugLogger: this.debugLogger,
				portalUrl: this.settings.signInPortalUrl,
			});
			if (result === null) {
				return 'closed';
			}
			// Do not persist a token onto a plugin that unloaded mid sign-in. A
			// torn-down plugin has no surface left to explain itself on, so this is
			// "closed" (say nothing) rather than "reported".
			if (this.disposed) {
				return 'closed';
			}
			// The window now hands back CANDIDATES, because Plaud's web app stopped
			// writing a single plain token: the live credential is nested beside a
			// refresh token the API answers -3901 to. Route them through the same
			// probe-and-select the deep link uses, so exactly one place decides
			// which credential is real. "window" is preserved as the recorded
			// sign-in method so Reconnect still reopens this surface.
			// The region the window discovered is HANDED DOWN, never written to
			// settings first. Writing it up front is what created the defect
			// this closes: a sign-in that then failed to store left the new host
			// in memory beside the OLD linked credential, and the next unrelated
			// settings save would persist that pairing and send the old token to
			// the wrong region. Unwinding it afterwards is worse, not better -
			// capture paths are not serialized, so a rollback here can undo a
			// deep-link or paste capture that completed while this one was
			// probing. Passing it down means the host lands in settings only
			// alongside a credential that actually stored, so there is no window
			// to unwind and nothing to race.
			const outcome = await this.captureStore.storeFirstWorkingCandidate(
				result.tokens,
				() => !this.disposed,
				'window',
				result.apiBaseUrl ?? undefined,
				// Committed atomically with the token/host by the store, so a
				// crash between writes can never pair a new token with a stale
				// scope. Nulls leave any prior scope intact.
				{
					workspaceId: result.workspaceId,
					deviceId: result.deviceId,
				},
				// The v4 workspace refresh token(s) the window read. The store
				// keeps the one whose wid matches the selected WT and clears the
				// secret when none matches (a v3/prod window sign-in), so a stale
				// single-use WRT never lingers.
				result.refreshTokens,
			);
			if (!outcome.stored) {
				// An empty message means the plugin unloaded or a newer sign-in owns
				// the credential; nothing is on screen, so the caller's own wording is
				// all the user would see. Otherwise the reason has just been named and
				// the caller must not talk over it.
				if (outcome.message.length > 0) {
					new Notice(outcome.message);
					return 'reported';
				}
				return 'closed';
			}
			// The workspace/device were committed to settings atomically with the
			// token by storeFirstWorkingCandidate above (via the store's own
			// saveData batch), so there is nothing to persist here. The live
			// client reads host + scope from settings via providers.
			//
			// But the client CLASS is fixed at construction, so if this capture
			// flipped the portal (e.g. a fresh install signing in to the new
			// portal for the first time, or an account that just moved to v4),
			// rebuild it so imports and auto-sync use the right client at once,
			// with no reload.
			if (this.usesV4Portal() !== this.clientIsV4) {
				this.buildClient();
			}
			return 'captured';
		} finally {
			this.reauthInFlight = false;
		}
	}

	// Reads a token from the clipboard and stores it via storeAccessToken,
	// showing the same guidance Notices the settings paste button uses. Returns
	// true on success. Shared by the settings tab and the modal's SSO expander;
	// the success Notice is left to each caller.
	async pasteTokenFromClipboard(
		// Re-checked AFTER the (possibly slow) clipboard read, right before the
		// store: a caller whose context can go stale mid-read (the reconnect
		// modal, which may be cancelled while a newer sign-in stores its own
		// token) passes a guard so a stale paste can never overwrite the newer
		// credential. Callers with no such window keep the default.
		canStore: () => boolean = () => true,
	): Promise<boolean> {
		let text = '';
		try {
			text = await navigator.clipboard.readText();
		} catch (err) {
			console.error('Plaud importer: clipboard read failed', err);
			new Notice(
				'Could not read the clipboard. Copy the line the bookmark showed in your browser, then try again.',
			);
			return false;
		}
		if (!canStore()) {
			return false;
		}
		// The bookmarklet's fallback offers the whole deep link, so a paste can
		// carry several candidates and gets the same probe-and-select treatment
		// the deep link does. A bare token still works and, when it is the only
		// candidate, still stores even if Plaud cannot be reached, so this path
		// keeps the behavior it had before 0.35.0.
		const candidates = parseClipboardTokens(text);
		if (candidates.length === 0) {
			new Notice(
				'The clipboard did not hold a valid token. Make sure you are signed in, then click the bookmarklet and copy what it shows.',
			);
			return false;
		}
		// The v4 host, when the pasted whole deep link carried it. The workspace
		// comes from the token, so this is the only scope the paste must carry.
		const host = parseClipboardV4Host(text);
		// The v4 refresh token(s), when the pasted whole deep link carried them.
		const refreshCandidates = parseClipboardRefreshCandidates(text);
		// The same guard again, because the probe between here and the store is
		// a second, longer chance for this paste to go stale.
		const result = await this.captureStore.storeFirstWorkingCandidate(
			candidates,
			canStore,
			'browser',
			host.length > 0 ? host : undefined,
			{},
			refreshCandidates,
		);
		if (result.stored && this.usesV4Portal() !== this.clientIsV4) {
			// A v4 token flips the portal; rebuild so the v4 client runs at once.
			this.buildClient();
		}
		if (!result.stored && result.message.length > 0) {
			new Notice(result.message);
		}
		return result.stored;
	}

	// Opens the Plaud web app in the system browser for the browser-based
	// sign-in flow. Google and Apple SSO complete there because it is a real
	// browser, not an embedded webview. Uses the configured sign-in portal so
	// the browser opens the same app as the embedded sign-in window.
	openPlaudInBrowser(): void {
		const portal =
			this.settings.signInPortalUrl.trim().length > 0
				? this.settings.signInPortalUrl
				: PLAUD_WEB_URL;
		window.open(portal, '_blank');
	}

	// Writes the one-time bookmark-setup page to a temp file and opens it in the
	// system browser, where the user drags the bookmarklet onto their bookmarks
	// bar. Falls back to copying the bookmarklet if Node/Electron APIs are
	// unavailable (e.g. a hardened build), so the manual path still works.
	async openBookmarkSetupPage(): Promise<void> {
		const req = window.require;
		if (typeof req !== 'function') {
			void copyToClipboard(
				buildSignInBookmarklet(this.app.vault.getName()),
				() => {
					new Notice(
						'Bookmarklet copied. Make a new bookmark and paste it into the address field.',
					);
				},
			);
			return;
		}
		try {
			const os = req('os') as { tmpdir(): string };
			const fs = req('fs') as {
				writeFileSync(path: string, data: string): void;
			};
			const pathMod = req('path') as {
				join(...parts: string[]): string;
			};
			const file = pathMod.join(
				os.tmpdir(),
				'plaud-importer-bookmark.html',
			);
			fs.writeFileSync(file, bookmarkSetupHtml(this.app.vault.getName()));
			const shell = (
				req('electron') as {
					shell?: { openPath(path: string): Promise<string> };
				}
			).shell;
			if (shell && typeof shell.openPath === 'function') {
				await shell.openPath(file);
			} else {
				window.open('file:///' + file.replace(/\\/g, '/'), '_blank');
			}
		} catch (err) {
			console.error('Plaud importer: bookmark setup page failed', err);
			new Notice(
				'Could not open the setup page. Copy the bookmarklet and add it as a bookmark manually.',
			);
		}
	}

	// Handles obsidian://plaud-importer-token deep links from the browser
	// sign-in bookmarklet. Reads the 0.35.0 `tokens` candidate list and the
	// legacy single `token` parameter, so a bookmark the user has not re-added
	// keeps working.
	private async handleTokenDeepLink(
		params: ObsidianProtocolData,
	): Promise<void> {
		const candidates = parseTokenCandidates(params);
		if (candidates.length === 0) {
			new Notice('Plaud sign-in link contained no token.');
			return;
		}
		// The v4 API host the browser session resolved, when the bookmarklet
		// carried it. A v4 token embeds its own workspace, so the host is the
		// only scope the deep link must carry; empty on the v3 path.
		const host = parseV4Host(params);
		// The v4 refresh token(s) the bookmarklet carried, for background renewal.
		const refreshCandidates = parseRefreshCandidates(params);
		// A deep link is one of the browser-reconnect return channels: when that
		// flow is waiting, deliver against it (serialized with the paste button
		// via deliveryInFlight) and run its full follow-through: resume, close
		// the modal, continuation, with its "Plaud reconnected." notice
		// (issue #75). The flow is snapshotted BEFORE the async store so a slow
		// store can never complete a different, newer flow.
		const flow = this.browserReconnect;
		if (flow !== null) {
			if (flow.deliveryInFlight) {
				// The paste button is mid-store for this flow; let it finish.
				return;
			}
			flow.deliveryInFlight = true;
			let result = { stored: false, message: '' };
			try {
				// Probing is several round-trips, so this delivery can outlive
				// its own flow. Refuse the store only when a DIFFERENT flow has
				// taken ownership meanwhile: that is the ABA case where a stale
				// delivery would clobber a newer sign-in's token. A flow that
				// was merely cancelled (nothing owns sign-in now) still stores,
				// which is the behavior every release before 0.35.0 had: the
				// user did just sign in, and the fall-through below reports it.
				result = await this.captureStore.storeFirstWorkingCandidate(
					candidates,
					() =>
						this.browserReconnect === null ||
						this.browserReconnect === flow,
					'browser',
					host.length > 0 ? host : undefined,
					{},
					refreshCandidates,
				);
				if (result.stored) {
					// A v4 token flips the portal; rebuild so the v4 client runs
					// without a reload (the workspace comes from the token).
					if (this.usesV4Portal() !== this.clientIsV4) {
						this.buildClient();
					}
					const done = await this.completeBrowserReconnect(flow);
					if (done) {
						return;
					}
					// The flow was cancelled while the store ran; the token is
					// saved anyway, so fall through to the plain-path handling.
				} else {
					if (result.message.length > 0) {
						new Notice(result.message);
					}
					return;
				}
			} finally {
				flow.deliveryInFlight = false;
			}
			if (this.disposed) {
				return;
			}
			this.resumeAutoSyncIfPaused();
			new Notice(result.message);
			return;
		}
		const result = await this.captureStore.storeFirstWorkingCandidate(
			candidates,
			() => true,
			'browser',
			host.length > 0 ? host : undefined,
			{},
			refreshCandidates,
		);
		if (result.stored) {
			// A v4 token flips the portal; rebuild so the v4 client runs without
			// a reload (the workspace comes from the token).
			if (this.usesV4Portal() !== this.clientIsV4) {
				this.buildClient();
			}
			// Outside the reconnect flow a fresh token still means the session
			// is back; a paused auto-sync should not wait for its next trigger.
			this.resumeAutoSyncIfPaused();
		}
		// An empty message means the plugin unloaded mid-probe; say nothing.
		if (result.message.length > 0) {
			new Notice(result.message);
		}
	}
}
