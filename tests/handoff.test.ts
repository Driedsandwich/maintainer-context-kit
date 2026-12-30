import fs, { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { buildRepositoryHandoffPacket, buildSyntheticHandoffPacket, renderRepositoryHandoffPacket, renderSyntheticHandoffPacket } from '../src/commands/handoff.ts';
import { MAX_PACKAGE_JSON_BYTES, UNCONFIRMED_REPOSITORY_VERIFICATION } from '../src/commands/repositoryVerificationPlan.ts';
import { buildDoctorReport } from '../src/doctor.ts';
import { runReadOnlyCommand, type ReadOnlyCommandResult, type ReadOnlyCommandRunner } from '../src/shell/runReadOnlyCommand.ts';

function ok(argv: readonly string[], stdout: string): ReadOnlyCommandResult {
  return {
    argv: [...argv],
    allowed: true,
    ok: true,
    exitCode: 0,
    stdout,
    stderr: '',
    truncated: false,
    durationMs: 1,
    reason: 'test command allowed',
  };
}

function fail(argv: readonly string[], stderr: string): ReadOnlyCommandResult {
  return {
    argv: [...argv],
    allowed: true,
    ok: false,
    exitCode: 1,
    stdout: '',
    stderr,
    truncated: false,
    durationMs: 1,
    reason: 'test command allowed',
  };
}

function fixtureDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mck-fixture-'));
  mkdirSync(join(dir, '.cursor'));
  writeFileSync(join(dir, 'AGENTS.md'), '# Agent instructions\n\nUse read-only operations only.\n', 'utf8');
  writeFileSync(join(dir, '.cursor', 'rules'), '# Cursor rules\n\nSynthetic fixture only.\n', 'utf8');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { check: 'node check.mjs', 'test:e2e': 'node e2e.mjs' } }), 'utf8');
  writeFileSync(join(dir, 'package-lock.json'), '{}', 'utf8');
  return dir;
}

function largeWorkingTree(t: TestContext): { cwd: string; runCommand: ReadOnlyCommandRunner } {
  const cwd = mkdtempSync(join(tmpdir(), 'mck-git-status-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' };
  const init = spawnSync('git', ['init', '--quiet'], { cwd, env: { ...process.env, ...env }, encoding: 'utf8' });
  assert.ifError(init.error);
  assert.equal(init.status, 0, init.stderr);

  for (let index = 0; index < 160; index += 1) {
    writeFileSync(join(cwd, `synthetic-untracked-file-with-a-long-name-${index}.txt`), '');
  }
  const runCommand: ReadOnlyCommandRunner = (argv, options) => argv[0] === 'git'
    ? runReadOnlyCommand(argv, { ...options, env })
    : fail(argv, 'not available');

  return { cwd, runCommand };
}

test('handoff reports truncated Git status without an exact changed path count', (t) => {
  const packet = buildRepositoryHandoffPacket(largeWorkingTree(t));
  const context = packet.currentContext.join('\n');
  assert.match(context, /Working tree status exceeded the collection limit/);
  assert.doesNotMatch(context, /has \d+ changed path\(s\)/);
});

test('doctor reports truncated Git status without an exact changed path count', (t) => {
  const check = buildDoctorReport(largeWorkingTree(t)).checks.find((entry) => entry.name === 'git-working-tree');
  assert.equal(check?.status, 'warn');
  assert.match(check?.detail ?? '', /output exceeded the collection limit/);
  assert.doesNotMatch(check?.detail ?? '', /has \d+ changed path\(s\)/);
});

function fakeRunner(repoRoot: string, remoteName = 'origin', branchName = 'main'): ReadOnlyCommandRunner {
  return (argv) => {
    const key = argv.join(' ');
    const outputs: Record<string, string> = {
      'git rev-parse --show-toplevel': `${repoRoot}\n`,
      'git branch --show-current': branchName ? `${branchName}\n` : '',
      'git status --short --no-branch': '',
      'git remote -v': `${remoteName}\thttps://github.com/example/repo.git (fetch)\n${remoteName}\thttps://github.com/example/repo.git (push)\n`,
      'gh repo view --json nameWithOwner,isPrivate,defaultBranchRef,url': '{"nameWithOwner":"example/repo","isPrivate":true,"defaultBranchRef":{"name":"main"},"url":"https://github.com/example/repo"}\n',
      'gh issue list --state open --limit 10 --json number,title,updatedAt': '[{"number":1,"title":"Synthetic bug report","updatedAt":"2026-07-02T00:00:00Z"}]\n',
      'gh pr list --state open --limit 10 --json number,title,isDraft,updatedAt': '[{"number":2,"title":"Synthetic PR","isDraft":false,"updatedAt":"2026-07-02T00:00:00Z"}]\n',
    };
    return outputs[key] !== undefined ? ok(argv, outputs[key]) : fail(argv, 'not found');
  };
}

test('synthetic handoff packet uses public-safe demo source', () => {
  const packet = buildSyntheticHandoffPacket('2026-07-02T00:00:00.000Z');

  assert.equal(packet.kind, 'handoff');
  assert.equal(packet.source, 'synthetic/demo-repository');
  assert.equal(packet.preflight.status, 'pass');
  assert.ok(packet.knownLimitations.some((item) => item.includes('Synthetic demo')));
});

test('synthetic handoff rendering includes required sections', () => {
  const markdown = renderSyntheticHandoffPacket('2026-07-02T00:00:00.000Z');

  assert.match(markdown, /# Maintainer Task Packet: handoff - synthetic\/demo-repository/);
  assert.match(markdown, /## 1\. Maintainer Goal/);
  assert.match(markdown, /## 10\. Secret\/PII Preflight Result/);
  assert.match(markdown, /## 15\. Known Limitations/);
  assert.match(markdown, /This preflight is best-effort/);
  assert.match(markdown, /Preflight: pass/);
  assert.match(markdown, /Real repository collection is available through mck handoff without --demo/);
  assert.doesNotMatch(markdown, /next real feature should collect repository context/i);
});

test('repository handoff packet summarizes read-only repo context', (t) => {
  const cwd = resolve(fixtureDir());
  const previous = process.cwd();
  process.chdir(cwd);
  t.after(() => {
    process.chdir(previous);
    rmSync(cwd, { recursive: true, force: true });
  });
  // Keep the host's temporary directory out of the synthetic Git output.
  const packet = buildRepositoryHandoffPacket({ cwd: '.', generatedAt: '2026-07-02T00:00:00.000Z', runCommand: fakeRunner('.') });

  assert.equal(packet.kind, 'handoff');
  assert.equal(packet.source, 'example/repo');
  assert.equal(packet.preflight.status, 'pass');
  assert.ok(packet.currentContext.some((item) => item.includes('GitHub repository: example/repo')));
  assert.ok(packet.relatedIssuesOrPrs.some((item) => item.includes('#1 Synthetic bug report')));
  assert.ok(packet.relatedIssuesOrPrs.some((item) => item.includes('#2 Synthetic PR')));
  assert.ok(packet.repositoryInstructions.some((item) => item.includes('AGENTS.md found')));
  assert.ok(packet.verificationPlan.includes('Repository metadata declares common npm verification scripts. Inspect package.json and repository documentation before deciding which commands to run.'));
  assert.equal(packet.verificationPlan.some((item) => item.startsWith('Run npm ')), false);
});

test('repository handoff falls back for oversized package metadata', () => {
  const cwd = fixtureDir();
  const oversizedManifest = `{"scripts":{"test":"node --test"},"padding":"${'x'.repeat(MAX_PACKAGE_JSON_BYTES)}"}`;
  writeFileSync(join(cwd, 'package.json'), oversizedManifest, 'utf8');

  const packet = buildRepositoryHandoffPacket({ cwd, runCommand: fakeRunner(cwd) });

  assert.ok(packet.verificationPlan.includes(UNCONFIRMED_REPOSITORY_VERIFICATION));
  assert.equal(packet.verificationPlan.some((item) => item.startsWith('Run npm ')), false);
});

test('repository handoff requires exact instruction file identifiers', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'mck-instruction-identity-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'AGENTS.md'), '# Synthetic instructions\n');
  const { lstatSync, fstatSync } = fs;
  const pathInode = 9007199254740992n;
  let openedInode = pathInode;
  t.mock.method(fs, 'lstatSync', (path: fs.PathLike, options?: { bigint?: boolean }) => {
    const stat = options?.bigint ? lstatSync(path, { bigint: true }) : lstatSync(path);
    if (path === join(fs.realpathSync(cwd), 'AGENTS.md')) {
      stat.ino = typeof stat.ino === 'bigint' ? pathInode : Number(pathInode);
    }
    return stat;
  });
  t.mock.method(fs, 'fstatSync', (fd: number, options?: { bigint?: boolean }) => {
    const stat = options?.bigint ? fstatSync(fd, { bigint: true }) : fstatSync(fd);
    stat.ino = typeof stat.ino === 'bigint' ? openedInode : Number(openedInode);
    return stat;
  });
  syncBuiltinESMExports();
  try {
    const options = { cwd, runCommand: fakeRunner(cwd) };
    assert.match(buildRepositoryHandoffPacket(options).repositoryInstructions[0], /AGENTS\.md found.*Synthetic instructions/);
    openedInode += 1n;
    assert.deepEqual(buildRepositoryHandoffPacket(options).repositoryInstructions, [
      'AGENTS.md was skipped because it is not a safe bounded regular file.',
    ]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('repository handoff skips symlinked instruction files and preserves regular summaries', (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'mck-instruction-symlink-'));
  const repository = join(workspace, 'repository');
  const outside = join(workspace, 'outside.md');
  mkdirSync(repository);
  writeFileSync(outside, '# Synthetic outside heading\n', 'utf8');
  writeFileSync(join(repository, 'CLAUDE.md'), '# Synthetic in-repository heading\n', 'utf8');
  const link = join(repository, 'AGENTS.md');
  symlinkSync(resolve(outside), link);
  assert.equal(fs.realpathSync(link), fs.realpathSync(outside));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));

  const packet = buildRepositoryHandoffPacket({ cwd: repository, runCommand: fakeRunner(repository) });

  assert.ok(packet.repositoryInstructions.includes('AGENTS.md was skipped because it is not a safe bounded regular file.'));
  assert.ok(packet.repositoryInstructions.some((item) => item.includes('CLAUDE.md found')));
  assert.equal(packet.repositoryInstructions.some((item) => item.includes('Synthetic outside heading')), false);
  assert.equal(packet.repositoryInstructions.some((item) => item.includes(workspace)), false);
});

test('repository handoff rejects instruction files resolved outside the repository', (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'mck-instruction-containment-'));
  const repository = join(workspace, 'repository');
  const outsideDirectory = join(workspace, 'outside-cursor');
  mkdirSync(repository);
  mkdirSync(outsideDirectory);
  writeFileSync(join(outsideDirectory, 'rules'), '# Synthetic outside cursor heading\n', 'utf8');
  symlinkSync(resolve(outsideDirectory), join(repository, '.cursor'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));

  const packet = buildRepositoryHandoffPacket({ cwd: repository, runCommand: fakeRunner(repository) });

  assert.ok(packet.repositoryInstructions.includes('.cursor/rules was skipped because it is not a safe bounded regular file.'));
  assert.equal(packet.repositoryInstructions.some((item) => item.includes('Synthetic outside cursor heading')), false);
  assert.equal(packet.repositoryInstructions.some((item) => item.includes(workspace)), false);
});

test('repository handoff skips directories and oversized instruction files without filesystem details', (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'mck-instruction-bounds-'));
  const repository = join(workspace, 'repository');
  mkdirSync(repository);
  mkdirSync(join(repository, 'AGENTS.md'));
  writeFileSync(join(repository, 'CLAUDE.md'), Buffer.alloc((64 * 1024) + 1, 0x61));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));

  let packet: ReturnType<typeof buildRepositoryHandoffPacket> | undefined;
  assert.doesNotThrow(() => {
    packet = buildRepositoryHandoffPacket({ cwd: repository, runCommand: fakeRunner(repository) });
  });

  assert.ok(packet?.repositoryInstructions.includes('AGENTS.md was skipped because it is not a safe bounded regular file.'));
  assert.ok(packet?.repositoryInstructions.includes('CLAUDE.md was skipped because it is not a safe bounded regular file.'));
  assert.equal(packet?.repositoryInstructions.some((item) => item.includes(workspace)), false);
});

test('repository handoff reports an unverifiable instruction root without path details', (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'mck-instruction-root-'));
  const repository = join(workspace, 'repository');
  const missingRoot = join(workspace, 'missing-root');
  mkdirSync(repository);
  t.after(() => rmSync(workspace, { recursive: true, force: true }));

  const baseRunner = fakeRunner(repository);
  const runner: ReadOnlyCommandRunner = (argv) => argv.join(' ') === 'git rev-parse --show-toplevel'
    ? ok(argv, `${missingRoot}\n`)
    : baseRunner(argv);
  const packet = buildRepositoryHandoffPacket({ cwd: repository, runCommand: runner });

  assert.deepEqual(packet.repositoryInstructions, [
    'Repository instruction files were not inspected because the repository root could not be verified.',
  ]);
  assert.equal(packet.repositoryInstructions.some((item) => item.includes(workspace)), false);
});

test('repository handoff does not reuse verification commands when GitHub context differs from the local remote', () => {
  const cwd = fixtureDir();
  const baseRunner = fakeRunner(cwd);
  const runner: ReadOnlyCommandRunner = (argv) => {
    if (argv.join(' ') === 'gh repo view --json nameWithOwner,isPrivate,defaultBranchRef,url') {
      return ok(argv, '{"nameWithOwner":"example/other","isPrivate":false,"defaultBranchRef":{"name":"main"},"url":"https://github.com/example/other"}\n');
    }
    return baseRunner(argv);
  };

  const packet = buildRepositoryHandoffPacket({ cwd, runCommand: runner });

  assert.ok(packet.verificationPlan.includes('Use the target repository\'s documented verification commands; no local command was assumed.'));
  assert.equal(packet.verificationPlan.some((item) => item.startsWith('Run npm ')), false);
});

test('repository handoff reports branch state without rendering the raw branch name', () => {
  const cwd = fixtureDir();
  const syntheticBranch = 'customer-acme/security-incident';
  const options = { cwd, generatedAt: '2026-07-02T00:00:00.000Z', runCommand: fakeRunner(cwd, 'origin', syntheticBranch) };
  const packet = buildRepositoryHandoffPacket(options);
  const markdown = renderRepositoryHandoffPacket(options);
  const detachedPacket = buildRepositoryHandoffPacket({
    ...options,
    runCommand: fakeRunner(cwd, 'origin', ''),
  });

  assert.ok(packet.currentContext.includes('Current branch detected; branch name is not printed.'));
  assert.equal(markdown.includes(syntheticBranch), false);
  assert.ok(detachedPacket.currentContext.includes('No current branch detected; repository may be in detached HEAD.'));
});

test('repository handoff rendering masks sensitive-looking issue titles', () => {
  const cwd = fixtureDir();
  const runner: ReadOnlyCommandRunner = (argv) => {
    const key = argv.join(' ');
    if (key === 'git rev-parse --show-toplevel') return ok(argv, `${cwd}\n`);
    if (key === 'git branch --show-current') return ok(argv, 'main\n');
    if (key === 'git status --short --no-branch') return ok(argv, '');
    if (key === 'git remote -v') return ok(argv, 'origin\thttps://github.com/example/repo.git (fetch)\n');
    if (key === 'gh repo view --json nameWithOwner,isPrivate,defaultBranchRef,url') return ok(argv, '{"nameWithOwner":"example/repo","isPrivate":true,"defaultBranchRef":{"name":"main"}}\n');
    if (key === 'gh issue list --state open --limit 10 --json number,title,updatedAt') {
      const tokenLike = ['gh', 'p_', 'FAKEVALUEFAKEVALUEFAKEVALUE'].join('');
      return ok(argv, JSON.stringify([{ number: 9, title: `Synthetic ${tokenLike}`, updatedAt: '2026-07-02T00:00:00Z' }]));
    }
    if (key === 'gh pr list --state open --limit 10 --json number,title,isDraft,updatedAt') return ok(argv, '[]');
    return fail(argv, 'not found');
  };
  const markdown = renderRepositoryHandoffPacket({ cwd, generatedAt: '2026-07-02T00:00:00.000Z', runCommand: runner });

  assert.match(markdown, /Preflight: blocked/);
  assert.doesNotMatch(markdown, /FAKEVALUEFAKEVALUEFAKEVALUE/);
});

test('repository handoff preflight scans and redacts rendered remote names', () => {
  const cwd = fixtureDir();
  const tokenLike = ['gh', 'p_', 'FAKEVALUEFAKEVALUEFAKEVALUE'].join('');
  const options = { cwd, generatedAt: '2026-07-02T00:00:00.000Z', runCommand: fakeRunner(cwd, tokenLike) };
  const packet = buildRepositoryHandoffPacket(options);
  const markdown = renderRepositoryHandoffPacket(options);

  assert.equal(packet.preflight.status, 'blocked');
  assert.doesNotMatch(markdown, /FAKEVALUEFAKEVALUEFAKEVALUE/);
});
