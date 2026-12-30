import { OUTPUT_TRUNCATION_NOTICE, type ReadOnlyCommandResult } from './runReadOnlyCommand.ts';

// Git terminates paths and branch names with LF. Other whitespace is data.
export function gitLine(stdout: string): string {
  return stdout.replace(/\n$/, '');
}

export function gitRootPath(result: ReadOnlyCommandResult): string | undefined {
  if (!result.ok || result.truncated) return undefined;
  return gitLine(result.stdout) || undefined;
}

export function parseGitRemotes(stdout: string, truncated = false): { names: string[]; urls: string[] } {
  const names = new Set<string>();
  const urls: string[] = [];
  const listing = truncated && stdout.endsWith(OUTPUT_TRUNCATION_NOTICE)
    ? stdout.slice(0, -OUTPUT_TRUNCATION_NOTICE.length)
    : stdout;
  const lines = listing.split('\n');
  const completeLines = truncated ? lines.length - 1 : lines.length;
  for (const [index, line] of lines.entries()) {
    // The tab establishes the name even in a line whose URL was cut.
    const tab = line.indexOf('\t');
    if (tab < 1) continue;
    names.add(line.slice(0, tab));

    // A fetch record can include a partial-clone filter after the URL.
    if (index >= completeLines) continue;
    const record = /^(.+) (?:\(fetch\)(?: \[[^\r\n]*\])?|\(push\))$/.exec(line.slice(tab + 1));
    if (record) urls.push(record[1]);
  }
  return { names: [...names].sort(), urls };
}
