/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isValidSessionPrCommentActivity,
  isValidSessionPrVerification,
  readSessionPrsDetailed,
  sameSessionPrActivity,
  SESSION_PR_COMMENT_EXCERPT_MAX_LENGTH,
  updateSessionPrStates,
  upsertSessionPr,
  type SessionPrActivity,
  type SessionPrVerification,
} from './session-pr-service.js';

const HEAD_A = 'a'.repeat(40);
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-pr-verif-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fsp.rm(dir, { recursive: true, force: true })),
  );
});

describe('session-pr-service excerpt and verification validation', () => {
  const baseVerification: SessionPrVerification = {
    status: 'failed',
    reason: 'flaky',
    headSha: HEAD_A,
    assertionsPassed: 4,
    assertionsFailed: 1,
    assertionsTotal: 5,
    updatedAt: '2026-12-13T01:00:00Z',
    commentId: 'IC_1',
  };

  it('validates comment excerpts for length, whitespace, control chars, and bidi overrides', () => {
    expect(
      isValidSessionPrCommentActivity({
        id: 'IC_1',
        createdAt: '2026-12-13T01:00:00Z',
        author: 'alice',
        excerpt: 'x'.repeat(SESSION_PR_COMMENT_EXCERPT_MAX_LENGTH),
      }),
    ).toBe(true);
    expect(
      isValidSessionPrCommentActivity({
        id: 'IC_1',
        createdAt: '2026-12-13T01:00:00Z',
        excerpt: 'x'.repeat(SESSION_PR_COMMENT_EXCERPT_MAX_LENGTH + 1),
      }),
    ).toBe(false);
    expect(
      isValidSessionPrCommentActivity({
        id: 'IC_1',
        createdAt: '2026-12-13T01:00:00Z',
        excerpt: '   ',
      }),
    ).toBe(false);
    for (const bad of [
      'line1\nline2',
      'hello\u0007world',
      'hello\u202eworld',
      'hello\u200bworld',
      'hello\u2066world',
      'hello\ufeffworld',
    ]) {
      expect(
        isValidSessionPrCommentActivity({
          id: 'IC_1',
          createdAt: '2026-12-13T01:00:00Z',
          excerpt: bad,
        }),
      ).toBe(false);
    }
  });

  it('validates verification closed enums, headSha, assertion consistency, updatedAt, and commentId', () => {
    expect(isValidSessionPrVerification(baseVerification)).toBe(true);
    expect(
      isValidSessionPrVerification({
        status: 'running',
        updatedAt: '2026-12-13T01:00:00Z',
      }),
    ).toBe(true);
    expect(
      isValidSessionPrVerification({
        ...baseVerification,
        status: 'unknown',
      }),
    ).toBe(false);
    expect(
      isValidSessionPrVerification({
        ...baseVerification,
        reason: 'free_text',
      }),
    ).toBe(false);
    expect(
      isValidSessionPrVerification({
        ...baseVerification,
        headSha: 'not-hex',
      }),
    ).toBe(false);
    // Inconsistent sum
    expect(
      isValidSessionPrVerification({
        ...baseVerification,
        assertionsTotal: 6,
      }),
    ).toBe(false);
    // Partial assertion triple
    expect(
      isValidSessionPrVerification({
        status: 'passed',
        assertionsPassed: 3,
        updatedAt: '2026-12-13T01:00:00Z',
      }),
    ).toBe(false);
    // Negative or non-integer
    expect(
      isValidSessionPrVerification({
        ...baseVerification,
        assertionsPassed: -1,
        assertionsFailed: 1,
        assertionsTotal: 0,
      }),
    ).toBe(false);
    expect(
      isValidSessionPrVerification({
        ...baseVerification,
        assertionsPassed: 1.5,
        assertionsFailed: 0.5,
        assertionsTotal: 2,
      }),
    ).toBe(false);
    // Invalid commentId control char
    expect(
      isValidSessionPrVerification({
        ...baseVerification,
        commentId: 'IC_1\nforged',
      }),
    ).toBe(false);
  });

  it('treats excerpt-only or verification-only changes as unequal in sameSessionPrActivity and rewrites the sidecar', async () => {
    const dir = await makeTempDir();
    const prPath = path.join(dir, 's1.pr.json');
    const prUrl = 'https://github.com/QwenLM/qwen-code/pull/20300';
    await upsertSessionPr(prPath, { number: 20300, url: prUrl, state: 'open' });

    const baseActivity: SessionPrActivity = {
      observedAt: '2026-12-13T01:00:00Z',
      commentsObservedAt: '2026-12-13T01:00:00Z',
      headSha: HEAD_A,
      latestComment: {
        id: 'IC_1',
        createdAt: '2026-12-13T01:00:00Z',
        author: 'qwen-code-review-bot',
        excerpt: 'Sandboxed verification is running',
      },
      verification: {
        status: 'running',
        headSha: HEAD_A,
        updatedAt: '2026-12-13T01:00:00Z',
        commentId: 'IC_1',
      },
    };
    const excerptChanged: SessionPrActivity = {
      ...baseActivity,
      latestComment: {
        ...baseActivity.latestComment!,
        excerpt: 'Sandboxed verification: not passed',
      },
    };
    const verificationChanged: SessionPrActivity = {
      ...baseActivity,
      verification: baseVerification,
    };

    expect(sameSessionPrActivity(baseActivity, { ...baseActivity })).toBe(true);
    expect(sameSessionPrActivity(baseActivity, excerptChanged)).toBe(false);
    expect(sameSessionPrActivity(baseActivity, verificationChanged)).toBe(
      false,
    );

    expect(
      await updateSessionPrStates(
        prPath,
        new Map([
          [20300, { url: prUrl, state: 'open', activity: baseActivity }],
        ]),
      ),
    ).toBe(1);
    expect(
      await updateSessionPrStates(
        prPath,
        new Map([
          [20300, { url: prUrl, state: 'open', activity: verificationChanged }],
        ]),
      ),
    ).toBe(1);

    const read = await readSessionPrsDetailed(prPath);
    expect(read.status).toBe('ok');
    if (read.status === 'ok') {
      expect(read.prs[0]?.activity?.verification).toEqual(baseVerification);
      expect(read.prs[0]?.activity?.latestComment?.excerpt).toBe(
        'Sandboxed verification is running',
      );
    }
  });

  it('drops a malformed verification snapshot on read while keeping the PR binding intact', async () => {
    const dir = await makeTempDir();
    const prPath = path.join(dir, 'corrupt.pr.json');
    await fsp.writeFile(
      prPath,
      JSON.stringify({
        prs: [
          {
            number: 20301,
            url: 'https://github.com/QwenLM/qwen-code/pull/20301',
            createdAt: '2026-12-13T01:00:00Z',
            state: 'open',
            activity: {
              observedAt: '2026-12-13T01:00:00Z',
              verification: {
                status: 'failed',
                assertionsPassed: 3,
                assertionsFailed: 1,
                assertionsTotal: 99,
                updatedAt: '2026-12-13T01:00:00Z',
              },
            },
          },
        ],
      }),
      'utf8',
    );
    const read = await readSessionPrsDetailed(prPath);
    expect(read.status).toBe('ok');
    if (read.status === 'ok') {
      expect(read.prs[0]?.number).toBe(20301);
      expect(read.prs[0]?.activity).toBeUndefined();
      expect(read.droppedSnapshots?.[0]?.fields).toContain('activity');
    }
  });
});
