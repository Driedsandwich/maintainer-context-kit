import type { ReadOnlyCommandResult } from './runReadOnlyCommand.ts';

const RESPONSE_FAILURES = {
  bounded: 'GitHub response exceeded the bounded collection limit. Inspect the requested content in GitHub.',
  invalidJson: 'GitHub CLI returned invalid JSON. Check your GitHub CLI setup and retry.',
  invalidShape: 'GitHub CLI returned unexpected JSON field types. Check your GitHub CLI setup and retry.',
  provenance: 'Check the target and repository, then retry.',
};

function commandFailureHint(result: ReadOnlyCommandResult & { name: string }): string {
  if (result.errorCode === 'ETIMEDOUT' || /\b(?:timed out|deadline exceeded)\b/i.test(result.stderr)) {
    return 'The command timed out. Check your connection and retry.';
  }
  if (result.errorCode === 'ENOENT') {
    return 'Ensure the command is installed and available on PATH, and the working directory exists.';
  }
  if (result.name.startsWith('gh ')) {
    if (/\b(?:gh auth login|not logged in(?:to)?|not authenticated|authentication required|HTTP 401)\b/i.test(result.stderr)) {
      return 'GitHub authentication is required. Run gh auth login or check your active credentials.';
    }
    if (/\b(?:HTTP 404|not found|could not resolve (?:to|issue|pull request))\b/i.test(result.stderr)) {
      return 'GitHub could not find the requested item. Check the target and your access.';
    }
  }
  if (/\bnot a git repository\b/i.test(result.stderr)) {
    return 'Run the command from the intended Git repository.';
  }
  return 'Run mck doctor --json and check the local CLI and repository context.';
}

export function summarizeCollectionFailure(
  result: ReadOnlyCommandResult & { name: string },
  responseFailure?: keyof typeof RESPONSE_FAILURES,
  /** Fixed text from this tool, never text returned by a command. */
  provenanceError?: string,
): string {
  if (!result.allowed) {
    return `${result.name}: blocked by policy. Check the command and target.`;
  }

  const status = result.exitCode === null ? 'no exit status' : `exit ${result.exitCode}`;
  const failure = responseFailure ?? (result.ok && result.truncated ? 'bounded' : undefined);
  const cause = failure === 'provenance'
    ? `Source provenance validation failed${provenanceError ? `: ${provenanceError}` : ''}. `
    : '';
  const hint = cause + (failure ? RESPONSE_FAILURES[failure] : commandFailureHint(result));
  return `${result.name}: unavailable or failed (${status}). ${hint}`;
}
