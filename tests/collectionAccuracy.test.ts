import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildRepositoryHandoffPacket } from '../src/commands/handoff.ts';
import { buildIssueTriagePacket } from '../src/commands/triage.ts';
import { buildPullRequestReviewPacket } from '../src/commands/review.ts';
import { REPOSITORY_NPM_VERIFICATION_REQUIRES_REVIEW, UNCONFIRMED_REPOSITORY_VERIFICATION } from '../src/commands/repositoryVerificationPlan.ts';
import { buildDoctorReport } from '../src/doctor.ts';
import { runReadOnlyCommand, type ReadOnlyCommandRunner } from '../src/shell/runReadOnlyCommand.ts';

function workspace(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'mck-accuracy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const origin = 'https://github.com/Owner/Repo';
const complete = `origin\t${origin}.git (fetch)\n`;
const manifest = '{"packageManager":"npm@10","scripts":{"test":"synthetic"}}';

function fixture(cwd: string, fields = {}, remotes = complete, truncated = false): ReadOnlyCommandRunner {
  return (argv) => {
    const stdout = argv[0] === 'git'
      ? ({ 'rev-parse': `${cwd}\n`, remote: remotes, branch: 'main\n' }[argv[1]] ?? '')
      : argv[2] === 'list' ? '[]'
      : argv[1] === 'repo' ? '{"nameWithOwner":"Owner/Repo"}'
      : JSON.stringify({ number: 1, url: `${origin}/${argv[1] === 'pr' ? 'pull' : 'issues'}/1`, ...fields });
    return {
      argv: [...argv], allowed: true, ok: true, exitCode: 0, stdout, stderr: '',
      truncated: argv[1] === 'remote' && truncated, durationMs: 0, reason: 'fixture',
    };
  };
}

function packets(cwd: string, runCommand: ReadOnlyCommandRunner) {
  return [
    buildRepositoryHandoffPacket({ cwd, runCommand }),
    buildIssueTriagePacket('1', { cwd, runCommand }),
    buildPullRequestReviewPacket('1', { cwd, runCommand }),
  ];
}

test('branch display preferences cannot add a changed path to a clean or dirty tree', (t) => {
  const cwd = workspace(t);
  const env = { GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'status.branch', GIT_CONFIG_VALUE_0: 'true' };
  execFileSync('git', ['init', '--quiet'], { cwd, env: { ...process.env, ...env } });
  const runCommand: ReadOnlyCommandRunner = (argv, options) => argv[1] === 'status'
    ? runReadOnlyCommand(argv, { ...options, env }) : fixture(cwd)(argv);
  for (const expected of ['Working tree appears clean.', 'Working tree has 1 changed path(s).']) {
    const report = buildDoctorReport({ cwd, runCommand });
    assert.equal(report.checks.find((c) => c.name === 'git-working-tree')?.detail, expected);
    assert.ok(buildRepositoryHandoffPacket({ cwd, runCommand }).currentContext.includes(expected));
    writeFileSync(join(cwd, 'file'), '');
  }
});

test('a truncated remote can establish a name before it establishes repository identity', (t) => {
  const cwd = workspace(t);
  writeFileSync(join(cwd, 'package.json'), manifest);
  const partial = `upstream\t${origin}Extra.git (fetch)\n`;
  for (const prefix of ['', complete]) {
    for (const length of [3, partial.indexOf('Extra'), partial.indexOf(' (fetch)')]) {
      const stdout = prefix + partial.slice(0, length) + '\n[output truncated]';
      const results = packets(cwd, fixture(cwd, {}, stdout, true));
      for (const p of results) {
        assert.equal(p.verificationPlan[0], prefix ? REPOSITORY_NPM_VERIFICATION_REQUIRES_REVIEW : UNCONFIRMED_REPOSITORY_VERIFICATION);
      }
      const text = results[0].currentContext.join('\n');
      assert.match(text, /limit/i);
      assert.doesNotMatch(text, /\[output|\bups\b/);
      assert.equal(text.includes('upstream'), length > 3);
    }
  }
});

test('only the Git line ending is removed from the repository root', { skip: process.platform === 'win32' }, (t) => {
  const parent = workspace(t);
  const cwd = join(parent, 'repo ');
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'AGENTS.md'), '# Correct');
  writeFileSync(join(cwd, 'package.json'), manifest);
  const results = packets(cwd, fixture(cwd));
  assert.match(results[0].repositoryInstructions[0], /# Correct/);
  for (const p of results) assert.equal(p.verificationPlan[0], REPOSITORY_NPM_VERIFICATION_REQUIRES_REVIEW);
});

test('explicit targets preserve returned spelling while accepting the same owner and repo', () => {
  const runCommand = fixture('');
  for (const [path, build] of [['issues', buildIssueTriagePacket], ['pull', buildPullRequestReviewPacket]] as const) {
    const url = `${origin}/${path}/1`;
    assert.equal(build(url.toLowerCase(), { runCommand }).sourceProvenance?.canonicalUrl, url);
    assert.equal(build(url.replace('Repo', 'Other'), { runCommand }).sourceProvenance, undefined);
    assert.equal(build(url.replace('/1', '/2'), { runCommand }).sourceProvenance, undefined);
  }
});

test('a target or login containing a keyword does not add evidence to an issue', () => {
  const url = 'https://github.com/owner/node/issues/1';
  const neutral = buildIssueTriagePacket('1', { runCommand: fixture('', { url }) });
  const named = buildIssueTriagePacket(url, {
    runCommand: fixture('', { url, author: { login: 'expected' }, comments: [{ author: { login: 'error' } }] }),
  });
  assert.deepEqual(named.intakeQualityCheck.slice(0, 4), neutral.intakeQualityCheck.slice(0, 4));
});

test('review counts and presence come from returned data, not explanatory text', () => {
  const empty = buildPullRequestReviewPacket('1', { runCommand: fixture('', { files: [], body: ' \n' }) });
  assert.doesNotMatch(empty.technicalSurface.join('\n'), /Changed files: \d/);
  assert.doesNotMatch(empty.intakeQualityCheck.join('\n'), /summary: present|description excerpt: present/);
  const files = Array.from({ length: 20 }, (_, i) => ({ path: `file${i}` }));
  const partial = buildPullRequestReviewPacket('1', { runCommand: fixture('', { files }) });
  assert.doesNotMatch(partial.technicalSurface.join('\n'), /Changed files: 20\./);
  assert.match(partial.technicalSurface.join('\n'), /file19/);
  const zero = buildPullRequestReviewPacket('1', { runCommand: fixture('', { changedFiles: 0, files: [] }) });
  assert.equal(zero.technicalSurface[0], 'Changed files: 0.');
});

test('a heading cut through an astral character ends at a code point boundary', (t) => {
  const cwd = workspace(t);
  const prefix = '# ' + 'a'.repeat(197);
  writeFileSync(join(cwd, 'AGENTS.md'), prefix + '🧭');
  const packet = buildRepositoryHandoffPacket({ cwd, runCommand: fixture(cwd) });
  assert.ok(packet.repositoryInstructions[0].endsWith(prefix + '….'));
});

test('a failed collection does not cut an astral character in the target label', () => {
  const prefix = 'a'.repeat(239);
  const failed = buildIssueTriagePacket(prefix + '🧭', { runCommand: fixture('', { number: 0 }) });
  assert.equal(failed.source, 'issue/' + prefix);
});

test('a Unicode space inside a Git remote name is part of the name', (t) => {
  const cwd = workspace(t);
  writeFileSync(join(cwd, 'package.json'), manifest);
  const runCommand = fixture(cwd, {}, complete.replace('origin', 'team\u3000one'));
  const results = packets(cwd, runCommand);
  assert.ok(results[0].currentContext.join('\n').includes('team\u3000one'));
  for (const p of results) assert.equal(p.verificationPlan[0], REPOSITORY_NPM_VERIFICATION_REQUIRES_REVIEW);
});

test('a truncated Git root cannot identify a directory for instructions or npm', (t) => {
  const cwd = workspace(t);
  writeFileSync(join(cwd, 'AGENTS.md'), '# Unconfirmed');
  writeFileSync(join(cwd, 'package.json'), manifest);
  const run = fixture(cwd);
  const results = packets(cwd, (argv) => argv[1] === 'rev-parse'
    ? { ...run(argv), stdout: cwd, truncated: true } : run(argv));
  assert.match(results[0].repositoryInstructions[0], /not inspected/);
  assert.doesNotMatch(results[0].currentContext.join('\n'), /git root: available/);
  for (const p of results) assert.equal(p.verificationPlan[0], UNCONFIRMED_REPOSITORY_VERIFICATION);
});

test('a branch whose entire name is a Unicode space is still a branch', (t) => {
  const cwd = workspace(t);
  const run = fixture(cwd);
  for (const name of ['\u3000', '']) {
    const runCommand: ReadOnlyCommandRunner = argv => argv[1] === 'branch'
      ? { ...run(argv), stdout: name + '\n' } : run(argv);
    const check = buildDoctorReport({ cwd, runCommand }).checks.find(c => c.name === 'git-current-branch');
    assert.equal(check?.status, name ? 'pass' : 'warn');
    assert.equal(buildRepositoryHandoffPacket({ cwd, runCommand }).currentContext.join().includes('Current branch detected'), !!name);
  }
});

test('a UTF-8 BOM in a valid npm manifest does not hide verification metadata', (t) => {
  const cwd = workspace(t);
  writeFileSync(join(cwd, 'package.json'), '\uFEFF' + manifest);
  for (const p of packets(cwd, fixture(cwd))) assert.equal(p.verificationPlan[0], REPOSITORY_NPM_VERIFICATION_REQUIRES_REVIEW);
});

test('directories with lockfile names are not npm evidence', (t) => {
  const cwd = workspace(t);
  writeFileSync(join(cwd, 'package.json'), '{"scripts":{"test":"placeholder"}}');
  mkdirSync(join(cwd, 'package-lock.json'));
  mkdirSync(join(cwd, 'npm-shrinkwrap.json'));
  for (const p of packets(cwd, fixture(cwd))) assert.equal(p.verificationPlan[0], UNCONFIRMED_REPOSITORY_VERIFICATION);
});

test('review distinguishes an unknown draft flag from an explicit false', () => {
  for (const [isDraft, status] of [[undefined, 'unknown'], [null, 'unknown'], [false, 'no'], [true, 'yes']] as const) {
    const packet = buildPullRequestReviewPacket('1', { runCommand: fixture('', { isDraft }) });
    assert.ok(packet.currentContext.includes(`Draft: ${status}.`));
  }
});
