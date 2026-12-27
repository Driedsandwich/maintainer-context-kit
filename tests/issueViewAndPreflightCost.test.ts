import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { buildIssueTriagePacket } from '../src/commands/triage.ts';
import { redactSensitiveText, runPreflight } from '../src/packet/preflight.ts';
import type { ReadOnlyCommandResult, ReadOnlyCommandRunner } from '../src/shell/runReadOnlyCommand.ts';

const GENERATED_AT = '2026-07-02T00:00:00.000Z';

function result(argv: readonly string[], ok: boolean, stdout: string, stderr = ''): ReadOnlyCommandResult {
  return { argv: [...argv], allowed: true, ok, exitCode: ok ? 0 : 1, stdout, stderr, truncated: false, durationMs: 1, reason: 'test command allowed' };
}

// Current GitHub CLI releases reject `--comments` together with `--json`;
// comments are already available as a JSON field.
function currentGhIssueRunner(): { runner: ReadOnlyCommandRunner; calls: string[][] } {
  const calls: string[][] = [];
  const runner: ReadOnlyCommandRunner = (argv) => {
    calls.push([...argv]);
    if (argv[0] === 'gh' && argv[1] === 'issue' && argv[2] === 'view') {
      if (argv.includes('--comments') && argv.includes('--json')) {
        return result(argv, false, '', 'specify only one of --comments or --json');
      }
      return result(argv, true, JSON.stringify({
        number: 123,
        title: 'Synthetic issue',
        state: 'OPEN',
        author: { login: 'demo-user' },
        labels: [],
        body: 'Synthetic body.',
        comments: [{ author: { login: 'demo-commenter' }, body: 'Synthetic first comment.', createdAt: '2026-07-02T00:00:00Z' }],
        commentCount: 1,
        createdAt: '2026-07-02T00:00:00Z',
        updatedAt: '2026-07-02T00:00:00Z',
        url: 'https://github.com/example/repo/issues/123',
      }));
    }
    return result(argv, false, '', 'not available');
  };
  return { runner, calls };
}

test('issue triage collects issue context with the current GitHub CLI argument rules', () => {
  const { runner, calls } = currentGhIssueRunner();
  const packet = buildIssueTriagePacket('123', { generatedAt: GENERATED_AT, runCommand: runner });

  assert.ok(packet.sourceProvenance, 'expected a successful packet with source provenance');
  assert.ok(packet.importantComments.some((item) => item.includes('Synthetic first comment.')));
  const issueView = calls.find((argv) => argv[1] === 'issue' && argv[2] === 'view');
  assert.ok(issueView?.includes('--json'));
  assert.equal(issueView?.includes('--comments'), false);
});

function projectedText(prefix: string, characterLimit: number): string {
  const pairs = Math.floor((characterLimit - [...prefix].length) / 2);
  return prefix + '🧪\n'.repeat(pairs);
}

for (const [command, path] of [['triage', 'issues'], ['review', 'pull']]) {
  test(`CLI collects bounded Unicode ${command} responses with full excerpts`, (t) => {
    const binDir = mkdtempSync(resolve(tmpdir(), 'mck-cli-projected-json-'));
    t.after(() => rmSync(binDir, { recursive: true, force: true }));

    // Model stdout after the GitHub CLI projection, whose slices count Unicode code points.
    const response = {
      number: 123,
      url: `https://github.com/example/repo/${path}/123`,
      body: projectedText('検証メモ ', 2000),
      commentCount: 7,
      comments: Array.from({ length: 3 }, () => ({ body: projectedText('コメント ', 1000) })),
      ...(command === 'review' ? {
        reviewCount: 5,
        reviews: Array.from({ length: 3 }, () => ({ body: projectedText('レビュー ', 1000) })),
      } : {}),
    };
    const responseFile = join(binDir, 'response.json');
    writeFileSync(responseFile, JSON.stringify(response));
    writeFileSync(join(binDir, 'gh'), '#!/bin/sh\ncat "$MCK_TEST_PROJECTED_JSON"\n', { mode: 0o755 });

    const result = spawnSync(process.execPath, ['src/cli.ts', command, '123'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
        MCK_TEST_PROJECTED_JSON: responseFile,
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /Body excerpt: 検証メモ 🧪/);
    assert.doesNotMatch(result.stdout, /\uFFFD/);
    assert.match(result.stdout, /3 of 7 GitHub CLI-reported comment\(s\)/);
    if (command === 'review') {
      assert.match(result.stdout, /3 of 5 GitHub CLI-reported review\(s\)/);
    }
  });
}

test('email-like detection stays fast on long separator-heavy text', () => {
  const units = ['a-', '1.', '+1', 'a_a-', '1.1.'];
  const started = performance.now();
  for (const unit of units) {
    const text = unit.repeat(Math.floor(65536 / unit.length));
    runPreflight(text, GENERATED_AT);
    redactSensitiveText(text);
  }
  const elapsed = performance.now() - started;

  assert.ok(elapsed < 2000, `elapsed ${Math.round(elapsed)}ms`);
});

test('email-like detection keeps its coverage', () => {
  for (const address of ['demo.user@example.test', 'a.b-c+d@sub.example.org', '-lead@example.test']) {
    const source = `Contact ${address} today.`;
    const preflight = runPreflight(source, GENERATED_AT);

    assert.ok(preflight.findings.some((finding) => finding.id === 'email-like'), address);
    assert.equal(redactSensitiveText(source).includes(address.replace(/^-/, '')), false, address);
  }
  assert.equal(runPreflight('Reach user@localhost for local testing.', GENERATED_AT).findings.some((finding) => finding.id === 'email-like'), false);
});

test('redaction preserves the order of overlapping and neighboring matches', () => {
  const runUrl = 'https://github.com/example/repo/actions/runs/12345678901';
  const source = `Contact password="other.person@example.test"first.person@example.test; phones +12025550123 +12025550124; run ${runUrl}.`;
  assert.equal(redactSensitiveText(source), `Contact [credential-assignment]firs…test; phones +120…0123 +120…0124; run ${runUrl}.`);
});

test('redaction copies a bounded amount of text for many phone matches', () => {
  const source = '+12025550123; '.repeat(128);
  const { slice } = String.prototype;
  let copiedCharacters = 0;
  let redacted: string;
  try {
    String.prototype.slice = function (start?: number, end?: number): string {
      const portion = slice.call(this, start, end);
      copiedCharacters += portion.length;
      return portion;
    };
    redacted = redactSensitiveText(source);
  } finally {
    String.prototype.slice = slice;
  }
  assert.equal(redacted, '+120…0123; '.repeat(128));
  assert.ok(copiedCharacters <= 4 * source.length, `copied ${copiedCharacters} characters for ${source.length} input characters`);
});
