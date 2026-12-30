import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const kit = fileURLToPath(new URL('../', import.meta.url));
const cli = join(kit, 'src', 'cli.ts');
const remote = 'https://github.com/Harbor/Panels';
const npmHint = /Repository metadata declares common npm verification scripts/;
const genericHint = /Use the target repository's documented verification commands/;

function executableAvailable(command: string): boolean {
  const { error } = spawnSync(command, ['--version']);
  if (error && 'code' in error && error.code === 'ENOENT') return false;
  assert.ifError(error);
  return true;
}

function fixture(t: TestContext, name = 'worktree') {
  const tmp = mkdtempSync(join(tmpdir(), 'mck-cli-accuracy-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const cwd = resolve(tmp, name);
  const bin = resolve(tmp, 'bin');
  mkdirSync(cwd);
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), `#!/bin/sh
case "$1 $2" in
  'version ') printf '%s\\n' 'gh version 2.99.0' ;;
  'auth status') printf '%s\\n' '{"hosts":{"github.com":[{"active":true}]}}' ;;
  'repo view') printf '%s\\n' '{"nameWithOwner":"Harbor/Panels"}' ;;
  'issue list'|'pr list') printf '[]\\n' ;;
  'issue view'|'pr view')
    case "$1" in
      issue) response=$MCK_FIXTURE_ISSUE ;;
      pr) response=$MCK_FIXTURE_PR ;;
    esac
    [ -n "$response" ] || exit 7
    if [ "$MCK_FIXTURE_PROJECT" = yes ]; then
      while [ "$#" -gt 1 ]; do
        if [ "$1" = --jq ]; then
          printf '%s' "$response" | jq -c "$2"
          exit $?
        fi
        shift
      done
      exit 8
    fi
    printf '%s\\n' "$response" ;;
  *) exit 8 ;;
esac
`, { mode: 0o700 });
  const item = { number: 73, title: 'Panel stops moving' };
  const env = {
    ...process.env,
    PATH: [bin, dirname(process.execPath), process.env.PATH ?? ''].join(delimiter),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '0',
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
    MCK_FIXTURE_ISSUE: JSON.stringify({ ...item, url: `${remote}/issues/73` }),
    MCK_FIXTURE_PR: JSON.stringify({ ...item, url: `${remote}/pull/73` }),
    MCK_FIXTURE_PROJECT: '',
  };
  const git = (...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' });
  git('init', '--quiet');
  git('symbolic-ref', 'HEAD', 'refs/heads/main');

  function run(args: string[], overrides: NodeJS.ProcessEnv = {}) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd, env: { ...env, ...overrides }, encoding: 'utf8',
    });
    assert.ifError(result.error);
    return result;
  }
  return { cwd, env, git, run };
}

test('documented live commands run as pasted into Bash from the kit checkout', (t) => {
  const { env } = fixture(t);
  if (!executableAvailable('bash')) return t.skip('Bash unavailable');

  for (const [file, expected] of [
    ['README.md', 3],
    ['docs/02_runbook.md', 3],
    ['docs/08_current_usage_note.md', 2],
  ] as const) {
    const commands = readFileSync(join(kit, file), 'utf8').split(/\r?\n/).filter((line) =>
      /^node \S*\/cli\.ts (?:handoff|triage|review)(?: |$)/.test(line),
    );
    assert.equal(commands.length, expected, file);
    // The documented sample numbers are local fixture data.
    const result = spawnSync('bash', ['-e', '-c', commands.join('\n')], {
      cwd: kit,
      env: {
        ...env,
        MCK_FIXTURE_ISSUE: JSON.stringify({ number: 123, url: `${remote}/issues/123` }),
        MCK_FIXTURE_PR: JSON.stringify({ number: 456, url: `${remote}/pull/456` }),
      },
      encoding: 'utf8',
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `${file}: ${result.stderr}`);
    assert.equal(result.stdout.match(/^# Maintainer Task Packet:/gm)?.length, expected, file);
  }
});

test('doctor preserves an entire remote name when Git output hits its limit', (t) => {
  const { git, run } = fixture(t);
  const name = 'ship\u2003yard';
  git('remote', 'add', name, `https://example.invalid/${'x'.repeat(2300)}`);
  assert.equal(git('remote').trimEnd(), name);
  const result = run(['doctor', '--json']);
  const check = JSON.parse(result.stdout).checks.find((entry: { name: string }) => entry.name === 'git-remotes');
  assert.equal(result.status, 0);
  assert.equal(check.status, 'warn');
  assert.ok(check.detail.includes(`name(s): ${name}.`), check.detail);
});

test('handoff tells apart the confirmed remote name, the unfinished next name and the limit notice', (t) => {
  const { git, run } = fixture(t);
  git('remote', 'add', 'dock', 'https://example.invalid/fetch');
  git('remote', 'set-url', '--push', 'dock', 'https://example.invalid/');
  git('remote', 'add', 'shipyard', 'https://example.invalid/other');
  const end = git('remote', '-v').indexOf('shipyard\t') + 'shi'.length;
  git('remote', 'set-url', '--push', 'dock', `https://example.invalid/${'x'.repeat(6000 - end)}`);
  assert.match(git('remote', '-v').slice(0, 6000), /\nshi$/);
  const result = run(['handoff', '--strict']);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /remote (?:output|listing) exceeded the collection limit/i);
  assert.match(result.stdout, /name\(s\): dock\./);
  assert.doesNotMatch(result.stdout, /\bshi\b|\[output/);
});

test('the end of a remote record is needed to use its npm metadata', (t) => {
  const { cwd, git, run } = fixture(t);
  writeFileSync(join(cwd, 'package.json'), '{"packageManager":"npm@11","scripts":{"check":"node --test"}}');
  git('remote', 'add', 'dock', 'https://example.invalid/pad');
  git('remote', 'set-url', '--push', 'dock', 'https://example.invalid/');
  git('remote', 'add', 'yard', remote);
  const afterUrl = git('remote', '-v').indexOf(`yard\t${remote}`) + `yard\t${remote}`.length;
  git('remote', 'set-url', '--push', 'dock', `https://example.invalid/${'x'.repeat(8001 - afterUrl)}`);
  const cut = git('remote', '-v').slice(0, 8000);
  assert.ok(cut.endsWith('yard\thttps://github.com/Harbor/Panel'), 'fixture cuts inside the remote URL');

  // The target returned by gh is the exact prefix shown before the limit.
  const item = { number: 73, url: `https://github.com/Harbor/Panel/issues/73` };
  const partial = run(['triage', '73', '--strict'], { MCK_FIXTURE_ISSUE: JSON.stringify(item) });
  assert.equal(partial.status, 0, partial.stderr);
  assert.match(partial.stdout, genericHint);
  assert.doesNotMatch(partial.stdout, npmHint);

  git('remote', 'set-url', '--push', 'dock', `https://example.invalid/${'x'.repeat(7999 - afterUrl)}`);
  assert.ok(git('remote', '-v').slice(0, 8000).endsWith(remote + ' '));
  assert.match(run(['triage', '73', '--strict']).stdout, genericHint);

  git('remote', 'set-url', '--push', 'dock', 'https://example.invalid/');
  git('config', 'remote.yard.partialclonefilter', 'blob:none');
  git('remote', 'set-url', '--push', 'yard', 'https://example.invalid/yard');
  const whole = run(['triage', '73', '--strict']);
  assert.equal(whole.status, 0, whole.stderr);
  assert.match(whole.stdout, npmHint);
});

test('handoff reads its guide and verification metadata from the actual checkout root', (t) => {
  if (process.platform === 'win32') return t.skip('Trailing workspace whitespace is POSIX-only');
  const { cwd, git, run } = fixture(t, 'worktree\u2002');
  git('remote', 'add', 'origin', remote);
  writeFileSync(join(cwd, 'CLAUDE.md'), '# Dock working agreement\n');
  writeFileSync(join(cwd, 'package.json'), '{"packageManager":"npm@11","scripts":{"check":"node --test"}}');
  const result = run(['handoff', '--strict']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /first heading: # Dock working agreement/);
  assert.match(result.stdout, npmHint);
});

test('doctor and handoff recognize the current branch even if its name is whitespace', (t) => {
  const { git, run } = fixture(t);
  git('symbolic-ref', 'HEAD', 'refs/heads/\u00a0');
  const doctor = run(['doctor', '--json']);
  const check = JSON.parse(doctor.stdout).checks.find((entry: { name: string }) => entry.name === 'git-current-branch');
  assert.equal(check?.status, 'pass');
  assert.match(run(['handoff']).stdout, /Current branch detected/);
});

test('working tree counts exclude display headers and preserve untracked-file preferences', (t) => {
  const { cwd, git, run } = fixture(t);
  git('config', 'status.branch', 'true');
  const check = () => {
    const report = JSON.parse(run(['doctor', '--json']).stdout);
    return report.checks.find((entry: { name: string }) => entry.name === 'git-working-tree').detail;
  };
  const clean = 'Working tree appears clean.';
  assert.equal(check(), clean);
  assert.match(run(['handoff']).stdout, /Working tree appears clean\./);

  mkdirSync(join(cwd, 'new'));
  writeFileSync(join(cwd, 'new', 'first.txt'), '');
  writeFileSync(join(cwd, 'new', 'second.txt'), '');
  assert.equal(check(), 'Working tree has 1 changed path(s).');
  git('config', 'status.showUntrackedFiles', 'all');
  assert.equal(check(), 'Working tree has 2 changed path(s).');
  git('config', 'status.showUntrackedFiles', 'no');
  assert.equal(check(), clean);
});

test('working tree counts stay available when running from a nested checkout directory', (t) => {
  const { cwd, env, git } = fixture(t);
  const directory = join(cwd, `collection-notes-${'x'.repeat(100)}`);
  mkdirSync(directory);
  for (let index = 0; index < 52; index += 1) {
    writeFileSync(join(directory, `note-${index}.txt`), 'Draft note\n');
  }
  git('config', 'status.showUntrackedFiles', 'all');
  const statusOptions = { cwd: directory, env, encoding: 'utf8' as const };
  const relativeStatus = execFileSync('git', ['status', '--short'], statusOptions);
  const rootStatus = execFileSync('git', ['status', '--porcelain=v1'], statusOptions);
  assert.ok(relativeStatus.length < 4000, 'Git can report every path relative to the current directory');
  assert.ok(rootStatus.length > 6000, 'root-relative paths exceed both collection limits');

  for (const args of [['doctor', '--json'], ['handoff', '--strict']]) {
    const result = spawnSync(process.execPath, [cli, ...args], statusOptions);
    assert.ifError(result.error);
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
    assert.match(result.stdout, /Working tree has 52 changed path\(s\)\./);
  }
});

test('triage and review accept case variants only for the same source', (t) => {
  const { run } = fixture(t);
  for (const [command, kind] of [['triage', 'issues'], ['review', 'pull']]) {
    const alternateCase = `https://github.com/harbor/pAnElS/${kind}/73/`;
    const good = run([command, alternateCase, '--strict']);
    assert.equal(good.status, 0, good.stderr);
    assert.ok(good.stdout.includes(`Canonical URL: ${remote}/${kind}/73`));
    for (const target of [alternateCase.replace('harbor', 'elsewhere'), alternateCase.replace('73/', '74/')]) {
      const bad = run([command, target, '--strict']);
      assert.equal(bad.status, 1);
      assert.match(bad.stdout, /Source provenance validation failed/);
    }
  }
});

test('issue author identifiers cannot substitute for evidence in the issue text', (t) => {
  const { run } = fixture(t);
  const issue = { number: 73, url: `${remote}/issues/73`, title: 'Moving panel', author: { login: 'browser-should' } };
  const execute = (body: string) => run(['triage', '73', '--strict'], {
    MCK_FIXTURE_ISSUE: JSON.stringify({ ...issue, body }),
  });
  const noDetails = execute('Please see this.');
  assert.equal(noDetails.status, 0, noDetails.stderr);
  assert.match(noDetails.stdout, /Expected behavior: missing or unclear\./);
  assert.match(noDetails.stdout, /Environment: missing or unclear\./);
  const details = execute('The panel should open. Browser: Firefox.');
  assert.match(details.stdout, /Expected behavior: present or inferable\./);
  assert.match(details.stdout, /Environment: present or partially present\./);
});

test('review distinguishes absent metadata from actual counts and a non-draft PR', (t) => {
  const { run } = fixture(t);
  const pr = { number: 73, url: `${remote}/pull/73` };
  const execute = (fields: object) => run(['review', '73', '--strict'], {
    MCK_FIXTURE_PR: JSON.stringify({ ...pr, ...fields }),
  });
  const partial = execute({ isDraft: null, body: '\t\u2002', files: [{ path: 'guide.md' }] });
  assert.equal(partial.status, 0, partial.stderr);
  assert.match(partial.stdout, /Draft: unknown\./);
  assert.match(partial.stdout, /Changed files: unknown\./);
  assert.match(partial.stdout, /guide\.md/);
  assert.match(partial.stdout, /PR description excerpt: missing or empty\./);

  const omitted = execute({ changedFiles: 3, files: [] });
  assert.match(omitted.stdout, /Changed files: 3\./);
  assert.match(omitted.stdout, /Changed files summary: no file entries returned\./);
  const explicit = execute({ isDraft: false, changedFiles: 0, body: 'Docs only', files: [] });
  assert.match(explicit.stdout, /Draft: no\./);
  assert.match(explicit.stdout, /Changed files: 0\./);
  assert.match(explicit.stdout, /PR description excerpt: present\./);
});

test('heading and failed-target limits keep complete Unicode code points', (t) => {
  const { cwd, run } = fixture(t);
  const heading = '# ' + 'é'.repeat(197);
  writeFileSync(join(cwd, 'CLAUDE.md'), heading + '🚲 room\n');
  assert.ok(run(['handoff']).stdout.includes(`${heading}….`));

  const prefix = 'é'.repeat(239);
  const failure = run(['review', prefix + '🚲 room', '--strict'], { MCK_FIXTURE_PR: '' });
  assert.equal(failure.status, 1);
  assert.ok(failure.stdout.startsWith(`# Maintainer Task Packet: review - pr/${prefix}\n`));
});

test('a single encoding marker does not prevent npm verification guidance', (t) => {
  const { cwd, git, run } = fixture(t);
  git('remote', 'add', 'origin', remote);
  const manifest = Buffer.from('{"packageManager":"npm@11","scripts":{"lint":"node --check index.js"}}');
  const marker = Buffer.from([0xef, 0xbb, 0xbf]);
  const path = join(cwd, 'package.json');
  for (const prefix of [Buffer.alloc(0), marker]) {
    writeFileSync(path, Buffer.concat([prefix, manifest]));
    assert.match(run(['review', '73', '--strict']).stdout, npmHint);
  }
  writeFileSync(path, Buffer.concat([marker, marker, manifest]));
  assert.match(run(['review', '73', '--strict']).stdout, genericHint);
});

test('npm lockfile evidence accepts files and in-tree links to files', (t) => {
  const { cwd, git, run } = fixture(t);
  git('remote', 'add', 'origin', remote);
  writeFileSync(join(cwd, 'package.json'), '{"scripts":{"check":"node --test"}}');
  mkdirSync(join(cwd, 'npm-shrinkwrap.json'));
  assert.match(run(['handoff', '--strict']).stdout, genericHint);

  writeFileSync(join(cwd, 'package-lock.json'), '{"lockfileVersion":3}');
  assert.match(run(['handoff', '--strict']).stdout, npmHint);
  if (process.platform === 'win32') return;
  rmSync(join(cwd, 'package-lock.json'));
  writeFileSync(join(cwd, 'stored-lock.json'), '{"lockfileVersion":3}');
  symlinkSync('stored-lock.json', join(cwd, 'package-lock.json'));
  assert.match(run(['handoff', '--strict']).stdout, npmHint);
  rmSync(join(cwd, 'stored-lock.json'));
  assert.match(run(['handoff', '--strict']).stdout, genericHint);
});
