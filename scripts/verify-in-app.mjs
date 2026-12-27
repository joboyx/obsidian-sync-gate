/*
 * Runs Sync Gate in a real, separate Obsidian app and checks the lock rules.
 *
 * The script starts Obsidian with a throwaway profile and vault, so it never touches a real
 * vault or account. The app's own Sync code runs; only its server connection is simulated.
 *
 * Usage: npm run verify:app -- [--plugin <dir>] [--shots <dir>] [--only <text>]
 *   --plugin  Folder with main.js, manifest.json and styles.css. Default: the repo root.
 *   --shots   Saves a screenshot of the locked note and of the opened note in this folder.
 *   --only    Runs only the scenarios whose name contains this text.
 *   OBSIDIAN_BIN      Path of the Obsidian executable, when it is not in the default place.
 *   OBSIDIAN_PROFILE  Profile folder to copy the updated app package (obsidian-*.asar) from.
 *
 * Exit code: 0 when every scenario passes, 1 when one fails, 2 when the app cannot start.
 */

import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_BINS = { darwin: '/Applications/Obsidian.app/Contents/MacOS/Obsidian', linux: '/usr/bin/obsidian' };
const DEFAULT_PROFILES = {
	darwin: join(homedir(), 'Library/Application Support/obsidian'),
	linux: join(homedir(), '.config/obsidian'),
};
const START_TIMEOUT_MS = 30_000;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function option(name) {
	const index = process.argv.indexOf(`--${name}`);
	return index === -1 ? undefined : process.argv[index + 1];
}

/** Creates the throwaway profile and vault. */
function prepare(root, pluginDir) {
	const profile = join(root, 'profile');
	const vault = join(root, 'Demo vault');
	const plugin = join(vault, '.obsidian/plugins/sync-gate');
	mkdirSync(profile, { recursive: true });
	mkdirSync(plugin, { recursive: true });
	for (const file of ['main.js', 'manifest.json', 'styles.css']) {
		copyFileSync(join(pluginDir, file), join(plugin, file));
	}
	for (const name of ['Weekly plan', 'Shopping list', 'Ideas']) {
		writeFileSync(join(vault, `${name}.md`), `# ${name}\n\nFirst version.\n`);
	}
	writeFileSync(join(vault, '.obsidian/community-plugins.json'), '["sync-gate"]');
	writeFileSync(join(plugin, 'data.json'), JSON.stringify({ quietUnlockSeconds: 60 }));
	writeFileSync(
		join(profile, 'obsidian.json'),
		JSON.stringify({ vaults: { demo: { path: vault, ts: 1, open: true } }, updateDisabled: true }),
	);
	const source = process.env.OBSIDIAN_PROFILE ?? DEFAULT_PROFILES[process.platform];
	if (source && existsSync(source)) {
		const byVersion = (a, b) => a.localeCompare(b, 'en', { numeric: true });
		const latest = readdirSync(source).filter((name) => /^obsidian-[\d.]+\.asar$/.test(name)).sort(byVersion).pop();
		if (latest) {
			copyFileSync(join(source, latest), join(profile, latest));
		}
	}
	return profile;
}

/** Waits for the debugging port and connects to the vault window. */
async function connect(profile) {
	const deadline = Date.now() + START_TIMEOUT_MS;
	while (Date.now() < deadline) {
		try {
			const port = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0];
			const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
			const page = targets.find((target) => target.type === 'page' && target.url.startsWith('app://'));
			if (page) {
				return await openSession(page.webSocketDebuggerUrl);
			}
		} catch {
			// The app is still starting. The deadline ends the wait.
		}
		await sleep(200);
	}
	throw new Error(`Obsidian did not open a vault window in ${START_TIMEOUT_MS / 1000} s`);
}

async function openSession(url) {
	const socket = new WebSocket(url);
	await new Promise((done, fail) => {
		socket.onopen = done;
		socket.onerror = () => fail(new Error('Could not connect to the Obsidian window'));
	});
	const waiting = new Map();
	let nextId = 0;
	socket.onmessage = ({ data }) => {
		const message = JSON.parse(data);
		waiting.get(message.id)?.(message);
		waiting.delete(message.id);
	};
	const send = (method, params = {}) =>
		new Promise((done, fail) => {
			nextId += 1;
			waiting.set(nextId, (message) => (message.error ? fail(new Error(message.error.message)) : done(message.result)));
			socket.send(JSON.stringify({ id: nextId, method, params }));
		});
	const run = async (fn, ...args) => {
		const expression = `(${fn})(...${JSON.stringify(args)})`;
		const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
		if (exceptionDetails) {
			throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
		}
		return result.value;
	};
	return { send, run };
}

/** Waits until the vault window has loaded. */
async function appLoaded(session) {
	const deadline = Date.now() + START_TIMEOUT_MS;
	while (Date.now() < deadline) {
		// The call fails while the page still loads. The deadline ends the wait.
		if (await session.run(() => !window.beforeReload && Boolean(window.app?.workspace?.layoutReady)).catch(() => false)) {
			return;
		}
		await sleep(200);
	}
	throw new Error(`Obsidian did not load the vault in ${START_TIMEOUT_MS / 1000} s`);
}

/** Stores a made-up account and reloads the app, because Sync does nothing without an account. */
async function signIn(session) {
	await appLoaded(session);
	await session.run(() => {
		localStorage.setItem('obsidian-account', JSON.stringify({ email: 'demo@example.com', name: 'Demo', token: 'demo' }));
		window.beforeReload = true;
	});
	await session.send('Page.reload');
	await appLoaded(session);
}

/** Runs in the app: replaces the Sync server connection with a simulated one. */
async function installServer() {
	const waitFor = async (test) => {
		for (let i = 0; i < 240 && !test(); i += 1) {
			await new Promise((done) => setTimeout(done, 50));
		}
		if (!test()) {
			const sync = window.harness?.sync;
			const state = sync && { status: sync.syncStatus, syncing: sync.syncing, queue: sync.newServerFiles.length, log: sync.syncLog.slice(-3) };
			throw new Error(`Timed out: ${test} ${JSON.stringify(state)}`);
		}
	};
	await waitFor(() => window.app?.workspace?.layoutReady && app.internalPlugins.getPluginById('sync'));
	const syncPlugin = app.internalPlugins.getPluginById('sync');
	if (!syncPlugin.enabled) {
		await syncPlugin.enable();
	}
	const sync = syncPlugin.instance;
	await waitFor(() => sync.initialized);

	const wait = (ms) => new Promise((done) => setTimeout(done, ms));
	const encode = (text) => new TextEncoder().encode(text).buffer;
	const hash = async (data) =>
		Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), (byte) => byte.toString(16).padStart(2, '0')).join('');
	const versions = [];
	const history = (path) => versions.filter((version) => version.path === path).reverse();
	const h = (window.harness = { sync, connected: true, historyFails: false, pullMs: 150, versions });
	const add = async (path, data, device) => {
		const now = Date.now();
		const version = { uid: versions.length + 1, path, size: data.byteLength, hash: await hash(data), ctime: now, mtime: now, folder: false, deleted: false, device, data };
		versions.push(version);
		return version;
	};
	let queue = Promise.resolve();
	const queued = (task) => (queue = queue.then(task, task));
	const server = {
		perFileMax: 1e8,
		lastNetworkRequestTs: 0,
		hasConnection: () => true,
		isConnected: () => h.connected,
		isConnecting: () => false,
		disconnect() {},
		pull: (uid) => queued(async () => {
			await wait(h.pullMs);
			return versions[uid - 1].data;
		}),
		push: (path, _from, folder, _deleted, _ctime, _mtime, _hash, data) => queued(async () => {
			await wait(20);
			if (!folder && data) {
				sync.onPushedFile({ ...(await add(path, data, 'This device')), wasJustPushed: true });
			}
		}),
		listHistory: (path) => queued(async () => {
			await wait(70);
			if (h.historyFails) {
				throw new Error('Simulated failure');
			}
			return { items: history(path).map(({ uid, device }) => ({ uid, device })), more: false };
		}),
	};
	/** Another device changes a note. */
	h.change = async (path, text) => sync.onPushedFile(await add(path, encode(text), 'Phone'));
	h.synced = () => waitFor(() => !sync.syncing && sync.newServerFiles.length === 0 && sync.syncStatus === 'Fully synced');

	// The host can never be reached: the simulated server always reports a connection.
	Object.assign(sync, { vaultId: 'demo', vaultName: 'Demo', host: '127.0.0.1:1', initial: false, ready: true, pause: false, server });
	sync.getServer = async () => server;
	const proto = Object.getPrototypeOf(sync);
	if (typeof proto.getHistory !== 'function' || typeof proto.onPushedFile !== 'function') {
		throw new Error('The internal Sync API changed: update scripts/verify-in-app.mjs');
	}
	const start = Date.now();
	while (!Object.keys(sync.serverFiles).length && Date.now() - start < 5_000) {
		sync.requestSync();
		await wait(200);
	}
	await h.synced();

	/** What the user sees for the active note. */
	h.view = () => {
		const view = app.workspace.activeLeaf.view;
		return {
			locked: view.contentEl.querySelector('.sync-gate-overlay') !== null,
			editing: view.getMode() === 'source',
			title: view.contentEl.querySelector('.sync-gate-card-title')?.textContent ?? '',
			status: document.querySelector('.sync-gate-status')?.dataset.syncGateMode ?? '',
			text: view.data,
		};
	};
	h.open = (path) => app.workspace.getLeaf(false).openFile(app.vault.getFileByPath(path), { state: { mode: 'source' } });
	/** Starts the plugin again, which locks as an app start does. */
	h.restartGate = async () => {
		await app.plugins.disablePlugin('sync-gate');
		await app.plugins.enablePlugin('sync-gate');
	};
	/** Records each change of the lock on the active note until Sync is done. */
	h.watch = async (action) => {
		// A scenario starts with the plugin on and no lock left from the start of the plugin.
		await app.plugins.enablePlugin('sync-gate');
		await wait(50);
		sync.requestSync();
		await waitFor(() => !app.plugins.plugins['sync-gate'].state.locked);
		await h.synced();
		await h.open('Weekly plan.md');
		const t0 = performance.now();
		const at = () => Math.round(performance.now() - t0);
		const locks = [];
		let last;
		const timer = setInterval(() => {
			const now = h.view();
			if (now.locked !== last) {
				last = now.locked;
				locks.push({ at: at(), locked: now.locked, status: now.status, title: now.title, text: now.text });
			}
		}, 10);
		await action(h);
		await wait(200);
		await h.synced();
		const syncedAt = at();
		await wait(300);
		clearInterval(timer);
		return { locks, syncedAt, end: h.view() };
	};
	h.changeOthers = async (count) => {
		for (let i = 1; i <= count; i += 1) {
			await h.change(`Other ${i}.md`, `Change ${Date.now()} ${i}`);
		}
	};
	if (!app.plugins.isEnabled()) {
		await app.plugins.setEnable(true);
	}
	await app.plugins.enablePlugin('sync-gate');
	return { app: document.title.match(/[\d.]+$/)?.[0] ?? 'unknown', plugin: app.plugins.manifests['sync-gate'].version };
}

const openedAt = (run) => run.locks.find((lock, i) => !lock.locked && run.locks.slice(0, i).some((before) => before.locked))?.at;

/** Each scenario runs `action` in the app. `check` returns undefined for a pass, else what went wrong. */
const SCENARIOS = [
	{
		name: 'open note unchanged: opens while other notes sync',
		action: async (h) => {
			await h.changeOthers(20);
			await h.restartGate();
		},
		check: (run) => (openedAt(run) < run.syncedAt / 2 && run.end.editing ? undefined : 'did not open well before the full sync'),
	},
	{
		name: 'open note changed elsewhere: opens after its own download',
		action: async (h) => {
			await h.changeOthers(5);
			await h.change('Weekly plan.md', '# Weekly plan\n\nFrom the phone.\n');
			await h.changeOthers(15);
			await h.restartGate();
		},
		check: (run) => {
			const opened = run.locks.find((lock) => lock.at === openedAt(run));
			if (!opened?.text.includes('From the phone.')) {
				return 'opened without the new text';
			}
			return opened.at < run.syncedAt * 0.8 ? undefined : 'did not open before the full sync';
		},
	},
	{
		name: 'opened note changes again during the sync: locks again',
		action: async (h) => {
			await h.changeOthers(12);
			await h.restartGate();
			await new Promise((done) => setTimeout(done, 700));
			await h.change('Weekly plan.md', '# Weekly plan\n\nSecond change.\n');
			await h.changeOthers(8);
		},
		check: (run) => {
			const order = run.locks.map((lock) => lock.locked).join();
			const last = run.locks.at(-1);
			return order.endsWith('true,false,true,false') && last.text.includes('Second change.') ? undefined : `lock order was ${order}`;
		},
	},
	{
		name: 'version check fails: waits for the full sync',
		action: async (h) => {
			h.historyFails = true;
			await h.changeOthers(10);
			await h.restartGate();
			await h.synced();
			h.historyFails = false;
		},
		check: (run) => (openedAt(run) >= run.syncedAt - 400 && run.end.editing ? undefined : `opened at ${openedAt(run)} ms`),
	},
	{
		name: 'Sync connects after the start: opens soon after the connection',
		action: async (h) => {
			await h.changeOthers(25);
			h.connected = false;
			await h.restartGate();
			await new Promise((done) => setTimeout(done, 600));
			h.connected = true;
			h.sync.log('Connection successful. Detecting changes...');
		},
		check: (run) => (openedAt(run) > 500 && openedAt(run) < 1200 ? undefined : `opened at ${openedAt(run)} ms`),
	},
	{
		name: 'another note opened during the sync: opens after its own check',
		action: async (h) => {
			await h.changeOthers(20);
			await h.restartGate();
			await new Promise((done) => setTimeout(done, 600));
			await h.open('Shopping list.md');
		},
		check: (run) => {
			const last = run.locks.at(-1);
			return !last.locked && last.text.includes('Shopping list') && last.at < run.syncedAt * 0.8 ? undefined : 'the second note did not open early';
		},
	},
	{
		name: 'plugin turned off during a version check: no lock stays behind',
		action: async (h) => {
			await h.changeOthers(5);
			await h.restartGate();
			await app.plugins.disablePlugin('sync-gate');
			await h.synced();
		},
		check: (run) => (!run.end.locked && run.end.editing ? undefined : 'the lock card stayed'),
	},
	{
		name: 'live change to the open note (R2): only a short one-note lock',
		action: async (h) => h.change('Weekly plan.md', '# Weekly plan\n\nLive change.\n'),
		check: (run) => {
			const lock = run.locks.find((entry) => entry.locked);
			if (!lock) {
				return 'did not lock';
			}
			return lock.title === 'Updating from another device' && !run.end.locked && run.end.text.includes('Live change.') ? undefined : 'wrong lock';
		},
	},
	{
		name: 'live change to another note (R3): no lock',
		action: async (h) => h.changeOthers(3),
		check: (run) => (run.locks.some((lock) => lock.locked) ? 'locked' : undefined),
	},
];

async function saveShots(session, dir) {
	mkdirSync(dir, { recursive: true });
	const shot = async (name) => {
		const { data } = await session.send('Page.captureScreenshot', { format: 'png' });
		writeFileSync(join(dir, `${name}.png`), Buffer.from(data, 'base64'));
	};
	await session.run(async () => {
		// The first-run question about the vault author covers the note.
		document.querySelectorAll('.modal-container').forEach((modal) => modal.remove());
		await window.harness.open('Weekly plan.md');
		window.harness.historyFails = true;
		await window.harness.changeOthers(20);
		await window.harness.restartGate();
		await new Promise((done) => setTimeout(done, 400));
	});
	await shot('locked');
	await session.run(async () => {
		window.harness.historyFails = false;
		await window.harness.restartGate();
		await new Promise((done) => setTimeout(done, 700));
	});
	await shot('opened-while-syncing');
	await session.run(() => window.harness.synced());
}

async function main() {
	const bin = process.env.OBSIDIAN_BIN ?? DEFAULT_BINS[process.platform];
	if (!bin || !existsSync(bin)) {
		throw new Error('Obsidian not found. Set OBSIDIAN_BIN to its executable.');
	}
	const root = mkdtempSync(join(tmpdir(), 'sync-gate-verify-'));
	const profile = prepare(root, resolve(option('plugin') ?? REPO));
	const child = spawn(bin, [`--user-data-dir=${profile}`, '--remote-debugging-port=0', '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'], {
		stdio: 'ignore',
		// Each Obsidian start replaces the socket of the `obsidian` command in the home folder.
		// With its own home folder, this app leaves the socket of the user's app alone.
		env: { ...process.env, HOME: root, XDG_RUNTIME_DIR: root },
	});
	try {
		const session = await connect(profile);
		await signIn(session);
		console.log('App:', JSON.stringify(await session.run(installServer)));
		const only = option('only') ?? '';
		const results = [];
		for (const { name, action, check } of SCENARIOS.filter((scenario) => scenario.name.includes(only))) {
			const run = await session.run(`(async () => window.harness.watch(${action}))`);
			const problem = check(run);
			results.push(problem === undefined);
			const opened = openedAt(run);
			console.log(`${problem === undefined ? 'pass' : 'FAIL'}  ${name}  [note open: ${opened ?? '-'} ms, all synced: ${run.syncedAt} ms]${problem ? `  ${problem}` : ''}`);
		}
		if (option('shots')) {
			await saveShots(session, resolve(option('shots')));
		}
		return results.every(Boolean) ? 0 : 1;
	} finally {
		const closed = new Promise((done) => child.once('exit', done));
		child.kill();
		await Promise.race([closed, sleep(5000)]);
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	}
}

main().then(
	(code) => process.exit(code),
	(error) => {
		console.error(`Could not run the app check: ${error.message}`);
		process.exit(2);
	},
);
