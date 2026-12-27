/**
 * Direction of one Sync log entry, seen from this device.
 *
 * - `upload`: this device sends a change to the server.
 * - `announce`: the server tells that another device changed a file. The download follows later.
 * - `download`: this device gets a change from another device.
 * - `merge`: Sync merges a conflicted file on this device.
 * - `delete`: Sync deletes a file.
 * - `other`: any other message (connection state, indexing, "Fully synced").
 */
export type LogDirection = 'announce' | 'upload' | 'download' | 'merge' | 'delete' | 'other';

/**
 * Result of {@link classifyLogEntry}.
 */
export interface ClassifiedLogEntry {
	/**
	 * What the entry reports.
	 */
	direction: LogDirection;
	/**
	 * Vault-relative path of the file, when the entry names one.
	 */
	path?: string;
	/**
	 * True when the entry reports the end of a transfer or merge.
	 */
	done?: true;
}

/**
 * Message text that Sync shows when the whole vault is up to date.
 */
export const FULLY_SYNCED_MESSAGE = 'Fully synced';

/**
 * Message shapes that name a file in the text. Older app versions write the log this way.
 * The Sync log format is not documented, so match case-insensitively and keep everything
 * after the prefix as the path.
 */
const FILE_PATTERNS: ReadonlyArray<{ pattern: RegExp; direction: LogDirection }> = [
	{ pattern: /^uploading file\s+(.+)$/i, direction: 'upload' },
	{ pattern: /^downloading file\s+(.+)$/i, direction: 'download' },
	{ pattern: /^merging conflicted file\s+(.+)$/i, direction: 'merge' },
	{ pattern: /^deleting (?:remote |local )?file\s+(.+)$/i, direction: 'delete' },
];

/**
 * Message shapes that start work on the file in the `file` field of the entry.
 * Current app versions write the log this way.
 */
const FIELD_PATTERNS: ReadonlyArray<{ pattern: RegExp; direction: LogDirection }> = [
	{ pattern: /^server pushed\b/i, direction: 'announce' },
	{ pattern: /^uploading\b/i, direction: 'upload' },
	{ pattern: /^downloading\b/i, direction: 'download' },
	{ pattern: /^merging\b/i, direction: 'merge' },
	{ pattern: /^deleting\b/i, direction: 'delete' },
];

/**
 * Message shapes that end a transfer or merge. The entry can name the file in its `file` field.
 */
const COMPLETE_PATTERNS: ReadonlyArray<{ pattern: RegExp; direction: LogDirection }> = [
	{ pattern: /^upload complete\b/i, direction: 'upload' },
	{ pattern: /^download(?:ing)? complete\b/i, direction: 'download' },
	{ pattern: /^(?:merge (?:successful|failed)|conflicted copy stored)\b/i, direction: 'merge' },
];

/**
 * Gets the message text of a raw Sync log entry.
 *
 * Accepts a plain string or an object with a string `info` field.
 * Returns an empty string for any other shape.
 */
export function logEntryText(entry: unknown): string {
	if (typeof entry === 'string') {
		return entry.trim();
	}
	if (typeof entry === 'object' && entry !== null) {
		const info = (entry as { info?: unknown }).info;
		if (typeof info === 'string') {
			return info.trim();
		}
	}
	return '';
}

/**
 * Classifies one raw Sync log entry by direction and file path.
 *
 * The input is untrusted: any shape is accepted and the function never throws.
 * Unknown messages give `{ direction: 'other' }`.
 */
export function classifyLogEntry(entry: unknown): ClassifiedLogEntry {
	const text = logEntryText(entry);
	const file = logEntryFile(entry);
	for (const { pattern, direction } of COMPLETE_PATTERNS) {
		if (pattern.test(text)) {
			return file === '' ? { direction, done: true } : { direction, path: file, done: true };
		}
	}
	if (file !== '') {
		const match = FIELD_PATTERNS.find(({ pattern }) => pattern.test(text));
		return { direction: match?.direction ?? 'other', path: file };
	}
	for (const { pattern, direction } of FILE_PATTERNS) {
		const match = pattern.exec(text);
		const path = match?.[1] ? normalizePath(match[1]) : '';
		if (path !== '') {
			return { direction, path };
		}
	}
	return { direction: 'other' };
}

/**
 * Tells if a raw Sync log entry reports a change from another device that is not applied yet.
 */
export function isIncomingChange(entry: unknown): boolean {
	const { direction, done } = classifyLogEntry(entry);
	return !done && (direction === 'announce' || direction === 'download' || direction === 'merge' || direction === 'delete');
}

/**
 * Tells if a raw Sync log entry reports that the whole vault is up to date.
 */
export function isFullySyncedEntry(entry: unknown): boolean {
	return logEntryText(entry).toLowerCase() === FULLY_SYNCED_MESSAGE.toLowerCase();
}

function logEntryFile(entry: unknown): string {
	const file = typeof entry === 'object' && entry !== null ? (entry as { file?: unknown }).file : undefined;
	return typeof file === 'string' ? normalizePath(file) : '';
}

function normalizePath(raw: string): string {
	return raw.trim().replace(/^\/+/, '');
}
