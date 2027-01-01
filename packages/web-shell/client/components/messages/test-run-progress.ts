import type { DaemonSessionShellTaskRuntime } from '@qwen-code/sdk/daemon';

export function testRunProgress(command: string) {
  const invocation = command
    .trim()
    .replace(/^cd[ \t]+[\w./-]+[ \t]*&&[ \t]*/, '');
  if (/[;&|\r\n`$]/.test(invocation)) return;
  const runner =
    /^(?:(?:\w+=[\w./:-]+|timeout \d+[smhd]?) +)*(?:(?:npx|pnpm(?: exec)?|yarn) +)?(vitest run|playwright test)(?: |$)/.exec(
      invocation,
    )?.[1];
  if (!runner || / (?:--watch|--ui|--list|--debug)(?:[ =]|$)/.test(invocation))
    return;
  return ({
    outputTail,
    outputTailTruncated,
    outputError,
    outputRedirectedTarget,
  }: DaemonSessionShellTaskRuntime) => {
    if (
      !outputTail ||
      outputError ||
      outputRedirectedTarget ||
      outputTail.includes('\uFFFD')
    )
      return;
    // The daemon removes ESC but leaves the color parameters in the tail.
    const lines = outputTail.replace(/\[[\d;]*m/g, '').split(/[\r\n]+/);
    if (outputTailTruncated) lines.shift();
    return runner === 'vitest run'
      ? vitestProgress(lines)
      : playwrightProgress(lines);
  };
}

function vitestProgress(lines: string[]) {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (/^RUN\s+v\d/.test(line)) return;
    if (!/^Tests\s+\d/.test(line)) continue;
    const summary = /^Tests\s+(.+) \((\d+)\)$/.exec(line);
    if (!summary) return;
    const total = Number(summary[2]);
    if (!total || !Number.isSafeInteger(total)) return;
    const seen = new Set<string>();
    let done = 0;
    let failed = 0;
    for (const part of summary[1]!.split(' | ')) {
      const result = /^(\d+) (passed|failed|skipped|todo)$/.exec(part);
      if (!result || seen.has(result[2]!)) return;
      seen.add(result[2]!);
      done += Number(result[1]);
      if (result[2] === 'failed') failed = Number(result[1]);
    }
    if (done <= total) return { done, total, failed };
    return;
  }
}

function playwrightProgress(lines: string[]) {
  let total = 0;
  let failed = 0;
  let position = 0;
  const results = new Set<number>();
  for (const line of lines) {
    const header = /^Running (\d+) tests? using \d+ workers?$/.exec(line);
    if (header) {
      if (total) return;
      total = Number(header[1]);
      if (!total || !Number.isSafeInteger(total)) return;
      continue;
    }
    if (!total) continue;
    if (line.includes('(retry #')) return;
    // Playwright prints ✘ for expected failures too, even if the suite passes.
    const failures = /^ {2}(\d+) failed$/.exec(line);
    if (failures) {
      failed = Number(failures[1]);
      if (failed > results.size) return;
    }
    const step = /^(?:\[1A\[2K)?\[(\d+)\/(\d+)\] .+ › /.exec(line);
    if (step) {
      position = Number(step[1]);
      if (
        !position ||
        position > total ||
        total !== Number(step[2]) ||
        results.size
      )
        return;
      continue;
    }
    const result = /^\s*([✓✘-])\s+(\d+) .+ › .+/.exec(line);
    if (!result) continue;
    const index = Number(result[2]);
    if (position || !index || index > total || results.has(index)) return;
    if (result[1] !== '-' && !/\([\d.]+(?:ms|s|m|h)\)$/.test(line)) return;
    results.add(index);
  }
  if (position) return { done: position, total, current: true };
  if (results.size) return { done: results.size, total, failed };
}
