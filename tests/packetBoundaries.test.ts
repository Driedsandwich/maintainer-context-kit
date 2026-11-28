import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildIssueTriagePacket } from '../src/commands/triage.ts';
import { buildPullRequestReviewPacket } from '../src/commands/review.ts';
import { buildRepositoryHandoffPacket } from '../src/commands/handoff.ts';
import { emitPacket } from '../src/cli.ts';
import { redactSensitiveText, runPreflight } from '../src/packet/preflight.ts';
import { renderMaintainerTaskPacket } from '../src/packet/renderMaintainerTaskPacket.ts';
import type { MaintainerTaskPacket } from '../src/packet/types.ts';
import type { ReadOnlyCommandResult, ReadOnlyCommandRunner } from '../src/shell/runReadOnlyCommand.ts';

const GENERATED_AT = '2026-07-02T00:00:00.000Z';

function ok(argv: readonly string[], stdout: string): ReadOnlyCommandResult {
  return { argv: [...argv], allowed: true, ok: true, exitCode: 0, stdout, stderr: '', truncated: false, durationMs: 1, reason: 'test command allowed' };
}

function fail(argv: readonly string[], stderr: string): ReadOnlyCommandResult {
  return { argv: [...argv], allowed: true, ok: false, exitCode: 1, stdout: '', stderr, truncated: false, durationMs: 1, reason: 'test command allowed' };
}

// Synthetic, non-functional key material. The markers are assembled at runtime
// so that the fixture itself does not look like a key to repository scanners.
const KEY_KIND = 'OPENSSH PRIVATE KEY';
const KEY_HEADER = ['-----', 'BEGIN ', KEY_KIND, '-----'].join('');
const KEY_FOOTER = ['-----', 'END ', KEY_KIND, '-----'].join('');
const SYNTHETIC_KEY_MATERIAL = 'NOTREALSYNTHETICMATERIAL'.repeat(170);
const FULL_PRIVATE_KEY_BODY = [KEY_HEADER, SYNTHETIC_KEY_MATERIAL, KEY_FOOTER].join('\n');
const UNTERMINATED_PRIVATE_KEY = [KEY_HEADER, 'NOTREALSYNTHETICMATERIAL'.repeat(30)].join('\n');
const FAKE_GITHUB_TOKEN_PARTS = ['gh', 'p_', 'FAKEVALUEFAKEVALUEFAKEVALUE'];

function projectedField(projection: string, pattern: RegExp, fullBody: string): string {
  const limit = pattern.exec(projection);
  return limit ? fullBody.slice(0, Number(limit[1])) : fullBody;
}

const TOP_LEVEL_BODY_LIMIT = /(?<!\{author,)body:\(\(\.body \/\/ ""\)\[0:(\d+)\]\)/;
const COMMENT_BODY_LIMIT = /comments:\[\(\.comments \/\/ \[\]\)\[:\d+\]\[\]\|\{author,body:\(\(\.body \/\/ ""\)\[0:(\d+)\]\)/;

type IssueFixture = { title?: string; body?: string; comments?: string[] };
type ReviewFixture = { title?: string; body?: string; comments?: string[]; reviews?: string[] };

function issueRunner(fixture: IssueFixture): ReadOnlyCommandRunner {
  return (argv) => {
    if (argv[0] === 'gh' && argv[1] === 'issue' && argv[2] === 'view') {
      const projection = argv[argv.indexOf('--jq') + 1] ?? '';
      const comments = (fixture.comments ?? []).map((body) => ({
        author: { login: 'demo-user' },
        body: projectedField(projection, COMMENT_BODY_LIMIT, body),
        createdAt: '2026-07-02T00:00:00Z',
      }));
      return ok(argv, JSON.stringify({
        number: 123,
        title: fixture.title ?? 'Synthetic issue',
        state: 'OPEN',
        author: { login: 'demo-user' },
        labels: [],
        body: projectedField(projection, TOP_LEVEL_BODY_LIMIT, fixture.body ?? 'Synthetic body.'),
        comments,
        commentCount: comments.length,
        createdAt: '2026-07-02T00:00:00Z',
        updatedAt: '2026-07-02T00:00:00Z',
        url: 'https://github.com/example/repo/issues/123',
      }));
    }
    return fail(argv, 'not available');
  };
}

function reviewRunner(fixture: ReviewFixture): ReadOnlyCommandRunner {
  return (argv) => {
    if (argv[0] === 'gh' && argv[1] === 'pr' && argv[2] === 'view') {
      const projection = argv[argv.indexOf('--jq') + 1] ?? '';
      const comments = (fixture.comments ?? []).map((body) => ({
        author: { login: 'demo-user' },
        body: projectedField(projection, COMMENT_BODY_LIMIT, body),
        createdAt: '2026-07-02T00:00:00Z',
      }));
      const reviews = (fixture.reviews ?? []).map((body) => ({
        author: { login: 'demo-user' },
        body,
        state: 'COMMENTED',
        submittedAt: '2026-07-02T00:00:00Z',
      }));
      return ok(argv, JSON.stringify({
        number: 7,
        title: fixture.title ?? 'Synthetic pull request',
        state: 'OPEN',
        author: { login: 'demo-user' },
        isDraft: false,
        baseRefName: 'main',
        headRefName: 'topic',
        files: [],
        comments,
        commentCount: comments.length,
        reviews,
        reviewCount: reviews.length,
        changedFiles: 0,
        body: projectedField(projection, TOP_LEVEL_BODY_LIMIT, fixture.body ?? 'Synthetic body.'),
        createdAt: '2026-07-02T00:00:00Z',
        updatedAt: '2026-07-02T00:00:00Z',
        url: 'https://github.com/example/repo/pull/7',
      }));
    }
    return fail(argv, 'not available');
  };
}

function capture(packet: MaintainerTaskPacket): { code: number; stdout: string; stderr: string } {
  let stdout = '';
  let stderr = '';
  const code = emitPacket(packet, (text) => { stdout += text; }, (text) => { stderr += text; });
  return { code, stdout, stderr };
}

// --- Bounded collection must not weaken private key blocking ---------------

test('issue triage blocks a private key block cut off by the bounded body field', () => {
  const packet = buildIssueTriagePacket('123', { generatedAt: GENERATED_AT, runCommand: issueRunner({ body: FULL_PRIVATE_KEY_BODY }) });

  assert.equal(packet.preflight.status, 'blocked');
  const emitted = capture(packet);
  assert.equal(emitted.code, 1);
  assert.equal(emitted.stdout.includes(KEY_HEADER), false);
  assert.equal(emitted.stdout.includes('NOTREALSYNTHETIC'), false);
});

test('review packet blocks a private key block cut off by the bounded body field', () => {
  const packet = buildPullRequestReviewPacket('7', { generatedAt: GENERATED_AT, runCommand: reviewRunner({ body: FULL_PRIVATE_KEY_BODY }) });

  assert.equal(packet.preflight.status, 'blocked');
  assert.equal(capture(packet).code, 1);
});

test('issue triage blocks a private key block cut off by the bounded comment field', () => {
  const packet = buildIssueTriagePacket('123', { generatedAt: GENERATED_AT, runCommand: issueRunner({ comments: [FULL_PRIVATE_KEY_BODY] }) });

  assert.equal(packet.preflight.status, 'blocked');
});

test('review packet blocks unterminated private key material in comments and reviews', () => {
  const fromComment = buildPullRequestReviewPacket('7', { generatedAt: GENERATED_AT, runCommand: reviewRunner({ comments: [FULL_PRIVATE_KEY_BODY] }) });
  const fromReview = buildPullRequestReviewPacket('7', { generatedAt: GENERATED_AT, runCommand: reviewRunner({ reviews: [UNTERMINATED_PRIVATE_KEY] }) });

  assert.equal(fromComment.preflight.status, 'blocked');
  assert.equal(fromReview.preflight.status, 'blocked');
});

test('preflight blocks and redacts an unterminated private key header', () => {
  const source = `Before\n${UNTERMINATED_PRIVATE_KEY}`;
  const result = runPreflight(source, GENERATED_AT);
  const redacted = redactSensitiveText(source);

  assert.equal(result.status, 'blocked');
  assert.ok(result.findings.some((finding) => finding.id === 'private-key-block'));
  assert.equal(JSON.stringify(result).includes('NOTREALSYNTHETIC'), false);
  assert.equal(redacted.includes('NOTREALSYNTHETIC'), false);
  // The material ends with 'RIAL'; no edge of it may survive in excerpts or redactions.
  assert.equal(JSON.stringify(result).includes('RIAL'), false);
  assert.equal(redacted.includes('RIAL'), false);
  assert.ok(redacted.startsWith('Before'));
});

test('preflight does not block public key or certificate markers, or plain mentions', () => {
  const publicKey = ['-----', 'BEGIN PUBLIC KEY', '-----', '\nMFkwSYNTHETIC\n', '-----', 'END PUBLIC KEY', '-----'].join('');
  const certificate = ['-----', 'BEGIN CERTIFICATE', '-----', '\nMIIBSYNTHETIC\n'].join('');

  assert.notEqual(runPreflight(publicKey, GENERATED_AT).status, 'blocked');
  assert.notEqual(runPreflight(certificate, GENERATED_AT).status, 'blocked');
  assert.equal(runPreflight('Rotate the private key and update the deploy documentation.', GENERATED_AT).status, 'pass');
});

// --- Terminal control sequences --------------------------------------------

test('issue triage output removes terminal control sequences from untrusted text', () => {
  const escape = '\u001b';
  const packet = buildIssueTriagePacket('123', {
    generatedAt: GENERATED_AT,
    runCommand: issueRunner({ title: `Title ${escape}[31mowned`, body: `Body ${escape}]0;owned\u0007` }),
  });
  const emitted = capture(packet);

  assert.equal(emitted.code, 0);
  assert.equal(emitted.stdout.includes(escape), false);
  assert.equal(emitted.stdout.includes('\u0007'), false);
});

test('review output removes terminal control sequences from untrusted text', () => {
  const escape = '\u001b';
  const packet = buildPullRequestReviewPacket('7', {
    generatedAt: GENERATED_AT,
    runCommand: reviewRunner({ title: `Title ${escape}[31mowned`, body: `Body ${escape}]0;owned\u0007` }),
  });
  const emitted = capture(packet);

  assert.equal(emitted.code, 0);
  assert.equal(emitted.stdout.includes(escape), false);
});

test('rendered packets drop carriage returns and C1 controls but keep newlines and tabs', () => {
  const packet = buildIssueTriagePacket('123', {
    generatedAt: GENERATED_AT,
    runCommand: issueRunner({ title: 'Visible\rHidden \u009b31m', comments: ['Comment text'] }),
  });
  const rendered = renderMaintainerTaskPacket(packet);

  assert.equal(rendered.includes('\r'), false);
  assert.equal(rendered.includes('\u009b'), false);
  assert.ok(rendered.includes('\n'));
  assert.equal(redactSensitiveText('alpha\tbeta\ngamma'), 'alpha\tbeta\ngamma');
});

test('control characters inside a token-like value do not hide it from blocking', () => {
  const [head, prefix, rest] = FAKE_GITHUB_TOKEN_PARTS;
  const splitToken = `${head}${prefix}FAKE\u001b[0m${rest.slice(4)}`;
  const packet = buildIssueTriagePacket('123', { generatedAt: GENERATED_AT, runCommand: issueRunner({ body: `See ${splitToken}` }) });

  assert.equal(packet.preflight.status, 'blocked');
  assert.equal(capture(packet).code, 1);
});

// --- Credential assignment redaction ---------------------------------------

test('credential assignment redaction removes the remainder of a quoted value', () => {
  const tail = 'mnopqrstuvwx';
  for (const delimiter of ['(', ',', ';', ' ']) {
    const source = `password = "abcdefghijkl${delimiter}${tail}"`;
    const redacted = redactSensitiveText(source);

    assert.equal(runPreflight(source, GENERATED_AT).status, 'warning', JSON.stringify(delimiter));
    assert.equal(redacted.includes(tail), false, JSON.stringify(delimiter));
  }
});

test('credential assignment redaction still covers an unclosed quoted value', () => {
  const source = 'password = "abcdefghijklmnopqrstuv';
  const redacted = redactSensitiveText(source);

  assert.equal(runPreflight(source, GENERATED_AT).status, 'warning');
  assert.equal(redacted.includes('abcdefghijklmnop'), false);
});

test('credential assignment detection covers prefixed key names', () => {
  const value = 'SYNTHETICVALUEABCDEFGHIJ';
  for (const key of ['access_token', 'GITHUB_TOKEN', 'client_secret', 'db-password']) {
    const source = `${key}=${value}`;
    assert.equal(runPreflight(source, GENERATED_AT).status, 'warning', key);
    assert.equal(redactSensitiveText(source).includes(value), false, key);
  }
  assert.equal(runPreflight('tokens = abcdefghijklmnop', GENERATED_AT).status, 'pass');
  assert.equal(runPreflight('token = use/the documented placeholder', GENERATED_AT).status, 'pass');
});

// --- Failure packet source labels ------------------------------------------

test('failure packet keeps a credential out of the source label', () => {
  const secret = 'ABCDEFGHIJKLMNOPQRSTUVWX';
  const target = `https://github.com/example/repo/issues/123?access_token=${secret}`;
  const packet = buildIssueTriagePacket(target, { generatedAt: GENERATED_AT, runCommand: (argv) => fail(argv, 'network unavailable') });

  assert.equal(packet.source.includes(secret), false);
  assert.equal(capture(packet).stdout.includes(secret), false);
});

test('review failure packet keeps URL credentials and fragments out of the source label', () => {
  const secret = 'ABCDEFGHIJKLMNOPQRSTUVWX';
  const target = `https://user:${secret}@github.com/example/repo/pull/7?sig=${secret}#frag-${secret}`;
  const packet = buildPullRequestReviewPacket(target, { generatedAt: GENERATED_AT, runCommand: (argv) => fail(argv, 'network unavailable') });

  assert.equal(packet.source.includes(secret), false);
  assert.ok(packet.source.includes('github.com/example/repo/pull/7'));
});

test('failure packet keeps a credential in a non-URL target out of the source label', () => {
  const secret = 'ABCDEFGHIJKLMNOPQRSTUVWX';
  const packet = buildIssueTriagePacket(`123 access_token=${secret}`, { generatedAt: GENERATED_AT, runCommand: (argv) => fail(argv, 'network unavailable') });

  assert.equal(packet.source.includes(secret), false);
});

// --- Local paths in diagnostics --------------------------------------------

test('handoff diagnostics do not expose absolute paths outside the home directory', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'mck-boundary-'));
  const outsidePath = '/opt/example-org/private/config.yml';
  try {
    const packet = buildRepositoryHandoffPacket({
      cwd,
      generatedAt: GENERATED_AT,
      runCommand: (argv) => fail(argv, `fatal: cannot access '${outsidePath}': No such file or directory`),
    });

    assert.equal(JSON.stringify(packet).includes(outsidePath), false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('triage and review diagnostics redact absolute paths but keep URLs and relative paths', () => {
  const detail = [
    "fatal: cannot read '/srv/example-org/cache/state.json'",
    'see https://docs.example.com/guide/setup-steps',
    'and docs/setup-guide.md for example-owner/example-repo',
    'or D:\\build\\agent\\work\\log.txt',
  ].join('; ');
  const runner: ReadOnlyCommandRunner = (argv) => fail(argv, detail);
  const triage = JSON.stringify(buildIssueTriagePacket('123', { generatedAt: GENERATED_AT, runCommand: runner }));
  const review = JSON.stringify(buildPullRequestReviewPacket('7', { generatedAt: GENERATED_AT, runCommand: runner }));

  for (const serialized of [triage, review]) {
    assert.equal(serialized.includes('/srv/example-org/cache/state.json'), false);
    assert.equal(serialized.includes('build\\\\agent\\\\work'), false);
    assert.ok(serialized.includes('https://docs.example.com/guide/setup-steps'));
    assert.ok(serialized.includes('docs/setup-guide.md'));
    assert.ok(serialized.includes('example-owner/example-repo'));
  }
});

// --- Instruction heading size ----------------------------------------------

test('a very long instruction heading does not inflate the rendered packet', (t) => {
  const repository = mkdtempSync(join(tmpdir(), 'mck-boundary-heading-'));
  t.after(() => rmSync(repository, { recursive: true, force: true }));
  const numbers = Array.from({ length: 5000 }, (_, index) => String(5550000000 + index * 7)).join(' ');
  writeFileSync(join(repository, 'AGENTS.md'), `# Heading ${numbers}\n\nBody.\n`, 'utf8');
  const runner: ReadOnlyCommandRunner = (argv) => {
    if (argv.join(' ') === 'git rev-parse --show-toplevel') {
      return ok(argv, `${repository}\n`);
    }
    return fail(argv, 'not available');
  };

  const packet = buildRepositoryHandoffPacket({ cwd: repository, generatedAt: GENERATED_AT, runCommand: runner });
  const rendered = renderMaintainerTaskPacket(packet);

  assert.equal(packet.preflight.status, 'warning');
  assert.ok(rendered.length < 64 * 1024, `rendered length ${rendered.length}`);
  assert.ok(packet.repositoryInstructions.some((item) => item.includes('AGENTS.md found')));
});
