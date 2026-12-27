/*
 * Tells if one note on this device is the latest version on the Sync server.
 *
 * Uses the same internal, undocumented request as the version history view. This module
 * only reads: it never changes the Sync state, and it does not import the app API.
 */

/**
 * Result of a version check of one note.
 *
 * - `current`: this device has the latest version, or the server does not have the note.
 * - `behind`: the server has a newer version that this device did not apply yet.
 * - `unknown`: there is no answer, for example no connection or a changed internal API.
 */
export type NoteVersion = 'current' | 'behind' | 'unknown';

/**
 * Gets the id of the server version that this device applied last for a note.
 * Returns undefined when the note has no such version or the internal API is missing. Never throws.
 */
export function appliedVersion(sync: unknown, path: string): number | undefined {
	try {
		const uid = member(member(member(sync, 'serverFiles'), path), 'uid');
		return typeof uid === 'number' ? uid : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Tells if Sync has an open server connection, so a version check can get an answer. Never throws.
 */
export function canCheckVersions(sync: unknown): boolean {
	try {
		const server = member(sync, 'server');
		const isConnected = member(server, 'isConnected');
		return typeof isConnected === 'function' && (isConnected as () => unknown).call(server) === true;
	} catch {
		return false;
	}
}

/**
 * Asks the Sync server for the latest version of one note and compares it with the version on this device.
 *
 * Asks only over an open server connection, so it never starts one. Every failure gives `unknown`,
 * and the caller then keeps waiting for the full sync. Never throws.
 */
export async function readNoteVersion(sync: unknown, path: string): Promise<NoteVersion> {
	try {
		const getHistory = member(sync, 'getHistory');
		if (typeof getHistory !== 'function' || !isObject(member(sync, 'serverFiles')) || !canCheckVersions(sync)) {
			return 'unknown';
		}
		const history: unknown = await (getHistory as (path: string, last: null) => unknown).call(sync, path, null);
		const items = member(history, 'items');
		if (!Array.isArray(items)) {
			return 'unknown';
		}
		// Read this after the answer: Sync can apply a version while the request runs.
		const applied = appliedVersion(sync, path);
		if (items.length === 0) {
			return applied === undefined ? 'current' : 'unknown';
		}
		const versions = items.map((item: unknown) => member(item, 'uid'));
		if (!versions.every((uid): uid is number => typeof uid === 'number')) {
			return 'unknown';
		}
		return applied !== undefined && applied >= Math.max(...versions) ? 'current' : 'behind';
	} catch {
		return 'unknown';
	}
}

/**
 * Functions that {@link NoteChecker} needs.
 */
export interface NoteCheckerOptions {
	/**
	 * Checks one note on the server.
	 */
	check: (path: string) => Promise<NoteVersion>;
	/**
	 * Gets the version of the note on this device.
	 */
	applied: (path: string) => number | undefined;
	/**
	 * Gets each valid result, with the id of the lock it belongs to.
	 */
	onResult: (path: string, lockId: number, version: NoteVersion) => void;
	/**
	 * Time in milliseconds before an `unknown` note is checked again.
	 */
	retryMs: number;
}

interface NoteCheck {
	applied: number | undefined;
	retryAt: number;
}

/**
 * Decides when to ask the server about the open notes of one vault lock.
 *
 * Asks once per note. Asks again only when Sync applied another version of the note,
 * when {@link NoteChecker.forget} dropped the answer, or after an `unknown` result.
 */
export class NoteChecker {
	private readonly checks = new Map<string, NoteCheck>();
	private lockId: number | undefined = undefined;

	/**
	 * @param options Functions and times to use.
	 */
	constructor(private readonly options: NoteCheckerOptions) {}

	/**
	 * Checks the notes that need it. A new `lockId` drops all earlier answers.
	 *
	 * @param paths Paths of the open notes that are still locked.
	 * @param lockId Id of the current vault lock.
	 * @param now Monotonic time in milliseconds.
	 */
	request(paths: readonly string[], lockId: number, now: number): void {
		if (lockId !== this.lockId) {
			this.checks.clear();
			this.lockId = lockId;
		}
		for (const path of paths) {
			const applied = this.options.applied(path);
			const last = this.checks.get(path);
			if (last && last.applied === applied && now < last.retryAt) {
				continue;
			}
			const check: NoteCheck = { applied, retryAt: Number.POSITIVE_INFINITY };
			this.checks.set(path, check);
			void this.options.check(path).then((version) => {
				if (this.checks.get(path) !== check) {
					// A newer check, a new lock or a server push replaced this one.
					return;
				}
				if (version === 'unknown') {
					check.retryAt = now + this.options.retryMs;
				}
				this.options.onResult(path, lockId, version);
			});
		}
	}

	/**
	 * Drops the answer for a note, because the server announced another version of it.
	 */
	forget(path: string): void {
		this.checks.delete(path);
	}
}

function isObject(value: unknown): value is object {
	return typeof value === 'object' && value !== null;
}

function member(target: unknown, key: string): unknown {
	return isObject(target) ? (target as Record<string, unknown>)[key] : undefined;
}
