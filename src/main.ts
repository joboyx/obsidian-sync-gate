import { apiVersion, MarkdownView, normalizePath, Notice, Platform, Plugin } from 'obsidian';
import { describeShape, diagnosticFileName, DiagnosticLog } from './diagnostics';
import { EditorLock, StatusBarIndicator } from './editor-lock';
import { Gate, isNoteCovered, noteState, renamedPath, type GateEvent, type GateState } from './gate';
import { indicatorView, statusText } from './gate-view';
import { classifyLogEntry, FULLY_SYNCED_MESSAGE, isIncomingChange } from './log-entry';
import { appliedVersion, canCheckVersions, NoteChecker, readNoteVersion } from './note-version';
import { ResumeDetector } from './resume-detector';
import { SyncGateSettingTab } from './settings';
import { DEFAULT_SETTINGS, loadSettings, toGateCoverage, toGateOptions, type SyncGateSettings } from './settings-model';
import { findSyncInstance, latestLogEntry, SyncStatusReader, type SyncEventName, type SyncSnapshot } from './sync-status';

// Interval in milliseconds between Sync status polls. Events alone can be missed.
const POLL_INTERVAL_MS = 1000;

// On resume, mobile apps fire visibilitychange and focus close together. Count them as one resume.
const RESUME_DEBOUNCE_MS = 2000;

// Time in milliseconds before a note version check without an answer runs again.
const NOTE_CHECK_RETRY_MS = 2000;

const DIAGNOSTICS_FOLDER = 'Sync Gate diagnostics';

/**
 * Sync Gate plugin. Feeds app, network and Sync events into the gate and shows the result.
 */
export default class SyncGatePlugin extends Plugin {
	/**
	 * Current settings.
	 */
	settings: SyncGateSettings = { ...DEFAULT_SETTINGS };

	private gate = new Gate(toGateOptions(DEFAULT_SETTINGS));
	private state: GateState = this.gate.state;
	private reader: SyncStatusReader | undefined;
	private editorLock: EditorLock | undefined;
	private statusBar: StatusBarIndicator | undefined;
	private readonly diagnostics = new DiagnosticLog();
	private lastSnapshotKey = '';
	private lastResumeAt = Number.NEGATIVE_INFINITY;
	private readonly resumeDetector = new ResumeDetector();
	private readonly noteChecker = new NoteChecker({
		check: (path) => readNoteVersion(findSyncInstance(this.app), path),
		applied: (path) => appliedVersion(findSyncInstance(this.app), path),
		onResult: (path, lockId, version) => {
			this.diagnostics.record(Date.now(), 'note-check', { version });
			if (version === 'current') {
				this.apply({ type: 'note-current', path, lockId });
			}
		},
		retryMs: NOTE_CHECK_RETRY_MS,
	});

	/**
	 * Loads settings, sets up the UI and starts to watch Sync once the workspace is ready.
	 */
	async onload(): Promise<void> {
		await this.loadSettings();
		this.addSettingTab(new SyncGateSettingTab(this.app, this));
		this.addCommands();

		this.editorLock = new EditorLock(this.app, {
			coverage: () => toGateCoverage(this.settings),
			onEditAnyway: () => this.apply({ type: 'edit-anyway' }),
			onIndicatorClick: () => this.showStatus(),
			headerIndicator: Platform.isMobile,
			headerIndicatorWhenOpen: () => this.settings.showMobileStatusWhenOpen,
		});
		if (!Platform.isMobile) {
			this.statusBar = new StatusBarIndicator(this.addStatusBarItem(), () => this.showStatus());
			this.updateStatusBar();
		}

		this.registerEvent(this.app.workspace.on('file-open', () => this.onNotesChanged()));
		this.registerEvent(this.app.workspace.on('active-leaf-change', () => this.onNotesChanged()));
		this.registerEvent(this.app.workspace.on('layout-change', () => this.onNotesChanged()));

		this.app.workspace.onLayoutReady(() => this.start());
	}

	/**
	 * Removes the Sync event subscriptions, restores the note modes and removes the lock UI.
	 */
	onunload(): void {
		this.reader?.detach();
		this.editorLock?.destroy();
		// A version check can still be running. Its answer must not show the lock again.
		this.editorLock = undefined;
		this.statusBar = undefined;
	}

	/**
	 * Saves the settings and applies them to the gate and the open notes.
	 */
	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
		this.gate.setOptions(toGateOptions(this.settings));
		this.editorLock?.refresh();
	}

	private async loadSettings(): Promise<void> {
		this.settings = loadSettings(await this.loadData());
		this.gate.setOptions(toGateOptions(this.settings));
	}

	private addCommands(): void {
		this.addCommand({
			id: 'show-status',
			name: 'Show gate status',
			callback: () => this.showStatus(),
		});
		this.addCommand({
			id: 'edit-anyway',
			name: 'Unlock editing until next sync check',
			callback: () => this.apply({ type: 'edit-anyway' }),
		});
		this.addCommand({
			id: 'save-diagnostic-log',
			name: 'Save diagnostic log',
			checkCallback: (checking) => {
				if (!this.settings.debug) {
					return false;
				}
				if (!checking) {
					this.saveDiagnosticLog().catch((error: unknown) => {
						new Notice(`Sync Gate: could not save the diagnostic log. ${errorText(error)}`);
					});
				}
				return true;
			},
		});
	}

	private start(): void {
		this.reader = new SyncStatusReader(this.app, (event, entry) => this.onSyncEvent(event, entry));
		this.diagnostics.record(Date.now(), 'start', { platform: platformName(), isMobile: Platform.isMobile });
		this.pollSync();
		this.apply({ type: 'lock-trigger', reason: 'startup', at: performance.now() });
		this.registerInterval(window.setInterval(() => this.pollSync(), POLL_INTERVAL_MS));
		this.registerDomEvent(document, 'visibilitychange', () => {
			if (document.hidden) {
				this.resumeDetector.hidden();
			} else {
				this.resumeDetector.visible();
				this.onResume('visible');
			}
		});
		if (Platform.isMobile) {
			this.registerDomEvent(window, 'blur', () => this.resumeDetector.blur(performance.now()));
			this.registerDomEvent(window, 'focus', () => {
				if (this.resumeDetector.focus(performance.now())) {
					this.onResume('focus');
				}
			});
		}
		this.registerDomEvent(window, 'online', () => this.pollSync());
		this.registerDomEvent(window, 'offline', () => this.pollSync());
		this.registerEvent(this.app.vault.on('rename', (file, oldPath) => this.onRename(oldPath, file.path)));
	}

	/**
	 * Applies the gate state when notes open, close or change mode.
	 */
	private onNotesChanged(): void {
		this.editorLock?.refresh();
		this.updateStatusBar();
		this.checkOpenNotes(performance.now());
	}

	/**
	 * During a vault lock, asks the server about the open notes, so an up-to-date note
	 * opens before the rest of the vault finishes.
	 */
	private checkOpenNotes(at: number): void {
		if (!this.reader || this.state.scope !== 'vault') {
			return;
		}
		if (!canCheckVersions(findSyncInstance(this.app))) {
			// A question now would fail and wait for the retry time. The connection itself
			// sends a Sync event, and that event runs this check again at once.
			return;
		}
		const coverage = toGateCoverage(this.settings);
		const current = this.state.currentPaths ?? [];
		const paths = this.openNotePaths().filter((path) => isNoteCovered(path, coverage) && !current.includes(path));
		this.noteChecker.request(paths, this.gate.lockId, at);
	}

	private updateStatusBar(): void {
		this.statusBar?.update(indicatorView(this.activeNoteState()));
	}

	private activeNoteState(): GateState {
		return noteState(this.state, this.app.workspace.getActiveFile()?.path);
	}

	private onResume(source: string): void {
		if (this.settings.lockOnResumeMobileOnly && !Platform.isMobile) {
			return;
		}
		const at = performance.now();
		if (at - this.lastResumeAt < RESUME_DEBOUNCE_MS) {
			return;
		}
		this.lastResumeAt = at;
		this.diagnostics.record(Date.now(), 'resume', { source });
		this.pollSync();
		this.apply({ type: 'lock-trigger', reason: 'resume', at });
	}

	/**
	 * Keeps the protected note and an active note lock on a note that moved.
	 */
	private onRename(from: string, to: string): void {
		this.apply({ type: 'rename', from, to });
		const notePath = renamedPath(this.settings.notePath, from, to);
		if (this.settings.notePath === '' || notePath === undefined) {
			return;
		}
		this.settings.notePath = notePath;
		this.saveSettings().catch((error: unknown) => {
			new Notice(`Sync Gate: could not save the new path of the protected note. ${errorText(error)}`);
		});
	}

	private onSyncEvent(event: SyncEventName, entry: unknown): void {
		const at = performance.now();
		if (event === 'new-log' && entry !== undefined) {
			const { path } = classifyLogEntry(entry);
			if (path !== undefined && isIncomingChange(entry)) {
				this.noteChecker.forget(path);
			}
			this.apply({ type: 'log-entry', entry, openPaths: this.openNotePaths(), at });
		}
		this.applySnapshot(at);
	}

	private openNotePaths(): string[] {
		const paths: string[] = [];
		for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
			const path = leaf.view instanceof MarkdownView ? leaf.view.file?.path : undefined;
			if (path !== undefined) {
				paths.push(path);
			}
		}
		return paths;
	}

	private pollSync(): void {
		const at = performance.now();
		this.applySnapshot(at);
		this.apply({ type: 'tick', at });
	}

	private applySnapshot(at: number): void {
		if (!this.reader) {
			return;
		}
		this.apply({ type: 'snapshot', snapshot: this.reader.read(), networkOnline: navigator.onLine, at });
		this.checkOpenNotes(at);
	}

	private apply(event: GateEvent): void {
		// The gate gets monotonic times. The diagnostic log gets wall-clock times.
		const recordedAt = Date.now();
		this.recordInput(event, recordedAt);
		const state = this.gate.handle(event);
		if (sameState(state, this.state)) {
			return;
		}
		this.state = state;
		this.diagnostics.record(recordedAt, 'decision', { ...describeState(state), after: event.type });
		if (this.settings.debug) {
			console.debug('[sync-gate]', event.type, state);
		}
		this.editorLock?.update(state);
		this.updateStatusBar();
	}

	/**
	 * Records one gate input. Keeps Sync Gate's own mapped values only, never Sync text or note names.
	 */
	private recordInput(event: GateEvent, at: number): void {
		switch (event.type) {
			case 'snapshot': {
				const data = snapshotSummary(event.snapshot, event.networkOnline);
				const key = JSON.stringify(data);
				if (key !== this.lastSnapshotKey) {
					this.lastSnapshotKey = key;
					this.diagnostics.record(at, 'snapshot', data);
				}
				break;
			}
			case 'log-entry': {
				const { direction, path } = classifyLogEntry(event.entry);
				this.diagnostics.record(at, 'log-entry', {
					direction,
					namesFile: path !== undefined,
					isOpenNote: path !== undefined && (event.openPaths ?? []).includes(path),
				});
				break;
			}
			case 'lock-trigger':
				this.diagnostics.record(at, 'lock-trigger', { reason: event.reason });
				break;
			case 'edit-anyway':
				this.diagnostics.record(at, 'edit-anyway');
				break;
			case 'note-current':
			case 'rename':
			case 'tick':
				break;
		}
	}

	private showStatus(): void {
		new Notice(statusText(this.activeNoteState()));
	}

	private async saveDiagnosticLog(): Promise<void> {
		const now = new Date();
		const sync = findSyncInstance(this.app);
		this.diagnostics.record(now.getTime(), 'sync-shape', { present: sync !== undefined, members: describeShape(sync) });
		this.diagnostics.record(now.getTime(), 'sync-log-entry-shape', { members: describeShape(latestLogEntry(sync)) });
		const content = this.diagnostics.toMarkdown({
			savedAt: now.getTime(),
			platform: platformName(),
			pluginVersion: this.manifest.version,
			apiVersion,
		});
		const folder = normalizePath(DIAGNOSTICS_FOLDER);
		if (!this.app.vault.getAbstractFileByPath(folder)) {
			await this.app.vault.createFolder(folder);
		}
		const path = normalizePath(`${folder}/${diagnosticFileName(platformName(), now)}`);
		await this.app.vault.create(path, content);
		new Notice(`Sync Gate: saved the diagnostic log to ${path}`);
	}
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function sameState(a: GateState, b: GateState): boolean {
	return (
		a.locked === b.locked &&
		a.scope === b.scope &&
		a.notePath === b.notePath &&
		a.currentPaths === b.currentPaths &&
		a.banner === b.banner &&
		a.slow === b.slow &&
		a.connecting === b.connecting &&
		a.reason === b.reason
	);
}

function describeState(state: GateState): Record<string, unknown> {
	return {
		locked: state.locked,
		scope: state.scope,
		currentNotes: state.currentPaths?.length ?? 0,
		banner: state.banner,
		slow: state.slow,
		connecting: state.connecting,
		reason: state.reason,
	};
}

function snapshotSummary(snapshot: SyncSnapshot, networkOnline: boolean): Record<string, unknown> {
	return {
		state: snapshot.state,
		networkOnline,
		hasMessage: snapshot.lastMessage !== undefined,
		messageIsFullySynced: snapshot.lastMessage === FULLY_SYNCED_MESSAGE,
		hasLogEntry: snapshot.lastEntry !== undefined,
	};
}

function platformName(): string {
	if (Platform.isIosApp) {
		return 'ios';
	}
	if (Platform.isAndroidApp) {
		return 'android';
	}
	if (Platform.isMacOS) {
		return 'macos';
	}
	if (Platform.isWin) {
		return 'windows';
	}
	if (Platform.isLinux) {
		return 'linux';
	}
	return 'unknown';
}
