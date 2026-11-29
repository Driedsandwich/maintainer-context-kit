import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRepositoryHandoffPacket } from '../src/commands/handoff.ts';
import { runPreflight, stripTerminalControls } from '../src/packet/preflight.ts';
import type { ReadOnlyCommandResult, ReadOnlyCommandRunner } from '../src/shell/runReadOnlyCommand.ts';

const GENERATED_AT = '2026-07-02T00:00:00.000Z';

function result(argv: readonly string[], ok: boolean, stdout: string): ReadOnlyCommandResult {
  return { argv: [...argv], allowed: true, ok, exitCode: ok ? 0 : 1, stdout, stderr: ok ? '' : 'not available', truncated: false, durationMs: 1, reason: 'test command allowed' };
}

test('terminal control removal drops whole parameterized sequences', () => {
  assert.equal(stripTerminalControls('A\u001b[38;5;196mB'), 'AB');
  assert.equal(stripTerminalControls('A\u009b1;2HB'), 'AB');
  assert.equal(stripTerminalControls('A\u001b]8;;https://example.test\u001b\\B'), 'AB');
});

test('parameterized control sequences inside a token-like value do not hide it', () => {
  const token = ['gh', 'p_', 'FAKE', '\u001b[0;31m', 'VALUEFAKEVALUEFAKEVALUE'].join('');
  assert.equal(runPreflight(`See ${token}`, GENERATED_AT).status, 'blocked');
});

test('instruction heading shown in the summary is bounded', (t) => {
  const repository = mkdtempSync(join(tmpdir(), 'mck-boundary-edge-'));
  t.after(() => rmSync(repository, { recursive: true, force: true }));
  writeFileSync(join(repository, 'AGENTS.md'), `# ${'Long synthetic heading words '.repeat(200)}\n\nBody.\n`, 'utf8');
  const runner: ReadOnlyCommandRunner = (argv) => (argv.join(' ') === 'git rev-parse --show-toplevel'
    ? result(argv, true, `${repository}\n`)
    : result(argv, false, ''));

  const packet = buildRepositoryHandoffPacket({ cwd: repository, generatedAt: GENERATED_AT, runCommand: runner });
  const summary = packet.repositoryInstructions.find((item) => item.includes('AGENTS.md found'));

  assert.ok(summary);
  assert.ok(summary.length < 400, `summary length ${summary.length}`);
  assert.ok(summary.includes('…'));
});
