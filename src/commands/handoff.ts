import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { gitLine, gitRootPath, parseGitRemotes } from '../shell/gitOutput.ts';
import { VERSION } from '../version.ts';
import { textPrefix } from '../utils/textPrefix.ts';
import { runPreflight, redactSensitiveText } from '../packet/preflight.ts';
import { renderMaintainerTaskPacket } from '../packet/renderMaintainerTaskPacket.ts';
import type { MaintainerTaskPacket } from '../packet/types.ts';
import { matchesJsonShape, parseJsonArray, parseJsonObject, type JsonObjectShape } from '../utils/safeJson.ts';
import { runReadOnlyCommand, type ReadOnlyCommandResult, type ReadOnlyCommandRunner } from '../shell/runReadOnlyCommand.ts';
import { summarizeCollectionFailure } from '../shell/summarizeCollectionFailure.ts';
import { buildRepositoryVerificationSteps, repositoryNameMatchesLocalGitHubRepository, UNCONFIRMED_REPOSITORY_VERIFICATION } from './repositoryVerificationPlan.ts';

export type HandoffOptions = {
  cwd?: string;
  generatedAt?: string;
  runCommand?: ReadOnlyCommandRunner;
  onCollectionFailure?: () => void;
};

type RepoView = {
  nameWithOwner?: string;
  isPrivate?: boolean;
  defaultBranchRef?: { name?: string } | null;
  url?: string;
};

type IssueSummary = {
  number?: number;
  title?: string;
  updatedAt?: string;
};

type PullRequestSummary = {
  number?: number;
  title?: string;
  isDraft?: boolean;
  updatedAt?: string;
};

const REPO_VIEW_SHAPE = {
  nameWithOwner: 'string',
  isPrivate: 'boolean',
  defaultBranchRef: { name: 'string' },
  url: 'string',
} satisfies JsonObjectShape;
const ISSUE_SUMMARY_SHAPE = {
  number: 'number',
  title: 'string',
  updatedAt: 'string',
} satisfies JsonObjectShape;
const PULL_REQUEST_SUMMARY_SHAPE = {
  ...ISSUE_SUMMARY_SHAPE,
  isDraft: 'boolean',
} satisfies JsonObjectShape;

const MAX_INSTRUCTION_BYTES = 64 * 1024;
const UNSAFE_INSTRUCTION_SUMMARY = 'was skipped because it is not a safe bounded regular file.';

type InstructionReadResult =
  | { status: 'missing' }
  | { status: 'unsafe' }
  | { status: 'ok'; content: string };

type CollectionResult = ReadOnlyCommandResult & { name: string };

function run(
  name: string,
  argv: readonly string[],
  runCommand: ReadOnlyCommandRunner,
  cwd: string,
): CollectionResult {
  return {
    ...runCommand(argv, { cwd, maxOutputChars: 6000 }),
    name,
  };
}

function summarizeGitStatus(result: CollectionResult): string {
  if (!result.ok) {
    return summarizeCollectionFailure(result);
  }
  if (result.truncated) {
    return 'Working tree status exceeded the collection limit. The changed path count is unavailable.';
  }
  const count = result.stdout.trim().split('\n').filter(Boolean).length;
  return count === 0 ? 'Working tree appears clean.' : `Working tree has ${count} changed path(s).`;
}

function summarizeGitBranch(result: CollectionResult): string {
  if (!result.ok) {
    return summarizeCollectionFailure(result);
  }
  return gitLine(result.stdout)
    ? 'Current branch detected; branch name is not printed.'
    : 'No current branch detected; repository may be in detached HEAD.';
}

function summarizeGitRemotes(names: string[], truncated: boolean): string {
  if (truncated) {
    const detected = names.length ? ` Detected at least ${names.length} remote name(s): ${names.map(redactSensitiveText).join(', ')}.` : '';
    return `Git remote output exceeded the collection limit.${detected} Remote URLs are intentionally not printed.`;
  }
  if (names.length === 0) {
    return 'No git remote names detected.';
  }
  return `Git remote name(s): ${names.map(redactSensitiveText).join(', ')}. Remote URLs are intentionally not printed.`;
}

function isWithinRepositoryRoot(repositoryRoot: string, resolvedPath: string): boolean {
  const pathFromRoot = relative(repositoryRoot, resolvedPath);
  return pathFromRoot === ''
    || (pathFromRoot !== '..' && !pathFromRoot.startsWith(`..${sep}`) && !isAbsolute(pathFromRoot));
}

function readInstructionFile(repositoryRoot: string, relativePath: string): InstructionReadResult {
  const candidatePath = join(repositoryRoot, relativePath);
  try {
    const entry = lstatSync(candidatePath, { bigint: true });
    if (entry.isSymbolicLink() || !entry.isFile()) {
      return { status: 'unsafe' };
    }

    const resolvedPath = realpathSync(candidatePath);
    if (!isWithinRepositoryRoot(repositoryRoot, resolvedPath)) {
      return { status: 'unsafe' };
    }

    const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
    const nonBlocking = typeof constants.O_NONBLOCK === 'number' ? constants.O_NONBLOCK : 0;
    const descriptor = openSync(resolvedPath, constants.O_RDONLY | noFollow | nonBlocking);
    try {
      const opened = fstatSync(descriptor, { bigint: true });
      if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino || opened.size > MAX_INSTRUCTION_BYTES) {
        return { status: 'unsafe' };
      }

      const buffer = Buffer.alloc(MAX_INSTRUCTION_BYTES + 1);
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const read = readSync(
          descriptor,
          buffer,
          bytesRead,
          buffer.length - bytesRead,
          bytesRead,
        );
        if (read === 0) {
          break;
        }
        bytesRead += read;
      }
      if (bytesRead > MAX_INSTRUCTION_BYTES) {
        return { status: 'unsafe' };
      }
      return { status: 'ok', content: buffer.subarray(0, bytesRead).toString('utf8') };
    } finally {
      closeSync(descriptor);
    }
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return { status: 'missing' };
    }
    return { status: 'unsafe' };
  }
}

function collectInstructionSummaries(cwd: string | undefined): { summaries: string[]; rawHeadings: string[] } {
  const candidates = ['AGENTS.md', 'CLAUDE.md', '.cursor/rules', '.cursorrules'];
  const summaries: string[] = [];
  const rawHeadings: string[] = [];
  const unverified = {
    summaries: ['Repository instruction files were not inspected because the repository root could not be verified.'],
    rawHeadings,
  };
  if (!cwd) return unverified;
  let repositoryRoot: string;
  try {
    repositoryRoot = realpathSync(cwd);
  } catch {
    return unverified;
  }
  for (const relative of candidates) {
    const result = readInstructionFile(repositoryRoot, relative);
    if (result.status === 'missing') {
      continue;
    }
    if (result.status === 'unsafe') {
      summaries.push(`${relative} ${UNSAFE_INSTRUCTION_SUMMARY}`);
      continue;
    }
    const content = result.content;
    const firstHeading = content.split('\n').find((line) => line.trim().startsWith('#'))?.trim();
    if (firstHeading) {
      rawHeadings.push(firstHeading);
    }
    const redactedHeading = firstHeading ? redactSensitiveText(firstHeading) : '';
    const shownHeading = redactedHeading.length > 200 ? `${textPrefix(redactedHeading, 200)}…` : redactedHeading;
    summaries.push(`${relative} found (${content.length} chars)${firstHeading ? `; first heading: ${shownHeading}` : ''}.`);
  }
  return {
    summaries: summaries.length > 0 ? summaries : ['No repository instruction files found in the current working directory.'],
    rawHeadings,
  };
}

function repoViewContext(result: CollectionResult): { source: string; context: string[]; raw: string | null; repositoryName?: string } {
  const parsed = result.ok && !result.truncated ? parseJsonObject<RepoView>(result.stdout) : undefined;
  if (!parsed?.ok) {
    return {
      source: 'local/repository',
      context: [summarizeCollectionFailure(result, parsed ? 'invalidJson' : undefined)],
      raw: null,
    };
  }
  if (!matchesJsonShape(parsed.value, REPO_VIEW_SHAPE)) {
    return {
      source: 'local/repository',
      context: [summarizeCollectionFailure(result, 'invalidShape')],
      raw: null,
    };
  }

  const repo = redactSensitiveText(parsed.value.nameWithOwner ?? 'local/repository');
  const branch = redactSensitiveText(parsed.value.defaultBranchRef?.name ?? 'unknown');
  const visibility = parsed.value.isPrivate === true ? 'private' : 'public-or-unknown';

  return {
    source: repo,
    context: [`GitHub repository: ${repo}.`, `Default branch: ${branch}.`, `Visibility: ${visibility}.`],
    raw: result.stdout,
    repositoryName: parsed.value.nameWithOwner,
  };
}

function issueSummaries(result: CollectionResult): { summaries: string[]; raw: string | null } {
  const parsed = result.ok && !result.truncated ? parseJsonArray<IssueSummary>(result.stdout) : undefined;
  if (!parsed?.ok) {
    return { summaries: [summarizeCollectionFailure(result, parsed ? 'invalidJson' : undefined)], raw: null };
  }
  if (!parsed.value.every((item) => matchesJsonShape(item, ISSUE_SUMMARY_SHAPE))) {
    return { summaries: [summarizeCollectionFailure(result, 'invalidShape')], raw: null };
  }
  if (parsed.value.length === 0) {
    return { summaries: ['No open issues returned by GitHub CLI.'], raw: result.stdout };
  }
  return {
    summaries: parsed.value.map((issue) => `#${issue.number ?? '?'} ${redactSensitiveText(issue.title ?? '(untitled)')}${issue.updatedAt ? ` — updated ${issue.updatedAt}` : ''}`),
    raw: result.stdout,
  };
}

function prSummaries(result: CollectionResult): { summaries: string[]; raw: string | null } {
  const parsed = result.ok && !result.truncated ? parseJsonArray<PullRequestSummary>(result.stdout) : undefined;
  if (!parsed?.ok) {
    return { summaries: [summarizeCollectionFailure(result, parsed ? 'invalidJson' : undefined)], raw: null };
  }
  if (!parsed.value.every((item) => matchesJsonShape(item, PULL_REQUEST_SUMMARY_SHAPE))) {
    return { summaries: [summarizeCollectionFailure(result, 'invalidShape')], raw: null };
  }
  if (parsed.value.length === 0) {
    return { summaries: ['No open pull requests returned by GitHub CLI.'], raw: result.stdout };
  }
  return {
    summaries: parsed.value.map((pr) => `#${pr.number ?? '?'} ${redactSensitiveText(pr.title ?? '(untitled)')}${pr.isDraft ? ' [draft]' : ''}${pr.updatedAt ? ` — updated ${pr.updatedAt}` : ''}`),
    raw: result.stdout,
  };
}

export function buildSyntheticHandoffPacket(generatedAt: string = new Date().toISOString()): MaintainerTaskPacket {
  const sourceText = [
    'Synthetic maintainer handoff demo.',
    'Repository status: packet renderer, doctor diagnostics, repository handoff, and bounded Issue/PR collectors are implemented.',
    'Demo purpose: validate packet structure and safety wording without collecting real repository or GitHub content.',
  ].join('\n');

  const preflight = runPreflight(sourceText, generatedAt);

  return {
    kind: 'handoff',
    source: 'synthetic/demo-repository',
    generatedAt,
    toolVersion: VERSION,
    maintainerGoal: 'Validate the repository-handoff packet shape and safety boundaries with synthetic input.',
    nonGoals: [
      'Do not write to GitHub.',
      'Do not call an external LLM API.',
      'Do not treat this synthetic packet as real repository analysis.',
    ],
    currentContext: [
      'The project is a local-first, read-only CLI for Maintainer Task Packets.',
      'The packet renderer, doctor diagnostics, repository handoff, and bounded Issue/PR collectors exist.',
      'The best-effort preflight and fail-closed read-only command policy exist.',
      'This demo uses synthetic public-safe content only.',
    ],
    importantComments: [
      'This demo intentionally does not execute the real repository, Issue, or PR collectors.',
      'Use non-demo commands for real read-only collection and keep one issue to one PR.',
    ],
    relatedIssuesOrPrs: [
      'Synthetic reference: PR0 established the project ledger.',
      'Synthetic reference: PR1 introduced the CLI scaffold.',
      'Synthetic reference: PR2 expanded doctor diagnostics.',
      'Synthetic reference: PR3 introduced packet rendering and preflight.',
    ],
    repositoryInstructions: [
      'Follow AGENTS.md and CLAUDE.md.',
      'Use synthetic fixtures only for demo and regression validation.',
      'Use the non-demo handoff, triage, or review command for real read-only collection.',
      'Keep examples public-safe.',
    ],
    technicalSurface: [
      'CLI command routing.',
      'Maintainer Task Packet renderer.',
      'Best-effort secret/PII preflight.',
      'Read-only command policy.',
    ],
    riskChecklist: [
      'Confirm no GitHub write command is added.',
      'Confirm no external LLM API call is added.',
      'Confirm demo content remains synthetic.',
      'Confirm preflight limitation wording is present.',
    ],
    intakeQualityCheck: [
      'Not applicable to repository-level handoff demo.',
      'Issue and pull-request intake quality is evaluated by the non-demo triage and review commands, not this repository-level fixture.',
    ],
    codexTaskPrompt: 'Use this synthetic packet only to verify packet shape and safety wording. Do not treat it as real repository input or an implementation request.',
    verificationPlan: [
      UNCONFIRMED_REPOSITORY_VERIFICATION,
      'Re-run mck handoff --demo using the documented local CLI invocation.',
      'Confirm output is a Maintainer Task Packet.',
      'Confirm preflight result and limitation wording are present.',
    ],
    handoffNotes: [
      'This is a synthetic demo packet for validating rendering and CLI flow.',
      'Real repository collection is available through mck handoff without --demo; this fixture does not exercise it.',
    ],
    knownLimitations: [
      'Synthetic demo only.',
      'Does not inspect actual GitHub issues, pull requests, releases, or repository files.',
      'Does not prove the packet is safe to share publicly.',
    ],
    preflight,
  };
}

export function buildRepositoryHandoffPacket(options: HandoffOptions = {}): MaintainerTaskPacket {
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  const cwd = options.cwd ?? process.cwd();
  const runCommand = options.runCommand ?? runReadOnlyCommand;

  const gitRoot = run('git root', ['git', 'rev-parse', '--show-toplevel'], runCommand, cwd);
  const gitBranch = run('git branch', ['git', 'branch', '--show-current'], runCommand, cwd);
  const gitStatus = run('git status', ['git', 'status', '--short', '--no-branch'], runCommand, cwd);
  const gitRemotes = run('git remotes', ['git', 'remote', '-v'], runCommand, cwd);
  const ghRepo = run('gh repo view', ['gh', 'repo', 'view', '--json', 'nameWithOwner,isPrivate,defaultBranchRef,url'], runCommand, cwd);
  const ghIssues = run('gh issue list', ['gh', 'issue', 'list', '--state', 'open', '--limit', '10', '--json', 'number,title,updatedAt'], runCommand, cwd);
  const ghPrs = run('gh pr list', ['gh', 'pr', 'list', '--state', 'open', '--limit', '10', '--json', 'number,title,isDraft,updatedAt'], runCommand, cwd);

  const repoInfo = repoViewContext(ghRepo);
  const issueInfo = issueSummaries(ghIssues);
  const prInfo = prSummaries(ghPrs);
  const repositoryRoot = gitRootPath(gitRoot);
  if (!repositoryRoot || [gitBranch, gitStatus, gitRemotes].some((result) => !result.ok || result.truncated)
    || [repoInfo, issueInfo, prInfo].some((info) => info.raw === null)) {
    options.onCollectionFailure?.();
  }
  const instructionInfo = collectInstructionSummaries(gitRoot.ok ? repositoryRoot : cwd);
  const remoteNames = gitRemotes.ok ? parseGitRemotes(gitRemotes.stdout, gitRemotes.truncated).names : [];

  const rawForPreflight = [
    ...[gitRoot, gitBranch, gitStatus].filter((result) => result.ok).map((result) => result.stdout),
    repoInfo.raw,
    issueInfo.raw,
    prInfo.raw,
    remoteNames.join('\n'),
    instructionInfo.rawHeadings.join('\n'),
  ].join('\n');

  const preflight = runPreflight(rawForPreflight, generatedAt);

  const currentContext = [
    ...repoInfo.context,
    gitRoot.ok
      ? repositoryRoot ? 'git root: available.' : 'git root: unavailable or incomplete.'
      : summarizeCollectionFailure(gitRoot),
    summarizeGitBranch(gitBranch),
    summarizeGitStatus(gitStatus),
    gitRemotes.ok ? summarizeGitRemotes(remoteNames, gitRemotes.truncated) : summarizeCollectionFailure(gitRemotes),
  ];
  const localRepositoryConfirmed = repositoryRoot !== undefined
    && gitRemotes.ok
    && repositoryNameMatchesLocalGitHubRepository(repoInfo.repositoryName, gitRemotes.stdout, gitRemotes.truncated);

  return {
    kind: 'handoff',
    source: repoInfo.source,
    generatedAt,
    toolVersion: VERSION,
    maintainerGoal: 'Resume repository maintenance with read-only context and choose the next small action.',
    nonGoals: [
      'Do not write to GitHub.',
      'Do not call an external LLM API.',
      'Do not treat this packet as a complete repository audit.',
    ],
    currentContext,
    importantComments: [
      'This packet was generated from read-only local git and GitHub CLI checks.',
      'Open issue and pull request summaries are limited to the first 10 items returned by GitHub CLI.',
      'Remote URLs are intentionally not printed.',
    ],
    relatedIssuesOrPrs: [...issueInfo.summaries, ...prInfo.summaries],
    repositoryInstructions: instructionInfo.summaries,
    technicalSurface: [
      'Local git metadata.',
      'GitHub repository metadata from gh repo view.',
      'Open issue summaries from gh issue list.',
      'Open pull request summaries from gh pr list.',
      'Repository instruction file presence.',
    ],
    riskChecklist: [
      'Confirm no GitHub write command was added.',
      'Confirm no external LLM API call was added.',
      'Review preflight warnings before sharing the packet externally.',
      'Treat open issue and PR titles as user-provided text.',
    ],
    intakeQualityCheck: [
      'Not applicable to repository-level handoff.',
      'Use triage packets for issue-level intake quality checks.',
    ],
    codexTaskPrompt: 'Use this handoff packet to propose the next small implementation step. Do not write to GitHub, do not call external LLM APIs, and preserve the read-only boundary.',
    verificationPlan: [
      ...buildRepositoryVerificationSteps(repositoryRoot, localRepositoryConfirmed),
      'Re-run mck handoff from the same repository context using the documented local CLI invocation.',
      'Run mck doctor --json using the documented local CLI invocation.',
      'Review preflight findings before external sharing.',
    ],
    handoffNotes: [
      'This is a minimal read-only repository handoff packet.',
      'Future PRs can enrich this with release and instruction-file excerpts after additional masking rules are tested.',
    ],
    knownLimitations: [
      'Only the first 10 open issues and first 10 open pull requests are summarized.',
      'Issue and PR comments are not collected yet.',
      'Release readiness is not collected yet.',
      'Preflight is best-effort and may miss sensitive content.',
    ],
    preflight,
  };
}

export function renderSyntheticHandoffPacket(generatedAt?: string): string {
  return renderMaintainerTaskPacket(buildSyntheticHandoffPacket(generatedAt));
}

export function renderRepositoryHandoffPacket(options: HandoffOptions = {}): string {
  return renderMaintainerTaskPacket(buildRepositoryHandoffPacket(options));
}
