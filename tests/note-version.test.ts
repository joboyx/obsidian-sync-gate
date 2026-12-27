import { describe, expect, it } from 'vitest';
import { appliedVersion, canCheckVersions, NoteChecker, readNoteVersion, type NoteVersion } from '../src/note-version';

const NOTE = 'Weekly plan.md';

interface SyncOptions {
	applied?: number;
	server?: unknown;
	connected?: boolean;
}

/** Builds a Sync-shaped object with one note and the history that its server returns. */
function syncWithNote({ applied, server = [], connected = true }: SyncOptions) {
	const requests: string[] = [];
	return {
		requests,
		server: { isConnected: () => connected },
		serverFiles: applied === undefined ? {} : { [NOTE]: { uid: applied } },
		getHistory: (path: string) => {
			requests.push(path);
			return Promise.resolve({ items: server });
		},
	};
}

describe('readNoteVersion', () => {
	it.each<[string, SyncOptions, NoteVersion]>([
		['this device has the latest version', { applied: 7, server: [{ uid: 7 }, { uid: 3 }] }, 'current'],
		['the server has a newer version', { applied: 7, server: [{ uid: 9 }, { uid: 7 }] }, 'behind'],
		['the newest version is not first in the list', { applied: 7, server: [{ uid: 3 }, { uid: 9 }] }, 'behind'],
		['the server has a note that this device never synced', { server: [{ uid: 9 }] }, 'behind'],
		['the server does not have the note', {}, 'current'],
		['the server lost a note that this device synced', { applied: 7 }, 'unknown'],
		['the answer has an unknown shape', { applied: 7, server: [{ id: 9 }] }, 'unknown'],
		['the answer has no list', { applied: 7, server: 'none' }, 'unknown'],
	])('%s', async (_label, options, expected) => {
		expect(await readNoteVersion(syncWithNote(options), NOTE)).toBe(expected);
	});

	it('does not ask when Sync has no open connection', async () => {
		const sync = syncWithNote({ applied: 7, server: [{ uid: 7 }], connected: false });
		expect(await readNoteVersion(sync, NOTE)).toBe('unknown');
		expect(sync.requests).toEqual([]);
	});

	it('uses a version that Sync applied while the request ran', async () => {
		const sync = syncWithNote({ applied: 7 });
		sync.getHistory = () => {
			sync.serverFiles = { [NOTE]: { uid: 9 } };
			return Promise.resolve({ items: [{ uid: 9 }] });
		};
		expect(await readNoteVersion(sync, NOTE)).toBe('current');
	});

	it.each<[string, unknown]>([
		['Sync is missing', undefined],
		['the history request is missing', { server: { isConnected: () => true }, serverFiles: {} }],
		['the request fails', { ...syncWithNote({ applied: 7 }), getHistory: () => Promise.reject(new Error('Disconnected')) }],
	])('gives unknown when %s', async (_label, sync) => {
		expect(await readNoteVersion(sync, NOTE)).toBe('unknown');
	});
});

describe('canCheckVersions', () => {
	it.each<[string, unknown, boolean]>([
		['an open connection', syncWithNote({}), true],
		['a closed connection', syncWithNote({ connected: false }), false],
		['no server yet', { server: null }, false],
		['a missing Sync instance', undefined, false],
	])('%s', (_label, sync, expected) => {
		expect(canCheckVersions(sync)).toBe(expected);
	});
});

describe('appliedVersion', () => {
	it.each<[string, unknown, number | undefined]>([
		['a synced note', syncWithNote({ applied: 7 }), 7],
		['a note that never synced', syncWithNote({}), undefined],
		['a missing Sync instance', undefined, undefined],
	])('reads %s', (_label, sync, expected) => {
		expect(appliedVersion(sync, NOTE)).toBe(expected);
	});
});

/** A checker whose answers the test gives by hand. */
function manualChecker() {
	const asked: Array<(version: NoteVersion) => void> = [];
	const results: Array<[string, number, NoteVersion]> = [];
	const applied = { version: 7 };
	const checker = new NoteChecker({
		check: () => new Promise((resolve) => asked.push(resolve)),
		applied: () => applied.version,
		onResult: (path, lockId, version) => results.push([path, lockId, version]),
		retryMs: 2000,
	});
	const answer = async (index: number, version: NoteVersion) => {
		asked[index]?.(version);
		await Promise.resolve();
	};
	return { checker, asked, results, applied, answer };
}

describe('NoteChecker', () => {
	it('asks once per note while nothing changes', async () => {
		const { checker, asked, results, answer } = manualChecker();
		checker.request([NOTE], 1, 0);
		checker.request([NOTE], 1, 1000);
		await answer(0, 'behind');
		checker.request([NOTE], 1, 60_000);
		expect(asked).toHaveLength(1);
		expect(results).toEqual([[NOTE, 1, 'behind']]);
	});

	it('asks again after Sync applied another version', async () => {
		const { checker, asked, results, applied, answer } = manualChecker();
		checker.request([NOTE], 1, 0);
		await answer(0, 'behind');
		applied.version = 9;
		checker.request([NOTE], 1, 1000);
		await answer(1, 'current');
		expect(asked).toHaveLength(2);
		expect(results).toEqual([[NOTE, 1, 'behind'], [NOTE, 1, 'current']]);
	});

	it('asks again after the retry time when there was no answer', async () => {
		const { checker, asked, answer } = manualChecker();
		checker.request([NOTE], 1, 0);
		await answer(0, 'unknown');
		checker.request([NOTE], 1, 1999);
		expect(asked).toHaveLength(1);
		checker.request([NOTE], 1, 2000);
		expect(asked).toHaveLength(2);
	});

	it('drops an answer that a server push made old', async () => {
		const { checker, asked, results, answer } = manualChecker();
		checker.request([NOTE], 1, 0);
		checker.forget(NOTE);
		await answer(0, 'current');
		expect(results).toEqual([]);
		checker.request([NOTE], 1, 1);
		expect(asked).toHaveLength(2);
	});

	it('drops an answer for an earlier lock and asks again', async () => {
		const { checker, asked, results, answer } = manualChecker();
		checker.request([NOTE], 1, 0);
		checker.request([NOTE], 2, 1);
		await answer(0, 'current');
		expect(results).toEqual([]);
		await answer(1, 'current');
		expect(asked).toHaveLength(2);
		expect(results).toEqual([[NOTE, 2, 'current']]);
	});
});
