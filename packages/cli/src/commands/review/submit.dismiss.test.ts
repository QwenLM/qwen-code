/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { briefPath, promptRecordDir } from './lib/prompt-record.js';

const ghMock = vi.hoisted(() =>
  vi.fn((_payload: string, ..._rest: string[]) => ''),
);
const ghViewMock = vi.hoisted(() => vi.fn((..._args: string[]) => ''));
const currentUserMock = vi.hoisted(() => vi.fn(() => 'qwen-code-review-bot'));
const aoneSubmitMock = vi.hoisted(() => vi.fn());

vi.mock('./lib/gh.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lib/gh.js')>();
  return {
    ...actual,
    ghWithInput: ghMock,
    gh: ghViewMock,
    currentUser: currentUserMock,
    setGhHost: vi.fn(),
  };
});

vi.mock('./lib/platform/aone.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./lib/platform/aone.js')>();
  return {
    ...actual,
    submitAoneReview: aoneSubmitMock,
  };
});

vi.mock('./lib/platform/registry.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./lib/platform/registry.js')>();
  return { ...actual, getPlatformReader: () => ({ kind: 'github' }) };
});

const gitOptMock = vi.hoisted(() => vi.fn(() => null));
vi.mock(
  '@qwen-code/serve/support/commands/review/lib/git.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/serve/support/commands/review/lib/git.js')
      >();
    return { ...actual, gitOpt: gitOptMock };
  },
);

const writeStdoutSpy = vi.hoisted(() => vi.fn((_line: string) => {}));
const writeStderrSpy = vi.hoisted(() => vi.fn((_line: string) => {}));
vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: writeStdoutSpy,
  writeStderrLine: writeStderrSpy,
  writeStderrLineSafe: writeStderrSpy,
}));

vi.mock('../../utils/version.js', () => ({
  getCliVersion: vi.fn().mockResolvedValue('0.30.0'),
}));

vi.mock('@qwen-code/settings/config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/settings/config/settings.js')
    >();
  return {
    ...actual,
    loadSettings: vi.fn(() => ({
      merged: { review: { attribution: true } },
    })),
  };
});

const { runSubmit } = await import('./submit.js');

const SESSION = 'DISM';
const CAPTURED_DIFF_FIXTURE = [
  'diff --git a/src/route.ts b/src/route.ts',
  'index 1111111..2222222 100644',
  '--- a/src/route.ts',
  '+++ b/src/route.ts',
  '@@ -1,3 +1,3 @@',
  ' a',
  '-b',
  '+c',
  ' d',
  '',
].join('\n');

let dir: string;
let savedCwd: string;
let savedEnv: Record<string, string | undefined>;
let seq = 0;

function writeJson(name: string, value: unknown): string {
  const p = join(dir, name);
  writeFileSync(p, typeof value === 'string' ? value : JSON.stringify(value));
  return p;
}

function ledgerReviewBody(round: number, withFooter = true): string {
  const footer = withFooter
    ? '\n\n_— deepseek-v4.1-flash via Qwen Code /review (v0.30.0)_'
    : '';
  return `Blocking finding(s) follow.${footer}\n\n<!-- qwen-review-ledger {"v":1,"round":${round},"findings":[]} -->`;
}

function crReview(id: number, body: string, login = 'qwen-code-review-bot') {
  return { id, state: 'CHANGES_REQUESTED', user: { login }, body };
}

function clearSpies(): void {
  ghMock.mockClear();
  ghViewMock.mockClear();
  aoneSubmitMock.mockClear();
  writeStdoutSpy.mockClear();
  writeStderrSpy.mockClear();
}

/**
 * Build a plan + transcript set whose coverage receipts compose-review
 * verifies as full (`scopeUnproven === false`), so every positive and
 * negative dismissal gate is individually load-bearing.
 */
function coveredPlanAt(
  prNumber: number,
  fetchedSha: string,
  opts: { prevRound?: number; omitChunk2Receipt?: boolean } = {},
): string {
  const tmpDir = join(dir, '.qwen', 'tmp');
  mkdirSync(tmpDir, { recursive: true });
  const diffPath = join(dir, `covered-diff-${seq++}.diff`);
  writeFileSync(diffPath, 'diff --git a/a.ts b/a.ts\n@@ -0,0 +1 @@\n+x\n');
  const planPath = join(tmpDir, `qwen-review-pr-${prNumber}-plan.json`);
  writeFileSync(
    planPath,
    JSON.stringify({
      diffPathAbsolute: diffPath,
      fetchedSha,
      prNumber,
      srcDiffLines: 5000,
      diffLines: 5000,
      files: [{ path: 'a.ts', kind: 'source', removedLines: 0, heavy: false }],
      chunks: [
        {
          id: 1,
          startLine: 1,
          endLine: 100,
          files: [{ path: 'src/a.ts', newStart: 1, newEnd: 80 }],
        },
        {
          id: 2,
          startLine: 101,
          endLine: 200,
          files: [{ path: 'src/b.ts', newStart: 1, newEnd: 90 }],
        },
      ],
    }),
  );
  if (opts.prevRound !== undefined) {
    writeFileSync(
      join(tmpDir, `qwen-review-pr-${prNumber}-prev-ledger.json`),
      JSON.stringify({ v: 1, round: opts.prevRound, findings: [] }),
    );
  }
  const sub = join(dir, 'subagents', SESSION);
  mkdirSync(sub, { recursive: true });
  const transcript = (id: string, launch: string, reads: string[]) => {
    const base = {
      agentId: id,
      agentName: 'general-purpose',
      sessionId: SESSION,
    };
    const lines: object[] = [
      {
        ...base,
        type: 'user',
        message: { role: 'user', parts: [{ text: launch }] },
      },
    ];
    for (const readPath of reads) {
      lines.push(
        {
          ...base,
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  name: 'read_file',
                  args: { file_path: readPath },
                },
              },
            ],
          },
        },
        {
          ...base,
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: 'read_file',
                  response: { output: 'ok' },
                },
              },
            ],
          },
        },
      );
    }
    lines.push({
      ...base,
      type: 'assistant',
      message: { role: 'model', parts: [{ text: 'No issues found.' }] },
    });
    writeFileSync(
      join(sub, `agent-${id}.jsonl`),
      lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
    );
  };
  const d = promptRecordDir(planPath);
  mkdirSync(d, { recursive: true });
  const build = (key: string, id: string, launch: string, reads: string[]) => {
    writeFileSync(join(d, `${encodeURIComponent(key)}.txt`), launch);
    const brief = briefPath(planPath, key);
    writeFileSync(brief, `The ${key} brief.`);
    transcript(id, launch, [...reads, brief]);
  };
  const chunkPrompt = (chunk: number) =>
    `You are reviewing chunk ${chunk} of 2.\n` +
    `read_file(file_path="${briefPath(planPath, `chunk-${chunk}`)}")\n` +
    `read_file(file_path="${diffPath}", offset=${(chunk - 1) * 100}, limit=100)`;
  build('chunk-1', 'a1', chunkPrompt(1), [diffPath, diffPath]);
  if (opts.omitChunk2Receipt) {
    rmSync(join(sub, 'agent-a2.jsonl'), { force: true });
  } else {
    build('chunk-2', 'a2', chunkPrompt(2), [diffPath, diffPath]);
  }
  build(
    'test-matrix',
    'tm',
    `You are the test-coverage matrix agent.\n` +
      `read_file(file_path="${briefPath(planPath, 'test-matrix')}")\n` +
      `read_file(file_path="${diffPath}")`,
    [diffPath, diffPath],
  );
  build(
    'verify',
    'v1',
    `You are review agent \`verify\`.\n` +
      `read_file(file_path="${briefPath(planPath, 'verify')}")\n` +
      `read_file(file_path="${diffPath}")`,
    [diffPath, diffPath],
  );
  build(
    'reverse-audit',
    'r1',
    `You are review agent \`reverse-audit\`.\n` +
      `read_file(file_path="${briefPath(planPath, 'reverse-audit')}")\n` +
      `read_file(file_path="${diffPath}")`,
    [diffPath, diffPath],
  );
  const old = new Date(2020, 0, 1);
  utimesSync(planPath, old, old);
  return planPath;
}

function submitArgs(
  payload: Record<string, unknown>,
  over: Record<string, unknown> = {},
) {
  return {
    pr: 19862,
    repo: 'QwenLM/qwen-code',
    review: writeJson(`review-${seq++}.json`, payload),
    userAuthorized: true,
    dryRun: false,
    ...over,
  };
}

interface ThreadSeed {
  id: string;
  commentId: number;
  body: string;
  author?: string;
  resolved?: boolean;
}

function threadsGraphqlJson(threads: ThreadSeed[]): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: threads.map((t) => ({
              id: t.id,
              isResolved: t.resolved ?? false,
              comments: {
                nodes: [
                  {
                    databaseId: t.commentId,
                    body: t.body,
                    createdAt: '2026-12-12T00:00:00Z',
                    author: { login: t.author ?? 'qwen-code-review-bot' },
                  },
                ],
              },
            })),
          },
        },
      },
    },
  });
}

function dismissCalls() {
  return ghMock.mock.calls.filter((c) =>
    String(c[4] ?? '').endsWith('/dismissals'),
  );
}

function reviewReadCalls() {
  return ghViewMock.mock.calls.filter((c) =>
    String(c[2] ?? '').includes('/reviews?per_page=100'),
  );
}

function stdoutJson() {
  return JSON.parse(writeStdoutSpy.mock.calls.at(-1)![0] as string);
}

function stderrText() {
  return writeStderrSpy.mock.calls.map((c) => String(c[0])).join('\n');
}

function seedGh({
  postedId = 500,
  reviews = [] as Array<Record<string, unknown>>,
  threads = [] as ThreadSeed[],
  failDismissIds = new Set<number>(),
  failResolveIds = new Set<string>(),
  failReviewRead = false,
  failThreadRead = false,
} = {}) {
  ghMock.mockImplementation((_input: string, ...rest: string[]) => {
    const endpoint = String(rest[3] ?? rest[1] ?? '');
    if (endpoint.endsWith('/dismissals')) {
      const m = /\/reviews\/(\d+)\/dismissals$/.exec(endpoint);
      const id = m ? Number(m[1]) : -1;
      if (failDismissIds.has(id)) {
        throw new Error(`HTTP 422 dismissing ${id}`);
      }
      return JSON.stringify({ id, state: 'DISMISSED' });
    }
    return JSON.stringify({
      id: postedId,
      html_url: `https://github.com/QwenLM/qwen-code/pull/19862#pullrequestreview-${postedId}`,
    });
  });

  ghViewMock.mockImplementation((...rest: string[]) => {
    if (String(rest[2] ?? '').includes('/reviews?per_page=100')) {
      if (failReviewRead) throw new Error('HTTP 500 reviews read');
      return JSON.stringify(reviews);
    }
    if (String(rest[3] ?? '').includes('reviewThreads')) {
      if (failThreadRead) throw new Error('HTTP 500 threads read');
      return threadsGraphqlJson(threads);
    }
    if (String(rest[3] ?? '').includes('resolveReviewThread')) {
      const idArg = rest.find((a) => a.startsWith('threadId='));
      const tid = idArg?.slice('threadId='.length) ?? '';
      if (failResolveIds.has(tid)) {
        throw new Error(`resolve failed for ${tid}`);
      }
      return JSON.stringify({
        data: { resolveReviewThread: { thread: { isResolved: true } } },
      });
    }
    return '';
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'review-submit-dismiss-'));
  savedCwd = process.cwd();
  process.chdir(dir);
  savedEnv = {
    GH_HOST: process.env['GH_HOST'],
    QWEN_CODE_PROJECT_DIR: process.env['QWEN_CODE_PROJECT_DIR'],
    QWEN_CODE_SESSION_ID: process.env['QWEN_CODE_SESSION_ID'],
    QWEN_CODE_MODEL: process.env['QWEN_CODE_MODEL'],
    QWEN_CODE_MODEL_IDENTITY: process.env['QWEN_CODE_MODEL_IDENTITY'],
  };
  delete process.env['GH_HOST'];
  delete process.env['QWEN_CODE_MODEL_IDENTITY'];
  process.env['QWEN_CODE_PROJECT_DIR'] = dir;
  process.env['QWEN_CODE_SESSION_ID'] = SESSION;
  process.env['QWEN_CODE_MODEL'] = 'deepseek-v4.1-flash';
  const sessionRecDir = join(dir, '.qwen', 'tmp', `s-${SESSION}`);
  mkdirSync(sessionRecDir, { recursive: true });
  writeFileSync(
    join(sessionRecDir, 'qwen-skill-args-review.txt'),
    'https://github.com/QwenLM/qwen-code/pull/19862 --comment\n',
  );
  ghMock.mockReset();
  ghViewMock.mockReset();
  currentUserMock.mockReturnValue('qwen-code-review-bot');
  aoneSubmitMock.mockReset();
  aoneSubmitMock.mockReturnValue({
    inlineCommentIds: [],
    postedInline: 0,
    summaryPosted: true,
    approved: false,
    headMovedDuringPost: false,
    webUrl: 'https://code.alibaba-inc.com/org/repo/codereview/19862',
  });
  writeStdoutSpy.mockClear();
  writeStderrSpy.mockClear();
  process.exitCode = undefined;
});

afterEach(() => {
  process.chdir(savedCwd);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value !== undefined) process.env[key] = value;
    else delete process.env[key];
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('qwen review submit — auto-dismiss superseded /review CHANGES_REQUESTED reviews', () => {
  it('replays PR #19862 round 13: dismisses all older own /review CHANGES_REQUESTED on CI-downgraded + depth-only COMMENT, preserving /triage, human, and concurrent reviews', () => {
    const planPath = coveredPlanAt(
      19862,
      '2fc5fefe0d06048d295f642af065c8f7c8837886',
      { prevRound: 12 },
    );

    seedGh({
      postedId: 3500,
      reviews: [
        crReview(1001, 'Needs some rethinking — see my notes above. 🙏'),
        crReview(1002, ledgerReviewBody(1, true)),
        crReview(1019, ledgerReviewBody(7, false)),
        crReview(1022, ledgerReviewBody(8, true)),
        crReview(1028, 'Please address design comment.', 'yiliang114'),
        crReview(3499, ledgerReviewBody(13, true)),
        crReview(3501, ledgerReviewBody(12, true)),
      ],
      threads: [
        {
          id: 'T-r7-1',
          commentId: 901,
          body: '**[Critical]** R7-1: fixed in earlier round',
          resolved: true,
        },
        {
          id: 'T-open-sugg',
          commentId: 902,
          body: '**[Suggestion]** R8-1: optional naming polish',
          resolved: false,
        },
      ],
    });

    runSubmit(
      submitArgs({
        commit_id: '2fc5fefe0d06048d295f642af065c8f7c8837886',
        comments: [],
        state: {
          planPath,
          modelId: 'deepseek-v4.1-flash',
          unreviewedDimensions: [
            'build-and-test — the review sandbox refused to execute repository tests',
          ],
          presubmit: {
            downgradeApprove: true,
            downgradeReasons: ['CI still running'],
          },
        },
      }),
      '0.30.0',
      { attribution: true },
    );

    expect(dismissCalls().map((c) => c[4])).toEqual([
      'repos/QwenLM/qwen-code/pulls/19862/reviews/1002/dismissals',
      'repos/QwenLM/qwen-code/pulls/19862/reviews/1019/dismissals',
      'repos/QwenLM/qwen-code/pulls/19862/reviews/1022/dismissals',
    ]);
    const sentBody = JSON.parse(dismissCalls()[0]![0] as string);
    expect(sentBody).toEqual({
      message:
        'Superseded by round 13 /review at 2fc5fefe0d06: 0 blocking Critical findings remain.',
    });
    expect(stdoutJson()).toMatchObject({
      posted: true,
      event: 'COMMENT',
      staleReviewsDismissed: 3,
    });
    expect(stdoutJson().staleReviewDismissalFailures).toBeUndefined();
    expect(stderrText()).toContain(
      'Dismissed 3 superseded /review CHANGES_REQUESTED review(s): 1002, 1019, 1022.',
    );
  });

  it('dismisses after resolving a fixed Critical thread in the same pass, but skips fail-closed when resolveReviewThread fails', () => {
    const planPath = coveredPlanAt(19862, 'fixed001', { prevRound: 1 });
    const staleReview = crReview(201, ledgerReviewBody(1, true));
    const openCritThread: ThreadSeed = {
      id: 'T-crit-1',
      commentId: 5001,
      body: '**[Critical]** R1-1: missing bounds check',
      resolved: false,
    };

    seedGh({
      postedId: 300,
      reviews: [staleReview],
      threads: [openCritThread],
    });
    runSubmit(
      submitArgs({
        commit_id: 'fixed001',
        comments: [],
        state: {
          planPath,
          suggestionsDiscarded: 1,
          modelId: 'deepseek-v4.1-flash',
          fixedFindings: [{ id: 'R1-1', by: 'bounds guard' }],
        },
      }),
      '0.30.0',
      { attribution: true },
    );
    expect(dismissCalls()).toHaveLength(1);
    expect(stdoutJson()).toMatchObject({
      posted: true,
      threadsResolved: 1,
      staleReviewsDismissed: 1,
    });

    clearSpies();
    seedGh({
      postedId: 301,
      reviews: [staleReview],
      threads: [openCritThread],
      failResolveIds: new Set(['T-crit-1']),
    });
    runSubmit(
      submitArgs({
        commit_id: 'fixed002',
        comments: [],
        state: {
          planPath,
          suggestionsDiscarded: 1,
          modelId: 'deepseek-v4.1-flash',
          fixedFindings: [{ id: 'R1-1', by: 'bounds guard' }],
        },
      }),
      '0.30.0',
      { attribution: true },
    );
    expect(dismissCalls()).toHaveLength(0);
    expect(stdoutJson()).toMatchObject({
      posted: true,
      threadActionFailures: 1,
    });
    expect(stdoutJson().staleReviewsDismissed).toBeUndefined();
    expect(stderrText()).toContain(
      'Stale review dismissal skipped: 1 unresolved Critical thread(s)',
    );
  });

  it('refuses dismissal when a live own Critical thread (attribution-off marker) remains unresolved', () => {
    const planPath = coveredPlanAt(19862, 'head1234', { prevRound: 2 });
    seedGh({
      postedId: 400,
      reviews: [
        {
          id: 210,
          state: 'CHANGES_REQUESTED',
          user: { login: 'qwen-code-review-bot' },
          body: ledgerReviewBody(2, false),
        },
      ],
      threads: [
        {
          id: 'T-attr-off',
          commentId: 6001,
          body: 'R2-1: unguarded path join\n\n<!-- qwen-review critical -->',
          resolved: false,
        },
      ],
    });

    runSubmit(
      submitArgs({
        commit_id: 'head1234',
        comments: [],
        state: {
          planPath,
          suggestionsDiscarded: 1,
          modelId: 'deepseek-v4.1-flash',
        },
      }),
      '0.30.0',
      { attribution: false },
    );

    expect(dismissCalls()).toHaveLength(0);
    expect(stdoutJson()).toMatchObject({ posted: true, event: 'COMMENT' });
    expect(stdoutJson().staleReviewsDismissed).toBeUndefined();
    expect(stderrText()).toContain('Stale review dismissal skipped: 1');
  });

  it('never reads reviews or dismisses on APPROVE, REQUEST_CHANGES, --comment-only, --dry-run, Aone, unproven scope, non-depth gaps, cannot-tell, contextUnavailable, or downgraded REQUEST_CHANGES', () => {
    const planPath = coveredPlanAt(19862, 'covered1', { prevRound: 1 });
    writeFileSync(
      join(dir, '.qwen', 'tmp', 'qwen-review-pr-19862-diff.txt'),
      CAPTURED_DIFF_FIXTURE,
      'utf8',
    );
    const staleReviews = [
      {
        id: 220,
        state: 'CHANGES_REQUESTED',
        user: { login: 'qwen-code-review-bot' },
        body: ledgerReviewBody(1, true),
      },
    ];

    const scenarios: Array<{
      name: string;
      expectedEvent: string;
      expectedPosted: boolean;
      expectedCap?: string;
      aone?: boolean;
      buildPayload: () => Record<string, unknown>;
      extraArgs?: Record<string, unknown>;
    }> = [
      {
        name: 'APPROVE',
        expectedEvent: 'APPROVE',
        expectedPosted: true,
        buildPayload: () => ({
          commit_id: 's1',
          comments: [],
          state: { planPath, modelId: 'deepseek-v4.1-flash' },
        }),
      },
      {
        name: 'REQUEST_CHANGES',
        expectedEvent: 'REQUEST_CHANGES',
        expectedPosted: true,
        buildPayload: () => ({
          commit_id: 's2',
          comments: [
            {
              path: 'a.ts',
              line: 5,
              body: '**[Critical]** broken invariant',
            },
          ],
          state: { planPath, modelId: 'deepseek-v4.1-flash' },
        }),
      },
      {
        name: 'comment-only',
        expectedEvent: 'COMMENT',
        expectedPosted: true,
        buildPayload: () => ({
          commit_id: 's3',
          comments: [],
          state: {
            planPath,
            suggestionsDiscarded: 1,
            modelId: 'deepseek-v4.1-flash',
          },
        }),
        extraArgs: { commentOnly: true },
      },
      {
        name: 'dry-run',
        expectedEvent: 'COMMENT',
        expectedPosted: false,
        buildPayload: () => ({
          commit_id: 's4',
          comments: [],
          state: {
            planPath,
            suggestionsDiscarded: 1,
            modelId: 'deepseek-v4.1-flash',
          },
        }),
        extraArgs: { dryRun: true },
      },
      {
        name: 'Aone COMMENT',
        expectedEvent: 'COMMENT',
        expectedPosted: true,
        aone: true,
        buildPayload: () => ({
          commit_id: 's4a',
          comments: [],
          state: {
            planPath,
            suggestionsDiscarded: 1,
            modelId: 'deepseek-v4.1-flash',
          },
        }),
        extraArgs: { host: 'code.alibaba-inc.com' },
      },
      {
        name: 'cannot-tell-existing-critical',
        expectedEvent: 'COMMENT',
        expectedPosted: true,
        expectedCap: 'cannot-tell-existing-critical',
        buildPayload: () => ({
          commit_id: 's5',
          comments: [],
          state: {
            planPath,
            modelId: 'deepseek-v4.1-flash',
            cannotTellCriticals: ['R1-1 — could not verify fix'],
          },
        }),
      },
      {
        name: 'context-unavailable',
        expectedEvent: 'COMMENT',
        expectedPosted: true,
        expectedCap: 'context-unavailable',
        buildPayload: () => ({
          commit_id: 's6',
          comments: [],
          state: {
            planPath,
            modelId: 'deepseek-v4.1-flash',
            contextUnavailable: true,
          },
        }),
      },
      {
        name: 'non-depth unreviewed dimension',
        expectedEvent: 'COMMENT',
        expectedPosted: true,
        expectedCap: 'unreviewed-dimension',
        buildPayload: () => ({
          commit_id: 's7',
          comments: [],
          state: {
            planPath,
            modelId: 'deepseek-v4.1-flash',
            unreviewedDimensions: ['Security — did not inspect auth diff'],
          },
        }),
      },
      {
        name: 'presubmit downgradeRequestChanges',
        expectedEvent: 'COMMENT',
        expectedPosted: true,
        buildPayload: () => ({
          commit_id: 's8',
          comments: [
            {
              path: 'a.ts',
              line: 5,
              body: '**[Critical]** still broken',
            },
          ],
          state: {
            planPath,
            modelId: 'deepseek-v4.1-flash',
            presubmit: {
              downgradeRequestChanges: true,
              downgradeReasons: ['self-PR'],
            },
          },
        }),
      },
      {
        name: 'unproven scope (chunk 2 receipt missing)',
        expectedEvent: 'COMMENT',
        expectedPosted: true,
        expectedCap: 'chunk-nobody-read',
        buildPayload: () => ({
          commit_id: 's9',
          comments: [],
          state: {
            planPath: coveredPlanAt(19863, 'unproven1', {
              prevRound: 1,
              omitChunk2Receipt: true,
            }),
            modelId: 'deepseek-v4.1-flash',
          },
        }),
      },
    ];

    for (const s of scenarios) {
      clearSpies();
      seedGh({ postedId: 600, reviews: staleReviews });
      writeFileSync(
        join(dir, '.qwen', 'tmp', `s-${SESSION}`, 'qwen-skill-args-review.txt'),
        s.aone
          ? 'https://code.alibaba-inc.com/QwenLM/qwen-code/codereview/19862 --comment\n'
          : 'https://github.com/QwenLM/qwen-code/pull/19862 --comment\n',
      );

      runSubmit(submitArgs(s.buildPayload(), s.extraArgs), '0.30.0', {
        attribution: true,
      });
      const out = stdoutJson();
      expect(out.posted, `${s.name} posted`).toBe(s.expectedPosted);
      expect(out.event, `${s.name} event`).toBe(s.expectedEvent);
      if (s.expectedCap !== undefined) {
        expect(out.cappedBy, `${s.name} cappedBy`).toContain(s.expectedCap);
      }
      if (!s.expectedPosted) {
        expect(out.wouldPost, `${s.name} wouldPost`).toBe(true);
      } else if (s.aone) {
        expect(aoneSubmitMock, `${s.name} aone submit`).toHaveBeenCalledOnce();
      } else {
        expect(ghMock, `${s.name} create review`).toHaveBeenCalledOnce();
      }
      expect(
        reviewReadCalls(),
        `${s.name} should not read reviews`,
      ).toHaveLength(0);
      expect(dismissCalls(), `${s.name} should not dismiss`).toHaveLength(0);
    }
  });

  it('keeps posted: true and reports staleReviewDismissalFailures on partial dismiss failure, review read error, or thread read error', () => {
    const planPath = coveredPlanAt(19862, 'partial1', { prevRound: 2 });
    seedGh({
      postedId: 700,
      reviews: [
        crReview(301, ledgerReviewBody(1, true)),
        crReview(302, ledgerReviewBody(2, true)),
      ],
      failDismissIds: new Set([302]),
    });

    runSubmit(
      submitArgs({
        commit_id: 'partial1',
        comments: [],
        state: {
          planPath,
          suggestionsDiscarded: 1,
          modelId: 'deepseek-v4.1-flash',
        },
      }),
      '0.30.0',
      { attribution: true },
    );

    expect(stdoutJson()).toMatchObject({
      posted: true,
      staleReviewsDismissed: 1,
      staleReviewDismissalFailures: 1,
    });
    expect(stderrText()).toContain(
      'WARNING: dismissing superseded review 302 failed',
    );

    clearSpies();
    seedGh({ postedId: 701, failReviewRead: true });

    runSubmit(
      submitArgs({
        commit_id: 'readerr1',
        comments: [],
        state: {
          planPath,
          suggestionsDiscarded: 1,
          modelId: 'deepseek-v4.1-flash',
        },
      }),
      '0.30.0',
      { attribution: true },
    );

    expect(stdoutJson()).toMatchObject({
      posted: true,
      staleReviewDismissalFailures: 1,
    });
    expect(stdoutJson().staleReviewsDismissed).toBeUndefined();
    expect(stderrText()).toContain(
      'WARNING: stale CHANGES_REQUESTED review check failed',
    );

    clearSpies();
    seedGh({
      postedId: 702,
      reviews: [crReview(301, ledgerReviewBody(1, true))],
      failThreadRead: true,
    });

    runSubmit(
      submitArgs({
        commit_id: 'threaderr1',
        comments: [],
        state: {
          planPath,
          suggestionsDiscarded: 1,
          modelId: 'deepseek-v4.1-flash',
        },
      }),
      '0.30.0',
      { attribution: true },
    );

    expect(dismissCalls()).toHaveLength(0);
    expect(stdoutJson()).toMatchObject({
      posted: true,
      staleReviewDismissalFailures: 1,
    });
    expect(stdoutJson().staleReviewsDismissed).toBeUndefined();
  });
});
