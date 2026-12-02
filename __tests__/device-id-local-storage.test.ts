/**
 * plaudDeviceId is per-device state: Plaud issues it per sign-in window and
 * each machine keeps its own tokens. It must live in this vault's localStorage,
 * never in data.json, or a vault synced between machines carries one machine's
 * id to the others and breaks their session renewal.
 */
import { Notice, TFile } from './__mocks__/obsidian';
import PlaudImporterPlugin from '../main';

const KEY = 'plaud-importer-device-id';

function harness(local: Record<string, unknown>, stored: object) {
	const app = {
		loadLocalStorage: (key: string): unknown => local[key] ?? null,
		saveLocalStorage: (key: string, data: unknown): void => {
			if (data === null) delete local[key];
			else local[key] = data;
		},
	};
	const plugin = new PlaudImporterPlugin(app as never, {} as never);
	const written: object[] = [];
	plugin.loadData = () => Promise.resolve(stored);
	plugin.saveData = (data: object) => {
		written.push(data);
		return Promise.resolve();
	};
	return { plugin, local, written };
}

describe('plaudDeviceId storage', () => {
	it('uses this device id over a synced data.json id', async () => {
		const h = harness(
			{ [KEY]: 'this-machine' },
			{ settingsVersion: 99, plaudDeviceId: 'other-machine' },
		);
		await h.plugin.loadSettings();
		expect(h.plugin.settings.plaudDeviceId).toBe('this-machine');
		expect(h.local[KEY]).toBe('this-machine');
	});

	it('adopts a data.json id once when this device has none', async () => {
		const h = harness({}, { settingsVersion: 99, plaudDeviceId: 'legacy' });
		await h.plugin.loadSettings();
		expect(h.plugin.settings.plaudDeviceId).toBe('legacy');
		expect(h.local[KEY]).toBe('legacy');
	});

	it('keeps an empty id empty and stores nothing', async () => {
		const h = harness({}, { settingsVersion: 99 });
		await h.plugin.loadSettings();
		expect(h.plugin.settings.plaudDeviceId).toBe('');
		expect(KEY in h.local).toBe(false);
	});

	it('never writes the device id to data.json', async () => {
		const h = harness({}, { settingsVersion: 99 });
		await h.plugin.loadSettings();
		h.plugin.settings.plaudDeviceId = 'captured';
		await h.plugin.saveSettings();
		expect(h.written).toHaveLength(1);
		expect(h.written[0]).not.toHaveProperty('plaudDeviceId');
		expect(h.local[KEY]).toBe('captured');
	});

	it('stores a cleared device id as empty, not removed', async () => {
		const h = harness({ [KEY]: 'old' }, { settingsVersion: 99 });
		await h.plugin.loadSettings();
		h.plugin.settings.plaudDeviceId = '';
		await h.plugin.saveSettings();
		expect(h.local[KEY]).toBe('');
	});

	it('keeps a cleared id when another device syncs a legacy id back', async () => {
		const h = harness(
			{ [KEY]: '' },
			{ settingsVersion: 99, plaudDeviceId: 'older-machine' },
		);
		await h.plugin.loadSettings();
		expect(h.plugin.settings.plaudDeviceId).toBe('');
		expect(h.local[KEY]).toBe('');
	});
});

describe('import window and a cold metadata cache', () => {
	// The private members this test drives and reads.
	type Launchable = {
		launchImportModal(source: 'command' | 'ribbon'): void;
		importModalOpen: boolean;
		openImportModal: (client: unknown) => void;
	};

	function launchWith(cache: object | null) {
		const file = Object.assign(new TFile(), { path: 'Plaud/a.md' });
		const plugin = Object.create(
			PlaudImporterPlugin.prototype,
		) as Launchable;
		const opened: unknown[] = [];
		Object.assign(plugin, {
			app: {
				vault: { getMarkdownFiles: () => [file] },
				metadataCache: { getFileCache: () => cache },
			},
			client: {},
			debugLogger: { enabled: false },
			importModalOpen: false,
			autoSyncTickInFlight: false,
			disposed: false,
			settings: { outputFolder: 'Plaud' },
			openImportModal: (client: unknown) => opened.push(client),
		});
		Notice.reset();
		plugin.launchImportModal('command');
		return { plugin, opened };
	}

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('refuses to open while notes are still loading', () => {
		const { plugin, opened } = launchWith(null);
		expect(plugin.importModalOpen).toBe(false);
		expect(opened).toHaveLength(0);
		expect(Notice.instances.map((n: Notice) => n.message)).toEqual([
			'Plaud importer: still loading notes. Try the import again in a moment.',
		]);
	});

	it('opens once the output folder is parsed', async () => {
		// The main window is already active, so the focus wait settles at once.
		const win = {};
		vi.stubGlobal('window', win);
		vi.stubGlobal('activeWindow', win);
		const { plugin, opened } = launchWith({ frontmatter: {} });
		expect(plugin.importModalOpen).toBe(true);
		await Promise.resolve();
		expect(opened).toHaveLength(1);
		expect(Notice.instances).toHaveLength(0);
	});
});
