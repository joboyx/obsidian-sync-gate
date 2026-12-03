import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const REPO_ROOT = join(import.meta.dirname, '..');
const BOT = 'github-actions[bot]';
const VERSION_FILES = ['manifest.json', 'package-lock.json', 'package.json', 'versions.json'];

interface TagRepo {
	dir: string;
	work: string;
	origin: string;
	git: (cwd: string, ...args: string[]) => string;
	tagRelease: (...args: string[]) => SpawnSyncReturns<string>;
	commit: (subject: string) => void;
	remoteRef: (ref: string) => string;
	json: (file: string) => Record<string, unknown>;
}

/**
 * A temporary bare `origin` and a clone `work` on `main` at version 1.4.0: the
 * version files, the `version` hook and the tag script committed and pushed.
 * Git reads an empty global config and no system config, so the host git
 * config is never used or changed.
 */
function makeRepo(version = '1.4.0'): TagRepo {
	const dir = mkdtempSync(join(tmpdir(), 'sync-gate-tag-release-'));
	const globalConfig = join(dir, 'gitconfig');
	writeFileSync(globalConfig, '');
	const env: typeof process.env = { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' };
	for (const name of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_DIR', 'GIT_WORK_TREE']) {
		delete env[name];
	}
	// The test's own commits name a test author; the script's commit must not inherit it.
	const authorEnv: typeof process.env = {
		...env,
		GIT_AUTHOR_NAME: 'Test',
		GIT_AUTHOR_EMAIL: 'test@example.com',
		GIT_COMMITTER_NAME: 'Test',
		GIT_COMMITTER_EMAIL: 'test@example.com',
	};
	const origin = join(dir, 'origin.git');
	const work = join(dir, 'work');

	const git = (cwd: string, ...args: string[]): string => {
		const result = spawnSync('git', args, { cwd, env: authorEnv, encoding: 'utf8' });
		if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
		return result.stdout.trim();
	};
	const writeJson = (file: string, value: unknown) =>
		writeFileSync(join(work, file), `${JSON.stringify(value, null, '\t')}\n`);

	git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
	git(dir, 'init', '-q', '-b', 'main', work);
	mkdirSync(join(work, 'scripts'));
	copyFileSync(join(REPO_ROOT, 'scripts', 'tag-release.sh'), join(work, 'scripts', 'tag-release.sh'));
	copyFileSync(join(REPO_ROOT, 'version-bump.mjs'), join(work, 'version-bump.mjs'));
	writeJson('package.json', {
		name: 'demo-plugin',
		version,
		private: true,
		type: 'module',
		scripts: { version: 'node version-bump.mjs && git add manifest.json versions.json' },
	});
	writeJson('package-lock.json', {
		name: 'demo-plugin',
		version,
		lockfileVersion: 3,
		requires: true,
		packages: { '': { name: 'demo-plugin', version } },
	});
	writeJson('manifest.json', { id: 'demo-plugin', version, minAppVersion: '1.5.0' });
	writeJson('versions.json', { [version]: '1.5.0' });
	git(work, 'add', '.');
	git(work, 'commit', '-q', '-m', 'feat: first');
	git(work, 'remote', 'add', 'origin', origin);
	git(work, 'push', '-q', 'origin', 'main');

	return {
		dir,
		work,
		origin,
		git,
		tagRelease: (...args) => spawnSync('bash', ['scripts/tag-release.sh', ...args], { cwd: work, env, encoding: 'utf8' }),
		commit: (subject) => {
			writeFileSync(join(work, 'change.txt'), `${subject}\n`);
			git(work, 'add', 'change.txt');
			git(work, 'commit', '-q', '-m', subject);
		},
		remoteRef: (ref) => {
			const result = spawnSync('git', ['rev-parse', '-q', '--verify', `${ref}^{commit}`], { cwd: origin, env, encoding: 'utf8' });
			return result.status === 0 ? result.stdout.trim() : '';
		},
		json: (file) => JSON.parse(readFileSync(join(work, file), 'utf8')) as Record<string, unknown>,
	};
}

describe('scripts/tag-release.sh', () => {
	const repos: TagRepo[] = [];
	const repo = (version?: string): TagRepo => {
		const made = makeRepo(version);
		repos.push(made);
		return made;
	};

	afterAll(() => {
		for (const made of repos) rmSync(made.dir, { recursive: true, force: true });
	});

	it('tags the current version with no commit on the first run and pushes nothing', () => {
		const r = repo();
		const head = r.git(r.work, 'rev-parse', 'HEAD');

		const result = r.tagRelease();

		expect(result.status).toBe(0);
		expect(result.stdout).toBe('1.4.0\n');
		expect(r.git(r.work, 'rev-parse', 'HEAD')).toBe(head);
		expect(r.git(r.work, 'rev-parse', '1.4.0^{commit}')).toBe(head);
		expect(r.git(r.work, 'tag', '-l', '--format=%(objecttype)|%(taggername)|%(contents:subject)', '1.4.0')).toBe(
			`tag|${BOT}|Sync Gate 1.4.0`,
		);
		expect(r.remoteRef('refs/tags/1.4.0')).toBe('');
	});

	it('bumps the patch for a later commit in every version file, commits as the bot and tags it', () => {
		const r = repo();
		const first = r.git(r.work, 'rev-parse', 'HEAD');
		expect(r.tagRelease().status).toBe(0);
		r.commit('feat: second');
		const feature = r.git(r.work, 'rev-parse', 'HEAD');

		const result = r.tagRelease();

		expect(result.status).toBe(0);
		expect(result.stdout).toBe('1.4.1\n');
		const head = r.git(r.work, 'rev-parse', 'HEAD');
		expect(r.git(r.work, 'log', '-1', '--pretty=%s|%an|%cn')).toBe(`chore(release): v1.4.1|${BOT}|${BOT}`);
		expect(r.git(r.work, 'rev-parse', 'HEAD^')).toBe(feature);
		expect(r.git(r.work, 'show', '--name-only', '--pretty=', 'HEAD').split('\n').sort()).toEqual(VERSION_FILES);
		expect(r.json('package.json').version).toBe('1.4.1');
		expect(r.json('package-lock.json').version).toBe('1.4.1');
		expect(r.json('manifest.json').version).toBe('1.4.1');
		expect(r.json('versions.json')).toEqual({ '1.4.0': '1.5.0', '1.4.1': '1.5.0' });
		expect(r.git(r.work, 'status', '--porcelain')).toBe('');
		expect(spawnSync('git', ['config', '--local', '--get-regexp', '^user\\.'], { cwd: r.work, encoding: 'utf8' }).stdout).toBe('');
		expect(r.git(r.work, 'rev-parse', '1.4.1^{commit}')).toBe(head);
		expect(r.remoteRef('refs/heads/main')).toBe(first);
	});

	it('releases a raised version from a pull request with no release commit', () => {
		const r = repo();
		expect(r.tagRelease().stdout).toBe('1.4.0\n');
		const bump = spawnSync('npm', ['version', '1.5.0', '--no-git-tag-version'], { cwd: r.work, encoding: 'utf8' });
		expect(bump.status).toBe(0);
		r.git(r.work, 'commit', '-q', '-am', 'feat: raise the version to 1.5.0');
		const head = r.git(r.work, 'rev-parse', 'HEAD');

		const result = r.tagRelease();

		expect(result.stdout).toBe('1.5.0\n');
		expect(r.git(r.work, 'rev-parse', 'HEAD')).toBe(head);
		expect(r.json('manifest.json').version).toBe('1.5.0');
		expect(r.git(r.work, 'rev-parse', '1.5.0^{commit}')).toBe(head);
	});

	it('skips a chore(release): HEAD: prints nothing and makes no tag', () => {
		const r = repo();
		r.commit('chore(release): v1.4.0');

		const result = r.tagRelease();

		expect(result.status).toBe(0);
		expect(result.stdout).toBe('');
		expect(result.stderr).toMatch(/skip: HEAD is already a chore\(release\): commit/);
		expect(r.git(r.work, 'tag', '--list')).toBe('');
	});

	it('skips a HEAD that already has a version tag', () => {
		const r = repo();
		expect(r.tagRelease().stdout).toBe('1.4.0\n');

		const result = r.tagRelease();

		expect(result.stdout).toBe('');
		expect(result.stderr).toMatch(/skip: HEAD is already tagged 1\.4\.0/);
		expect(r.git(r.work, 'tag', '--list')).toBe('1.4.0');
	});

	it('skips over a tag that is taken only on origin, on a commit on no branch, and leaves it unchanged', () => {
		const r = repo();
		r.git(r.work, 'checkout', '-q', '-b', 'side');
		r.commit('feat: side');
		const side = r.git(r.work, 'rev-parse', 'HEAD');
		r.git(r.work, 'tag', '-a', '1.4.0', '-m', '1.4.0');
		r.git(r.work, 'push', '-q', 'origin', '1.4.0');
		r.git(r.work, 'checkout', '-q', 'main');
		r.git(r.work, 'branch', '-q', '-D', 'side');
		r.git(r.work, 'tag', '-d', '1.4.0');

		const result = r.tagRelease();

		expect(result.stdout).toBe('1.4.1\n');
		expect(result.stderr).toMatch(/tag 1\.4\.0 is taken/);
		expect(r.remoteRef('refs/tags/1.4.0')).toBe(side);
		expect(r.git(r.work, 'rev-parse', '1.4.1^{commit}')).toBe(r.git(r.work, 'rev-parse', 'HEAD'));
	});

	it('refuses an argument and a version that is not X.Y.Z', () => {
		const unknown = repo().tagRelease('--push');
		const bad = repo('1.4');
		const notSemver = bad.tagRelease();

		expect(unknown.status).toBe(2);
		expect(unknown.stderr).toMatch(/usage: scripts\/tag-release\.sh$/m);
		expect(notSemver.status).toBe(1);
		expect(notSemver.stderr).toMatch(/package\.json version is not X\.Y\.Z: 1\.4/);
		expect(bad.git(bad.work, 'tag', '--list')).toBe('');
	});
});
