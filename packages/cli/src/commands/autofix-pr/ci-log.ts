/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen autofix-pr ci-log`: save the tail of each failed job's log to a file
// the fix agent reads, instead of a log large enough to be cut down to a
// preview in the shell tool's output.

import type { CommandModule } from 'yargs';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import { ensureLocalAuth, ghAsync, setGhHost } from '../review/lib/gh.js';
import {
  assertWatching,
  NO_FOLLOW,
  TASK_OPTION,
  taskArg,
  assertPositiveInteger,
  autofixPrPaths,
  isRegularFile,
  readRegularFile,
  resolveWatchRoot,
  requireState,
} from './state.js';
import { assertNoFixInFlight } from './fix.js';
import { AutofixPrRefusal } from './refusal.js';

const FAILED_JOB_CONCLUSIONS = new Set(['failure', 'timed_out']);
const POSITIVE_INT_RE = /^[1-9]\d*$/;

/** Max failed jobs fetched concurrently so large runs finish faster without
 * triggering GitHub secondary rate limits. */
export const CI_LOG_CONCURRENCY = 4;

/** Upper bound on `--job-ids` accepted for direct log fetches. */
export const MAX_DIRECT_JOB_IDS = 100;

/**
 * The lines the log file keeps of one job's log: its last `limit` lines up
 * to its last `##[error]` line, each prefixed with the job's name. A job's
 * log runs on through the post-job cleanup steps; the failure is at the end
 * of the step that failed.
 */
export function tailJob(name: string, log: string, limit: number): string[] {
  const parts: string[] = [];
  let lines = log.split('\n').filter((line) => line !== '');
  const lastError = lines.findLastIndex((line) => line.includes('##[error]'));
  const later = lastError === -1 ? 0 : lines.length - lastError - 1;
  if (later > 0) lines = lines.slice(0, lastError + 1);
  const dropped = lines.length - limit;
  if (dropped > 0) parts.push(`${name}\t… ${dropped} earlier lines omitted`);
  // One push per line: spreading a long tail into `push` overflows the
  // argument limit (about 110k lines).
  for (const line of lines.slice(-limit)) parts.push(`${name}\t${line}`);
  if (later > 0) parts.push(`${name}\t… ${later} later lines omitted`);
  return parts;
}

/**
 * A job id both entry points accept. `assertPositiveInteger` only checks
 * `Number.isInteger`, so an oversized token would round to a different id
 * (or to exponent form in the URL) here while `autofix_pr` refuses it.
 */
function assertJobId(value: number, shown: string, what = '--job-ids'): void {
  assertPositiveInteger(value, what);
  if (!Number.isSafeInteger(value)) {
    throw new TypeError(`${what} must be positive integers, got ${shown}`);
  }
}

/** Parse `--job-ids` (comma-separated or repeated positive integers), deduping
 * in input order. Throws TypeError on any malformed or non-positive entry. */
export function parseJobIdsOption(raw: unknown): number[] | undefined {
  if (raw === undefined) return undefined;
  const items = Array.isArray(raw) ? raw : [raw];
  const seen = new Set<number>();
  const parsed: number[] = [];
  for (const entry of items) {
    if (typeof entry === 'number') {
      assertJobId(entry, String(entry));
      if (!seen.has(entry)) {
        seen.add(entry);
        parsed.push(entry);
      }
      continue;
    }
    if (typeof entry !== 'string') {
      throw new TypeError(
        `--job-ids must be positive integers, got ${String(entry)}`,
      );
    }
    // `--job-ids=` with nothing after it means "no ids", the same as omitting
    // the flag: fall back to the run listing rather than refuse the round.
    // A blank token INSIDE a non-blank list is still a malformed list.
    if (entry.trim() === '') continue;
    const tokens = entry.split(',');
    for (const rawToken of tokens) {
      const token = rawToken.trim();
      if (!POSITIVE_INT_RE.test(token)) {
        throw new TypeError(
          `--job-ids must be positive integers, got ${JSON.stringify(entry)}`,
        );
      }
      const value = Number(token);
      assertJobId(value, JSON.stringify(entry));
      if (!seen.has(value)) {
        seen.add(value);
        parsed.push(value);
      }
    }
  }
  if (parsed.length > MAX_DIRECT_JOB_IDS) {
    throw new TypeError(
      `--job-ids accepts at most ${MAX_DIRECT_JOB_IDS} job ids, got ${parsed.length}`,
    );
  }
  return parsed.length > 0 ? parsed : undefined;
}

function normalizeJobIds(jobIds: readonly number[] | undefined): number[] {
  if (!jobIds || jobIds.length === 0) return [];
  const seen = new Set<number>();
  const result: number[] = [];
  for (const id of jobIds) {
    assertJobId(id, String(id), 'job id');
    if (!seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  if (result.length > MAX_DIRECT_JOB_IDS) {
    throw new TypeError(
      `--job-ids accepts at most ${MAX_DIRECT_JOB_IDS} job ids, got ${result.length}`,
    );
  }
  return result;
}

/** Resolve human-readable check names for direct `--job-ids` from the round's
 * prepared snapshot when present for the same head and run. */
function snapshotJobNamesForRun(
  snapshotPath: string,
  headSha: string,
  runId: number,
): Map<number, string> {
  const names = new Map<number, string>();
  try {
    // The read sits inside the advisory block: `readRegularFile` throws on a
    // descriptor swapped for a FIFO or symlink between the check and the
    // open, and losing the names must not cost the round its log.
    if (!isRegularFile(snapshotPath)) return names;
    const raw = readRegularFile(snapshotPath);
    if (!raw) return names;
    const parsed = JSON.parse(raw) as {
      headSha?: unknown;
      events?: unknown;
    };
    if (parsed.headSha !== headSha || !Array.isArray(parsed.events)) {
      return names;
    }
    for (const event of parsed.events) {
      if (
        typeof event === 'object' &&
        event !== null &&
        (event as { type?: unknown }).type === 'ci_failed' &&
        (event as { runId?: unknown }).runId === runId &&
        typeof (event as { jobId?: unknown }).jobId === 'number' &&
        typeof (event as { check?: unknown }).check === 'string' &&
        (event as { check: string }).check.length > 0
      ) {
        names.set(
          (event as { jobId: number }).jobId,
          (event as { check: string }).check,
        );
      }
    }
  } catch {
    // Snapshot names are advisory; fall back to `job-<id>`.
  }
  return names;
}

/**
 * One job's log. `gh run view --log-failed` (and `--job`) refuses any run
 * still in progress, while `snapshot` reports a failed job as soon as it
 * fails; the REST endpoint serves a finished job's log either way.
 */
async function jobLogAsync(
  repo: string,
  jobId: number,
  deadline: number,
): Promise<string> {
  const path = `repos/${repo}/actions/jobs/${jobId}/logs`;
  const firstRemaining = deadline - Date.now();
  if (firstRemaining <= 0) {
    throw Object.assign(new Error('gh timed out'), { code: 'ETIMEDOUT' });
  }
  let log: string;
  try {
    // Newer gh refuses to print a response with terminal escape sequences
    // without this flag; older gh has neither the check nor the flag.
    log = await ghAsync(['api', '--allow-escape-sequences', path], {
      timeoutMs: firstRemaining,
    });
  } catch (err) {
    if (
      !String((err as { stderr?: unknown }).stderr).includes('unknown flag')
    ) {
      throw err;
    }
    const retryRemaining = deadline - Date.now();
    if (retryRemaining <= 0) {
      throw Object.assign(new Error('gh timed out'), { code: 'ETIMEDOUT' });
    }
    log = await ghAsync(['api', path], { timeoutMs: retryRemaining });
  }
  return stripVTControlCharacters(log);
}

/** How long `ci-log` spends downloading, inside the shell tool's ten
 * minutes: the jobs left after it are listed, their logs not read. */
export const CI_LOG_BUDGET_MS = 8 * 60_000;

export const DEFAULT_CI_LOG_LINES = 200;

export interface CiLogOutcome {
  path: string;
  jobs: string[];
  unavailableJobs: string[];
}

export async function fetchCiLog(
  prNumber: number,
  runId: number,
  limit: number = DEFAULT_CI_LOG_LINES,
  task?: string,
  jobIds?: readonly number[],
  deadlineMs?: number,
): Promise<CiLogOutcome> {
  // `slice(-0)` and `slice(NaN)` both keep the whole log.
  assertPositiveInteger(limit, '--lines');
  assertPositiveInteger(runId, 'run id');
  const directJobIds = normalizeJobIds(jobIds);
  const root = resolveWatchRoot(prNumber);
  const paths = autofixPrPaths(root, prNumber);
  const state = requireState(paths.statePath, prNumber);
  assertWatching(state, task);
  assertNoFixInFlight(paths, prNumber);
  setGhHost(state.host);
  ensureLocalAuth();
  // From the start: listing the jobs of a large run takes its time too.
  const deadline = deadlineMs ?? Date.now() + CI_LOG_BUDGET_MS;
  const repo = `${state.owner}/${state.repo}`;

  let failed: Array<{ id: number; name: string }>;
  if (directJobIds.length > 0) {
    const names = snapshotJobNamesForRun(
      paths.snapshotPath,
      state.lastKnownHeadSha,
      runId,
    );
    failed = directJobIds.map((id) => ({
      id,
      name: names.get(id) ?? `job-${id}`,
    }));
  } else {
    // Only finished failures: a job still running may yet pass, and its log is
    // not complete. The listing shares the fetch budget: a composite helper
    // that spent its call on earlier stages must not pay a full listing here.
    failed = (
      await ghAsync(
        [
          'api',
          '--paginate',
          // Pages of 30, gh's own: GitHub answers a page of 100 jobs of a large
          // re-run run with a 502 after ten seconds, every time.
          `repos/${repo}/actions/runs/${runId}/jobs?per_page=30`,
          '--jq',
          '.jobs[] | select(.status == "completed") | {id, name, conclusion}',
        ],
        { timeoutMs: Math.max(1_000, deadline - Date.now()) },
      )
    )
      .split('\n')
      .filter((line) => line !== '')
      .map(
        (line) =>
          JSON.parse(line) as { id: number; name: string; conclusion: string },
      )
      .filter((job) => FAILED_JOB_CONCLUSIONS.has(job.conclusion));
    if (failed.length === 0) {
      // An empty file would read as "the log says nothing".
      throw new AutofixPrRefusal(
        'no_failed_job',
        `run ${runId} has no finished job that failed or timed out: its failed jobs are still running, or it failed before any job started.`,
      );
    }
  }

  // Download logs with bounded concurrency; each log is cut to its kept lines
  // as soon as it arrives so large logs are not all retained at once, and
  // results are assembled in the original job order.
  const tailedByIndex = new Array<string[]>(failed.length);
  const unavailableByIndex = new Array<boolean>(failed.length).fill(false);
  let nextIndex = 0;
  const workerCount = Math.min(CI_LOG_CONCURRENCY, failed.length);
  const runWorker = async () => {
    while (true) {
      const idx = nextIndex++;
      if (idx >= failed.length) return;
      const job = failed[idx]!;
      let log: string;
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        log =
          'log unavailable: ci-log ran out of time; the jobs above were read';
        unavailableByIndex[idx] = true;
      } else {
        // One log that cannot be read must not cost the others.
        try {
          const fetched = await jobLogAsync(repo, job.id, deadline);
          if (fetched.trim() === '') {
            log =
              'log unavailable: empty log (job may still be running or produced no output)';
            unavailableByIndex[idx] = true;
          } else {
            log = fetched;
          }
        } catch (err) {
          unavailableByIndex[idx] = true;
          const timedOut =
            (err as { killed?: boolean }).killed === true ||
            (err as { code?: unknown }).code === 'ETIMEDOUT';
          if (timedOut) {
            log =
              'log unavailable: ci-log ran out of time; the jobs above were read';
          } else {
            const reason = String(
              (err as { stderr?: unknown }).stderr || (err as Error).message,
            )
              .trim()
              .split('\n')[0];
            log = `log unavailable: ${reason}`;
          }
        }
      }
      tailedByIndex[idx] = tailJob(job.name, log, limit);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  const parts: string[] = [];
  for (const jobLines of tailedByIndex) {
    for (const line of jobLines) parts.push(line);
  }
  const text = `${parts.join('\n')}\n`;
  const jobs = failed.map((job) => job.name);
  const unavailableJobs = failed
    .filter((_, idx) => unavailableByIndex[idx])
    .map((job) => job.name);
  const path = join(
    root,
    '.qwen',
    'tmp',
    `autofix-pr-${prNumber}-ci-${runId}.log`,
  );
  atomicWriteFileSync(path, text, NO_FOLLOW);
  return { path, jobs, unavailableJobs };
}

export async function runCiLog(
  prNumber: number,
  runId: number,
  limit: number,
  task?: string,
  jobIds?: readonly number[],
): Promise<void> {
  const { path, jobs } = await fetchCiLog(prNumber, runId, limit, task, jobIds);
  writeStdoutLine(JSON.stringify({ path, jobs }));
}

export const ciLogCommand: CommandModule = {
  command: 'ci-log <pr> <run-id>',
  describe:
    "Save the tail of a GitHub Actions run's failed job logs to a file and print its path",
  builder: (yargs) =>
    yargs
      .positional('pr', {
        type: 'number',
        demandOption: true,
        describe: 'PR number prepared with `qwen autofix-pr prepare`',
      })
      .positional('run-id', {
        type: 'number',
        demandOption: true,
        describe: 'Workflow run id (the `runId` of a `ci_failed` event)',
      })
      .option('job-ids', {
        type: 'string',
        describe:
          'Comma-separated failed Actions job ids (`ci_failed.jobId`) to fetch directly without paginating every job of the run',
      })
      .option('lines', {
        type: 'number',
        default: 200,
        describe: 'Lines to keep from the end of each failed job',
      })
      .option('task', TASK_OPTION),
  handler: async (argv) => {
    await runCiLog(
      Number(argv['pr']),
      Number(argv['run-id']),
      Number(argv['lines']),
      taskArg(argv),
      parseJobIdsOption(argv['job-ids']),
    );
  },
};
