/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseLedger } from './lib/ledger.js';

const ghMock = vi.hoisted(() =>
  vi.fn((_payload: string, ..._rest: string[]) => ''),
);
const ghApiMock = vi.hoisted(() => vi.fn((_path: string): unknown => null));
const ghRawMock = vi.hoisted(() => vi.fn((..._args: string[]) => ''));
const ghViewMock = vi.hoisted(() => vi.fn((..._args: string[]) => ''));
const currentUserMock = vi.hoisted(() => vi.fn(() => 'qwen-bot'));
const aoneSubmitMock = vi.hoisted(() => vi.fn());

vi.mock('./lib/gh.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lib/gh.js')>();
  return {
    ...actual,
    ghWithInput: ghMock,
    ghApi: ghApiMock,
    ghRaw: ghRawMock,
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

let dir: string;
let savedCwd: string;
let seq = 0;

function writeFixture(name: string, value: unknown): string {
  const p = join(dir, name);
  writeFileSync(p, typeof value === 'string' ? value : JSON.stringify(value));
  return p;
}

function forkDraft(over: Record<string, unknown> = {}) {
  return {
    commit_id: 'a'.repeat(40),
    comments: [
      { path: 'a.ts', line: 12, body: '**[Suggestion]** Drops the error.' },
    ],
    state: { suggestionsDiscarded: 0, modelId: 'qwen3.7-max' },
    ...over,
  };
}

function submitArgs(over: Record<string, unknown> = {}) {
  return {
    pr: 42,
    repo: 'acme/app',
    review: writeFixture(`review-${seq++}.json`, forkDraft()),
    host: 'github.com',
    skillArgs: undefined,
    userAuthorized: true,
    commentOnly: true,
    dryRun: false,
    ...over,
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'review-submit-anchor-recovery-'));
  savedCwd = process.cwd();
  process.chdir(dir);
  ghMock.mockReset();
  ghMock.mockImplementation(() => '');
  ghApiMock.mockReset();
  ghRawMock.mockReset();
  ghViewMock.mockReset();
  writeStdoutSpy.mockClear();
  writeStderrSpy.mockClear();
  process.exitCode = undefined;
  vi.stubEnv('GITHUB_ACTIONS', 'true');
});

afterEach(() => {
  vi.unstubAllEnvs();
  process.chdir(savedCwd);
  rmSync(dir, { recursive: true, force: true });
  process.exitCode = undefined;
});

describe('COMMENT-only HTTP 422 anchor recovery and carried-ID accounting', () => {
  it('does not miscount pre-prefixed current-round IDs as carried and recovers from HTTP 422 via re-compose (#19377)', () => {
    const reviewedCommit = 'a'.repeat(40);
    const baseCommit = 'b'.repeat(40);
    const snapshot = {
      state: 'open',
      base: { sha: baseCommit },
      head: { sha: reviewedCommit },
      changed_files: 1,
      additions: 2,
      deletions: 1,
    };
    const diff = [
      'diff --git a/dropdown.tsx b/dropdown.tsx',
      '--- a/dropdown.tsx',
      '+++ b/dropdown.tsx',
      '@@ -170,2 +173,3 @@',
      ' keep',
      '-old',
      '+new1',
      '+new2',
    ].join('\n');
    ghApiMock.mockReturnValueOnce(snapshot).mockReturnValueOnce(snapshot);
    ghRawMock.mockReturnValueOnce(diff);
    const rejected = Object.assign(
      new Error('gh: Unprocessable Entity (HTTP 422)'),
      { stderr: 'gh: Unprocessable Entity (HTTP 422)\n' },
    );
    ghMock
      .mockImplementationOnce(() => {
        throw rejected;
      })
      .mockReturnValueOnce(JSON.stringify({ id: 501 }));

    const prevReviews = writeFixture(
      `prev-reviews-${seq++}.json`,
      JSON.stringify([
        {
          id: 101,
          submitted_at: '2026-12-01T00:00:00Z',
          body: 'Round 1.\n\n<!-- qwen-review-ledger {"v":1,"round":1,"findings":[{"id":"R1-1","sev":"S","file":"dropdown.tsx","line":173,"title":"Old finding."}]} -->',
        },
      ]),
    );

    runSubmit(
      submitArgs({
        prevReviews,
        review: writeFixture(
          `review-${seq++}.json`,
          forkDraft({
            commit_id: reviewedCommit,
            comments: [
              {
                path: 'dropdown.tsx',
                line: 174,
                body: '**[Suggestion]** R1-1: (fix-induced) Follow-up issue.',
              },
              {
                path: 'dropdown.tsx',
                line: 175,
                body: '**[Suggestion]** R2-1: Valid in-hunk finding.',
              },
              {
                path: 'dropdown.tsx',
                line: 211,
                body: '**[Suggestion]** R2-2: Out-of-hunk suggestion text.',
              },
            ],
            state: {
              suggestionsDiscarded: 0,
              convergence: { fresh: 3, induced: 1 },
              modelId: 'qwen3.7-max',
            },
          }),
        ),
      }),
    );

    expect(process.exitCode).toBeUndefined();
    expect(ghMock).toHaveBeenCalledTimes(2);
    const sent = JSON.parse(ghMock.mock.calls[1][0] as string);
    expect(sent.event).toBe('COMMENT');
    expect(sent.commit_id).toBe(reviewedCommit);
    expect(sent.comments).toHaveLength(2);
    expect(sent.comments.map((c: { line: number }) => c.line)).toEqual([
      174, 175,
    ]);
    // Suggestion prose must never enter the review body (autofix safety), and
    // composeReview renders the canonical discarded-Suggestions disclosure.
    expect(sent.body).not.toContain('Out-of-hunk suggestion text.');
    expect(sent.body).toContain(
      '1 Suggestion-level finding(s) could not be anchored to a changed line and were dropped',
    );
    const ledger = parseLedger(sent.body);
    expect(ledger?.posted).toBe(2);
    expect(ledger?.findings.map((f) => f.id)).toEqual(['R1-1', 'R2-1']);

    const stderr = writeStderrSpy.mock.calls.map((c) => String(c[0])).join('');
    // Pre-prefixed R2-1/R2-2 are fresh round-2 findings, not carried ones.
    expect(stderr).not.toContain('re-posts');
    expect(stderr).toContain('recovered from HTTP 422');

    expect(
      JSON.parse(String(writeStdoutSpy.mock.calls.at(-1)?.[0])),
    ).toMatchObject({
      posted: true,
      inlineComments: 2,
      anchorsRelocated: 0,
      anchorsDiscarded: 1,
    });
  });

  it.each([true, false])(
    're-composes relocated Criticals and dropped Suggestions on 422 (attribution=%s)',
    (attribution) => {
      const reviewedCommit = 'a'.repeat(40);
      const baseCommit = 'b'.repeat(40);
      const snapshot = {
        state: 'open',
        base: { sha: baseCommit },
        head: { sha: reviewedCommit },
        changed_files: 1,
        additions: 1,
        deletions: 1,
      };
      const diff = [
        'diff --git a/a.ts b/a.ts',
        '--- a/a.ts',
        '+++ b/a.ts',
        '@@ -40 +40 @@',
        '-old',
        '+replacement',
      ].join('\n');
      ghApiMock.mockReturnValueOnce(snapshot).mockReturnValueOnce(snapshot);
      ghRawMock.mockReturnValueOnce(diff);
      ghMock
        .mockImplementationOnce(() => {
          throw Object.assign(new Error('422'), {
            stderr: 'gh: Unprocessable Entity (HTTP 422)\n',
          });
        })
        .mockReturnValueOnce(JSON.stringify({ id: 502 }));

      runSubmit(
        submitArgs({
          review: writeFixture(
            `review-${seq++}.json`,
            forkDraft({
              commit_id: reviewedCommit,
              comments: [
                {
                  path: 'a.ts',
                  line: 12,
                  side: 'LEFT',
                  body: '**[Critical]** Corrupts persisted state.',
                },
                {
                  path: 'a.ts',
                  line: 14,
                  body: '**[Suggestion]** Out-of-hunk suggestion.',
                },
              ],
              state: { suggestionsDiscarded: 1, modelId: 'qwen3.7-max' },
            }),
          ),
        }),
        '0.29.6',
        { attribution },
      );

      expect(ghMock).toHaveBeenCalledTimes(2);
      const sent = JSON.parse(ghMock.mock.calls[1][0] as string);
      expect(sent.comments).toEqual([]);
      expect(sent.body).not.toContain('Suggestions are inline.');
      expect(sent.body).not.toContain('Out-of-hunk suggestion.');
      expect(sent.body).toContain(
        'Corrupts persisted state. — a.ts:12 (old side)',
      );
      expect(sent.body).toContain(
        '2 Suggestion-level finding(s) could not be anchored',
      );
      expect(/^\*\*\[Critical\]\*\*/.test(sent.body)).toBe(attribution);
      const ledger = parseLedger(sent.body);
      expect(ledger?.posted).toBe(0);
      expect(ledger?.findings).toHaveLength(1);
      expect(ledger?.findings[0]).toMatchObject({
        sev: 'C',
        file: '(body)',
      });
    },
  );

  it('keeps the description and fix-side sentences of a relocated Critical', () => {
    const reviewedCommit = 'a'.repeat(40);
    const baseCommit = 'b'.repeat(40);
    const snapshot = {
      state: 'open',
      base: { sha: baseCommit },
      head: { sha: reviewedCommit },
      changed_files: 1,
      additions: 1,
      deletions: 1,
    };
    const diff = [
      'diff --git a/dropdown.tsx b/dropdown.tsx',
      '--- a/dropdown.tsx',
      '+++ b/dropdown.tsx',
      '@@ -40 +40 @@',
      '-old',
      '+replacement',
    ].join('\n');
    ghApiMock.mockReturnValueOnce(snapshot).mockReturnValueOnce(snapshot);
    ghRawMock.mockReturnValueOnce(diff);
    ghMock
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('422'), {
          stderr: 'gh: Unprocessable Entity (HTTP 422)\n',
        });
      })
      .mockReturnValueOnce(JSON.stringify({ id: 503 }));

    runSubmit(
      submitArgs({
        review: writeFixture(
          `review-${seq++}.json`,
          forkDraft({
            commit_id: reviewedCommit,
            comments: [
              {
                path: 'dropdown.tsx',
                line: 211,
                body: [
                  '**[Critical]** Selection state leaks across rows.',
                  'Closing the menu keeps the old row selected.',
                  '',
                  'Witness:',
                  '```',
                  'FAIL selection.test.tsx',
                  '```',
                  '',
                  '```suggestion',
                  'SECRET_SUGGESTION_CODE_XYZ',
                  '```',
                  '',
                  'Fix constraint: keep `MAX_ROWS = 50` at `dropdown.tsx:12`.',
                  'Fix witness: remove the guard and `dropdown` reds.',
                  '',
                  '_— qwen3.7-max via Qwen Code /review_',
                ].join('\n'),
              },
            ],
            state: { suggestionsDiscarded: 0, modelId: 'qwen3.7-max' },
          }),
        ),
      }),
      '0.29.6',
      { attribution: true },
    );

    expect(ghMock).toHaveBeenCalledTimes(2);
    const sent = JSON.parse(ghMock.mock.calls[1][0] as string);
    expect(sent.comments).toEqual([]);
    // The relocated entry is the finding's sole published copy, so the
    // description continuation survives beside the claim, and the fix
    // witness still closes the entry ahead of the attribution — with the
    // constraint before it, as posting.md orders the two.
    expect(sent.body).toContain(
      'Selection state leaks across rows. ' +
        'Closing the menu keeps the old row selected. ' +
        'Fix constraint: keep `MAX_ROWS = 50` at `dropdown.tsx:12`. ' +
        'Fix witness: remove the guard and `dropdown` reds. ' +
        '— dropdown.tsx:211',
    );
    // The fenced blocks the one-line channel cannot carry stay out of the
    // body, and so does the label that introduced the dropped witness.
    expect(sent.body).not.toContain('SECRET_SUGGESTION_CODE_XYZ');
    expect(sent.body).not.toContain('FAIL selection.test.tsx');
    expect(sent.body).not.toContain('Witness: Fix constraint');
  });

  it('recovers moved anchors even in salvage mode when PR head has moved past commit_id', () => {
    const reviewedCommit = 'a'.repeat(40);
    const newerHead = 'c'.repeat(40);
    const baseCommit = 'b'.repeat(40);
    ghApiMock.mockReturnValueOnce({
      state: 'open',
      base: { sha: baseCommit },
      head: { sha: newerHead },
      changed_files: 5,
      additions: 50,
      deletions: 10,
    });
    ghRawMock.mockReturnValueOnce(
      [
        'diff --git a/a.ts b/a.ts',
        '--- a/a.ts',
        '+++ b/a.ts',
        '@@ -40 +40 @@',
        '-old',
        '+replacement',
      ].join('\n'),
    );
    ghMock
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('422'), {
          stderr: 'gh: Unprocessable Entity (HTTP 422)\n',
        });
      })
      .mockReturnValueOnce(JSON.stringify({ id: 503 }));

    runSubmit(
      submitArgs({
        review: writeFixture(
          `review-${seq++}.json`,
          forkDraft({
            commit_id: reviewedCommit,
            comments: [
              {
                path: 'a.ts',
                line: 40,
                body: '**[Suggestion]** Valid comment.',
              },
              {
                path: 'a.ts',
                line: 99,
                body: '**[Suggestion]** Outside hunk on reviewed commit.',
              },
            ],
          }),
        ),
      }),
    );

    expect(ghMock).toHaveBeenCalledTimes(2);
    const sent = JSON.parse(ghMock.mock.calls[1][0] as string);
    expect(sent.comments).toHaveLength(1);
    expect(sent.comments[0].line).toBe(40);
    // Only one PR metadata read needed when head already differs.
    expect(ghApiMock).toHaveBeenCalledTimes(1);
  });

  it('fails closed without retrying on malformed side or unproven absent-file anchors', () => {
    const reviewedCommit = 'a'.repeat(40);
    const baseCommit = 'b'.repeat(40);
    const err422 = Object.assign(new Error('422'), {
      stderr: 'gh: Unprocessable Entity (HTTP 422)\n',
    });

    ghMock.mockImplementationOnce(() => {
      throw err422;
    });
    expect(() =>
      runSubmit(
        submitArgs({
          review: writeFixture(
            `review-${seq++}.json`,
            forkDraft({
              commit_id: reviewedCommit,
              comments: [
                {
                  path: 'a.ts',
                  line: 12,
                  side: 'UP',
                  body: '**[Suggestion]** Bad side.',
                },
              ],
            }),
          ),
        }),
      ),
    ).toThrow(err422);
    expect(ghApiMock).not.toHaveBeenCalled();

    ghApiMock.mockReturnValueOnce({
      state: 'open',
      base: { sha: baseCommit },
      head: { sha: 'c'.repeat(40) },
      changed_files: 2,
      additions: 1,
      deletions: 1,
    });
    ghRawMock.mockReturnValueOnce(
      [
        'diff --git a/other.ts b/other.ts',
        '--- a/other.ts',
        '+++ b/other.ts',
        '@@ -1 +1 @@',
        '-a',
        '+b',
      ].join('\n'),
    );
    ghMock.mockImplementationOnce(() => {
      throw err422;
    });
    expect(() =>
      runSubmit(
        submitArgs({
          review: writeFixture(
            `review-${seq++}.json`,
            forkDraft({
              commit_id: reviewedCommit,
              comments: [
                {
                  path: 'unseen.ts',
                  line: 12,
                  body: '**[Suggestion]** Might be truncated.',
                },
              ],
            }),
          ),
        }),
      ),
    ).toThrow(err422);
    expect(ghMock).toHaveBeenCalledTimes(2);
    expect(
      writeStderrSpy.mock.calls.map((c) => String(c[0])).join(''),
    ).toContain('no inline comment was proven outside the diff');
  });

  it('maps 422 invalid post indices through floorKeptIndices when severity floor drops earlier comments (#20923)', () => {
    const reviewedCommit = 'a'.repeat(40);
    const baseCommit = 'b'.repeat(40);
    const snapshot = {
      state: 'open',
      base: { sha: baseCommit },
      head: { sha: reviewedCommit },
      changed_files: 1,
      additions: 2,
      deletions: 1,
    };
    const diff = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ a/a.ts',
      '@@ -40,2 +40,3 @@',
      ' keep',
      '-old',
      '+new1',
      '+new2',
    ].join('\n');
    ghApiMock.mockReturnValueOnce(snapshot).mockReturnValueOnce(snapshot);
    ghRawMock.mockReturnValueOnce(diff);
    ghMock
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('422'), {
          stderr: 'gh: Unprocessable Entity (HTTP 422)\n',
        });
      })
      .mockReturnValueOnce(JSON.stringify({ id: 504 }));

    runSubmit(
      submitArgs({
        review: writeFixture(
          `review-${seq++}.json`,
          forkDraft({
            commit_id: reviewedCommit,
            comments: [
              {
                path: 'a.ts',
                line: 40,
                body: '**[Suggestion]** Floor-dropped suggestion ahead of criticals.',
              },
              {
                path: 'a.ts',
                line: 41,
                body: '**[Critical]** Valid in-hunk critical that must stay inline.',
              },
              {
                path: 'a.ts',
                line: 99,
                body: '**[Critical]** Out-of-hunk critical that triggers 422.',
              },
              {
                path: 'a.ts',
                line: 42,
                body: '**[Critical]** Second valid in-hunk critical.',
              },
            ],
            state: {
              severityFloor: 'critical',
              suggestionsDiscarded: 0,
              modelId: 'qwen3.7-max',
            },
          }),
        ),
      }),
    );

    expect(process.exitCode).toBeUndefined();
    expect(ghMock).toHaveBeenCalledTimes(2);

    const firstSent = JSON.parse(ghMock.mock.calls[0][0] as string);
    expect(firstSent.comments.map((c: { line: number }) => c.line)).toEqual([
      41, 99, 42,
    ]);

    const sent = JSON.parse(ghMock.mock.calls[1][0] as string);
    expect(sent.event).toBe('COMMENT');
    expect(sent.comments).toHaveLength(2);
    expect(sent.comments.map((c: { line: number }) => c.line)).toEqual([
      41, 42,
    ]);
    const inlineBodies = sent.comments
      .map((c: { body: string }) => c.body)
      .join('\n');
    expect(inlineBodies).toContain(
      'Valid in-hunk critical that must stay inline.',
    );
    expect(inlineBodies).toContain('Second valid in-hunk critical.');
    expect(inlineBodies).not.toContain(
      'Out-of-hunk critical that triggers 422.',
    );
    expect(inlineBodies).not.toContain(
      'Floor-dropped suggestion ahead of criticals.',
    );

    expect(sent.body).toContain(
      'Out-of-hunk critical that triggers 422. — a.ts:99',
    );
    expect(sent.body).not.toContain(
      'Valid in-hunk critical that must stay inline. — a.ts:41',
    );
    expect(sent.body).toContain('Floor-dropped suggestion ahead of criticals.');

    const ledger = parseLedger(sent.body);
    expect(ledger?.posted).toBe(2);
    expect(
      ledger?.findings.map((f) => ({ sev: f.sev, file: f.file, line: f.line })),
    ).toEqual([
      { sev: 'C', file: 'a.ts', line: 41 },
      { sev: 'C', file: 'a.ts', line: 42 },
      { sev: 'C', file: '(body)', line: undefined },
    ]);

    expect(
      JSON.parse(String(writeStdoutSpy.mock.calls.at(-1)?.[0])),
    ).toMatchObject({
      posted: true,
      inlineComments: 2,
      floorEnforced: 1,
      anchorsRelocated: 1,
      anchorsDiscarded: 0,
    });
  });

  it('rethrows a non-422 publication failure without attempting anchor recovery', () => {
    const forbidden = Object.assign(new Error('403'), {
      stderr:
        'gh: Resource not accessible by personal access token (HTTP 403)\n',
    });
    ghMock.mockImplementationOnce(() => {
      throw forbidden;
    });

    expect(() => runSubmit(submitArgs())).toThrow(forbidden);
    expect(ghMock).toHaveBeenCalledTimes(1);
    expect(ghApiMock).not.toHaveBeenCalled();
    expect(ghRawMock).not.toHaveBeenCalled();
    expect(
      writeStderrSpy.mock.calls.map((c) => String(c[0])).join(''),
    ).not.toContain('anchor recovery');
  });
});
