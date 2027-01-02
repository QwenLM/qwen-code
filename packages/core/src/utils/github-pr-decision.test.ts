/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
}));
import { execFile } from 'node:child_process';
import {
  fetchGitHubPullRequestDecision,
  fetchWorkspaceGitHubPullRequestDecision,
  parseGitHubPullRequestDecisionGraphQl,
  type GitHubPullRequestDecision,
} from './github-pr-decision.js';
const PR_URL = 'https://github.com/QwenLM/qwen-code/pull/42';
const HEAD_SHA = 'a'.repeat(40);
type ExecCallback = (
  error: Error | null,
  stdout: string,
  stderr: string,
) => void;
function mockExecOnce(result: {
  error?: Error | null;
  stdout?: string;
  stderr?: string;
}) {
  vi.mocked(execFile).mockImplementationOnce(((
    _file: string,
    _args: readonly string[] | undefined,
    _options: Record<string, unknown> | undefined,
    cb?: ExecCallback,
  ) => {
    const callback =
      typeof _options === 'function' ? (_options as ExecCallback) : cb;
    callback?.(result.error ?? null, result.stdout ?? '', result.stderr ?? '');
    return {} as ReturnType<typeof execFile>;
  }) as unknown as typeof execFile);
}
function lastExecCall() {
  const calls = vi.mocked(execFile).mock.calls;
  const last = calls[calls.length - 1]!;
  return {
    binary: last[0] as string,
    args: last[1] as string[],
    options: last[2] as {
      cwd?: string;
      env?: Record<string, string | undefined>;
      timeout?: number;
    },
  };
}
function checkRun(overrides: Record<string, unknown> = {}) {
  return {
    __typename: 'CheckRun',
    name: 'test',
    status: 'COMPLETED',
    conclusion: 'SUCCESS',
    detailsUrl: 'https://github.com/QwenLM/qwen-code/actions/runs/123/job/456',
    checkSuite: { workflowRun: { workflow: { name: 'CI' } } },
    startedAt: '2026-12-17T08:00:00Z',
    completedAt: '2026-12-17T08:05:00Z',
    ...overrides,
  };
}
function statusContext(overrides: Record<string, unknown> = {}) {
  return {
    __typename: 'StatusContext',
    context: 'ci/legacy',
    state: 'SUCCESS',
    targetUrl: 'https://ci.example/builds/1',
    createdAt: '2026-12-17T08:00:00Z',
    ...overrides,
  };
}
function basePullRequest(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    number: 42,
    url: PR_URL,
    title: '  Add PR decision console  ',
    body: 'Implements the decision read model.',
    state: 'OPEN',
    isDraft: false,
    isCrossRepository: false,
    headRefOid: HEAD_SHA,
    headRefName: 'feat/pr-decision',
    baseRefName: 'main',
    createdAt: '2026-12-16T10:00:00Z',
    updatedAt: '2026-12-17T09:00:00Z',
    additions: 120,
    deletions: 8,
    changedFiles: 5,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: 'REVIEW_REQUIRED',
    viewerCanMergeAsAdmin: true,
    author: { login: 'octocat' },
    labels: { nodes: [{ name: 'enhancement', color: '0e8a16' }] },
    autoMergeRequest: null,
    commits: {
      nodes: [
        {
          commit: {
            oid: HEAD_SHA,
            statusCheckRollup: {
              contexts: {
                pageInfo: { hasNextPage: false },
                nodes: [checkRun()],
              },
            },
          },
        },
      ],
    },
    latestOpinionatedReviews: {
      pageInfo: { hasPreviousPage: false },
      nodes: [],
    },
    reviewThreads: { pageInfo: { hasPreviousPage: false }, nodes: [] },
    comments: { nodes: [] },
    reviews: { nodes: [] },
    ...overrides,
  };
}
function baseRepository(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    defaultBranchRef: { name: 'main' },
    viewerPermission: 'ADMIN',
    mergeCommitAllowed: true,
    squashMergeAllowed: true,
    rebaseMergeAllowed: false,
    autoMergeAllowed: true,
    pullRequest: basePullRequest(),
    ...overrides,
  };
}
function decisionPayload(
  options: {
    repository?: Record<string, unknown> | null;
    pullRequest?: Record<string, unknown>;
    repoOverrides?: Record<string, unknown>;
    viewer?: Record<string, unknown> | null;
    data?: Record<string, unknown> | null;
    errors?: unknown[];
  } = {},
): string {
  const repoOverrides = { ...(options.repoOverrides ?? {}) };
  if (options.pullRequest !== undefined) {
    repoOverrides['pullRequest'] = basePullRequest(options.pullRequest);
  }
  const repository =
    options.repository !== undefined
      ? options.repository
      : baseRepository(repoOverrides);
  const data =
    options.data !== undefined
      ? options.data
      : {
          viewer:
            options.viewer !== undefined
              ? options.viewer
              : { login: 'wenshao' },
          repository,
        };
  return JSON.stringify({
    ...(data !== null ? { data } : {}),
    ...(options.errors !== undefined ? { errors: options.errors } : {}),
  });
}
function parseDecision(
  payload: string,
  url = PR_URL,
): GitHubPullRequestDecision {
  const result = parseGitHubPullRequestDecisionGraphQl(payload, url);
  if (result.kind !== 'ok') {
    throw new Error(`expected ok, got ${result.reason}: ${result.message}`);
  }
  return result.decision;
}
describe('github-pr-decision', () => {
  let tmpDir: string;
  beforeEach(() => {
    vi.clearAllMocks();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-pr-decision-test-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  describe('parseGitHubPullRequestDecisionGraphQl', () => {
    it('parses the full decision read model and canonicalizes the URL', () => {
      const decision = parseDecision(
        decisionPayload(),
        `${PR_URL}/files?diff=split`,
      );
      expect(decision).toEqual({
        viewerPermission: 'admin',
        viewerLogin: 'wenshao',
        viewerCanMergeAsAdmin: true,
        number: 42,
        url: PR_URL,
        title: 'Add PR decision console',
        state: 'open',
        isDraft: false,
        author: 'octocat',
        headSha: HEAD_SHA,
        headRefName: 'feat/pr-decision',
        baseRefName: 'main',
        defaultBranch: 'main',
        isCrossRepository: false,
        additions: 120,
        deletions: 8,
        changedFiles: 5,
        createdAt: '2026-12-16T10:00:00Z',
        updatedAt: '2026-12-17T09:00:00Z',
        labels: [{ name: 'enhancement', color: '0e8a16' }],
        mergeable: 'mergeable',
        mergeStateStatus: 'clean',
        allowedMergeMethods: ['squash', 'merge'],
        autoMergeAllowed: true,
        autoMergeRequest: null,
        checks: {
          items: [
            {
              name: 'test',
              status: 'passing',
              conclusion: 'SUCCESS',
              workflowName: 'CI',
              detailsUrl:
                'https://github.com/QwenLM/qwen-code/actions/runs/123/job/456',
              runId: '123',
              jobId: '456',
              isRerunnableActionsRun: true,
            },
          ],
          overall: 'passing',
          passingCount: 1,
          failingCount: 0,
          pendingCount: 0,
          skippedCount: 0,
          totalCount: 1,
        },
        reviewDecision: 'review_required',
        approvedBy: [],
        approvedByTotal: 0,
        blockingReviews: [],
        unresolvedReviewThreads: 0,
        bodyExcerpt: 'Implements the decision read model.',
        recentComments: [],
      });
    });
    it('maps states, draft, and deleted authors', () => {
      expect(
        parseDecision(
          decisionPayload({ pullRequest: { state: 'OPEN', isDraft: true } }),
        ).state,
      ).toBe('draft');
      expect(
        parseDecision(
          decisionPayload({ pullRequest: { state: 'MERGED', isDraft: false } }),
        ).state,
      ).toBe('merged');
      expect(
        parseDecision(
          decisionPayload({ pullRequest: { state: 'CLOSED', isDraft: false } }),
        ).state,
      ).toBe('closed');
      const ghost = parseDecision(
        decisionPayload({ pullRequest: { author: null } }),
      );
      expect(ghost.author).toBe('ghost');
      expect(ghost.isDraft).toBe(false);
    });
    it('maps every viewer permission value and defaults unknown ones', () => {
      const cases: Array<[unknown, string]> = [
        ['ADMIN', 'admin'],
        ['MAINTAIN', 'maintain'],
        ['WRITE', 'write'],
        ['TRIAGE', 'triage'],
        ['READ', 'read'],
        ['read', 'read'],
        ['OWNER', 'unknown'],
        [null, 'unknown'],
        [undefined, 'unknown'],
        [7, 'unknown'],
      ];
      for (const [raw, expected] of cases) {
        const decision = parseDecision(
          decisionPayload({
            repoOverrides: { viewerPermission: raw },
            pullRequest: {},
          }),
        );
        expect(decision.viewerPermission).toBe(expected);
      }
    });
    it.each([
      '\ufeffmain',
      '\u00a0main',
      'main\u3000',
      'ma\u200ein',
      'main\u2028',
      'main\u3164',
      'main\ufe0f',
      'feat/a b',
      'feat/a~b',
      'feat/a..b',
      '\ud800main',
      'feat/a\u2028b',
      'feat/a\u2029b',
    ])('omits unsafe branch refs without trimming them to main: %j', (ref) => {
      const decision = parseDecision(
        decisionPayload({
          repoOverrides: { defaultBranchRef: { name: ref } },
          pullRequest: { headRefName: ref, baseRefName: ref },
        }),
      );
      expect(decision.headRefName).toBeUndefined();
      expect(decision.baseRefName).toBeUndefined();
      expect(decision.defaultBranch).toBeUndefined();
    });
    it('omits an unsafe head while preserving a safe base', () => {
      const decision = parseDecision(
        decisionPayload({
          pullRequest: {
            headRefName: '\ufefffeat/a',
            baseRefName: 'feat/upstream',
          },
        }),
      );
      expect(decision.headRefName).toBeUndefined();
      expect(decision.baseRefName).toBe('feat/upstream');
    });
    it('keeps a valid emoji variation-selector branch ref', () => {
      const decision = parseDecision(
        decisionPayload({
          pullRequest: {
            headRefName: 'fix/\u2764\ufe0f',
            baseRefName: 'main',
          },
        }),
      );
      expect(decision.headRefName).toBe('fix/\u2764\ufe0f');
      expect(decision.baseRefName).toBe('main');
    });
    it('omits invalid optional identity fields and bounds labels', () => {
      const labels = Array.from({ length: 60 }, (_, index) => ({
        name: `label-${index}${index === 0 ? '\u0000' : ''}`,
        color: index === 0 ? 'abc\u0007' : 'ff0000',
      }));
      labels.push({ name: '   ', color: 'ffffff' });
      const decision = parseDecision(
        decisionPayload({
          pullRequest: {
            headRefOid: 'not-a-sha',
            headRefName: 'bad\u0000ref',
            baseRefName: '',
            isCrossRepository: 'yes',
            additions: -1,
            deletions: 1.5,
            changedFiles: '5',
            createdAt: 'not-a-date',
            updatedAt: 'x'.repeat(70),
            labels: { nodes: labels },
            commits: { nodes: [] },
          },
        }),
      );
      expect(decision.headSha).toBeUndefined();
      expect(decision.headRefName).toBeUndefined();
      expect(decision.baseRefName).toBeUndefined();
      expect(decision.isCrossRepository).toBeUndefined();
      expect(decision.additions).toBeUndefined();
      expect(decision.deletions).toBeUndefined();
      expect(decision.changedFiles).toBeUndefined();
      expect(decision.createdAt).toBeUndefined();
      expect(decision.updatedAt).toBeUndefined();
      expect(decision.labels).toHaveLength(50);
      expect(decision.labels[0]).toEqual({ name: 'label-0' });
      expect(decision.labels[1]).toEqual({
        name: 'label-1',
        color: 'ff0000',
      });
      expect(decision.labels.some((label) => label.name === '')).toBe(false);
    });
    it('parses merge gate settings, auto-merge, and mergeable states', () => {
      const decision = parseDecision(
        decisionPayload({
          repoOverrides: {
            mergeCommitAllowed: false,
            squashMergeAllowed: true,
            rebaseMergeAllowed: true,
            autoMergeAllowed: false,
          },
          pullRequest: {
            mergeable: 'CONFLICTING',
            mergeStateStatus: 'HAS_HOOKS',
            autoMergeRequest: {
              enabledAt: '2026-12-17T01:02:03Z',
              mergeMethod: 'SQUASH',
              enabledBy: { login: 'maintainer' },
            },
          },
        }),
      );
      expect(decision.allowedMergeMethods).toEqual(['squash', 'rebase']);
      expect(decision.autoMergeAllowed).toBe(false);
      expect(decision.mergeable).toBe('conflicting');
      expect(decision.mergeStateStatus).toBe('has_hooks');
      expect(decision.autoMergeRequest).toEqual({
        enabledAt: '2026-12-17T01:02:03Z',
        mergeMethod: 'squash',
        enabledBy: 'maintainer',
      });
      const unknownMerge = parseDecision(
        decisionPayload({
          pullRequest: {
            mergeable: 'UNKNOWN',
            mergeStateStatus: 'BOGUS',
            autoMergeRequest: { enabledAt: 'bad', mergeMethod: 'X' },
            reviewDecision: null,
          },
        }),
      );
      expect(unknownMerge.mergeable).toBe('unknown');
      expect(unknownMerge.mergeStateStatus).toBeUndefined();
      expect(unknownMerge.autoMergeRequest).toEqual({});
      expect(unknownMerge.reviewDecision).toBeNull();
      const invalidMerge = parseDecision(
        decisionPayload({ pullRequest: { mergeable: 'WAT' } }),
      );
      expect(invalidMerge.mergeable).toBeUndefined();
    });
    it('deduplicates check runs with github-prs semantics', () => {
      const decision = parseDecision(
        decisionPayload({
          pullRequest: {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: HEAD_SHA,
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: false },
                        nodes: [
                          checkRun({
                            conclusion: 'FAILURE',
                            startedAt: '2026-12-17T08:00:00Z',
                            completedAt: '2026-12-17T08:01:00Z',
                          }),
                          checkRun({
                            conclusion: 'SKIPPED',
                            startedAt: '2026-12-17T09:00:00Z',
                            completedAt: '2026-12-17T09:01:00Z',
                          }),
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        }),
      );
      expect(decision.checks.overall).toBe('failing');
      expect(decision.checks.items).toHaveLength(1);
      expect(decision.checks.items[0]).toMatchObject({
        name: 'test',
        status: 'failing',
        conclusion: 'FAILURE',
      });
      expect(decision.checks.failingCount).toBe(1);
      expect(decision.checks.totalCount).toBe(1);
    });
    it('keeps the latest dated attempt for a rerun check', () => {
      const decision = parseDecision(
        decisionPayload({
          pullRequest: {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: HEAD_SHA,
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: false },
                        nodes: [
                          checkRun({
                            conclusion: 'FAILURE',
                            startedAt: '2026-12-17T08:00:00Z',
                            completedAt: '2026-12-17T08:01:00Z',
                          }),
                          checkRun({
                            conclusion: 'SUCCESS',
                            startedAt: '2026-12-17T09:00:00Z',
                            completedAt: '2026-12-17T09:01:00Z',
                          }),
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        }),
      );
      expect(decision.checks.overall).toBe('passing');
      expect(decision.checks.items[0]).toMatchObject({
        status: 'passing',
        conclusion: 'SUCCESS',
      });
    });
    it('treats approval-required check runs as pending instead of failing', () => {
      const decision = parseDecision(
        decisionPayload({
          pullRequest: {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: HEAD_SHA,
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: false },
                        nodes: [
                          checkRun({
                            name: 'Approval gate',
                            conclusion: 'ACTION_REQUIRED',
                          }),
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        }),
      );
      expect(decision.checks.overall).toBe('pending');
      expect(decision.checks.failingCount).toBe(0);
      expect(decision.checks.pendingCount).toBe(1);
      expect(decision.checks.items[0]).toMatchObject({
        status: 'pending',
        conclusion: 'ACTION_REQUIRED',
      });
    });
    it('lets an undated pending rerun with a newer Actions job id supersede a dated failure', () => {
      const decision = parseDecision(
        decisionPayload({
          pullRequest: {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: HEAD_SHA,
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: false },
                        nodes: [
                          checkRun({
                            conclusion: 'FAILURE',
                            startedAt: '2026-12-17T08:00:00Z',
                            completedAt: '2026-12-17T08:01:00Z',
                            detailsUrl:
                              'https://github.com/QwenLM/qwen-code/actions/runs/1/job/100',
                          }),
                          checkRun({
                            status: 'IN_PROGRESS',
                            conclusion: null,
                            startedAt: null,
                            completedAt: null,
                            detailsUrl:
                              'https://github.com/QwenLM/qwen-code/actions/runs/2/job/200',
                          }),
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        }),
      );
      expect(decision.checks.overall).toBe('pending');
      expect(decision.checks.items[0]).toMatchObject({
        status: 'pending',
        jobId: '200',
      });
    });
    it('ignores cancelled and stale checks while treating skipped-only as passing', () => {
      const cancelledOnly = parseDecision(
        decisionPayload({
          pullRequest: {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: HEAD_SHA,
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: false },
                        nodes: [
                          checkRun({ conclusion: 'CANCELLED' }),
                          checkRun({
                            name: 'stale-job',
                            conclusion: 'STALE',
                          }),
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        }),
      );
      expect(cancelledOnly.checks.overall).toBe('none');
      expect(cancelledOnly.checks.items.map((item) => item.status)).toEqual([
        'skipped',
        'skipped',
      ]);
      expect(cancelledOnly.checks.skippedCount).toBe(2);
      expect(cancelledOnly.checks.passingCount).toBe(0);
      const skippedOnly = parseDecision(
        decisionPayload({
          pullRequest: {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: HEAD_SHA,
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: false },
                        nodes: [checkRun({ conclusion: 'SKIPPED' })],
                      },
                    },
                  },
                },
              ],
            },
          },
        }),
      );
      expect(skippedOnly.checks.overall).toBe('passing');
      expect(skippedOnly.checks.items[0]).toMatchObject({
        status: 'skipped',
        conclusion: 'SKIPPED',
      });
      expect(skippedOnly.checks.skippedCount).toBe(1);
    });
    it('classifies status contexts and mixed failing-plus-pending rollups', () => {
      const decision = parseDecision(
        decisionPayload({
          pullRequest: {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: HEAD_SHA,
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: false },
                        nodes: [
                          checkRun({
                            name: 'unit',
                            conclusion: 'TIMED_OUT',
                            startedAt: '2026-12-17T08:00:00Z',
                            completedAt: '2026-12-17T08:01:00Z',
                          }),
                          checkRun({
                            name: 'lint',
                            conclusion: null,
                            status: 'IN_PROGRESS',
                            startedAt: '2026-12-17T08:00:00Z',
                            completedAt: null,
                          }),
                          statusContext({ context: 'legacy/ok' }),
                          statusContext({
                            context: 'legacy/fail',
                            state: 'ERROR',
                          }),
                          statusContext({
                            context: 'legacy/pending',
                            state: 'PENDING',
                          }),
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        }),
      );
      expect(decision.checks.overall).toBe('failing');
      expect(decision.checks.failingCount).toBe(2);
      expect(decision.checks.pendingCount).toBe(2);
      expect(decision.checks.passingCount).toBe(1);
      expect(
        decision.checks.items.map((item) => [item.name, item.status]),
      ).toEqual([
        ['unit', 'failing'],
        ['lint', 'pending'],
        ['legacy/ok', 'passing'],
        ['legacy/fail', 'failing'],
        ['legacy/pending', 'pending'],
      ]);
    });
    it('extracts same-repo Actions identity safely', () => {
      const decision = parseDecision(
        decisionPayload({
          pullRequest: {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: HEAD_SHA,
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: false },
                        nodes: [
                          checkRun({
                            name: 'same-repo',
                            detailsUrl:
                              'https://github.com/QwenLM/qwen-code/actions/runs/123/job/456',
                          }),
                          checkRun({
                            name: 'other-repo',
                            detailsUrl:
                              'https://github.com/other/repo/actions/runs/123/job/456',
                          }),
                          checkRun({
                            name: 'other-host',
                            detailsUrl:
                              'https://ghe.example/QwenLM/qwen-code/actions/runs/123/job/456',
                          }),
                          checkRun({
                            name: 'no-workflow',
                            checkSuite: null,
                            detailsUrl:
                              'https://github.com/QwenLM/qwen-code/actions/runs/123/job/456',
                          }),
                          checkRun({
                            name: 'hostile-url',
                            checkSuite: null,
                            detailsUrl: 'javascript:alert(1)',
                          }),
                          checkRun({
                            name: 'zero-job',
                            detailsUrl:
                              'https://github.com/QwenLM/qwen-code/actions/runs/123/job/0',
                          }),
                          checkRun({
                            name: 'max-job',
                            detailsUrl:
                              'https://github.com/QwenLM/qwen-code/actions/runs/123/job/9007199254740991',
                          }),
                          checkRun({
                            name: 'oversized-job',
                            detailsUrl: `https://github.com/QwenLM/qwen-code/actions/runs/123/job/${'9'.repeat(64)}`,
                          }),
                          statusContext({
                            context: 'status-job',
                            targetUrl:
                              'https://github.com/QwenLM/qwen-code/actions/runs/123/job/456',
                          }),
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        }),
      );
      const byName = new Map(
        decision.checks.items.map((item) => [item.name, item]),
      );
      expect(byName.get('same-repo')).toMatchObject({
        runId: '123',
        jobId: '456',
        isRerunnableActionsRun: true,
      });
      expect(byName.get('max-job')).toMatchObject({
        runId: '123',
        jobId: '9007199254740991',
        isRerunnableActionsRun: true,
      });
      for (const name of [
        'other-repo',
        'other-host',
        'no-workflow',
        'zero-job',
        'oversized-job',
        'status-job',
      ]) {
        expect(byName.get(name)).toMatchObject({
          isRerunnableActionsRun: false,
        });
        expect(byName.get(name)?.runId).toBeUndefined();
        expect(byName.get(name)?.jobId).toBeUndefined();
      }
      expect(byName.get('hostile-url')?.detailsUrl).toBeUndefined();
      expect(byName.get('status-job')?.detailsUrl).toBe(
        'https://github.com/QwenLM/qwen-code/actions/runs/123/job/456',
      );
    });
    it('does not collapse same-named non-Actions checks from different apps', () => {
      const decision = parseDecision(
        decisionPayload({
          pullRequest: {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: HEAD_SHA,
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: false },
                        nodes: [
                          checkRun({
                            name: 'lint',
                            checkSuite: null,
                            detailsUrl: 'https://app-a.example/check/1',
                          }),
                          checkRun({
                            name: 'lint',
                            checkSuite: null,
                            detailsUrl: 'https://app-b.example/check/2',
                          }),
                          checkRun({
                            name: 'lint',
                            checkSuite: null,
                            detailsUrl: 'https://app-a.example/check/3',
                          }),
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        }),
      );
      expect(decision.checks.items).toHaveLength(2);
      expect(decision.checks.totalCount).toBe(2);
    });
    it('caps check items and marks truncated for item caps or extra context pages', () => {
      const nodes = Array.from({ length: 105 }, (_, index) =>
        statusContext({ context: `ctx-${index}`, state: 'SUCCESS' }),
      );
      const capped = parseDecision(
        decisionPayload({
          pullRequest: {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: HEAD_SHA,
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: false },
                        nodes,
                      },
                    },
                  },
                },
              ],
            },
          },
        }),
      );
      expect(capped.checks.items).toHaveLength(100);
      expect(capped.checks.totalCount).toBe(105);
      expect(capped.checks.passingCount).toBe(105);
      expect(capped.checks.truncated).toBe(true);
      const hasNextPage = parseDecision(
        decisionPayload({
          pullRequest: {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: HEAD_SHA,
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: true },
                        nodes: [statusContext()],
                      },
                    },
                  },
                },
              ],
            },
          },
        }),
      );
      expect(hasNextPage.checks.items).toHaveLength(1);
      expect(hasNextPage.checks.truncated).toBe(true);
    });
    it('counts unnamed checks without listing them', () => {
      const decision = parseDecision(
        decisionPayload({
          pullRequest: {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: HEAD_SHA,
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: false },
                        nodes: [statusContext({ context: '' })],
                      },
                    },
                  },
                },
              ],
            },
          },
        }),
      );
      expect(decision.checks.items).toEqual([]);
      expect(decision.checks.totalCount).toBe(1);
      expect(decision.checks.passingCount).toBe(1);
      expect(decision.checks.overall).toBe('passing');
    });
    it('parses approvals, blocking reviews, and unresolved threads', () => {
      const decision = parseDecision(
        decisionPayload({
          pullRequest: {
            latestOpinionatedReviews: {
              pageInfo: { hasPreviousPage: false },
              nodes: [
                {
                  fullDatabaseId: '10',
                  state: 'APPROVED',
                  submittedAt: '2026-12-17T07:00:00Z',
                  body: '',
                  author: { login: 'Alice' },
                  commit: { oid: HEAD_SHA },
                },
                {
                  fullDatabaseId: '11',
                  state: 'APPROVED',
                  submittedAt: '2026-12-17T08:00:00Z',
                  body: '',
                  author: { login: 'alice' },
                  commit: { oid: HEAD_SHA },
                },
                {
                  fullDatabaseId: '12',
                  state: 'APPROVED',
                  submittedAt: '2026-12-17T06:00:00Z',
                  body: '',
                  author: { login: 'bob' },
                  commit: { oid: HEAD_SHA },
                },
                {
                  fullDatabaseId: '20',
                  state: 'CHANGES_REQUESTED',
                  submittedAt: '2026-12-17T05:00:00Z',
                  body: 'old  request',
                  author: { login: 'carol' },
                  commit: { oid: HEAD_SHA },
                },
                {
                  fullDatabaseId: '21',
                  state: 'CHANGES_REQUESTED',
                  submittedAt: '2026-12-17T09:00:00Z',
                  body: '  please   split\nthis  ',
                  author: { login: 'carol' },
                  commit: { oid: HEAD_SHA },
                },
                {
                  fullDatabaseId: 'not-numeric',
                  state: 'CHANGES_REQUESTED',
                  submittedAt: '2026-12-17T09:30:00Z',
                  body: 'ignored',
                  author: { login: 'dave' },
                },
                {
                  fullDatabaseId: '22',
                  state: 'CHANGES_REQUESTED',
                  submittedAt: 'bad-date',
                  body: 'ignored',
                  author: { login: 'erin' },
                },
                {
                  fullDatabaseId: '23',
                  state: 'COMMENTED',
                  submittedAt: '2026-12-17T09:40:00Z',
                  body: 'not blocking',
                  author: { login: 'frank' },
                },
              ],
            },
            reviewThreads: {
              pageInfo: { hasPreviousPage: false },
              nodes: [
                {
                  isResolved: false,
                  comments: {
                    nodes: [
                      { pullRequestReview: { state: 'CHANGES_REQUESTED' } },
                    ],
                  },
                },
                { isResolved: true, comments: { nodes: [] } },
                { isResolved: false, comments: { nodes: [] } },
                {
                  isResolved: false,
                  comments: {
                    nodes: [{ pullRequestReview: { state: 'PENDING' } }],
                  },
                },
              ],
            },
          },
        }),
      );
      expect(decision.approvedBy).toEqual(['alice', 'bob']);
      expect(decision.approvedByTotal).toBe(2);
      expect(decision.blockingReviews).toEqual([
        {
          id: '21',
          author: 'carol',
          submittedAt: '2026-12-17T09:00:00Z',
          commitSha: HEAD_SHA,
          bodyExcerpt: 'please split this',
        },
      ]);
      expect(decision.unresolvedReviewThreads).toBe(2);
      expect(decision.unresolvedReviewThreadsTruncated).toBeUndefined();
      const truncated = parseDecision(
        decisionPayload({
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasPreviousPage: true },
              nodes: [{ isResolved: false, comments: { nodes: [] } }],
            },
          },
        }),
      );
      expect(truncated.unresolvedReviewThreads).toBe(1);
      expect(truncated.unresolvedReviewThreadsTruncated).toBe(true);
      const truncatedZero = parseDecision(
        decisionPayload({
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasPreviousPage: true },
              nodes: [{ isResolved: true, comments: { nodes: [] } }],
            },
          },
        }),
      );
      expect(truncatedZero.unresolvedReviewThreads).toBe(0);
      expect(truncatedZero.unresolvedReviewThreadsTruncated).toBe(true);
      const truncatedApprovals = parseDecision(
        decisionPayload({
          pullRequest: {
            latestOpinionatedReviews: {
              pageInfo: { hasPreviousPage: true },
              nodes: [],
            },
          },
        }),
      );
      expect(truncatedApprovals.approvedByTruncated).toBe(true);
      expect(truncatedApprovals.blockingReviewsTruncated).toBe(true);
    });
    it('bounds and truncates the PR body', () => {
      const longBody = `  ${'word '.repeat(600)}  `;
      const decision = parseDecision(
        decisionPayload({ pullRequest: { body: longBody } }),
      );
      expect(decision.bodyExcerpt).toHaveLength(2000);
      expect(decision.bodyTruncated).toBe(true);
      const sanitized = parseDecision(
        decisionPayload({
          pullRequest: { body: '  hello\u202e  world\u0000  ' },
        }),
      );
      expect(sanitized.bodyExcerpt).toBe('hello world');
      expect(sanitized.bodyTruncated).toBeUndefined();
      const empty = parseDecision(
        decisionPayload({ pullRequest: { body: '   \n  ' } }),
      );
      expect(empty.bodyExcerpt).toBeUndefined();
      expect(empty.bodyTruncated).toBeUndefined();
      const emojiBoundary = parseDecision(
        decisionPayload({
          pullRequest: { body: `${'a'.repeat(2000)}😀b` },
        }),
      );
      expect(emojiBoundary.bodyExcerpt?.length).toBeLessThanOrEqual(2000);
      expect(emojiBoundary.bodyTruncated).toBe(true);
    });
    it('merges recent comments and reviews newest first, bounded to ten', () => {
      const comments = [1, 2, 3, 4, 5, 6, 7, 0].map((hour) => ({
        id: `IC_${hour}`,
        author: { login: `commenter-${hour}` },
        createdAt: `2026-12-17T0${hour}:00:00Z`,
        updatedAt: hour === 5 ? '2026-12-17T05:30:00Z' : 'bad',
        body: hour === 5 ? '  first\ncomment  ' : `comment ${hour}`,
        url:
          hour === 5 ? 'javascript:alert(1)' : `https://github.com/c/${hour}`,
      }));
      const reviews = [
        {
          id: '',
          fullDatabaseId: '999',
          state: 'approved',
          author: { login: 'reviewer-999' },
          createdAt: '2026-12-17T10:00:00Z',
          submittedAt: '2026-12-17T11:00:00Z',
          updatedAt: '2026-12-17T11:05:00Z',
          body: 'review 999',
          url: 'https://github.com/r/999',
        },
        {
          id: 'PRR_4',
          fullDatabaseId: '4',
          state: 'APPROVED',
          author: { login: 'reviewer-4' },
          createdAt: '2026-12-17T14:00:00Z',
          submittedAt: '2026-12-17T14:00:00Z',
          body: 'review 4',
          url: 'https://github.com/r/4',
        },
        {
          id: 'PRR_3',
          state: 'APPROVED',
          author: { login: 'reviewer-3' },
          createdAt: '2026-12-17T13:00:00Z',
          body: 'review 3',
          url: 'https://github.com/r/3',
        },
        {
          id: 'PRR_2',
          state: 'APPROVED',
          author: { login: 'reviewer-2' },
          createdAt: '2026-12-17T12:00:00Z',
          body: 'review 2',
          url: 'https://github.com/r/2',
        },
        {
          id: 'PRR_1',
          state: 'PENDING',
          author: { login: 'reviewer-1' },
          createdAt: '2026-12-17T15:00:00Z',
          body: 'pending body',
          url: 'https://github.com/r/1',
        },
      ];
      const decision = parseDecision(
        decisionPayload({
          pullRequest: {
            comments: { nodes: comments },
            reviews: { nodes: reviews },
          },
        }),
      );
      expect(decision.recentComments).toHaveLength(10);
      expect(decision.recentComments.map((comment) => comment.id)).toEqual([
        'PRR_4',
        'PRR_3',
        'PRR_2',
        '999',
        'IC_7',
        'IC_6',
        'IC_5',
        'IC_4',
        'IC_3',
        'IC_2',
      ]);
      expect(decision.recentComments[0]).toMatchObject({
        kind: 'review',
        author: 'reviewer-4',
        state: 'APPROVED',
        bodyExcerpt: 'review 4',
      });
      expect(decision.recentComments[3]).toMatchObject({
        id: '999',
        kind: 'review',
        updatedAt: '2026-12-17T11:05:00Z',
        state: 'APPROVED',
      });
      const normalizedComment = decision.recentComments.find(
        (comment) => comment.id === 'IC_5',
      );
      expect(normalizedComment).toMatchObject({
        kind: 'issue_comment',
        createdAt: '2026-12-17T05:00:00Z',
        updatedAt: '2026-12-17T05:30:00Z',
        bodyExcerpt: 'first comment',
      });
      expect(normalizedComment?.url).toBeUndefined();
      expect(decision.recentComments.some((c) => c.id === 'PRR_1')).toBe(false);
      expect(decision.recentComments.some((c) => c.id === 'IC_0')).toBe(false);
    });
    it('parses the latest trusted verify verdict with assertions, full body, and head match', () => {
      const reportBody = [
        '<!-- qwen-triage:verify -->',
        '<!-- qwen-triage:verify-run=42 -->',
        `<!-- qwen-triage:verify-head=${HEAD_SHA} -->`,
        '<!-- qwen-triage:verify-verdict=passed:merge_ready -->',
        '',
        '**Sandboxed verification: ✅ passed — merge-ready (agent verdict)**',
        '',
        'Scripted assertions: 8 passed · 0 failed · 8 total',
        'Detailed line 1',
        'Detailed line 2',
      ].join('\n');
      const decision = parseDecision(
        decisionPayload({
          pullRequest: {
            comments: {
              nodes: [
                {
                  id: 'IC_verify',
                  author: { login: 'qwen-code-review-bot' },
                  createdAt: '2026-12-17T10:00:00Z',
                  updatedAt: '2026-12-17T10:05:00Z',
                  body: reportBody,
                  url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-1',
                },
              ],
            },
          },
        }),
      );
      expect(decision.verification).toEqual({
        status: 'passed',
        reason: 'merge_ready',
        headSha: HEAD_SHA,
        assertionsPassed: 8,
        assertionsFailed: 0,
        assertionsTotal: 8,
        updatedAt: '2026-12-17T10:05:00Z',
        commentId: 'IC_verify',
        isStale: false,
        url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-1',
        body: [
          '**Sandboxed verification: ✅ passed — merge-ready (agent verdict)**',
          '',
          'Scripted assertions: 8 passed · 0 failed · 8 total',
          'Detailed line 1',
          'Detailed line 2',
        ].join('\n'),
      });
    });
    it('extracts running and failed verification states without rule configuration', () => {
      const running = parseDecision(
        decisionPayload({
          pullRequest: {
            comments: {
              nodes: [
                {
                  id: 'IC_run',
                  author: { login: 'qwen-code-review-bot' },
                  createdAt: '2026-12-17T10:00:00Z',
                  body: [
                    '<!-- qwen-triage:verify -->',
                    '<!-- qwen-triage:verify-state=running -->',
                    `<!-- qwen-triage:verify-head=${HEAD_SHA} -->`,
                    '<!-- qwen-triage:verify-run=99 -->',
                    '',
                    '🔬 **Sandboxed verification is running**',
                  ].join('\n'),
                },
              ],
            },
          },
        }),
      );
      expect(running.verification).toEqual({
        status: 'running',
        headSha: HEAD_SHA,
        updatedAt: '2026-12-17T10:00:00Z',
        commentId: 'IC_run',
        isStale: false,
        body: '🔬 **Sandboxed verification is running**',
      });
      const failed = parseDecision(
        decisionPayload({
          pullRequest: {
            comments: {
              nodes: [
                {
                  id: 'IC_failed',
                  author: { login: 'qwen-code-review-bot' },
                  createdAt: '2026-12-17T10:00:00Z',
                  body: [
                    '<!-- qwen-triage:verify -->',
                    `<!-- qwen-triage:verify-head=${HEAD_SHA} -->`,
                    '<!-- qwen-triage:verify-verdict=failed:findings -->',
                    '',
                    '**Sandboxed verification: ❌ not passed — findings reported (agent verdict)**',
                    '',
                    'Scripted assertions: 3 passed · 1 failed · 4 total',
                  ].join('\n'),
                },
              ],
            },
          },
        }),
      );
      expect(failed.verification).toMatchObject({
        status: 'failed',
        reason: 'findings',
        headSha: HEAD_SHA,
        assertionsPassed: 3,
        assertionsFailed: 1,
        assertionsTotal: 4,
        isStale: false,
      });
    });
    it('marks stale verify heads and accepts case-insensitive matches', () => {
      const bodyForHead = (head: string) =>
        [
          '<!-- qwen-triage:verify -->',
          `<!-- qwen-triage:verify-head=${head} -->`,
          '<!-- qwen-triage:verify-verdict=passed:merge_ready -->',
          '',
          '**Sandboxed verification: ✅ passed — merge-ready (agent verdict)**',
        ].join('\n');
      const stale = parseDecision(
        decisionPayload({
          pullRequest: {
            comments: {
              nodes: [
                {
                  id: 'IC_old',
                  author: { login: 'qwen-code-review-bot' },
                  createdAt: '2026-12-17T10:00:00Z',
                  body: bodyForHead('b'.repeat(40)),
                },
              ],
            },
          },
        }),
      );
      expect(stale.verification?.isStale).toBe(true);
      const caseMatch = parseDecision(
        decisionPayload({
          pullRequest: {
            comments: {
              nodes: [
                {
                  id: 'IC_case',
                  author: { login: 'github-actions[bot]' },
                  createdAt: '2026-12-17T10:00:00Z',
                  body: bodyForHead(HEAD_SHA.toUpperCase()),
                },
              ],
            },
          },
        }),
      );
      expect(caseMatch.verification?.headSha).toBe(HEAD_SHA);
      expect(caseMatch.verification?.isStale).toBe(false);
    });
    it('fails closed for untrusted or missing verify authors', () => {
      const body = [
        '<!-- qwen-triage:verify -->',
        `<!-- qwen-triage:verify-head=${HEAD_SHA} -->`,
        '<!-- qwen-triage:verify-verdict=passed:merge_ready -->',
      ].join('\n');
      for (const author of [
        { login: 'mallory' },
        { login: 'github-actions-evil' },
        null,
      ]) {
        const decision = parseDecision(
          decisionPayload({
            pullRequest: {
              comments: {
                nodes: [
                  {
                    id: 'IC_forged',
                    author,
                    createdAt: '2026-12-17T10:00:00Z',
                    body,
                  },
                ],
              },
            },
          }),
        );
        expect(decision.verification).toBeUndefined();
      }
    });
    it('bounds and sanitizes the verify report body while preserving line breaks', () => {
      const body = [
        '<!-- qwen-triage:verify -->',
        `<!-- qwen-triage:verify-head=${HEAD_SHA} -->`,
        '<!-- qwen-triage:verify-verdict=failed:findings -->',
        '',
        'line1\u202e\u0000',
        'line2',
        'z'.repeat(17_000),
      ].join('\n');
      const decision = parseDecision(
        decisionPayload({
          pullRequest: {
            comments: {
              nodes: [
                {
                  id: 'IC_long',
                  author: { login: 'qwen-code-review-bot' },
                  createdAt: '2026-12-17T10:00:00Z',
                  body,
                },
              ],
            },
          },
        }),
      );
      expect(decision.verification?.bodyTruncated).toBe(true);
      expect(decision.verification?.body?.length).toBeLessThanOrEqual(16_000);
      expect(decision.verification?.body).not.toContain('\u202e');
      expect(decision.verification?.body).not.toContain('\u0000');
      expect(decision.verification?.body).toContain('line1\nline2');
      expect(decision.verification?.body).not.toContain('qwen-triage:verify');
    });
    it('finds the latest verify comment beyond the ten most recent comments and in the early page', () => {
      const verifyComment = {
        id: 'IC_verify_old',
        author: { login: 'qwen-code-review-bot' },
        createdAt: '2026-12-17T01:00:00Z',
        body: [
          '<!-- qwen-triage:verify -->',
          `<!-- qwen-triage:verify-head=${HEAD_SHA} -->`,
          '<!-- qwen-triage:verify-verdict=passed:merge_ready -->',
        ].join('\n'),
        url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-old',
      };
      const filler = Array.from({ length: 25 }, (_, index) => ({
        id: `IC_filler_${index}`,
        author: { login: 'commenter' },
        createdAt: `2026-12-17T02:${String(index).padStart(2, '0')}:00Z`,
        body: `filler ${index}`,
      }));
      const fromWideWindow = parseDecision(
        decisionPayload({
          pullRequest: {
            comments: {
              nodes: [verifyComment, ...filler],
            },
          },
        }),
      );
      expect(fromWideWindow.verification?.commentId).toBe('IC_verify_old');
      expect(fromWideWindow.recentComments).toHaveLength(10);
      const fromEarlyPage = parseDecision(
        decisionPayload({
          pullRequest: {
            comments: { nodes: filler.slice(0, 20) },
            earlyComments: { nodes: [verifyComment] },
          },
        }),
      );
      expect(fromEarlyPage.verification?.commentId).toBe('IC_verify_old');
    });
    it('prefers a more recently edited verify comment over a later-created stale one', () => {
      const decision = parseDecision(
        decisionPayload({
          pullRequest: {
            comments: {
              nodes: [
                {
                  id: 'IC_edited_latest',
                  author: { login: 'qwen-code-review-bot' },
                  createdAt: '2026-12-17T01:00:00Z',
                  updatedAt: '2026-12-17T05:00:00Z',
                  body: [
                    '<!-- qwen-triage:verify -->',
                    `<!-- qwen-triage:verify-head=${HEAD_SHA} -->`,
                    '<!-- qwen-triage:verify-verdict=passed:merge_ready -->',
                    '',
                    'Updated report body',
                  ].join('\n'),
                  url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-edited',
                },
                {
                  id: 'IC_created_later_older_edit',
                  author: { login: 'qwen-code-review-bot' },
                  createdAt: '2026-12-17T02:00:00Z',
                  updatedAt: '2026-12-17T03:00:00Z',
                  body: [
                    '<!-- qwen-triage:verify -->',
                    `<!-- qwen-triage:verify-head=${HEAD_SHA} -->`,
                    '<!-- qwen-triage:verify-verdict=failed:findings -->',
                  ].join('\n'),
                  url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-older',
                },
              ],
            },
          },
        }),
      );
      expect(decision.verification?.commentId).toBe('IC_edited_latest');
      expect(decision.verification?.status).toBe('passed');
      expect(decision.verification?.reason).toBe('merge_ready');
    });
    it('returns typed errors for malformed and GraphQL failure payloads', () => {
      expect(parseGitHubPullRequestDecisionGraphQl('{}', 'not-a-url')).toEqual({
        kind: 'error',
        reason: 'invalid_url',
        message: 'Pull request URL is not a supported GitHub pull request URL.',
      });
      expect(parseGitHubPullRequestDecisionGraphQl('not json', PR_URL)).toEqual(
        {
          kind: 'error',
          reason: 'failed',
          message: 'Unexpected response from GitHub GraphQL API.',
        },
      );
      expect(parseGitHubPullRequestDecisionGraphQl('[]', PR_URL)).toEqual({
        kind: 'error',
        reason: 'failed',
        message: 'Unexpected response from GitHub GraphQL API.',
      });
      const cases: Array<[ReturnType<typeof decisionPayload>, string, string]> =
        [
          [
            JSON.stringify({
              errors: [{ message: 'API rate limit exceeded' }],
            }),
            'rate_limited',
            'API rate limit exceeded',
          ],
          [
            JSON.stringify({
              errors: [{ message: 'Resource not accessible by integration' }],
            }),
            'forbidden',
            'Resource not accessible by integration',
          ],
          [
            JSON.stringify({
              errors: [{ type: 'NOT_FOUND', message: 'Could not resolve' }],
            }),
            'not_found',
            'Could not resolve',
          ],
          [
            JSON.stringify({ errors: [{ message: 'Something odd' }] }),
            'failed',
            'Something odd',
          ],
        ];
      for (const [payload, reason, message] of cases) {
        expect(parseGitHubPullRequestDecisionGraphQl(payload, PR_URL)).toEqual({
          kind: 'error',
          reason,
          message,
        });
      }
      expect(
        parseGitHubPullRequestDecisionGraphQl(
          JSON.stringify({
            data: { viewer: { login: 'x' }, repository: null },
          }),
          PR_URL,
        ),
      ).toEqual({
        kind: 'error',
        reason: 'not_found',
        message: 'Pull request was not found on GitHub.',
      });
      expect(
        parseGitHubPullRequestDecisionGraphQl(
          decisionPayload({ pullRequest: { state: 'WEIRD' } }),
          PR_URL,
        ),
      ).toEqual({
        kind: 'error',
        reason: 'failed',
        message: 'GitHub returned an unrecognized pull request state.',
      });
    });
    it('uses the canonical payload URL for checks after a repository rename', () => {
      const oldUrl = 'https://github.com/zeit/next.js/pull/103696';
      const newUrl = 'https://github.com/vercel/next.js/pull/103696';
      const payload = decisionPayload({
        pullRequest: {
          number: 103696,
          url: newUrl,
          commits: {
            nodes: [
              {
                commit: {
                  oid: HEAD_SHA,
                  statusCheckRollup: {
                    contexts: {
                      pageInfo: { hasNextPage: false },
                      nodes: [
                        checkRun({
                          detailsUrl:
                            'https://github.com/vercel/next.js/actions/runs/123/job/456',
                        }),
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      });
      const decision = parseDecision(payload, oldUrl);
      expect(decision.url).toBe(newUrl);
      expect(decision.checks.items[0]?.runId).toBe('123');
      expect(decision.checks.items[0]?.jobId).toBe('456');
    });
    it('ignores a payload URL on a different host or PR number', () => {
      const crossHost = decisionPayload({
        pullRequest: {
          url: 'https://ghe.example.com/QwenLM/qwen-code/pull/42',
        },
      });
      expect(parseDecision(crossHost, PR_URL).url).toBe(PR_URL);
      const wrongNumber = decisionPayload({
        pullRequest: {
          url: 'https://github.com/QwenLM/qwen-code/pull/43',
        },
      });
      expect(parseDecision(wrongNumber, PR_URL).url).toBe(PR_URL);
    });
    it('refuses a payload for a different PR even when its URL matches its own number', () => {
      const wrongBoth = decisionPayload({
        pullRequest: {
          number: 43,
          url: 'https://github.com/QwenLM/qwen-code/pull/43',
        },
      });
      expect(parseGitHubPullRequestDecisionGraphQl(wrongBoth, PR_URL)).toEqual({
        kind: 'error',
        reason: 'failed',
        message: 'GitHub resolved a different pull request number.',
      });
    });
  });
  describe('fetchGitHubPullRequestDecision', () => {
    it('runs a single bounded GraphQL query with host dispatch and env', async () => {
      mockExecOnce({ stdout: decisionPayload() });
      const result = await fetchGitHubPullRequestDecision(PR_URL, tmpDir, {
        env: { PATH: process.env['PATH'], GH_TOKEN: 'token-1' },
      });
      expect(result.kind).toBe('ok');
      const call = lastExecCall();
      expect(call.binary).toBe('gh');
      expect(call.options.cwd).toBe(tmpDir);
      expect(call.options.env?.['GH_TOKEN']).toBe('token-1');
      expect(call.args.slice(0, 4)).toEqual([
        'api',
        '--hostname',
        'github.com',
        'graphql',
      ]);
      expect(call.args).toContain('owner=QwenLM');
      expect(call.args).toContain('repo=qwen-code');
      expect(call.args).toContain('number=42');
      expect(call.args.some((arg) => arg.startsWith('query=query('))).toBe(
        true,
      );
      expect(mockArgsQuery(call.args)).toContain('viewerPermission');
      expect(mockArgsQuery(call.args)).toContain('endCursor');
      expect(mockArgsQuery(call.args)).toContain('comments(last: 100)');
      expect(mockArgsQuery(call.args)).toContain('totalCount');
      expect(mockArgsQuery(call.args)).not.toContain('earlyComments');
      expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);
    });
    it('fetches the early comment page only when the PR has more comments than the window', async () => {
      const earlyVerify = {
        id: 'IC_early_verify',
        author: { login: 'qwen-code-review-bot' },
        createdAt: '2026-12-17T01:00:00Z',
        updatedAt: '2026-12-17T01:30:00Z',
        body: [
          '<!-- qwen-triage:verify -->',
          `<!-- qwen-triage:verify-head=${HEAD_SHA} -->`,
          '<!-- qwen-triage:verify-verdict=passed:merge_ready -->',
          '',
          'Early page report body',
        ].join('\n'),
        url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-early',
      };
      mockExecOnce({
        stdout: decisionPayload({
          pullRequest: {
            comments: { totalCount: 250, nodes: [] },
          },
        }),
      });
      mockExecOnce({
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                number: 42,
                earlyComments: { nodes: [earlyVerify] },
              },
            },
          },
        }),
      });
      const result = await fetchGitHubPullRequestDecision(PR_URL, tmpDir, {
        env: { PATH: process.env['PATH'] },
      });
      expect(result.kind).toBe('ok');
      if (result.kind === 'ok') {
        expect(result.decision.verification?.commentId).toBe('IC_early_verify');
        expect(result.decision.verification?.status).toBe('passed');
      }
      expect(vi.mocked(execFile)).toHaveBeenCalledTimes(2);
      expect(mockArgsQuery(lastExecCall().args)).toContain(
        'earlyComments: comments(first: 100)',
      );
    });
    it('refuses to merge an early page that answers for a different PR', async () => {
      mockExecOnce({
        stdout: decisionPayload({
          pullRequest: { comments: { totalCount: 250, nodes: [] } },
        }),
      });
      mockExecOnce({
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                number: 43,
                earlyComments: {
                  nodes: [
                    {
                      id: 'IC_wrong_pr',
                      author: { login: 'qwen-code-review-bot' },
                      createdAt: '2026-12-17T01:00:00Z',
                      body: [
                        '<!-- qwen-triage:verify -->',
                        `<!-- qwen-triage:verify-head=${HEAD_SHA} -->`,
                        '<!-- qwen-triage:verify-verdict=passed:merge_ready -->',
                      ].join('\n'),
                    },
                  ],
                },
              },
            },
          },
        }),
      });
      const result = await fetchGitHubPullRequestDecision(PR_URL, tmpDir, {
        env: { PATH: process.env['PATH'] },
      });
      expect(result.kind).toBe('ok');
      if (result.kind === 'ok') {
        expect(result.decision.verification).toBeUndefined();
      }
    });
    it('keeps the single query when the comment count is within the window', async () => {
      mockExecOnce({
        stdout: decisionPayload({
          pullRequest: { comments: { totalCount: 100, nodes: [] } },
        }),
      });
      const result = await fetchGitHubPullRequestDecision(PR_URL, tmpDir, {
        env: { PATH: process.env['PATH'] },
      });
      expect(result.kind).toBe('ok');
      expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);
    });
    it('still returns the newest-window verdict when the early page fetch fails', async () => {
      mockExecOnce({
        stdout: decisionPayload({
          pullRequest: {
            comments: {
              totalCount: 400,
              nodes: [
                {
                  id: 'IC_recent_verify',
                  author: { login: 'qwen-code-review-bot' },
                  createdAt: '2026-12-17T05:00:00Z',
                  body: [
                    '<!-- qwen-triage:verify -->',
                    `<!-- qwen-triage:verify-head=${HEAD_SHA} -->`,
                    '<!-- qwen-triage:verify-verdict=failed:findings -->',
                  ].join('\n'),
                },
              ],
            },
          },
        }),
      });
      mockExecOnce({ error: new Error('gh: network down'), stdout: '' });
      const result = await fetchGitHubPullRequestDecision(PR_URL, tmpDir, {
        env: { PATH: process.env['PATH'] },
      });
      expect(result.kind).toBe('ok');
      if (result.kind === 'ok') {
        expect(result.decision.verification?.commentId).toBe(
          'IC_recent_verify',
        );
        expect(result.decision.verification?.status).toBe('failed');
      }
    });
    it('paginates check contexts when the first page is truncated', async () => {
      mockExecOnce({
        stdout: decisionPayload({
          pullRequest: {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: HEAD_SHA,
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: {
                          hasNextPage: true,
                          endCursor: 'cursor-1',
                        },
                        nodes: [statusContext()],
                      },
                    },
                  },
                },
              ],
            },
          },
        }),
      });
      mockExecOnce({
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                commits: {
                  nodes: [
                    {
                      commit: {
                        statusCheckRollup: {
                          contexts: {
                            pageInfo: {
                              hasNextPage: false,
                              endCursor: null,
                            },
                            nodes: [
                              checkRun({ conclusion: 'FAILURE', name: 'e2e' }),
                            ],
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        }),
      });
      const result = await fetchGitHubPullRequestDecision(PR_URL, tmpDir, {
        env: { PATH: process.env['PATH'] },
      });
      expect(result.kind).toBe('ok');
      if (result.kind === 'ok') {
        expect(result.decision.checks.totalCount).toBe(2);
        expect(result.decision.checks.failingCount).toBe(1);
        expect(result.decision.checks.overall).toBe('failing');
        expect(result.decision.checks.truncated).toBeUndefined();
      }
      expect(vi.mocked(execFile)).toHaveBeenCalledTimes(2);
      const second = lastExecCall();
      expect(second.args).toContain('after=cursor-1');
      expect(mockArgsQuery(second.args)).toContain(
        'contexts(first: 100, after: $after)',
      );
    });
    it('uses GH_HOST instead of --hostname for port-bearing enterprise URLs', async () => {
      const enterpriseUrl = 'https://ghe.example.com:8443/org/repo/pull/7';
      mockExecOnce({
        stdout: decisionPayload({
          pullRequest: { number: 7, url: enterpriseUrl },
        }),
      });
      const result = await fetchGitHubPullRequestDecision(
        enterpriseUrl,
        tmpDir,
        {
          env: { PATH: process.env['PATH'] },
        },
      );
      expect(result.kind).toBe('ok');
      const call = lastExecCall();
      expect(call.args.slice(0, 2)).toEqual(['api', 'graphql']);
      expect(call.args).not.toContain('--hostname');
      expect(call.options.env?.['GH_HOST']).toBe('ghe.example.com:8443');
      expect(call.args).toContain('owner=org');
      expect(call.args).toContain('repo=repo');
      expect(call.args).toContain('number=7');
    });
    it('classifies CLI, timeout, and GraphQL payload failures', async (ctx) => {
      expect(ctx.task.timeout).toBe(120_000);
      mockExecOnce({
        error: Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }),
      });
      const unavailable = await fetchGitHubPullRequestDecision(PR_URL, tmpDir, {
        env: { PATH: tmpDir, HOME: tmpDir },
      });
      expect(unavailable).toMatchObject({
        kind: 'error',
        reason: 'cli_unavailable',
        message: 'GitHub CLI (`gh`) is not available on this host.',
      });
      if ('binary' in unavailable) {
        expect(unavailable.binary).toEqual(expect.any(String));
      }
      mockExecOnce({
        error: Object.assign(new Error('killed'), { killed: true }),
      });
      const timedOut = await fetchGitHubPullRequestDecision(PR_URL, tmpDir, {
        env: { PATH: tmpDir, HOME: tmpDir },
      });
      expect(timedOut).toMatchObject({ kind: 'error', reason: 'timed_out' });
      mockExecOnce({
        error: Object.assign(new Error('exit 1'), { code: 1 }),
        stdout: JSON.stringify({
          errors: [{ message: 'API rate limit exceeded for user' }],
        }),
      });
      expect(
        await fetchGitHubPullRequestDecision(PR_URL, tmpDir, {
          env: { PATH: tmpDir, HOME: tmpDir },
        }),
      ).toMatchObject({
        kind: 'error',
        reason: 'rate_limited',
        message: 'API rate limit exceeded for user',
      });
      mockExecOnce({ stdout: 'not json' });
      expect(
        await fetchGitHubPullRequestDecision(PR_URL, tmpDir, {
          env: { PATH: tmpDir, HOME: tmpDir },
        }),
      ).toMatchObject({
        kind: 'error',
        reason: 'failed',
        message: 'Unexpected response from GitHub GraphQL API.',
      });
      mockExecOnce({
        error: Object.assign(new Error('exit 1'), { code: 1 }),
        stdout: 'bad',
        stderr: 'fatal: authentication failed',
      });
      const failed = await fetchGitHubPullRequestDecision(PR_URL, tmpDir, {
        env: { PATH: tmpDir, HOME: tmpDir },
      });
      expect(failed).toMatchObject({ kind: 'error', reason: 'failed' });
    }, 120_000);
    it('refuses an invalid URL and unusable cwd before spawning gh', async () => {
      expect(
        await fetchGitHubPullRequestDecision('not-a-url', tmpDir),
      ).toMatchObject({ kind: 'error', reason: 'invalid_url' });
      expect(
        await fetchGitHubPullRequestDecision(
          PR_URL,
          path.join(tmpDir, 'missing'),
        ),
      ).toMatchObject({ kind: 'error', reason: 'failed' });
      expect(vi.mocked(execFile)).not.toHaveBeenCalled();
    });
  });
  describe('fetchWorkspaceGitHubPullRequestDecision', () => {
    it('validates inputs before spawning gh', async () => {
      expect(
        await fetchWorkspaceGitHubPullRequestDecision(tmpDir, 0),
      ).toMatchObject({ kind: 'error', reason: 'invalid_input' });
      expect(
        await fetchWorkspaceGitHubPullRequestDecision(tmpDir, 42, {
          repo: 'not a repo',
        }),
      ).toMatchObject({ kind: 'error', reason: 'invalid_input' });
      expect(
        await fetchWorkspaceGitHubPullRequestDecision(
          path.join(tmpDir, 'missing'),
          42,
        ),
      ).toMatchObject({ kind: 'error', reason: 'failed' });
      expect(
        await fetchWorkspaceGitHubPullRequestDecision(tmpDir, 42),
      ).toMatchObject({ kind: 'error', reason: 'failed' });
      expect(vi.mocked(execFile)).not.toHaveBeenCalled();
    });
    it('loads the decision in a single GraphQL call when repo is explicit', async () => {
      mockExecOnce({ stdout: decisionPayload() });
      const result = await fetchWorkspaceGitHubPullRequestDecision(tmpDir, 42, {
        repo: 'www.github.com/QwenLM/qwen-code',
      });
      expect(result.kind).toBe('ok');
      const calls = vi.mocked(execFile).mock.calls;
      expect(calls).toHaveLength(1);
      expect(calls[0]![1]).toContain('graphql');
      expect(calls[0]![1]).toContain('owner=QwenLM');
      expect(calls[0]![1]).toContain('repo=qwen-code');
      expect(calls[0]![1]).toContain('number=42');
    });
    it('maps CLI failures and fallback gh pr view mismatched/unreadable references', async () => {
      mockExecOnce({
        error: Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }),
      });
      expect(
        await fetchWorkspaceGitHubPullRequestDecision(tmpDir, 42, {
          repo: 'QwenLM/qwen-code',
          env: { PATH: tmpDir, HOME: tmpDir },
        }),
      ).toMatchObject({ kind: 'error', reason: 'cli_unavailable' });
      const notFoundGraphQl = JSON.stringify({
        data: {
          viewer: { login: 'octocat' },
          repository: { pullRequest: null },
        },
      });
      mockExecOnce({ stdout: notFoundGraphQl });
      mockExecOnce({ stdout: JSON.stringify({ url: PR_URL }) });
      expect(
        await fetchWorkspaceGitHubPullRequestDecision(tmpDir, 43, {
          repo: 'QwenLM/qwen-code',
          env: { PATH: tmpDir, HOME: tmpDir },
        }),
      ).toEqual({
        kind: 'error',
        reason: 'failed',
        message: 'GitHub resolved a different pull request number.',
      });
      expect(lastExecCall().args).toEqual([
        'pr',
        'view',
        '43',
        '--json',
        'url',
        '--repo',
        'QwenLM/qwen-code',
      ]);
      mockExecOnce({ stdout: notFoundGraphQl });
      mockExecOnce({ stdout: 'not json' });
      expect(
        await fetchWorkspaceGitHubPullRequestDecision(tmpDir, 42, {
          repo: 'QwenLM/qwen-code',
          env: { PATH: tmpDir, HOME: tmpDir },
        }),
      ).toMatchObject({
        kind: 'error',
        reason: 'failed',
        message: 'GitHub returned an unreadable pull request reference.',
      });
      mockExecOnce({ stdout: notFoundGraphQl });
      mockExecOnce({
        stdout: JSON.stringify({ url: 'https://github.com/o/r/pull/999' }),
      });
      expect(
        await fetchWorkspaceGitHubPullRequestDecision(tmpDir, 42, {
          repo: 'QwenLM/qwen-code',
          env: { PATH: tmpDir, HOME: tmpDir },
        }),
      ).toEqual({
        kind: 'error',
        reason: 'failed',
        message: 'GitHub resolved a different pull request number.',
      });
    });
  });
});
function mockArgsQuery(args: readonly string[]): string {
  const entry = args.find((arg) => arg.startsWith('query='));
  return entry ? entry.slice('query='.length) : '';
}
