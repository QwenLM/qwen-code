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
function assertJobId(value: number, shown: string, what: string): void {
  assertPositiveInteger(value, what);
  if (!Number.isSafeInteger(value)) {
    throw new TypeError(`${what} must be positive integers, got ${shown}`);
  }
}

/**
 * Tokenize `--job-ids` (comma-separated or repeated) into numbers, then let
 * `normalizeJobIds` be the single authority for validation, order-preserving
 * dedupe and the cap — so the flag path and the tool's `job_ids` path cannot
 * drift apart.
 */
export function parseJobIdsOption(raw: unknown): number[] | undefined {
  if (raw === undefined) return undefined;
  const items = Array.isArray(raw) ? raw : [raw];
  const values: number[] = [];
  for (const entry of items) {
    if (typeof entry === 'number') {
      values.push(entry);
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
    for (const rawToken of entry.split(',')) {
      const token = rawToken.trim();
      if (!POSITIVE_INT_RE.test(token)) {
        throw new TypeError(
          `--job-ids must be positive integers, got ${JSON.stringify(entry)}`,
        );
      }
      values.push(Number(token));
    }
  }
  const normalized = normalizeJobIds(values);
  return normalized.length > 0 ? normalized : undefined;
}

/**
 * The one validation pipeline for job ids, reached by both `--job-ids` and the
 * tool's `job_ids`. The message names no flag: a programmatic caller never
 * passed one.
 */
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
      `job ids accepts at most ${MAX_DIRECT_JOB_IDS} job ids, got ${result.length}`,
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

export const CI_FAILURE_DIGEST_MAX_CHARS = 220;

export interface CiFailureJobDigest {
  name: string;
  summary: string;
  isAggregate?: true;
}

export interface CiFailureDigest {
  failedJobs: CiFailureJobDigest[];
}

export interface CiLogOutcome {
  path: string;
  jobs: string[];
  unavailableJobs: string[];
  failureDigest?: CiFailureDigest;
}

const OMITTED_LINE_RE = /^… \d+ (?:earlier|later) lines omitted$/;
const GH_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s+/;
const GH_GROUP_RE = /^##\[(?:group|endgroup)\]/;
const GH_ERROR_PREFIX_RE = /^##\[error\]\s*/;
const GENERIC_EXIT_CODE_RE =
  /^(?:##\[error\])?Process completed with exit code \d+\.?$/i;

const CONCRETE_FAILURE_PATTERNS: readonly RegExp[] = [
  /^(?:FAIL|✕|×|❯)\s+\S+/,
  /\bAssertionError\b|\bExpected:|\bReceived:/,
  /\berror TS\d+:/,
  /^\d+\)\s+\[[^\]]+\]\s+›\s+/,
  /\bTimeoutError:|\bTimed out \d+ms waiting for\b/i,
  /^\[ERROR\]\s+(?:Failures:|Errors:|Failed to execute goal|\S+Test\b|Tests run:)/,
  /\bTests run:\s*\d+,\s*Failures:\s*[1-9]|\bTests run:\s*\d+,\s*Failures:\s*\d+,\s*Errors:\s*[1-9]/,
  /^FAILED\s+\S+::\S+/,
  /^---\s+FAIL:\s+\S+/,
  /^error\[E\d+\]:/,
  /\bCode style issues found\b|\b\d+\s+errors?\b.*\b\d+\s+warnings?\b/i,
  /^\d+:\d+\s+error\s+/,
  /\bTest Files\s+\d+\s+failed\b|\bTests\s+\d+\s+failed\b/,
  /\bFATAL ERROR:|\bERR_[A-Z0-9_]+\b|\bSyntaxError:|\bTypeError:|\bReferenceError:|\bRangeError:/,
  /\bexceeded the maximum execution time\b|\bThe operation was canceled\b/i,
  /^(?:[A-Z]\w*)?Error:\s+\S+/,
  /\bELIFECYCLE\b|\bCommand failed with exit code\b|\bKilled\b/,
];

const AGGREGATE_LINE_RE =
  /\b(?:some|one or more|downstream|child|matrix|required|upstream)?\s*(?:shards?|jobs?|checks?|workflows?)\s+(?:failed|did not succeed|unsuccessful)\b|\bfailed (?:shards?|jobs?)\s*:|\bneeds\.[A-Za-z0-9_-]+\.result\b|\bno failed tests? found\b/i;

const AGGREGATE_NAME_RE =
  /\b(?:summary|aggregate|rollup|all[- ]checks|check[- ]results|gate|status)\b/i;

function compactDigestText(
  raw: string,
  maxChars = CI_FAILURE_DIGEST_MAX_CHARS,
): string {
  const cleaned = stripVTControlCharacters(raw)
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = [...cleaned];
  if (chars.length <= maxChars) return cleaned;
  return `${chars
    .slice(0, maxChars - 1)
    .join('')
    .trimEnd()}…`;
}

function normalizeLogLine(rawLine: string): string {
  return rawLine.replace(GH_TIMESTAMP_RE, '').trim();
}

function hasSpecificChildJob(
  jobName: string,
  allNames: readonly string[],
): boolean {
  const trimmed = jobName.trim();
  const baseNoCloseParen = trimmed.endsWith(')')
    ? trimmed.slice(0, -1).trimEnd()
    : trimmed;
  for (const other of allNames) {
    const otherTrimmed = other.trim();
    if (otherTrimmed === trimmed) continue;
    if (
      trimmed.endsWith(')') &&
      otherTrimmed.startsWith(`${baseNoCloseParen},`)
    ) {
      return true;
    }
    if (
      otherTrimmed.startsWith(`${trimmed} `) ||
      otherTrimmed.startsWith(`${trimmed}/`) ||
      otherTrimmed.startsWith(`${trimmed} (`) ||
      otherTrimmed.startsWith(`${trimmed}:`)
    ) {
      return true;
    }
  }
  return false;
}

function summarizeJobFailure(
  jobName: string,
  rawLines: readonly string[],
  allJobNames: readonly string[],
): CiFailureJobDigest | null {
  const cleanedLines: string[] = [];
  for (const raw of rawLines) {
    const trimmed = raw.trim();
    if (!trimmed || OMITTED_LINE_RE.test(trimmed)) continue;
    const line = normalizeLogLine(trimmed);
    if (!line || GH_GROUP_RE.test(line)) continue;
    cleanedLines.push(line);
  }
  if (cleanedLines.length === 0) return null;

  const unavailable = cleanedLines.find((line) =>
    line.startsWith('log unavailable:'),
  );
  if (unavailable) {
    return { name: jobName, summary: compactDigestText(unavailable) };
  }

  let bestConcrete: string | undefined;
  let bestConcreteRank = Number.POSITIVE_INFINITY;
  let concreteSecondary: string | undefined;
  let ghErrorLine: string | undefined;
  let genericExitLine: string | undefined;
  let aggregateHintLine: string | undefined;

  for (const line of cleanedLines) {
    const withoutGhError = line.replace(GH_ERROR_PREFIX_RE, '');
    if (GENERIC_EXIT_CODE_RE.test(line)) {
      genericExitLine = withoutGhError;
      continue;
    }
    if (AGGREGATE_LINE_RE.test(withoutGhError)) {
      aggregateHintLine = withoutGhError;
    }
    const isGhError = GH_ERROR_PREFIX_RE.test(line);
    if (isGhError && !GENERIC_EXIT_CODE_RE.test(line)) {
      ghErrorLine = withoutGhError;
    }

    for (let rank = 0; rank < CONCRETE_FAILURE_PATTERNS.length; rank += 1) {
      if (CONCRETE_FAILURE_PATTERNS[rank]!.test(withoutGhError)) {
        if (rank < bestConcreteRank) {
          if (bestConcrete && bestConcrete !== withoutGhError) {
            concreteSecondary = bestConcrete;
          }
          bestConcrete = withoutGhError;
          bestConcreteRank = rank;
        } else if (
          bestConcrete &&
          withoutGhError !== bestConcrete &&
          !concreteSecondary &&
          rank <= 5
        ) {
          concreteSecondary = withoutGhError;
        }
        break;
      }
    }
  }

  const hasConcreteError =
    bestConcrete !== undefined ||
    (ghErrorLine !== undefined && !AGGREGATE_LINE_RE.test(ghErrorLine));

  const looksAggregate =
    !hasConcreteError &&
    (aggregateHintLine !== undefined ||
      hasSpecificChildJob(jobName, allJobNames) ||
      (genericExitLine !== undefined && AGGREGATE_NAME_RE.test(jobName)));

  let summarySource: string;
  if (bestConcrete) {
    summarySource =
      concreteSecondary && bestConcrete.length < 120
        ? `${bestConcrete} | ${concreteSecondary}`
        : bestConcrete;
  } else if (aggregateHintLine) {
    summarySource = aggregateHintLine;
  } else if (ghErrorLine) {
    summarySource = ghErrorLine;
  } else if (genericExitLine) {
    summarySource = genericExitLine;
  } else {
    summarySource = cleanedLines.at(-1)!;
  }

  return {
    name: jobName,
    summary: compactDigestText(summarySource),
    ...(looksAggregate ? { isAggregate: true as const } : {}),
  };
}

/**
 * Extract a compact per-job failure digest from a `ci-log` file (`<job>\t<line>`).
 */
export function extractCiFailureDigest(
  logText: string,
  failedChecks?: readonly string[],
): CiFailureDigest {
  if (!logText) return { failedJobs: [] };
  const byJob = new Map<string, string[]>();
  for (const rawLine of logText.split(/\r?\n/)) {
    if (!rawLine) continue;
    const tabIdx = rawLine.indexOf('\t');
    if (tabIdx <= 0) continue;
    const jobName = rawLine.slice(0, tabIdx);
    const content = rawLine.slice(tabIdx + 1);
    let bucket = byJob.get(jobName);
    if (!bucket) {
      bucket = [];
      byJob.set(jobName, bucket);
    }
    bucket.push(content);
  }
  if (byJob.size === 0) return { failedJobs: [] };

  const allJobNames = [...new Set([...byJob.keys(), ...(failedChecks ?? [])])];
  const failedJobs: CiFailureJobDigest[] = [];
  for (const [jobName, lines] of byJob) {
    const entry = summarizeJobFailure(jobName, lines, allJobNames);
    if (entry) failedJobs.push(entry);
  }
  return { failedJobs };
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
  const failureDigest = extractCiFailureDigest(text, jobs);
  return {
    path,
    jobs,
    unavailableJobs,
    ...(failureDigest.failedJobs.length > 0 ? { failureDigest } : {}),
  };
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
