import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/*
 * Guard for the release chain: ci.yml runs the checks on pull requests and on
 * main; its `release` job calls release.yml only after every check passed on a
 * main push, and only while that commit is still the tip of main. These tests
 * fail when a check job leaves the gate, when a check job sets
 * continue-on-error, when release.yml gets a trigger of its own, or when the
 * deploy key push path drifts.
 */

const WORKFLOWS = join(import.meta.dirname, '..', '.github', 'workflows');
const CI_YML = readFileSync(join(WORKFLOWS, 'ci.yml'), 'utf8');
const RELEASE_YML = readFileSync(join(WORKFLOWS, 'release.yml'), 'utf8');

/** Jobs of ci.yml that are not checks: the gate and the release call. */
const RELEASE_JOBS = ['release-gate', 'release'];

/**
 * Top-level `jobs:` entries of a workflow, as name → body, in file order. A job
 * starts at a two-space `<name>:` line under `jobs:` and runs to the next one.
 * Comment lines are left out of every body, so comment text never counts as a
 * setting.
 */
function jobs(workflow: string): Map<string, string> {
	const out = new Map<string, string>();
	let inJobs = false;
	let current: string | undefined;
	for (const line of workflow.split('\n')) {
		if (line.trim().startsWith('#')) continue;
		if (line !== '' && !line.startsWith(' ')) {
			inJobs = line === 'jobs:';
			current = undefined;
			continue;
		}
		if (!inJobs) continue;
		const name = /^ {2}([^\s#][^:]*):$/.exec(line)?.[1];
		if (name !== undefined) {
			current = name;
			out.set(name, '');
		} else if (current !== undefined) {
			out.set(current, `${out.get(current) ?? ''}${line}\n`);
		}
	}
	return out;
}

/** The body of one job; fails the test when the job is missing. */
function job(all: Map<string, string>, name: string): string {
	const body = all.get(name);
	if (body === undefined) throw new Error(`workflow must keep the \`${name}\` job`);
	return body;
}

/** Job names in the `needs: [a, b]` line of a job body. */
function needs(body: string): string[] {
	const line = /^\s*needs:\s*(.+)$/m.exec(body)?.[1];
	if (line === undefined) throw new Error('job must declare needs');
	return line
		.replace(/^\[/, '')
		.replace(/\]$/, '')
		.split(',')
		.map((name) => name.trim())
		.filter((name) => name !== '');
}

/** The trimmed, non-comment lines of the top-level `<key>:` block. */
function topLevelBlock(workflow: string, key: string): string[] {
	const lines = workflow.split('\n');
	const start = lines.indexOf(`${key}:`);
	if (start === -1) return [];
	const block: string[] = [];
	for (const line of lines.slice(start + 1)) {
		if (line !== '' && !line.startsWith(' ')) break;
		const trimmed = line.trim();
		if (trimmed !== '' && !trimmed.startsWith('#')) block.push(trimmed);
	}
	return block;
}

const ciJobs = jobs(CI_YML);
const checkJobs = [...ciJobs.keys()].filter((name) => !RELEASE_JOBS.includes(name));

describe('workflow parser', () => {
	it('reads top-level jobs and their needs, without comment lines', () => {
		const parsed = jobs(
			'on:\n  push:\njobs:\n  a:\n    steps:\n      - run: x\n  # note: continue-on-error\n  b-c:\n    needs: [a]\nenv:\n  K: v\n',
		);

		expect([...parsed.keys()]).toEqual(['a', 'b-c']);
		expect(needs(job(parsed, 'b-c'))).toEqual(['a']);
		expect(job(parsed, 'a')).not.toContain('continue-on-error');
	});
});

describe('ci.yml', () => {
	it('keeps the `check` job that the main ruleset requires by name', () => {
		expect(checkJobs).toContain('check');
	});

	it('gates the release on every check job', () => {
		expect(needs(job(ciJobs, 'release-gate')).sort()).toEqual([...checkJobs].sort());
	});

	it('lets no check job pass on a failure', () => {
		for (const name of checkJobs) {
			expect([name, job(ciJobs, name).includes('continue-on-error:')]).toEqual([name, false]);
		}
	});

	it('runs the gate only for a main push that is still the tip of main', () => {
		const gate = job(ciJobs, 'release-gate');

		expect(gate).toContain("if: github.event_name == 'push' && github.ref == 'refs/heads/main'");
		expect(gate).toContain('git/ref/heads/main');
		expect(gate).toContain('"$tip" == "$GITHUB_SHA"');
		expect(gate).not.toContain('contents: write');
	});

	it('calls release.yml only from the gated release job', () => {
		const release = job(ciJobs, 'release');

		expect(needs(release)).toEqual(['release-gate']);
		expect(release).toContain("if: needs.release-gate.outputs.current == 'true'");
		expect(release).toContain('uses: ./.github/workflows/release.yml');
		expect(release).toContain('contents: write');
		// Without `inherit` the called job sees an empty RELEASE_DEPLOY_KEY and its push is refused.
		expect(release).toContain('secrets: inherit');
	});

	it('defaults to a read-only token and sets a timeout on every job it runs', () => {
		expect(topLevelBlock(CI_YML, 'permissions')).toEqual(['contents: read']);
		for (const [name, body] of ciJobs) {
			const timed = body.includes('uses: ./.github/workflows/') ? RELEASE_YML : body;
			expect([name, timed.includes('timeout-minutes:')]).toEqual([name, true]);
		}
	});
});

describe('release.yml', () => {
	it('has no trigger of its own', () => {
		expect(topLevelBlock(RELEASE_YML, 'on')).toEqual(['workflow_call:']);
	});

	it('pushes with the deploy key from the main-only release environment', () => {
		expect(RELEASE_YML).toContain('environment: release');
		expect(RELEASE_YML).toContain('ssh-key: ${{ secrets.RELEASE_DEPLOY_KEY }}');
	});

	it('pushes main and the tag only after the build check, then publishes', () => {
		const order = [
			'version=$(bash scripts/tag-release.sh)',
			'npm run build',
			'name: Check the release files',
			'git push --atomic origin HEAD:main',
			'gh release create',
		];
		const at = order.map((step) => RELEASE_YML.indexOf(step));

		expect(at).not.toContain(-1);
		expect([...at].sort((a, b) => a - b)).toEqual(at);
	});

	it('resumes a HEAD tag that has no GitHub Release instead of ending green', () => {
		const resume = /if \[\[ -z "\$tag" \]\] \|\| gh release view "\$tag"[^\n]*\n[^\n]*skip:[^\n]*\n\s*else\n[^\n]*resume:[^\n]*\n\s*version="\$tag"/;

		expect(RELEASE_YML).toMatch(/tag=\$\(git tag --points-at HEAD/);
		expect(RELEASE_YML).toMatch(resume);
	});

	it('publishes the release with the three plugin files, never a draft', () => {
		expect(RELEASE_YML).toContain('gh release create "$VERSION" main.js manifest.json styles.css');
		expect(RELEASE_YML).toContain('--verify-tag');
		expect(RELEASE_YML).not.toContain('--draft');
	});

	it('is the only workflow besides ci.yml, so no tag push can start a release', () => {
		expect(readdirSync(WORKFLOWS).sort()).toEqual(['ci.yml', 'release.yml']);
	});
});
