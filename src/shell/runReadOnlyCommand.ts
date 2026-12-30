import { spawnSync } from 'node:child_process';
import { classifyCommand } from './readOnlyCommandPolicy.ts';

export const OUTPUT_TRUNCATION_NOTICE = '\n[output truncated]';

export type ReadOnlyCommandOptions = {
  cwd?: string;
  timeoutMs?: number;
  maxOutputChars?: number;
  env?: NodeJS.ProcessEnv;
};

export type ReadOnlyCommandResult = {
  argv: string[];
  allowed: boolean;
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** Stdout was cut. Long diagnostics on stderr do not make the response partial. */
  truncated: boolean;
  durationMs: number;
  reason: string;
  error?: string;
  errorCode?: string;
};

export type ReadOnlyCommandRunner = (
  argv: readonly string[],
  options?: ReadOnlyCommandOptions,
) => ReadOnlyCommandResult;

function normalizeOutput(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (value instanceof Buffer) {
    return value.toString('utf8');
  }
  if (value == null) {
    return '';
  }
  return String(value);
}

function capOutput(value: string, maxOutputChars: number): { value: string; truncated: boolean } {
  if (value.length <= maxOutputChars) {
    return { value, truncated: false };
  }
  return {
    value: `${value.slice(0, maxOutputChars)}${OUTPUT_TRUNCATION_NOTICE}`,
    truncated: true,
  };
}

export function runReadOnlyCommand(
  argv: readonly string[],
  options: ReadOnlyCommandOptions = {},
): ReadOnlyCommandResult {
  const startedAt = Date.now();
  const decision = classifyCommand(argv);
  const normalizedArgv = [...argv];

  if (!decision.allowed) {
    return {
      argv: normalizedArgv,
      allowed: false,
      ok: false,
      exitCode: null,
      stdout: '',
      stderr: '',
      truncated: false,
      durationMs: Date.now() - startedAt,
      reason: decision.reason,
    };
  }

  const [command, ...args] = normalizedArgv;
  const maxOutputChars = options.maxOutputChars ?? 4000;
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: {
      ...process.env,
      ...options.env,
      ...(command === 'git' ? { GIT_OPTIONAL_LOCKS: '0' } : {}),
    },
    encoding: 'utf8',
    shell: false,
    timeout: options.timeoutMs ?? 5000,
    windowsHide: true,
  });

  const stdout = capOutput(normalizeOutput(result.stdout), maxOutputChars);
  const stderr = capOutput(normalizeOutput(result.stderr), maxOutputChars);
  const error = result.error ? result.error.message : undefined;
  const errorCode = result.error && 'code' in result.error ? result.error.code : undefined;

  return {
    argv: normalizedArgv,
    allowed: true,
    ok: result.status === 0 && !error,
    exitCode: typeof result.status === 'number' ? result.status : null,
    stdout: stdout.value,
    stderr: stderr.value,
    truncated: stdout.truncated,
    durationMs: Date.now() - startedAt,
    reason: decision.reason,
    error,
    errorCode: typeof errorCode === 'string' ? errorCode : undefined,
  };
}
