/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';

import {
  fingerprint,
  GhClient,
  isRateLimitError,
  resetSuccessfulFailures,
  scanTargets,
  selectCandidateTargets,
  skillLog,
} from '../../.github/scripts/ci-flaky-rerun.mjs';

const NOW = new Date('2026-07-12T08:00:00.000Z');

function run(overrides = {}) {
  return {
    databaseId: 11,
    name: 'E2E Tests',
    workflowName: 'Qwen Code CI',
    status: 'COMPLETED',
    conclusion: 'FAILURE',
    startedAt: '2026-07-12T07:10:00.000Z',
    completedAt: '2026-07-12T07:20:00.000Z',
    detailsUrl: 'https://github.com/QwenLM/qwen-code/actions/runs/123/job/1',
    ...overrides,
  };
}

function pr(overrides = {}) {
  return {
    number: 42,
    isDraft: false,
    baseRefName: 'main',
    headRefOid: 'abc123',
    statusCheckRollup: [run()],
    ...overrides,
  };
}

function target(overrides = {}) {
  return {
    ...selectCandidateTargets([pr()], { now: NOW })[0],
    runAttempt: 2,
    failureKey: 'check-0123456789abcdef',
    actionCount: 0,
    ...overrides,
  };
}

function markerComment(overrides = {}) {
  return {
    body: '<!-- qwen-ci-flaky-rerun v=5 pr=42 head=abc123 run=123 attempt=2 workflow=Qwen%20Code%20CI check=E2E%20Tests action=rerun key=check-0123456789abcdef count=2 -->',
    createdAt: '2026-07-12T07:25:00.000Z',
    author: { login: 'patrol-bot' },
    ...overrides,
  };
}

function client(overrides = {}) {
  const calls = [];
  return {
    calls,
    trustedMarkerLogin: 'patrol-bot',
    async currentPr() {
      return { ...pr(), state: 'OPEN', files: [] };
    },
    async comments() {
      return [];
    },
    async run() {
      return {
        status: 'completed',
        conclusion: 'failure',
        head_sha: 'abc123',
        run_attempt: 2,
      };
    },
    async job(jobId) {
      return {
        id: jobId,
        run_id: 123,
        run_attempt: 2,
        head_sha: 'abc123',
        name: 'Lint',
        status: 'completed',
        conclusion: 'failure',
        completed_at: '2026-07-12T07:20:00.000Z',
      };
    },
    async jobLog() {
      return '##[error]transient timeout\n';
    },
    async comment(...args) {
      calls.push(['comment', ...args]);
    },
    ...overrides,
  };
}

describe('ci flaky rerun patrol — rate-limit resilience and scan caching', () => {
  it('recognizes installation, GraphQL, and secondary rate-limit errors without matching plain 403s', () => {
    expect(
      isRateLimitError(
        Object.assign(new Error('Command failed'), {
          stderr: 'gh: API rate limit exceeded for installation. (HTTP 403)',
        }),
      ),
    ).toBe(true);
    expect(
      isRateLimitError(
        Object.assign(new Error('Command failed'), {
          stderr:
            'GraphQL: API rate limit already exceeded for user ID 1166785',
        }),
      ),
    ).toBe(true);
    expect(
      isRateLimitError(new Error('GraphQL error: RATE_LIMITED on query')),
    ).toBe(true);
    expect(
      isRateLimitError(
        new Error('You have exceeded a secondary rate limit (HTTP 403)'),
      ),
    ).toBe(true);
    expect(isRateLimitError('API rate limit exceeded')).toBe(true);
    expect(
      isRateLimitError(
        Object.assign(new Error('stdout maxBuffer length exceeded'), {
          stdout: 'API rate limit exceeded',
        }),
      ),
    ).toBe(false);
    expect(
      isRateLimitError(
        Object.assign(new Error('HTTP 403'), {
          stderr: 'Resource not accessible by integration',
        }),
      ),
    ).toBe(false);
    expect(isRateLimitError(new Error('HTTP 502 Bad Gateway'))).toBe(false);
  });

  it('stops other prList workers once a single worker hits a rate limit (even when sibling reads succeed)', async () => {
    const api = new GhClient('QwenLM/qwen-code');
    const viewed = [];
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      api.gh = async (args) => {
        if (args[1] === 'list') {
          return JSON.stringify(
            Array.from({ length: 12 }, (_, i) => ({ number: i + 1 })),
          );
        }
        const prNumber = Number(args[2]);
        viewed.push(prNumber);
        if (prNumber === 1) {
          throw Object.assign(new Error('Command failed'), {
            stderr: 'gh: API rate limit exceeded for installation. (HTTP 403)',
          });
        }
        // Yield so worker 1 flips rateLimited before workers 2..5 loop again.
        await new Promise((resolve) => setTimeout(resolve, 10));
        return JSON.stringify({ statusCheckRollup: [run()] });
      };
      const result = await api.prList('status:failure');
      // Only the 5 in-flight workers may run; PRs 6..12 must never be queried.
      expect(viewed.length).toBeLessThanOrEqual(5);
      // In-flight successful reads before the stop are still returned.
      expect(result.map((entry) => entry.number)).toEqual([2, 3, 4, 5]);
      const stopNotices = stderrSpy.mock.calls.filter(([msg]) =>
        String(msg).includes('prList: stopping early'),
      );
      expect(stopNotices).toHaveLength(1);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it('stops resetting further PRs after hitting a GitHub API rate limit', async () => {
    const commentReads = [];
    const c = client({
      async comments(prNumber) {
        commentReads.push(prNumber);
        throw Object.assign(new Error('Command failed'), {
          stderr: 'gh: API rate limit exceeded for installation. (HTTP 403)',
        });
      },
    });
    await resetSuccessfulFailures(c, [pr({ number: 42 }), pr({ number: 43 })]);
    expect(commentReads).toEqual([42]);
  });

  it('caches PR comments across multiple failed targets and skips currentPr/after when already handled', async () => {
    const log = '##[error]transient timeout\n';
    const t1 = target({
      prNumber: 42,
      runId: 123,
      jobId: 1,
      checkName: 'Lint',
    });
    const t2 = target({
      prNumber: 42,
      runId: 123,
      jobId: 2,
      checkName: 'Test',
    });
    const handledKey = fingerprint(t1, skillLog(log));
    const counts = { comments: 0, currentPr: 0, run: 0 };
    const c = client({
      async run() {
        counts.run += 1;
        return {
          status: 'completed',
          conclusion: 'failure',
          head_sha: 'abc123',
          run_attempt: 2,
        };
      },
      async job(jobId) {
        return {
          id: jobId,
          run_id: 123,
          run_attempt: 2,
          head_sha: 'abc123',
          name: jobId === 1 ? 'Lint' : 'Test',
          status: 'completed',
          conclusion: 'failure',
          completed_at: '2026-07-12T07:20:00.000Z',
        };
      },
      async jobLog() {
        return log;
      },
      async comments() {
        counts.comments += 1;
        return [
          markerComment({
            body: `<!-- qwen-ci-flaky-rerun v=5 pr=42 head=abc123 run=123 attempt=2 workflow=Qwen%20Code%20CI check=Lint action=rerun key=${handledKey} count=1 -->`,
          }),
        ];
      },
      async currentPr() {
        counts.currentPr += 1;
        return {
          ...pr({
            statusCheckRollup: [
              run({
                name: 'Test',
                detailsUrl:
                  'https://github.com/QwenLM/qwen-code/actions/runs/123/job/2',
              }),
            ],
          }),
          state: 'OPEN',
          files: [],
        };
      },
    });

    const candidates = await scanTargets(c, [t1, t2], {
      now: NOW,
      trustedLogin: 'patrol-bot',
    });
    expect(candidates).toHaveLength(1);
    expect(candidates[0].checkName).toBe('Test');
    expect(counts.comments).toBe(1);
    expect(counts.currentPr).toBe(1);
    // t1 only reads `before` (skips `after` on alreadyHandled); t2 reads `before` + `after`.
    expect(counts.run).toBe(3);
  });

  it.each([
    ['closed PR', { state: 'CLOSED' }],
    ['draft PR', { state: 'OPEN', isDraft: true }],
    ['non-main base PR', { state: 'OPEN', baseRefName: 'release/v1' }],
  ])(
    'skips sibling targets on a %s after the first currentPr rejection',
    async (_label, prOverrides) => {
      const t1 = target({
        prNumber: 42,
        runId: 123,
        jobId: 1,
        checkName: 'Lint',
      });
      const t2 = target({
        prNumber: 42,
        runId: 123,
        jobId: 2,
        checkName: 'Test',
      });
      const counts = { run: 0, job: 0, comments: 0, currentPr: 0 };
      const c = client({
        async run() {
          counts.run += 1;
          return {
            status: 'completed',
            conclusion: 'failure',
            head_sha: 'abc123',
            run_attempt: 2,
          };
        },
        async job(jobId) {
          counts.job += 1;
          return {
            id: jobId,
            run_id: 123,
            run_attempt: 2,
            head_sha: 'abc123',
            name: jobId === 1 ? 'Lint' : 'Test',
            status: 'completed',
            conclusion: 'failure',
            completed_at: '2026-07-12T07:20:00.000Z',
          };
        },
        async comments() {
          counts.comments += 1;
          return [];
        },
        async currentPr() {
          counts.currentPr += 1;
          return { ...pr(), state: 'OPEN', files: [], ...prOverrides };
        },
      });

      const candidates = await scanTargets(c, [t1, t2], {
        now: NOW,
        trustedLogin: 'patrol-bot',
      });
      expect(candidates).toEqual([]);
      expect(counts).toEqual({ run: 1, job: 1, comments: 1, currentPr: 1 });
    },
  );

  it('skips sibling targets on a PR head once currentPr shows the head moved', async () => {
    const t1 = target({
      prNumber: 42,
      runId: 123,
      jobId: 1,
      checkName: 'Lint',
    });
    const t2 = target({
      prNumber: 42,
      runId: 123,
      jobId: 2,
      checkName: 'Test',
    });
    const seenJobs = [];
    const c = client({
      async job(jobId) {
        seenJobs.push(jobId);
        return {
          id: jobId,
          run_id: 123,
          run_attempt: 2,
          head_sha: 'abc123',
          name: jobId === 1 ? 'Lint' : 'Test',
          status: 'completed',
          conclusion: 'failure',
          completed_at: '2026-07-12T07:20:00.000Z',
        };
      },
      async currentPr() {
        return {
          ...pr({ headRefOid: 'moved-head' }),
          state: 'OPEN',
          files: [],
        };
      },
    });

    const candidates = await scanTargets(c, [t1, t2], {
      now: NOW,
      trustedLogin: 'patrol-bot',
    });
    expect(candidates).toEqual([]);
    expect(seenJobs).toEqual([1]);
  });

  it('skips remaining targets for a PR once action cap is reached on that head', async () => {
    const t1 = target({
      prNumber: 42,
      runId: 123,
      jobId: 1,
      checkName: 'Lint',
    });
    const t2 = target({
      prNumber: 42,
      runId: 123,
      jobId: 2,
      checkName: 'Test',
    });
    const seenJobs = [];
    const c = client({
      async job(jobId) {
        seenJobs.push(jobId);
        return {
          id: jobId,
          run_id: 123,
          run_attempt: 2,
          head_sha: 'abc123',
          name: jobId === 1 ? 'Lint' : 'Test',
          status: 'completed',
          conclusion: 'failure',
          completed_at: '2026-07-12T07:20:00.000Z',
        };
      },
      async jobLog() {
        return '##[error]boom\n';
      },
      async comments() {
        return [
          markerComment({
            body: '<!-- qwen-ci-flaky-rerun v=5 pr=42 head=abc123 run=122 attempt=1 workflow=Qwen%20Code%20CI check=Other action=rerun key=check-aaaaaaaaaaaaaaaa count=3 -->',
          }),
        ];
      },
      async currentPr() {
        return {
          ...pr({
            statusCheckRollup: [
              run({
                name: 'Lint',
                detailsUrl:
                  'https://github.com/QwenLM/qwen-code/actions/runs/123/job/1',
              }),
              run({
                name: 'Test',
                detailsUrl:
                  'https://github.com/QwenLM/qwen-code/actions/runs/123/job/2',
              }),
            ],
          }),
          state: 'OPEN',
          files: [],
        };
      },
    });

    const candidates = await scanTargets(c, [t1, t2], {
      now: NOW,
      trustedLogin: 'patrol-bot',
    });
    expect(candidates).toEqual([]);
    expect(seenJobs).toEqual([1]);
  });

  it('skips remaining sibling shards once a run is confirmed stale on before or after', async () => {
    const tBefore1 = target({
      prNumber: 42,
      runId: 555,
      jobId: 1,
      checkName: 'Shard 1',
    });
    const tBefore2 = target({
      prNumber: 42,
      runId: 555,
      jobId: 2,
      checkName: 'Shard 2',
    });
    const beforeReads = [];
    const cBefore = client({
      async run(runId) {
        beforeReads.push(runId);
        return {
          status: 'in_progress',
          conclusion: null,
          head_sha: 'abc123',
          run_attempt: 3,
        };
      },
    });
    expect(
      await scanTargets(cBefore, [tBefore1, tBefore2], {
        now: NOW,
        trustedLogin: 'patrol-bot',
      }),
    ).toEqual([]);
    expect(beforeReads).toEqual([555]);

    const tAfter1 = target({
      prNumber: 42,
      runId: 556,
      jobId: 1,
      checkName: 'Shard 1',
    });
    const tAfter2 = target({
      prNumber: 42,
      runId: 556,
      jobId: 2,
      checkName: 'Shard 2',
    });
    const afterReads = [];
    const cAfter = client({
      async run(runId) {
        afterReads.push(runId);
        if (afterReads.length === 1) {
          return {
            status: 'completed',
            conclusion: 'failure',
            head_sha: 'abc123',
            run_attempt: 2,
          };
        }
        return {
          status: 'in_progress',
          conclusion: null,
          head_sha: 'abc123',
          run_attempt: 3,
        };
      },
      async job(jobId) {
        return {
          id: jobId,
          run_id: 556,
          run_attempt: 2,
          head_sha: 'abc123',
          name: `Shard ${jobId}`,
          status: 'completed',
          conclusion: 'failure',
          completed_at: '2026-07-12T07:20:00.000Z',
        };
      },
      async currentPr() {
        return {
          ...pr({
            statusCheckRollup: [
              run({
                name: 'Shard 1',
                detailsUrl:
                  'https://github.com/QwenLM/qwen-code/actions/runs/556/job/1',
              }),
              run({
                name: 'Shard 2',
                detailsUrl:
                  'https://github.com/QwenLM/qwen-code/actions/runs/556/job/2',
              }),
            ],
          }),
          state: 'OPEN',
          files: [],
        };
      },
    });
    expect(
      await scanTargets(cAfter, [tAfter1, tAfter2], {
        now: NOW,
        trustedLogin: 'patrol-bot',
      }),
    ).toEqual([]);
    // Shard 1 reads before + after (detecting rerun); shard 2 never queries run 556.
    expect(afterReads).toEqual([556, 556]);
  });

  it('stops scanTargets immediately on rate-limit errors while keeping earlier candidates and skipping ordinary errors', async () => {
    const tOk = target({
      prNumber: 41,
      runId: 121,
      jobId: 1,
      checkName: 'Lint',
    });
    const t404 = target({
      prNumber: 42,
      runId: 122,
      jobId: 2,
      checkName: 'Lint',
    });
    const tRateLimit = target({
      prNumber: 43,
      runId: 123,
      jobId: 3,
      checkName: 'Lint',
    });
    const tAfter = target({
      prNumber: 44,
      runId: 124,
      jobId: 4,
      checkName: 'Lint',
    });
    const visitedRuns = [];
    const c = client({
      async run(runId) {
        visitedRuns.push(runId);
        if (runId === 122) {
          throw Object.assign(new Error('HTTP 404'), { stderr: 'Not Found' });
        }
        if (runId === 123) {
          throw Object.assign(new Error('Command failed'), {
            stderr: 'gh: API rate limit exceeded for installation. (HTTP 403)',
          });
        }
        return {
          status: 'completed',
          conclusion: 'failure',
          head_sha: 'abc123',
          run_attempt: 2,
        };
      },
      async job(jobId) {
        return {
          id: jobId,
          run_id: 121,
          run_attempt: 2,
          head_sha: 'abc123',
          name: 'Lint',
          status: 'completed',
          conclusion: 'failure',
          completed_at: '2026-07-12T07:20:00.000Z',
        };
      },
      async jobLog() {
        return '##[error]runner disconnect\n';
      },
      async currentPr(prNumber) {
        return {
          ...pr({
            number: prNumber,
            statusCheckRollup: [
              run({
                name: 'Lint',
                detailsUrl:
                  'https://github.com/QwenLM/qwen-code/actions/runs/121/job/1',
              }),
            ],
          }),
          state: 'OPEN',
          files: [],
        };
      },
    });

    const candidates = await scanTargets(c, [tOk, t404, tRateLimit, tAfter], {
      now: NOW,
      trustedLogin: 'patrol-bot',
    });
    expect(candidates.map((item) => item.prNumber)).toEqual([41]);
    // 121 (before+after), 122 (404 skipped), 123 (rate limit -> stop); 124 never touched.
    expect(visitedRuns).toEqual([121, 121, 122, 123]);
  });
});
