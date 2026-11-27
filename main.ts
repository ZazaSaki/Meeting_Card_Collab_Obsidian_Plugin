import { App, Editor, Notice, EditorPosition, EditorSuggest, EditorSuggestContext, EditorSuggestTriggerInfo, ItemView, Plugin, PluginSettingTab, Setting, TAbstractFile, TFile, WorkspaceLeaf } from 'obsidian';
import { MarkdownParser, DEFAULT_PRIORITY_BEFORE_CITIES, DEFAULT_PRIORITY_AFTER_CITIES, DEFAULT_CITIES } from './src/topics/markdownParser';
import { MeetingComposerV2 } from './src/MeetingComposerV2';
import { renderCardHelp } from './src/views/help';
import { TopicIndex } from './src/topics/TopicIndex';
import { TopicsHost, VIEW_TYPE_RESULTS, VIEW_TYPE_TOPICS } from './src/topics/host';
import { TopicsSidebarView } from './src/topics/TopicsSidebarView';
import { TopicResultsView } from './src/topics/TopicResultsView';
import { PriorityLists, TopicQuery } from './src/topics/types';
import { CollabManager, CollabSettings, DEFAULT_COLLAB_SETTINGS } from './src/collab/CollabManager';
import { renderCollabSettings } from './src/collab/settingsTab';
import { describePreview, HeaderOps } from './src/sync/HeaderOps';
import { RenameHeadingModal } from './src/views/modals';
import { HeadingEntry } from './src/core/headingRename';

const MDParser = new MarkdownParser();

/** View ids used before the Topics sidebar existed; kept registered so old workspace layouts migrate. */
const LEGACY_VIEW_SEARCH = "example-view";
const LEGACY_VIEW_TREE = "file-view";

interface MeetingComposerSettings {
	MeenutesDir: string;
	/** Unused since results are shown in memory; kept so old settings files load unchanged. */
	OutputFileName: string;
	/** Old output folder. No longer written to, but still excluded from card indexing (it may hold an old output.md). */
	OutputDir: string;
	priorityBeforeCities: string[];
	cities: string[];
	priorityAfterCities: string[];
	autoComplete: boolean;
	autoReload: boolean;
	autoCardIds: boolean;
	processedRecallCloses: string[];
	recallClosedBy: string[];
	/** Folder for the default Sectors / Organizations / Important topics boards. */
	boardsFolder: string;
	/** Sync server / live collaboration (off by default). */
	collab: CollabSettings;
	/** Also log automatic ^card-id insertions in the change log. */
	logAutoIds: boolean;
	/** Ticket change propagation: auto / ask / off. */
	ticketPropagation: 'auto' | 'ask' | 'off';
}

const DEFAULT_SETTINGS: MeetingComposerSettings = {
	MeenutesDir: 'Atas',
	OutputFileName: 'output.md',
	OutputDir: 'Meeting_Composer_Search/',
	priorityBeforeCities: [...DEFAULT_PRIORITY_BEFORE_CITIES],
	cities: [...DEFAULT_CITIES],
	priorityAfterCities: [...DEFAULT_PRIORITY_AFTER_CITIES],
	autoComplete: true,
	autoReload: true,
	autoCardIds: true,
	processedRecallCloses: [],
	recallClosedBy: [],
	boardsFolder: 'Boards',
	collab: { ...DEFAULT_COLLAB_SETTINGS },
	logAutoIds: false,
	ticketPropagation: 'ask',
}

export default class MeetingComposerPlugin extends Plugin implements TopicsHost {
	settings!: MeetingComposerSettings;
	index!: TopicIndex;
	private reindexDebounce: number | null = null;
	v2!: MeetingComposerV2;
	collab!: CollabManager;
	headerOps!: HeaderOps;
	settingTab: MeetingComposerSettingTab | null = null;

	async onload() {
		await this.loadSettings();
		this.applyPriorityLists();

		this.index = new TopicIndex(this.app, MDParser, () => this.settings.MeenutesDir);
		this.app.workspace.onLayoutReady(() => void this.index.rebuild());

		this.registerView(VIEW_TYPE_TOPICS, (leaf) => new TopicsSidebarView(leaf, this));
		this.registerView(VIEW_TYPE_RESULTS, (leaf) => new TopicResultsView(leaf, this));
		this.registerView(LEGACY_VIEW_TREE, (leaf) => new LegacyView(leaf, LEGACY_VIEW_TREE, () => leaf.setViewState({ type: VIEW_TYPE_TOPICS, active: false })));
		this.registerView(LEGACY_VIEW_SEARCH, (leaf) => new LegacyView(leaf, LEGACY_VIEW_SEARCH, () => leaf.detach()));
		this.registerHoverLinkSource(VIEW_TYPE_RESULTS, { display: 'Meeting Composer results', defaultMod: true });

		this.addRibbonIcon("scroll-text", "Open Meeting Composer topics", () => void this.activateTopicsView());
		this.addCommand({ id: 'open-topics-sidebar', name: 'Open topics sidebar', callback: () => void this.activateTopicsView() });
		this.addCommand({
			id: 'search-topics',
			name: 'Search topics…',
			callback: async () => {
				const view = await this.activateTopicsView();
				view?.focusSearch();
			},
		});
		this.addCommand({ id: 'reload-topics', name: 'Reload minutes (rebuild topic tree)', callback: () => void this.index.rebuild() });

		this.settingTab = new MeetingComposerSettingTab(this.app, this);
		this.addSettingTab(this.settingTab);
		this.registerEditorSuggest(new TopicEditorSuggest(this.app, this));

		this.registerEvent(this.app.workspace.on('editor-change', (editor, info) => {
			if (!this.settings.autoReload) return;
			const file = info.file;
			if (!file || !this.inMinutes(file)) return;
			const line = editor.getLine(editor.getCursor().line);
			if (!/^#{1,6} .+/.test(line)) return;
			this.index.scheduleRebuild(1000);
		}));
		// files added / removed / renamed in the minutes folder change the tree too
		const onFileSetChange = (file: TAbstractFile, oldPath?: string) => {
			if (this.inMinutes(file) || (oldPath && oldPath.startsWith(this.minutesPrefix()))) this.index.scheduleRebuild(500);
		};
		this.app.workspace.onLayoutReady(() => {
			this.registerEvent(this.app.vault.on('create', f => onFileSetChange(f)));
			this.registerEvent(this.app.vault.on('delete', f => onFileSetChange(f)));
			this.registerEvent(this.app.vault.on('rename', (f, old) => onFileSetChange(f, old)));
		});

		// v2: cards, recalls, companion sidebar and .orgboard boards (additive)
		this.v2 = new MeetingComposerV2(this, () => ({
			minutesDir: this.settings.MeenutesDir,
			outputDir: this.settings.OutputDir,
			autoCardIds: this.settings.autoCardIds,
			processedRecallCloses: this.settings.processedRecallCloses,
			recallClosedBy: this.settings.recallClosedBy,
			priorityBefore: this.settings.priorityBeforeCities,
			cities: this.settings.cities,
			priorityAfter: this.settings.priorityAfterCities,
			boardsFolder: this.settings.boardsFolder,
			logAutoIds: this.settings.logAutoIds,
			ticketPropagation: this.settings.ticketPropagation,
		}), async ({ processed, closedBy }) => {
			this.settings.processedRecallCloses = processed;
			this.settings.recallClosedBy = closedBy;
			await this.saveSettings();
		});
		this.v2.load();

		// live sync with a Meeting Composer server (only active when turned on in settings)
		this.collab = new CollabManager({
			app: this.app,
			plugin: this,
			settings: () => this.settings.collab,
			save: () => this.saveSettings(),
			minutesDir: () => this.settings.MeenutesDir,
			topicLists: () => this.topicLists(),
			applyRemoteTopicLists: async lists => {
				await this.setTopicLists(lists, false);
				this.settingTab?.refreshTopicLists();
			},
		});
		this.collab.load();
		this.v2.collabHooks = {
			skipLine: (path, text, line) => this.collab.skipLine(path, text, line),
			isForeignRecall: (card, recall) => this.collab.isForeignRecall(card, recall),
			isRemoteChange: (before, after) => this.collab.isRemoteChange(before, after),
		};
		this.headerOps = new HeaderOps(this.app, this.v2.store, this.v2.mutator, {
			getLists: () => ({
				priorityBeforeCities: [...this.settings.priorityBeforeCities],
				cities: [...this.settings.cities],
				priorityAfterCities: [...this.settings.priorityAfterCities],
			}),
			saveLists: async lists => {
				await this.setTopicLists(lists);
				this.settingTab?.refreshTopicLists();
			},
			afterRename: () => this.index.rebuild(),
		});
	}

	/** Open the rename dialog for one heading path (settings → Headers). */
	promptRenameHeading(entry: HeadingEntry, onDone?: () => void) {
		const label = `${entry.segments.map(s => s.text).join(' › ')}  (H${entry.level}, ${entry.occurrences}× in ${entry.files.length} file${entry.files.length === 1 ? '' : 's'})`;
		new RenameHeadingModal(
			this.app,
			label,
			entry.text,
			async name => {
				const p = await this.headerOps.preview(entry.segments, name);
				const empty = p.plan.headings === 0 && p.plan.links === 0 && p.boards.length === 0 && p.lists.length === 0;
				return { text: describePreview(p), merges: p.plan.merges, empty };
			},
			async name => {
				const r = await this.headerOps.renameEverywhere(entry.segments, name);
				new Notice(`Renamed "${entry.text}" → "${name}": ${r.headings} heading(s) in ${r.files} file(s), ${r.links} link(s), ${r.boards} board(s)${r.lists.length ? ', topic lists updated' : ''}`, 8000);
				onDone?.();
			},
		).open();
	}

	private minutesPrefix(): string {
		return this.settings.MeenutesDir.replace(/\/+$/, '') + '/';
	}

	private inMinutes(file: TAbstractFile): boolean {
		return file instanceof TFile && file.extension === 'md' && file.path.startsWith(this.minutesPrefix());
	}

	/** The topic ordering (Settings → Topic ordering). */
	topicLists(): PriorityLists {
		return {
			priorityBeforeCities: [...this.settings.priorityBeforeCities],
			cities: [...this.settings.cities],
			priorityAfterCities: [...this.settings.priorityAfterCities],
		};
	}

	/** Change the topic ordering; `publish` shares it with the sync workspace (false for orderings received from it). */
	async setTopicLists(lists: PriorityLists, publish = true): Promise<void> {
		this.settings.priorityBeforeCities = [...lists.priorityBeforeCities];
		this.settings.cities = [...lists.cities];
		this.settings.priorityAfterCities = [...lists.priorityAfterCities];
		this.applyPriorityLists();
		await this.saveSettings();
		this.index?.scheduleRebuild(300);
		if (publish) await this.collab?.publishTopicLists();
	}

	applyPriorityLists() {
		MDParser.setPriorityLists(this.settings.priorityBeforeCities, this.settings.cities, this.settings.priorityAfterCities);
	}

	// ---------- TopicsHost ----------

	autoCompleteEnabled(): boolean {
		return this.settings.autoComplete;
	}

	minutesDir(): string {
		return this.settings.MeenutesDir;
	}

	/** Show a query in the Results tab: reuse the open one (updated in place) or open one tab for it. */
	async showResults(q: TopicQuery, newTab = false): Promise<void> {
		const { workspace } = this.app;
		const existing = workspace.getLeavesOfType(VIEW_TYPE_RESULTS)[0] ?? null;
		if (existing && !newTab) await loadIfDeferred(existing);
		if (existing && !newTab && existing.view instanceof TopicResultsView) {
			(existing.view).setQuery(q);
			workspace.revealLeaf(existing);
			return;
		}
		const leaf = workspace.getLeaf('tab');
		await leaf.setViewState({ type: VIEW_TYPE_RESULTS, state: q, active: true });
		workspace.revealLeaf(leaf);
	}

	async activateTopicsView(): Promise<TopicsSidebarView | null> {
		const { workspace } = this.app;
		let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(VIEW_TYPE_TOPICS)[0] ?? null;
		if (!leaf) {
			leaf = workspace.getRightLeaf(false);
			if (!leaf) return null;
			await leaf.setViewState({ type: VIEW_TYPE_TOPICS, active: true });
		}
		workspace.revealLeaf(leaf);
		await loadIfDeferred(leaf);
		return leaf.view instanceof TopicsSidebarView ? leaf.view : null;
	}

	/** Re-index v2 cards after the minutes/output folder setting changes. */
	scheduleCardReindex() {
		if (this.reindexDebounce) window.clearTimeout(this.reindexDebounce);
		this.reindexDebounce = window.setTimeout(() => void this.v2?.store.reindexAll(), 800);
	}

	onunload() {
		this.index?.cancelScheduled();
		this.v2?.unload();
		this.collab?.unload();
	}

	async loadSettings() {
		type Saved = Partial<Omit<MeetingComposerSettings, 'collab'>> & { collab?: Partial<CollabSettings> & { folder?: unknown } };
		const data = (await this.loadData()) as Saved | null;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
		this.settings.collab = Object.assign({}, DEFAULT_COLLAB_SETTINGS, data?.collab, { reconciled: { ...(data?.collab?.reconciled ?? {}) } });
		// Older versions synced one folder (`collab.folder`); now a list.
		const c = this.settings.collab as CollabSettings & { folder?: unknown };
		c.folders = Array.isArray(c.folders) ? [...c.folders] : [];
		if (typeof c.folder === "string") {
			if (!c.folders.length && c.folder.trim()) c.folders = [c.folder.trim()];
		}
		delete c.folder;
		// One-time migration: data saved before recallClosedBy existed can hold "handled" recalls whose
		// close was lost (e.g. reverted with Ctrl+Z), leaving a #closed-card recall that never acts again.
		// Forget them so every #closed-card recall gets evaluated once more.
		if (data && Array.isArray(data.processedRecallCloses) && !Array.isArray(data.recallClosedBy)) {
			this.settings.processedRecallCloses = [];
			this.settings.recallClosedBy = [];
		}
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}
}

/** Obsidian 1.7+ keeps background tabs as placeholders until shown; load the real view first. */
async function loadIfDeferred(leaf: WorkspaceLeaf): Promise<void> {
	const l = leaf as WorkspaceLeaf & { isDeferred?: boolean; loadIfDeferred?: () => Promise<void> };
	if (l.isDeferred && l.loadIfDeferred) await l.loadIfDeferred();
}

/**
 * Placeholder for the old "Topic Tree" / "Meeting Composer" view ids found in saved workspace layouts:
 * it immediately swaps itself for the Topics sidebar (old tree) or closes (old search panel).
 */
class LegacyView extends ItemView {
	constructor(leaf: WorkspaceLeaf, private type: string, private migrate: () => unknown) {
		super(leaf);
	}

	getViewType(): string {
		return this.type;
	}

	getDisplayText(): string {
		return "Meeting Composer";
	}

	async onOpen() {
		window.setTimeout(() => void this.migrate(), 0);
	}
}

class TopicEditorSuggest extends EditorSuggest<string> {
	plugin: MeetingComposerPlugin;

	constructor(app: App, plugin: MeetingComposerPlugin) {
		super(app);
		this.plugin = plugin;
	}

	onTrigger(cursor: EditorPosition, editor: Editor, file: TFile): EditorSuggestTriggerInfo | null {
		if (!this.plugin.settings.autoComplete) return null;
		const line = editor.getLine(cursor.line);
		const match = line.match(/^(#{1,6} )(.*)/);
		if (!match) return null;
		return {
			start: { line: cursor.line, ch: match[1].length },
			end: cursor,
			query: match[2],
		};
	}

	getSuggestions(context: EditorSuggestContext): string[] {
		const lower = context.query.toLowerCase();
		return MDParser.getAllTopicNames().filter(t => t.toLowerCase().includes(lower));
	}

	renderSuggestion(topic: string, el: HTMLElement): void {
		el.createDiv({ text: topic });
	}

	selectSuggestion(topic: string): void {
		if (!this.context) return;
		const { editor, start, end } = this.context;
		editor.replaceRange(topic, start, end);
	}
}

class MeetingComposerSettingTab extends PluginSettingTab {
	plugin: MeetingComposerPlugin;
	private offCollabStatus: (() => void) | null = null;
	private topicTextareas: Partial<Record<keyof PriorityLists, HTMLTextAreaElement>> = {};

	/** Show a topic ordering received from the workspace (keeps a box the user is typing in). */
	refreshTopicLists(): void {
		for (const [key, ta] of Object.entries(this.topicTextareas) as [keyof PriorityLists, HTMLTextAreaElement][]) {
			if (!ta.isConnected || ta.ownerDocument.activeElement === ta) continue;
			ta.value = this.plugin.settings[key].join('\n');
		}
	}

	constructor(app: App, plugin: MeetingComposerPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		// v2 help: how to write cards, recalls and boards
		new Setting(containerEl)
			.setName('How to write cards')
			.setDesc('The text syntax for opening, closing and following up cards. Expand below, or open it in a window (also: command "Show card syntax help", or the ? button in the Meeting cards sidebar).')
			.addButton(b => b.setButtonText('Open guide').onClick(() => this.plugin.v2?.showHelp()));
		const helpDetails = containerEl.createEl('details', { cls: 'mc2-help-details' });
		helpDetails.createEl('summary', { text: 'Show the card syntax guide' });
		void renderCardHelp(this.app, helpDetails.createDiv(), this.plugin, this.plugin.settings.MeenutesDir);

		new Setting(containerEl).setName('General').setHeading();

		new Setting(containerEl)
			.setName('Minutes directory')
			.setDesc('Folder containing meeting minutes files, relative to the vault root')
			.addText(text => text
				.setPlaceholder('Atas')
				.setValue(this.plugin.settings.MeenutesDir)
				.onChange(async (value) => {
					this.plugin.settings.MeenutesDir = value;
					await this.plugin.saveSettings();
					this.plugin.scheduleCardReindex();
					this.plugin.index.scheduleRebuild(800);
				}));

		new Setting(containerEl)
			.setName('Search autocomplete')
			.setDesc('Suggest topic names while typing in the Topics search box and in heading lines (reopen the Topics sidebar to apply)')
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.autoComplete)
				.onChange(async (value) => {
					this.plugin.settings.autoComplete = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Auto-reload tree on new heading')
			.setDesc('Refresh the topic tree whenever a heading is written in a minutes file')
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.autoReload)
				.onChange(async (value) => {
					this.plugin.settings.autoReload = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Auto-assign card ids')
			.setDesc('Append a ^card-id when a line with #open-card / #open-ticket is written right under a heading (applied when the cursor leaves the line)')
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.autoCardIds)
				.onChange(async (value) => {
					this.plugin.settings.autoCardIds = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Ticket change propagation')
			.setDesc('A card is mentioned by its own line and by every recall of it. When you change the status, tags, title or heading of one mention (and move the cursor away), the other mentions can follow: Auto applies it right away, Ask shows a button first, Off never changes other mentions.')
			.addDropdown(d => d
				.addOption('ask', 'Ask')
				.addOption('auto', 'Auto')
				.addOption('off', 'Off')
				.setValue(this.plugin.settings.ticketPropagation)
				.onChange(async (value) => {
					this.plugin.settings.ticketPropagation = value as MeetingComposerSettings['ticketPropagation'];
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl).setName('Topic ordering').setHeading();

		const listsEl = containerEl.createDiv('mc-priority-lists');

		const makeListSection = (key: keyof PriorityLists, title: string, desc: string) => {
			const col = listsEl.createDiv('mc-priority-col');
			col.createDiv({ text: title, cls: 'mc-priority-title' });
			col.createDiv({ text: desc, cls: 'mc-priority-desc' });
			const ta = col.createEl('textarea', { cls: 'mc-priority-textarea' });
			ta.value = this.plugin.settings[key].join('\n');
			ta.rows = 14;
			this.topicTextareas[key] = ta;
			// save while typing / pasting (debounced), and at once when the box loses focus
			let timer: number | null = null;
			const commit = () => {
				if (timer) window.clearTimeout(timer);
				timer = null;
				const lines = ta.value.split('\n').map(s => s.trim()).filter(s => s.length > 0);
				const current = this.plugin.topicLists();
				if (current[key].join('\n') === lines.join('\n')) return;
				void this.plugin.setTopicLists({ ...current, [key]: lines });
			};
			ta.addEventListener('input', () => {
				if (timer) window.clearTimeout(timer);
				timer = window.setTimeout(commit, 600);
			});
			ta.addEventListener('change', commit);
			ta.addEventListener('blur', commit);
		};

		makeListSection('priorityBeforeCities', 'Organizations', 'Sorted before sectors, top = highest priority');
		makeListSection('cities', 'Sectors', 'Used for grouping and scoped search');
		makeListSection('priorityAfterCities', 'Important topics', 'Sorted after sectors, top = highest priority');
		if (this.plugin.settings.collab.workspaceId) {
			listsEl.createDiv({ cls: 'setting-item-description mc-priority-shared', text: 'With live sync on, the topic ordering is shared with everyone in the workspace.' });
		}

		this.renderHeaders(containerEl);

		new Setting(containerEl).setName('Default boards').setHeading();

		new Setting(containerEl)
			.setName('Boards folder')
			.setDesc('Where the default boards are saved, relative to the vault root')
			.addText(text => text
				.setPlaceholder('Boards')
				.setValue(this.plugin.settings.boardsFolder)
				.onChange(async (value) => {
					this.plugin.settings.boardsFolder = value.trim();
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Create / update default boards')
			.setDesc('Makes three boards from the lists above: Sectors, Organizations and Important topics, with one view per entry. Run it again after adding entries: it only adds the missing views and never removes or changes the ones you edited.')
			.addButton(b => b
				.setButtonText('Create / update boards')
				.setCta()
				.onClick(async () => {
					b.setDisabled(true);
					try {
						await this.plugin.v2?.syncTopicBoards();
					} finally {
						b.setDisabled(false);
					}
				}));

		new Setting(containerEl).setName('Change log').setHeading();

		new Setting(containerEl)
			.setName('Show change log')
			.setDesc('Every change the plugin makes to your notes (board drags, drawer edits, heading renames, automatic closes and ticket sync), newest first, with the files it touched. Stored in the plugin folder, not in your notes.')
			.addButton(b => b.setButtonText('Show change log').onClick(() => this.plugin.v2?.showChangeLog()));

		new Setting(containerEl)
			.setName('Log automatic card ids')
			.setDesc('Also log every ^card-id the plugin appends to a new card line (off by default: it is frequent and harmless).')
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.logAutoIds)
				.onChange(async (value) => {
					this.plugin.settings.logAutoIds = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Reload minutes')
			.setDesc('Re-scan the minutes folder and rebuild the topic tree')
			.addButton(item => {
				item.setButtonText("Reload");
				item.onClick(async () => {
					await this.plugin.index.rebuild();
					await this.plugin.activateTopicsView();
				});
			});

		this.offCollabStatus?.();
		this.offCollabStatus = renderCollabSettings(
			containerEl,
			this.plugin.collab,
			this.plugin.settings.collab,
			() => this.plugin.saveSettings(),
			this.plugin.settings.MeenutesDir,
			() => this.display(),
		);
	}

	hide(): void {
		this.offCollabStatus?.();
		this.offCollabStatus = null;
	}

	/** Headers: every H1 › H2 › H3 path of the minutes, searchable, with a rename button per row. */
	private renderHeaders(containerEl: HTMLElement) {
		new Setting(containerEl).setName('Headers').setHeading();
		new Setting(containerEl)
			.setDesc('Rename a heading in every meeting note at once. Only that exact path changes (the same name under another parent is left alone). Links to the heading, board columns and the topic lists above follow the new name.');
		const search = containerEl.createEl('input', { type: 'search', cls: 'mc2-headers-search', attr: { placeholder: 'Filter headings…' } });
		const listEl = containerEl.createDiv('mc2-headers-list');
		const MAX_ROWS = 300;
		const norm = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

		const render = () => {
			listEl.empty();
			const store = this.plugin.v2?.store;
			if (!store?.ready) {
				listEl.createDiv({ cls: 'mc2-muted', text: 'The minutes are not indexed yet. Open this tab again in a moment.' });
				return;
			}
			const q = norm(search.value.trim());
			const all = this.plugin.headerOps.entries();
			const matches = q ? all.filter(e => norm(e.segments.map(s => s.text).join(' › ')).includes(q)) : all;
			if (matches.length === 0) {
				listEl.createDiv({ cls: 'mc2-muted', text: all.length ? 'No heading matches.' : 'No headings in the minutes folder.' });
				return;
			}
			for (const e of matches.slice(0, MAX_ROWS)) {
				const row = listEl.createDiv('mc2-header-row');
				row.setCssProps({ '--mc-depth': String(e.segments.length - 1) });
				if (q && e.segments.length > 1) {
					row.createSpan({ cls: 'mc2-muted', text: e.segments.slice(0, -1).map(s => s.text).join(' › ') + ' › ' });
				}
				row.createSpan({ cls: 'mc2-header-text', text: e.text });
				row.createSpan({ cls: 'mc2-header-level', text: `H${e.level}` });
				row.createSpan({ cls: 'mc2-muted mc2-header-count', text: `${e.occurrences}× in ${e.files.length} file${e.files.length === 1 ? '' : 's'}` });
				const btn = row.createEl('button', { cls: 'mc2-header-rename', text: '✎', attr: { 'aria-label': `Rename ${e.text}` } });
				btn.addEventListener('click', () => this.plugin.promptRenameHeading(e, render));
			}
			if (matches.length > MAX_ROWS) {
				listEl.createDiv({ cls: 'mc2-muted', text: `${matches.length - MAX_ROWS} more — type in the search box to narrow the list.` });
			}
		};

		let timer: number | null = null;
		search.addEventListener('input', () => {
			if (timer) window.clearTimeout(timer);
			timer = window.setTimeout(render, 200);
		});
		render();
	}
}
