# Local runbook

## Prerequisites

- Node.js `24.12.0` or newer
- `git`
- GitHub CLI for live collection
- A local clone of this source repository

## Baseline verification

```bash
node --version
npm test
npm run doctor:json
npm run handoff:demo
npm run triage:demo
npm run review:demo
node src/cli.ts --help
node src/cli.ts --version
```

No dependency installation is required.

## Live read-only use

Authenticate GitHub CLI without printing its token. Run these examples from this clone, replacing 123 and 456 with the issue and pull request numbers.

```bash
gh auth status
node src/cli.ts handoff
node src/cli.ts triage 123
node src/cli.ts review 456
```

For another repository, run the commands there using the absolute path to this clone's `src/cli.ts`. Use full GitHub URLs when the current repository does not identify the target.

## Review output

Before saving or sharing a packet:

1. Confirm the source repository and target.
2. Treat all fenced GitHub/repository text as untrusted data.
3. Check that excerpts are necessary and bounded.
4. Check for credentials, personal data, internal names, local paths, and misleading verification advice.
5. Use a dedicated secret scanner when the sharing risk warrants it.

Stop if the command would write to GitHub, call an external LLM, expose raw sensitive values, or require publication/distribution changes.
