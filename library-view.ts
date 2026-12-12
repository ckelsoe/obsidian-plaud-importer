// The Plaud library: a tab that lists every recording in Plaud, and every note
// whose recording is gone, with one status each. Status counts are filters;
// rows are grouped by month and a month's rows are drawn only when it is
// opened, so an account with thousands of recordings stays fast. Selected
// recordings import in the background (see the queue in main.ts).

import {
	debounce,
	getLanguage,
	ItemView,
	Notice,
	type WorkspaceLeaf,
} from 'obsidian';
import {
	formatDuration,
	type buildSourceFilter,
	type ImportedIndex,
	type Recording,
	type RecordingId,
} from 'obsidian-recording-importer-core';
import {
	classifyLibrary,
	countByStatus,
	filterLibrary,
	groupByMonth,
	IMPORTABLE,
	LIBRARY_STATUSES,
	type LibraryEntry,
	type LibraryGroup,
	type LibraryStatus,
} from './library-model';

export const LIBRARY_VIEW_TYPE = 'plaud-importer-library';

export interface LibraryScan {
	readonly recordings: readonly Recording[];
	readonly at: Date;
}

export interface LibraryHost {
	/** This session's last scan, or null before the first. */
	cachedScan(): LibraryScan | null;
	/** Changes when the sign-in changes and the cached list is dropped. */
	scanGeneration(): number;
	/** Read the whole list from Plaud. `onProgress` gets the count so far. */
	scan(onProgress: (count: number) => void): Promise<LibraryScan>;
	/** Null while Obsidian is still reading the notes. */
	buildIndex(): ImportedIndex | null;
	ignoredIds(): ReadonlySet<RecordingId>;
	sourceFilter(): ReturnType<typeof buildSourceFilter>;
	sourceLabel(recording: Recording): string;
	formatWhen(recording: Recording): string;
	/** The capture day as `YYYY-MM-DD`, in the zone `formatWhen` uses. */
	captureDay(recording: Recording): string;
	describeError(err: unknown): string;
	setIgnored(id: RecordingId, ignored: boolean): Promise<void>;
	importInBackground(recordings: readonly Recording[]): void;
	openNote(path: string): void;
	/** Calls `listener` when imports or settings change what the view shows. */
	onChange(listener: () => void): () => void;
	/** A status to filter by when the view opens, set by the caller that opened it. */
	takeInitialStatus(): LibraryStatus | null;
}

const LABELS = new Map(LIBRARY_STATUSES.map((s) => [s.status, s.label]));

export class LibraryView extends ItemView {
	private entries: LibraryEntry[] = [];
	private readonly statuses = new Set<LibraryStatus>();
	private query = '';
	private from: string | undefined;
	private to: string | undefined;
	private source = '';
	private readonly selected = new Set<string>();
	private readonly openGroups = new Set<string>();
	private scanning = false;
	// The host's scan generation when this view last read the list.
	private scannedGeneration = -1;
	private message = '';
	// The scan on screen when a refresh failed; a newer one (a background
	// import reads the list too) makes that error stale.
	private failedOver: LibraryScan | null | undefined = undefined;
	private unsubscribe: (() => void) | null = null;
	private chipsEl: HTMLElement | null = null;
	private selectionEl: HTMLElement | null = null;
	private listEl: HTMLElement | null = null;
	private headerInfoEl: HTMLElement | null = null;

	constructor(
		leaf: WorkspaceLeaf,
		private readonly host: LibraryHost,
	) {
		super(leaf);
	}

	getViewType(): string {
		return LIBRARY_VIEW_TYPE;
	}

	getDisplayText(): string {
		return 'Plaud library';
	}

	getIcon(): string {
		return 'library';
	}

	// Notes written, edited or removed, and setting changes, arrive in bursts
	// (a batch writes ten notes): recompute once they settle.
	private readonly reclassifySoon = debounce(
		() => this.reclassify(),
		1000,
		true,
	);

	onOpen(): Promise<void> {
		this.unsubscribe = this.host.onChange(() => this.reclassifySoon());
		this.registerEvent(
			this.app.metadataCache.on('changed', () => this.reclassifySoon()),
		);
		this.registerEvent(
			this.app.vault.on('delete', () => this.reclassifySoon()),
		);
		this.registerEvent(
			this.app.vault.on('rename', () => this.reclassifySoon()),
		);
		this.applyInitialStatus();
		this.renderFrame();
		// Not awaited: a tab restored at startup must finish opening before
		// Obsidian reports the layout ready, and the scan waits for that.
		if (this.host.cachedScan() === null) void this.runScan();
		else this.reclassify();
		return Promise.resolve();
	}

	async onClose(): Promise<void> {
		this.reclassifySoon.cancel();
		this.unsubscribe?.();
		this.unsubscribe = null;
		await Promise.resolve();
	}

	/** Show only one status, for a caller that opened the view for it. */
	showStatus(status: LibraryStatus): void {
		this.statuses.clear();
		this.statuses.add(status);
		this.renderChips();
		this.renderList();
	}

	private applyInitialStatus(): void {
		const status = this.host.takeInitialStatus();
		if (status !== null) this.statuses.add(status);
	}

	private async runScan(): Promise<void> {
		if (this.scanning) return;
		this.scanning = true;
		this.scannedGeneration = this.host.scanGeneration();
		this.message = 'Loading recordings from Plaud...';
		this.renderList();
		try {
			await this.host.scan((count) => {
				this.message = `Loading recordings from Plaud: ${count} so far...`;
				this.renderList();
			});
			this.message = '';
			this.failedOver = undefined;
		} catch (err) {
			this.message = `Could not load the library. ${this.host.describeError(err)}`;
			this.failedOver = this.host.cachedScan();
		} finally {
			this.scanning = false;
		}
		this.reclassify();
	}

	/** Recompute every status from the scan, the vault and the settings. */
	private reclassify(): void {
		const scan = this.host.cachedScan();
		if (scan === null) {
			// The sign-in changed since this view read the list (even an empty
			// list or a failed read): drop the old rows now, and read the list
			// again once any refresh still running for the old sign-in ends.
			if (this.scannedGeneration !== this.host.scanGeneration()) {
				this.entries = [];
				this.selected.clear();
				this.renderChips();
				if (!this.scanning) {
					void this.runScan();
					return;
				}
			}
			this.renderList();
			return;
		}
		const index = this.host.buildIndex();
		if (index === null) {
			// Notes just written are not read yet: keep the last list and try
			// again shortly. Only an empty view needs to say why it waits.
			if (this.entries.length === 0) {
				this.message =
					'Obsidian is still reading your notes. The library shows when it is done.';
				this.renderList();
			}
			this.reclassifySoon();
			return;
		}
		if (
			!this.scanning &&
			(this.message.startsWith('Obsidian is still') ||
				(this.failedOver !== undefined && this.failedOver !== scan))
		) {
			this.message = '';
			this.failedOver = undefined;
		}
		// A cached list always belongs to the current sign-in (a change drops
		// it), so rows built from it are current.
		this.scannedGeneration = this.host.scanGeneration();
		this.entries = classifyLibrary(
			scan.recordings,
			index,
			this.host.ignoredIds(),
			this.host.sourceFilter(),
		);
		const importable = new Set(
			this.entries
				.filter((e) => IMPORTABLE.has(e.status))
				.map((e) => e.key),
		);
		for (const key of this.selected) {
			if (!importable.has(key)) this.selected.delete(key);
		}
		this.renderChips();
		this.renderList();
	}

	private renderFrame(): void {
		const root = this.contentEl;
		root.empty();
		root.addClass('plaud-importer-library');

		const header = root.createDiv({ cls: 'plaud-importer-library-header' });
		this.headerInfoEl = header.createDiv({
			cls: 'plaud-importer-library-info',
			text: 'Plaud library',
		});
		const refresh = header.createEl('button', { text: 'Refresh' });
		refresh.addEventListener('click', () => void this.runScan());

		this.chipsEl = root.createDiv({ cls: 'plaud-importer-library-chips' });

		const filters = root.createDiv({
			cls: 'plaud-importer-library-filters',
		});
		const search = filters.createEl('input', {
			type: 'search',
			attr: {
				placeholder: 'Search titles',
				'aria-label': 'Search titles',
			},
		});
		const applySearch = debounce(
			() => {
				this.query = search.value;
				this.renderList();
			},
			250,
			true,
		);
		search.addEventListener('input', applySearch);
		const dateInput = (
			label: string,
			set: (day: string | undefined) => void,
		) => {
			const wrap = filters.createEl('label', {
				cls: 'plaud-importer-library-date',
				text: `${label} `,
			});
			const input = wrap.createEl('input', { type: 'date' });
			input.addEventListener('change', () => {
				// A date input gives YYYY-MM-DD, or '' when cleared.
				set(input.value.length > 0 ? input.value : undefined);
				this.renderList();
			});
		};
		dateInput('From', (d) => (this.from = d));
		dateInput('To', (d) => (this.to = d));
		const sourceSelect = filters.createEl('select', {
			cls: 'dropdown',
			attr: { 'aria-label': 'Source' },
		});
		sourceSelect.addEventListener('change', () => {
			this.source = sourceSelect.value;
			this.renderList();
		});
		sourceSelect.addEventListener('focus', () => {
			const current = sourceSelect.value;
			sourceSelect.empty();
			sourceSelect.createEl('option', { text: 'All sources', value: '' });
			const labels = new Set<string>();
			for (const e of this.entries) {
				const label = this.labelOf(e);
				if (label.length > 0) labels.add(label);
			}
			for (const label of [...labels].sort()) {
				sourceSelect.createEl('option', { text: label, value: label });
			}
			sourceSelect.value = current;
		});
		sourceSelect.createEl('option', { text: 'All sources', value: '' });

		this.selectionEl = root.createDiv({
			cls: 'plaud-importer-library-selection',
		});
		this.listEl = root.createDiv({ cls: 'plaud-importer-library-list' });
	}

	private labelOf(entry: LibraryEntry): string {
		return entry.recording === undefined
			? ''
			: this.host.sourceLabel(entry.recording);
	}

	private renderChips(): void {
		const el = this.chipsEl;
		if (el === null) return;
		el.empty();
		const counts = countByStatus(this.entries);
		const chip = (text: string, active: boolean, onClick: () => void) => {
			const button = el.createEl('button', {
				text,
				cls: 'plaud-importer-library-chip',
				attr: { 'aria-pressed': String(active) },
			});
			if (active) button.addClass('is-active');
			button.addEventListener('click', onClick);
		};
		chip(`All ${this.entries.length}`, this.statuses.size === 0, () => {
			this.statuses.clear();
			this.renderChips();
			this.renderList();
		});
		for (const { status, label } of LIBRARY_STATUSES) {
			const count = counts.get(status) ?? 0;
			if (count === 0 && !this.statuses.has(status)) continue;
			chip(`${label} ${count}`, this.statuses.has(status), () => {
				if (this.statuses.has(status)) this.statuses.delete(status);
				else this.statuses.add(status);
				this.renderChips();
				this.renderList();
			});
		}
		const scan = this.host.cachedScan();
		this.headerInfoEl?.setText(
			scan === null
				? 'Plaud library'
				: `Plaud library, read ${scan.at.toLocaleTimeString(getLanguage(), { hour: 'numeric', minute: '2-digit' })}`,
		);
	}

	private visible(): LibraryEntry[] {
		return filterLibrary(
			this.entries,
			{
				statuses: this.statuses,
				query: this.query,
				from: this.from,
				to: this.to,
				source: this.source,
			},
			(e) => this.labelOf(e),
			(r) => this.host.captureDay(r),
		);
	}

	private renderSelection(visible: readonly LibraryEntry[]): void {
		const el = this.selectionEl;
		if (el === null) return;
		el.empty();
		const importable = visible.filter((e) => IMPORTABLE.has(e.status));
		el.createSpan({
			text: `${this.selected.size} selected`,
			cls: 'plaud-importer-library-selected-count',
		});
		const selectAll = el.createEl('button', {
			text: `Select all ${importable.length} to import`,
		});
		selectAll.disabled = importable.length === 0;
		selectAll.addEventListener('click', () => {
			for (const e of importable) this.selected.add(e.key);
			this.renderList();
		});
		const clear = el.createEl('button', { text: 'Clear selection' });
		clear.disabled = this.selected.size === 0;
		clear.addEventListener('click', () => {
			this.selected.clear();
			this.renderList();
		});
		const start = el.createEl('button', {
			text: 'Import selected in background',
			cls: 'mod-cta',
		});
		start.disabled = this.selected.size === 0;
		start.addEventListener('click', () => this.importSelected());
	}

	/** False when the rows on screen are from before a sign-in change. */
	private rowsAreCurrent(): boolean {
		return this.scannedGeneration === this.host.scanGeneration();
	}

	private importSelected(): void {
		if (!this.rowsAreCurrent()) return;
		const recordings = this.entries
			.filter((e) => this.selected.has(e.key))
			.map((e) => e.recording)
			.filter((r): r is Recording => r !== undefined);
		if (recordings.length === 0) return;
		this.host.importInBackground(recordings);
		this.selected.clear();
		new Notice(
			`Plaud import: ${recordings.length} ${recordings.length === 1 ? 'recording' : 'recordings'} queued. Progress shows in the status bar.`,
		);
		this.renderList();
	}

	private renderList(): void {
		const el = this.listEl;
		if (el === null) return;
		const scrollTop = this.contentEl.scrollTop;
		el.empty();
		this.drawList(el);
		this.contentEl.scrollTop = scrollTop;
	}

	private drawList(el: HTMLElement): void {
		if (this.message.length > 0) {
			el.createDiv({
				text: this.message,
				cls: 'plaud-importer-library-message',
			});
		}
		const visible = this.visible();
		this.renderSelection(visible);
		if (this.message.length === 0 && visible.length === 0) {
			el.createDiv({
				text:
					this.entries.length === 0
						? 'No recordings yet.'
						: 'No recordings match these filters.',
				cls: 'plaud-importer-library-message',
			});
			return;
		}
		for (const group of groupByMonth(visible, (r) =>
			this.host.captureDay(r),
		)) {
			this.renderGroup(el, group);
		}
	}

	private renderGroup(parent: HTMLElement, group: LibraryGroup): void {
		const details = parent.createEl('details', {
			cls: 'plaud-importer-library-group',
		});
		const name =
			group.month === undefined
				? 'Notes with no recording in Plaud'
				: new Intl.DateTimeFormat(getLanguage(), {
						month: 'long',
						year: 'numeric',
					}).format(group.month);
		details.createEl('summary', {
			text: `${name} (${group.entries.length})`,
		});
		const rows = details.createDiv({ cls: 'plaud-importer-library-rows' });
		let drawn = false;
		const draw = (): void => {
			if (drawn) return;
			drawn = true;
			for (const entry of group.entries) this.renderRow(rows, entry);
		};
		if (this.openGroups.has(group.key)) {
			details.open = true;
			draw();
		}
		details.addEventListener('toggle', () => {
			if (details.open) {
				this.openGroups.add(group.key);
				draw();
			} else {
				this.openGroups.delete(group.key);
			}
		});
	}

	private renderRow(parent: HTMLElement, entry: LibraryEntry): void {
		const row = parent.createDiv({ cls: 'plaud-importer-row' });
		const rec = entry.recording;
		if (IMPORTABLE.has(entry.status)) {
			const box = row.createEl('input', {
				type: 'checkbox',
				cls: 'plaud-importer-checkbox',
				attr: { 'aria-label': `Select ${entry.title}` },
			});
			box.checked = this.selected.has(entry.key);
			box.addEventListener('change', () => {
				if (box.checked) this.selected.add(entry.key);
				else this.selected.delete(entry.key);
				this.renderSelection(this.visible());
			});
		}
		const label = row.createDiv({ cls: 'plaud-importer-label' });
		const titleRow = label.createDiv({ cls: 'plaud-importer-title-row' });
		titleRow.createDiv({ text: entry.title, cls: 'plaud-importer-title' });
		titleRow.createSpan({
			text: LABELS.get(entry.status) ?? entry.status,
			cls: `plaud-importer-library-status plaud-importer-library-status-${entry.status}`,
		});
		if (rec !== undefined) {
			const parts = [
				this.host.formatWhen(rec),
				formatDuration(rec.durationSeconds),
				this.host.sourceLabel(rec),
			].filter((p) => p.length > 0);
			label.createDiv({
				text: parts.join('  ·  '),
				cls: 'plaud-importer-meta',
			});
		}

		const actions = row.createDiv({
			cls: 'plaud-importer-library-actions',
		});
		if (rec !== undefined && IMPORTABLE.has(entry.status)) {
			const button = actions.createEl('button', {
				text: entry.status === 'update' ? 'Update' : 'Import',
			});
			button.addEventListener('click', () => {
				if (!this.rowsAreCurrent()) return;
				this.host.importInBackground([rec]);
				new Notice(`Plaud import: "${entry.title}" queued.`);
			});
		}
		if (
			rec !== undefined &&
			(entry.status === 'missing' || entry.status === 'ignored')
		) {
			const ignored = entry.status === 'ignored';
			const button = actions.createEl('button', {
				text: ignored ? 'Stop ignoring' : 'Ignore',
			});
			button.addEventListener('click', () => {
				button.disabled = true;
				void this.host
					.setIgnored(rec.id, !ignored)
					.catch((err: unknown) => {
						new Notice(
							`Plaud library: could not save the ignore list. ${this.host.describeError(err)}`,
						);
					})
					// Redraw from the settings in memory either way, which also
					// gives the row a working button again.
					.finally(() => this.reclassify());
			});
		}
		const note = entry.note;
		if (note !== undefined) {
			const button = actions.createEl('button', { text: 'Open note' });
			button.addEventListener('click', () =>
				this.host.openNote(note.path),
			);
		}
	}
}
