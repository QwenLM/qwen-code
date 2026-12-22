/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  writeFileSync,
  chmodSync,
  symlinkSync,
  lstatSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => {
  const gh = vi.fn((..._args: string[]): string => '');
  // The run listing is bounded by the fetch budget too, so it goes through
  // the async seam; each test still serves the listing through `gh` and the
  // per-job logs through `log`.
  const log = vi.fn(
    async (
      _args: string[],
      _options?: { timeoutMs?: number },
    ): Promise<string> => '',
  );
  // The listing keeps the bound it was called with: `gh` alone would drop
  // the options, and the listing's bound is the one a composite inherits.
  const listing = vi.fn(
    (args: string[], _options?: { timeoutMs?: number }): string => gh(...args),
  );
  const ghAsync = vi.fn(
    (args: string[], options?: { timeoutMs?: number }): Promise<string> =>
      args.some((a) => a.includes('/jobs?per_page'))
        ? Promise.resolve(listing(args, options))
        : log(args, options),
  );
  return {
    gh,
    listing,
    log,
    ghAsync,
    root: '',
    stdout: vi.fn((_line: string) => {}),
  };
});

vi.mock('../review/lib/gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../review/lib/gh.js')>()),
  gh: mocks.gh,
  ghAsync: mocks.ghAsync,
  ensureLocalAuth: () => {},
}));

vi.mock(
  '@qwen-code/serve/support/commands/autofix-pr/state.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/serve/support/commands/autofix-pr/state.js')
    >()),
    watchRoot: () => mocks.root,
    resolveWatchRoot: () => mocks.root,
    requireState: () => ({
      host: 'github.com',
      owner: 'o',
      repo: 'r',
      lastKnownHeadSha: 'a'.repeat(40),
    }),
    assertOwnedBySession: () => {},
    assertWatching: () => {},
  }),
);

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.stdout,
  writeStderrLineSafe: () => {},
}));

import {
  CI_FAILURE_DIGEST_MAX_CHARS,
  CI_LOG_CONCURRENCY,
  MAX_DIRECT_JOB_IDS,
  extractCiFailureDigest,
  fetchCiLog,
  parseJobIdsOption,
  runCiLog,
  tailJob,
} from './ci-log.js';
import type { RefusalCode } from './refusal.js';

/** A refusal with its code: what the skill acts on. */
const refused = (code: RefusalCode, message: RegExp) =>
  expect.objectContaining({ code, message: expect.stringMatching(message) });

describe('tailJob', () => {
  const file = (lines: string[]) => `${lines.join('\n')}\n`;

  it('keeps the last lines of a job and says how many were dropped', () => {
    expect(file(tailJob('build', 'one\ntwo\nthree\n', 2))).toBe(
      [
        'build\t… 1 earlier lines omitted',
        'build\ttwo',
        'build\tthree',
        '',
      ].join('\n'),
    );
    expect(file(tailJob('test', 'alpha', 2))).toBe('test\talpha\n');
  });

  it('ends a job at its last error, before the post-job steps', () => {
    const log = [
      'Run npm test',
      'FAIL a.test.ts',
      '##[error]Process completed with exit code 1.',
      'Post job cleanup.',
      'Cleaning up orphan processes',
    ].join('\n');
    expect(file(tailJob('test', log, 2))).toBe(
      [
        'test\t… 1 earlier lines omitted',
        'test\tFAIL a.test.ts',
        'test\t##[error]Process completed with exit code 1.',
        'test\t… 2 later lines omitted',
        '',
      ].join('\n'),
    );
  });

  it('keeps a short log whole', () => {
    expect(file(tailJob('test', 'ok', 200))).toBe('test\tok\n');
  });

  it('keeps a tail longer than the engine takes as arguments', () => {
    const log = Array.from({ length: 200_000 }, (_, i) => `line ${i}`).join(
      '\n',
    );
    const text = file(tailJob('test', log, 200_000));
    expect(text.endsWith('test\tline 199999\n')).toBe(true);
    expect(text.split('\n')).toHaveLength(200_001);
  });
});

describe('parseJobIdsOption', () => {
  it('parses comma-separated and repeated positive integers, deduping in order', () => {
    expect(parseJobIdsOption(undefined)).toBeUndefined();
    expect(parseJobIdsOption('101, 202,101,303')).toEqual([101, 202, 303]);
    expect(parseJobIdsOption(['10,20', 30, '20'])).toEqual([10, 20, 30]);
  });

  it('treats a blank --job-ids as absent, so the round falls back to the listing', () => {
    // `--job-ids=` is "no ids", not a crash-class refusal.
    expect(parseJobIdsOption('')).toBeUndefined();
    expect(parseJobIdsOption('   ')).toBeUndefined();
    expect(parseJobIdsOption(['', '  '])).toBeUndefined();
    expect(parseJobIdsOption(['', '7'])).toEqual([7]);
  });

  it('rejects ids beyond Number.MAX_SAFE_INTEGER, as the tool does', () => {
    // `Number.isInteger` alone accepts these and rounds them to another id.
    for (const bad of ['9007199254740993', '999999999999999999999']) {
      expect(() => parseJobIdsOption(bad)).toThrow(/positive integer/);
    }
    expect(() => parseJobIdsOption([Number.MAX_SAFE_INTEGER + 1])).toThrow(
      /positive integer/,
    );
  });

  it('keeps the CLI cap equal to the tool cap', async () => {
    const { MAX_JOB_IDS } = await import(
      '@qwen-code/qwen-code-core/tools/autofix-pr.js'
    );
    expect(MAX_DIRECT_JOB_IDS).toBe(MAX_JOB_IDS);
  });

  it('rejects malformed, zero, negative, or oversized job id lists', () => {
    for (const bad of ['0', '-5', '12abc', '10,,20', '1.5', '10/../20']) {
      expect(() => parseJobIdsOption(bad)).toThrow(/positive integer/);
    }
    const tooMany = Array.from(
      { length: MAX_DIRECT_JOB_IDS + 1 },
      (_, i) => i + 1,
    ).join(',');
    expect(() => parseJobIdsOption(tooMany)).toThrow(/at most/);
  });
});

describe('runCiLog', () => {
  beforeEach(() => {
    mocks.root = mkdtempSync(join(tmpdir(), 'autofix-ci-log-'));
    mkdirSync(join(mocks.root, '.qwen', 'tmp'), { recursive: true });
    mocks.gh.mockReset();
    mocks.log.mockReset();
    // The router keeps its implementation; only its calls are per-test.
    mocks.ghAsync.mockClear();
    mocks.listing.mockClear();
    mocks.stdout.mockReset();
  });

  afterEach(() => {
    rmSync(mocks.root, { recursive: true, force: true });
  });

  it('refuses a line count that would keep the whole log', async () => {
    for (const lines of [0, -5, Number.NaN, 1.5]) {
      await expect(runCiLog(7, 1, lines)).rejects.toThrow(/positive integer/);
    }
  });

  it('refuses a malformed PR number, run id, or direct job id', async () => {
    await expect(runCiLog(Number.NaN, 1, 200)).rejects.toThrow(/PR number/);
    await expect(runCiLog(7, 1.5, 200)).rejects.toThrow(/run id/);
    await expect(runCiLog(7, 1, 200, undefined, [0])).rejects.toThrow(/job id/);
    await expect(runCiLog(7, 1, 200, undefined, [-3])).rejects.toThrow(
      /job id/,
    );
  });

  // `gh run view --log-failed` refuses a run that is still in progress, which
  // is when snapshot first reports the failed job.
  it('reads finished failed jobs while the run is still going', async () => {
    mocks.gh.mockReturnValue(
      [
        '{"id":1,"name":"Lint","conclusion":"success"}',
        '{"id":2,"name":"Test","conclusion":"failure"}',
        '{"id":3,"name":"E2E","conclusion":"timed_out"}',
      ].join('\n'),
    );
    mocks.log.mockImplementation(async (args: string[]) => {
      const id = args.at(-1)!.match(/jobs\/(\d+)\/logs/)![1];
      return `\u001b[31merror in job ${id}\u001b[0m`;
    });
    await runCiLog(7, 456, 200);
    expect(mocks.gh.mock.calls[0]).toContain(
      'repos/o/r/actions/runs/456/jobs?per_page=30',
    );
    expect(mocks.log.mock.calls.map((call) => call[0].at(-1))).toEqual([
      'repos/o/r/actions/jobs/2/logs',
      'repos/o/r/actions/jobs/3/logs',
    ]);
    const { path, jobs } = JSON.parse(mocks.stdout.mock.calls[0][0]);
    expect(jobs).toEqual(['Test', 'E2E']);
    expect(readFileSync(path, 'utf8')).toBe(
      'Test\terror in job 2\nE2E\terror in job 3\n',
    );
  });

  it('fetches directly by jobIds without paginating run jobs and resolves names from the snapshot', async () => {
    writeFileSync(
      join(mocks.root, '.qwen', 'tmp', 'autofix-pr-7-snapshot.json'),
      JSON.stringify({
        headSha: 'a'.repeat(40),
        events: [
          { type: 'ci_failed', check: 'Unit', runId: 456, jobId: 201 },
          { type: 'ci_failed', check: 'OtherRun', runId: 999, jobId: 202 },
        ],
      }),
    );
    mocks.log.mockImplementation(async (args: string[]) => {
      const id = args.at(-1)!.match(/jobs\/(\d+)\/logs/)![1];
      return `failed in ${id}`;
    });
    await runCiLog(7, 456, 200, undefined, [201, 202, 201]);
    // Skipped the full paginated run-jobs listing.
    expect(mocks.gh).not.toHaveBeenCalled();
    expect(mocks.log.mock.calls.map((call) => call[0].at(-1))).toEqual([
      'repos/o/r/actions/jobs/201/logs',
      'repos/o/r/actions/jobs/202/logs',
    ]);
    const { path, jobs } = JSON.parse(mocks.stdout.mock.calls[0][0]);
    expect(jobs).toEqual(['Unit', 'job-202']);
    expect(readFileSync(path, 'utf8')).toBe(
      'Unit\tfailed in 201\njob-202\tfailed in 202\n',
    );
  });

  it('handles 404 and empty logs gracefully in direct jobIds mode', async () => {
    mocks.log.mockImplementation(async (args: string[]) => {
      const target = args.at(-1)!;
      if (target.includes('jobs/301/')) {
        throw Object.assign(new Error('gh failed'), {
          stderr: 'gh: Not Found (HTTP 404)\n',
        });
      }
      if (target.includes('jobs/302/')) {
        return '   \n\t  ';
      }
      return 'real error line';
    });
    // `fetchCiLog` is the producer `round-begin` reads: `runCiLog` drops
    // `unavailableJobs`, so the field is asserted here, at its source.
    const outcome = await fetchCiLog(7, 456, 200, undefined, [301, 302, 303]);
    expect(outcome.unavailableJobs).toEqual(['job-301', 'job-302']);
    await runCiLog(7, 456, 200, undefined, [301, 302, 303]);
    expect(mocks.gh).not.toHaveBeenCalled();
    const { path, jobs } = JSON.parse(mocks.stdout.mock.calls[0][0]);
    expect(jobs).toEqual(['job-301', 'job-302', 'job-303']);
    expect(readFileSync(path, 'utf8')).toBe(
      [
        'job-301\tlog unavailable: gh: Not Found (HTTP 404)',
        'job-302\tlog unavailable: empty log (job may still be running or produced no output)',
        'job-303\treal error line',
        '',
      ].join('\n'),
    );
  });

  it('bounds every in-flight fetch by the remaining budget, not just the gaps between fetches', async () => {
    // The clock advances inside the first wave, so a later wave's bound must
    // be strictly smaller than the whole budget. Pinning the ceiling at the
    // full budget would pass for a constant too.
    const now = vi.spyOn(Date, 'now');
    let clock = 1_000_000;
    const start = clock;
    const advanced = 5 * 60_000;
    now.mockImplementation(() => clock);
    const ids = [401, 402, 403, 404, 405];
    mocks.log.mockImplementation(async (args: string[]) => {
      const id = Number(args.at(-1)!.match(/jobs\/(\d+)\/logs/)![1]);
      if (id === 401) clock = start + advanced;
      return 'boom';
    });
    try {
      await runCiLog(7, 456, 200, undefined, ids);
    } finally {
      now.mockRestore();
    }
    expect(mocks.log.mock.calls.length).toBe(ids.length);
    const bounds = mocks.log.mock.calls.map(
      (call) => (call[1] as { timeoutMs?: number } | undefined)?.timeoutMs,
    );
    for (const bound of bounds) {
      expect(typeof bound).toBe('number');
      expect(bound!).toBeGreaterThan(0);
      expect(bound!).toBeLessThanOrEqual(8 * 60_000);
    }
    // The second wave (id 405) starts after the clock moved.
    expect(bounds.at(-1)!).toBeLessThanOrEqual(8 * 60_000 - advanced);
  });

  it('bounds the run listing by the deadline a composite hands it, not by its own budget', async () => {
    const now = vi.spyOn(Date, 'now');
    const clock = 1_000_000;
    now.mockImplementation(() => clock);
    mocks.gh.mockReturnValue(
      JSON.stringify({ id: 9, name: 'Job-9', conclusion: 'failure' }),
    );
    mocks.log.mockResolvedValue('boom');
    const listingBound = () =>
      (mocks.listing.mock.calls.at(-1)![1] as { timeoutMs: number }).timeoutMs;
    try {
      // A composite that spent all but twenty seconds of its call: listing
      // the jobs of a large run must not take a fresh eight minutes here.
      await fetchCiLog(7, 456, 200, undefined, undefined, clock + 20_000);
      expect(listingBound()).toBe(20_000);

      // Control: called on its own it keeps its own budget, so the bound
      // above is the inherited deadline's doing and not a constant.
      await fetchCiLog(7, 456, 200);
      expect(listingBound()).toBe(8 * 60_000);
    } finally {
      now.mockRestore();
    }
  });

  it('still writes the log with job-<id> names when the snapshot cannot be read', async () => {
    if (process.platform === 'win32') return;
    const snapshot = join(
      mocks.root,
      '.qwen',
      'tmp',
      'autofix-pr-7-snapshot.json',
    );
    writeFileSync(
      snapshot,
      JSON.stringify({
        headSha: 'a'.repeat(40),
        events: [{ type: 'ci_failed', check: 'Unit', runId: 456, jobId: 501 }],
      }),
    );
    // A regular file the open still fails on: `isRegularFile` passes and
    // `readRegularFile` throws, which must not cost the round its log.
    chmodSync(snapshot, 0o000);
    mocks.log.mockResolvedValue('failed here');
    try {
      await runCiLog(7, 456, 200, undefined, [501]);
    } finally {
      chmodSync(snapshot, 0o600);
    }
    const { path, jobs } = JSON.parse(mocks.stdout.mock.calls[0][0]);
    expect(jobs).toEqual(['job-501']);
    expect(readFileSync(path, 'utf8')).toBe('job-501\tfailed here\n');
  });

  it('downloads failed job logs with bounded concurrency and preserves original job order', async () => {
    const jobIds = [10, 11, 12, 13, 14, 15];
    mocks.gh.mockReturnValue(
      jobIds
        .map((id) =>
          JSON.stringify({ id, name: `Job-${id}`, conclusion: 'failure' }),
        )
        .join('\n'),
    );
    let inFlight = 0;
    let peakInFlight = 0;
    const resolvers = new Map<number, (val: string) => void>();
    mocks.log.mockImplementation(
      (args: string[]) =>
        new Promise<string>((resolve) => {
          const id = Number(args.at(-1)!.match(/jobs\/(\d+)\/logs/)![1]);
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          resolvers.set(id, (val) => {
            inFlight -= 1;
            resolve(val);
          });
        }),
    );

    const pending = runCiLog(7, 456, 200);
    // Allow initial worker batch to launch.
    await Promise.resolve();
    expect(peakInFlight).toBe(CI_LOG_CONCURRENCY);
    expect(inFlight).toBe(CI_LOG_CONCURRENCY);
    // Resolve in reverse order to prove output order stays stable.
    resolvers.get(13)!('log 13');
    resolvers.get(12)!('log 12');
    await Promise.resolve();
    await Promise.resolve();
    expect(peakInFlight).toBe(CI_LOG_CONCURRENCY);
    resolvers.get(15)!('log 15');
    resolvers.get(14)!('log 14');
    resolvers.get(11)!('log 11');
    resolvers.get(10)!('log 10');
    await pending;

    expect(peakInFlight).toBe(CI_LOG_CONCURRENCY);
    const { path, jobs } = JSON.parse(mocks.stdout.mock.calls[0][0]);
    expect(jobs).toEqual(jobIds.map((id) => `Job-${id}`));
    expect(readFileSync(path, 'utf8')).toBe(
      `${jobIds.map((id) => `Job-${id}\tlog ${id}`).join('\n')}\n`,
    );
  });

  it('replaces a link planted at its log path instead of writing through it', async () => {
    mocks.gh.mockReturnValue('{"id":2,"name":"Test","conclusion":"failure"}');
    mocks.log.mockResolvedValue('boom');
    const outside = join(mocks.root, 'outside.txt');
    writeFileSync(outside, 'keep me');
    const log = join(mocks.root, '.qwen', 'tmp', 'autofix-pr-7-ci-456.log');
    symlinkSync(outside, log);
    await runCiLog(7, 456, 200);
    expect(readFileSync(outside, 'utf8')).toBe('keep me');
    expect(lstatSync(log).isFile()).toBe(true);
    expect(readFileSync(log, 'utf8')).toBe('Test\tboom\n');
  });

  it('falls back for a gh without --allow-escape-sequences', async () => {
    mocks.gh.mockReturnValue('{"id":2,"name":"Test","conclusion":"failure"}');
    // The first attempt burns part of the budget, so the retry's bound must
    // be strictly smaller than the whole budget — a constant would pass a
    // ceiling pinned at the full budget.
    const now = vi.spyOn(Date, 'now');
    let clock = 1_000_000;
    const start = clock;
    const burned = 3 * 60_000;
    now.mockImplementation(() => clock);
    mocks.log.mockImplementation(async (args: string[]) => {
      if (args.includes('--allow-escape-sequences')) {
        clock = start + burned;
        throw Object.assign(new Error('gh failed'), {
          stderr: 'unknown flag: --allow-escape-sequences',
        });
      }
      return 'boom';
    });
    try {
      await runCiLog(7, 456, 200);
    } finally {
      now.mockRestore();
    }
    expect(mocks.log.mock.calls.at(-1)?.[0]).toEqual([
      'api',
      'repos/o/r/actions/jobs/2/logs',
    ]);
    // The retry is a second in-flight fetch: it needs the remaining budget
    // too, or an old gh turns the bounded download back into an unbounded one.
    expect(mocks.log.mock.calls).toHaveLength(2);
    for (const call of mocks.log.mock.calls) {
      const options = call[1] as { timeoutMs?: number } | undefined;
      expect(typeof options?.timeoutMs).toBe('number');
      expect(options!.timeoutMs!).toBeGreaterThan(0);
      expect(options!.timeoutMs!).toBeLessThanOrEqual(8 * 60_000);
    }
    const retryBound = (
      mocks.log.mock.calls.at(-1)![1] as { timeoutMs: number }
    ).timeoutMs;
    expect(retryBound).toBeLessThanOrEqual(8 * 60_000 - burned);
    const { path } = JSON.parse(mocks.stdout.mock.calls[0][0]);
    expect(readFileSync(path, 'utf8')).toBe('Test\tboom\n');
  });

  it('lists the jobs left once its time is spent, so the shell never kills it unwritten', async () => {
    const now = vi.spyOn(Date, 'now');
    let clock = 1_000_000;
    now.mockImplementation(() => clock);
    const ids = [2, 3, 4, 5, 6];
    mocks.gh.mockReturnValue(
      ids
        .map((id) =>
          JSON.stringify({ id, name: `Job-${id}`, conclusion: 'failure' }),
        )
        .join('\n'),
    );
    mocks.log.mockImplementation(async (args: string[]) => {
      const id = Number(args.at(-1)!.match(/jobs\/(\d+)\/logs/)![1]);
      if (id === 2) clock += 9 * 60_000;
      return `boom ${id}`;
    });
    let unavailable: string[];
    try {
      unavailable = (await fetchCiLog(7, 456, 200)).unavailableJobs;
      clock = 1_000_000;
      await runCiLog(7, 456, 200);
    } finally {
      now.mockRestore();
    }
    // Every job the budget cut off is named, in job order.
    expect(unavailable).toEqual(['Job-3', 'Job-4', 'Job-5', 'Job-6']);
    const { path, jobs } = JSON.parse(mocks.stdout.mock.calls[0][0]);
    expect(jobs).toEqual(ids.map((id) => `Job-${id}`));
    const content = readFileSync(path, 'utf8');
    expect(content).toContain('Job-2\tboom 2\n');
    expect(content).toContain(
      'Job-6\tlog unavailable: ci-log ran out of time; the jobs above were read\n',
    );
    // Job-6 was never fetched once the budget expired.
    expect(
      mocks.log.mock.calls.some((c) => c[0].at(-1)!.includes('jobs/6/')),
    ).toBe(false);
  });

  it('counts the listing of the jobs in its time', async () => {
    const now = vi.spyOn(Date, 'now');
    let clock = 1_000_000;
    now.mockImplementation(() => clock);
    mocks.gh.mockImplementation(() => {
      clock += 9 * 60_000;
      return '{"id":2,"name":"Test","conclusion":"failure"}';
    });
    mocks.log.mockResolvedValue('boom');
    let unavailable: string[];
    try {
      unavailable = (await fetchCiLog(7, 456, 200)).unavailableJobs;
      clock = 1_000_000;
      mocks.gh.mockClear();
      await runCiLog(7, 456, 200);
    } finally {
      now.mockRestore();
    }
    expect(unavailable).toEqual(['Test']);
    const { path } = JSON.parse(mocks.stdout.mock.calls[0][0]);
    expect(readFileSync(path, 'utf8')).toBe(
      'Test\tlog unavailable: ci-log ran out of time; the jobs above were read\n',
    );
    // The listing is all that was asked: it went through the bounded async
    // seam, and no job log was fetched after it spent the budget.
    expect(mocks.gh).toHaveBeenCalledTimes(1);
    expect(mocks.ghAsync).toHaveBeenCalledTimes(2);
    expect(mocks.log).not.toHaveBeenCalled();
  });

  it('keeps the other logs when one cannot be read', async () => {
    mocks.gh.mockReturnValue(
      [
        '{"id":2,"name":"Test","conclusion":"failure"}',
        '{"id":3,"name":"E2E","conclusion":"failure"}',
      ].join('\n'),
    );
    mocks.log.mockImplementation(async (args: string[]) => {
      if (args.at(-1)!.includes('jobs/3/')) {
        throw Object.assign(new Error('gh failed'), {
          stderr: 'HTTP 404: Not Found\n',
        });
      }
      return 'boom';
    });
    expect((await fetchCiLog(7, 456, 200)).unavailableJobs).toEqual(['E2E']);
    await runCiLog(7, 456, 200);
    const { path, jobs } = JSON.parse(mocks.stdout.mock.calls[0][0]);
    expect(jobs).toEqual(['Test', 'E2E']);
    expect(readFileSync(path, 'utf8')).toBe(
      'Test\tboom\nE2E\tlog unavailable: HTTP 404: Not Found\n',
    );
  });

  it('names no unavailable job when every log was read', async () => {
    mocks.gh.mockReturnValue('{"id":2,"name":"Test","conclusion":"failure"}');
    mocks.log.mockResolvedValue('boom');
    expect((await fetchCiLog(7, 456, 200)).unavailableJobs).toEqual([]);
  });

  it('refuses a run with no finished failed job instead of writing an empty log', async () => {
    mocks.gh.mockReturnValue('{"id":1,"name":"Lint","conclusion":"success"}');
    await expect(runCiLog(7, 456, 200)).rejects.toThrow(
      refused(
        'no_failed_job',
        /run 456 has no finished job that failed or timed out/,
      ),
    );
    expect(mocks.stdout).not.toHaveBeenCalled();
    expect(
      existsSync(join(mocks.root, '.qwen', 'tmp', 'autofix-pr-7-ci-456.log')),
    ).toBe(false);
  });

  it('attaches structured failureDigest on fetchCiLog outcome', async () => {
    mocks.gh.mockReturnValue(
      [
        '{"id":2,"name":"Test (ubuntu-latest, 22, shard 1/2)","conclusion":"failure"}',
        '{"id":3,"name":"Test (ubuntu-latest, 22)","conclusion":"failure"}',
      ].join('\n'),
    );
    mocks.log.mockImplementation(async (args: string[]) => {
      if (args.at(-1)!.includes('jobs/2/')) {
        return [
          '2026-12-18T10:00:01.123Z FAIL  packages/cli/src/foo.test.ts > suite > breaks',
          '2026-12-18T10:00:01.124Z AssertionError: expected 1 to be 2',
          '2026-12-18T10:00:01.125Z ##[error]Process completed with exit code 1.',
        ].join('\n');
      }
      return '2026-12-18T10:00:02.000Z ##[error]Process completed with exit code 1.\n';
    });
    const outcome = await fetchCiLog(7, 456, 200);
    expect(outcome.failureDigest).toEqual({
      failedJobs: [
        {
          name: 'Test (ubuntu-latest, 22, shard 1/2)',
          summary:
            'FAIL packages/cli/src/foo.test.ts > suite > breaks | AssertionError: expected 1 to be 2',
        },
        {
          name: 'Test (ubuntu-latest, 22)',
          summary: 'Process completed with exit code 1.',
          isAggregate: true,
        },
      ],
    });
  });
});

describe('extractCiFailureDigest', () => {
  it('returns empty failedJobs for empty or non-tabbed input', () => {
    expect(extractCiFailureDigest('')).toEqual({ failedJobs: [] });
    expect(extractCiFailureDigest('no tab here\n')).toEqual({ failedJobs: [] });
  });

  it('extracts concrete failures for TypeScript, Playwright, Maven, and timeouts', () => {
    const logText = [
      'Typecheck\t… 40 earlier lines omitted',
      'Typecheck\t2026-12-18T10:01:00Z packages/core/src/a.ts(42,7): error TS2322: Type string is not assignable to number.',
      'Typecheck\t##[error]Process completed with exit code 2.',
      'E2E\t1) [chromium] › e2e/login.spec.ts:15:3 › signs in',
      'E2E\tTimeoutError: locator.click: Timeout 30000ms exceeded.',
      'Java Unit\t[ERROR] Tests run: 5, Failures: 1, Errors: 0, Skipped: 0',
      'Java Unit\t[ERROR]   OrderServiceTest.rejectsEmpty:88 expected true',
      'Slow Job\t##[error]The job running on runner GitHub Actions 3 has exceeded the maximum execution time of 60 minutes.',
    ].join('\n');

    const digest = extractCiFailureDigest(logText);
    expect(digest.failedJobs).toHaveLength(4);
    expect(digest.failedJobs[0]).toEqual({
      name: 'Typecheck',
      summary:
        'packages/core/src/a.ts(42,7): error TS2322: Type string is not assignable to number.',
    });
    expect(digest.failedJobs[1]).toEqual({
      name: 'E2E',
      summary:
        '1) [chromium] › e2e/login.spec.ts:15:3 › signs in | TimeoutError: locator.click: Timeout 30000ms exceeded.',
    });
    expect(digest.failedJobs[2]!.isAggregate).toBeUndefined();
    expect(digest.failedJobs[2]!.summary).toContain(
      'Tests run: 5, Failures: 1',
    );
    expect(digest.failedJobs[3]).toEqual({
      name: 'Slow Job',
      summary:
        'The job running on runner GitHub Actions 3 has exceeded the maximum execution time of 60 minutes.',
    });
  });

  it('marks aggregate summary jobs as isAggregate without misclassifying concrete failures', () => {
    const logText = [
      'Test (ubuntu-latest, 22)\tChecking shard outputs...',
      'Test (ubuntu-latest, 22)\tSome shards failed',
      'Test (ubuntu-latest, 22)\t##[error]Process completed with exit code 1.',
      'CI Gate Summary\t##[error]Process completed with exit code 1.',
      'Test (ubuntu-latest, 22, shard 1/4)\tFAIL  src/x.test.ts > fails',
      'Test (ubuntu-latest, 22, shard 1/4)\t##[error]Process completed with exit code 1.',
    ].join('\n');

    const digest = extractCiFailureDigest(logText, [
      'Test (ubuntu-latest, 22)',
      'Test (ubuntu-latest, 22, shard 1/4)',
      'CI Gate Summary',
    ]);
    expect(digest.failedJobs).toEqual([
      {
        name: 'Test (ubuntu-latest, 22)',
        summary: 'Some shards failed',
        isAggregate: true,
      },
      {
        name: 'CI Gate Summary',
        summary: 'Process completed with exit code 1.',
        isAggregate: true,
      },
      {
        name: 'Test (ubuntu-latest, 22, shard 1/4)',
        summary: 'FAIL src/x.test.ts > fails',
      },
    ]);
  });

  it('truncates oversized summaries safely on Unicode code points to ~220 chars', () => {
    const longError = `AssertionError: ${'🔥'.repeat(250)}`;
    const digest = extractCiFailureDigest(`Unit\t${longError}\n`);
    expect(digest.failedJobs).toHaveLength(1);
    const summary = digest.failedJobs[0]!.summary;
    expect([...summary].length).toBeLessThanOrEqual(
      CI_FAILURE_DIGEST_MAX_CHARS,
    );
    expect(summary.endsWith('…')).toBe(true);
    expect(Buffer.from(summary, 'utf8').toString('utf8')).toBe(summary);
  });

  it('keeps unavailable log markers without marking them aggregate', () => {
    const digest = extractCiFailureDigest(
      'Lint\tlog unavailable: gh: Not Found (HTTP 404)\n',
    );
    expect(digest.failedJobs).toEqual([
      {
        name: 'Lint',
        summary: 'log unavailable: gh: Not Found (HTTP 404)',
      },
    ]);
  });

  it('prefers concrete Error lines over generic exit-code lines', () => {
    const digest = extractCiFailureDigest(
      [
        'Build\tError: Cannot find module "./missing.js"',
        'Build\t##[error]Process completed with exit code 1.',
      ].join('\n'),
    );
    expect(digest.failedJobs).toEqual([
      {
        name: 'Build',
        summary: 'Error: Cannot find module "./missing.js"',
      },
    ]);
  });
});
