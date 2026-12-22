import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runReadOnlyCommand } from '../src/shell/runReadOnlyCommand.ts';

test('runReadOnlyCommand blocks disallowed command before execution', () => {
  const result = runReadOnlyCommand(['gh', 'issue', 'create', '--title', 'x']);

  assert.equal(result.allowed, false);
  assert.equal(result.ok, false);
  assert.match(result.reason, /not read-only/);
  assert.equal(result.exitCode, null);
});

test('runReadOnlyCommand blocks write-capable gh api shapes before execution', () => {
  const commands = [
    ['gh', 'api', '/repos/owner/repo/issues', '-f', 'title=synthetic'],
    ['gh', 'api', '/repos/owner/repo/issues', '--input', 'synthetic.json'],
    ['gh', 'api', 'graphql', '-f', 'query=mutation { synthetic }'],
    ['gh', 'api', '/graphql'],
    ['gh', 'api', '--verbose', '/repos/owner/repo'],
    ['gh', 'api', '-H', 'X-Synthetic: value', '/repos/owner/repo'],
    ['gh', 'api', '--unknown-flag', '/repos/owner/repo'],
    ['gh', 'api'],
  ];

  for (const argv of commands) {
    const result = runReadOnlyCommand(argv);

    assert.equal(result.allowed, false, argv.join(' '));
    assert.equal(result.ok, false, argv.join(' '));
    assert.equal(result.exitCode, null, argv.join(' '));
    assert.equal(result.stdout, '', argv.join(' '));
    assert.equal(result.stderr, '', argv.join(' '));
    assert.match(result.reason, /read-only policy/, argv.join(' '));
  }
});

test('runReadOnlyCommand executes allowed Node command safely', () => {
  const result = runReadOnlyCommand(['git', 'version']);

  assert.equal(result.allowed, true);
  assert.equal(typeof result.ok, 'boolean');
  assert.equal(result.argv.join(' '), 'git version');
});

test('runReadOnlyCommand reports truncation for stdout, not for long diagnostics', () => {
  const longStderr = runReadOnlyCommand(['git', 'version'], { env: { GIT_TRACE: '1' }, maxOutputChars: 60 });
  assert.equal(longStderr.ok, true);
  assert.match(longStderr.stderr, /\[output truncated\]/);
  assert.match(longStderr.stdout, /^git version/);
  assert.equal(longStderr.truncated, false);

  const longStdout = runReadOnlyCommand(['git', 'version'], { maxOutputChars: 5 });
  assert.equal(longStdout.truncated, true);
});

test('runReadOnlyCommand blocks write-capable git arguments before execution', () => {
  const commands = [
    ['git', 'branch', '-D', 'synthetic'],
    ['git', 'remote', 'set-url', 'origin', 'https://example.invalid/repo.git'],
    ['git', 'diff', '--output=synthetic.diff'],
  ];

  for (const argv of commands) {
    const result = runReadOnlyCommand(argv);

    assert.equal(result.allowed, false, argv.join(' '));
    assert.equal(result.ok, false, argv.join(' '));
    assert.equal(result.exitCode, null, argv.join(' '));
    assert.match(result.reason, /exact read-only allowlist/, argv.join(' '));
  }
});

test('runReadOnlyCommand disables optional git locks even if caller env requests them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mck-git-env-'));
  const fakeGit = join(dir, 'git');

  try {
    writeFileSync(fakeGit, '#!/bin/sh\nprintf "%s" "$GIT_OPTIONAL_LOCKS"\n', 'utf8');
    chmodSync(fakeGit, 0o755);

    const result = runReadOnlyCommand(['git', 'version'], {
      env: {
        PATH: dir,
        GIT_OPTIONAL_LOCKS: '1',
      },
    });

    assert.equal(result.allowed, true);
    assert.equal(result.ok, true);
    assert.equal(result.stdout, '0');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
