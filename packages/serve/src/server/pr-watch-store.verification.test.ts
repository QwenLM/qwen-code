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
  parsePrWatchState,
  readPrWatchState,
  writePrWatchState,
  type PrWatchIdentity,
  type PrWatchState,
} from './pr-watch-store.js';

const IDENTITY: PrWatchIdentity = {
  host: 'github.com',
  repo: 'QwenLM/qwen-code',
  number: 20302,
};
const HEAD_A = 'a'.repeat(40);
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fsp.rm(dir, { recursive: true, force: true })),
  );
});

describe('pr-watch-store verification and excerpt persistence', () => {
  it('round-trips latestComment.excerpt and verification through writePrWatchState/readPrWatchState', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-watch-verif-'));
    tempDirs.push(dir);
    const state: PrWatchState = {
      pr: IDENTITY,
      observedAt: '2026-12-13T01:00:00Z',
      detailObservedAt: '2026-12-13T01:00:00Z',
      commentsObservedAt: '2026-12-13T01:00:00Z',
      state: 'open',
      headSha: HEAD_A,
      checks: 'passing',
      latestComment: {
        id: 'IC_1',
        createdAt: '2026-12-13T01:00:00Z',
        author: 'qwen-code-review-bot',
        excerpt: 'Sandboxed verification: not passed — flaky tests',
      },
      verification: {
        status: 'failed',
        reason: 'flaky',
        headSha: HEAD_A,
        assertionsPassed: 4,
        assertionsFailed: 1,
        assertionsTotal: 5,
        updatedAt: '2026-12-13T01:00:00Z',
        commentId: 'IC_1',
      },
    };
    await writePrWatchState(dir, IDENTITY, state);
    const read = await readPrWatchState(dir, IDENTITY);
    expect(read.kind).toBe('state');
    if (read.kind === 'state') {
      expect(read.state.latestComment).toEqual(state.latestComment);
      expect(read.state.verification).toEqual(state.verification);
    }
  });

  it('rejects malformed excerpt or verification fields in parsePrWatchState', () => {
    const base = {
      pr: IDENTITY,
      observedAt: '2026-12-13T01:00:00Z',
    };
    expect(
      parsePrWatchState({
        ...base,
        latestComment: {
          id: 'IC_1',
          createdAt: '2026-12-13T01:00:00Z',
          excerpt: 'spoofed\u202ebidi',
        },
      }),
    ).toBeNull();
    expect(
      parsePrWatchState({
        ...base,
        verification: {
          status: 'failed',
          assertionsPassed: 2,
          assertionsFailed: 2,
          assertionsTotal: 5,
          updatedAt: '2026-12-13T01:00:00Z',
        },
      }),
    ).toBeNull();
    expect(
      parsePrWatchState({
        ...base,
        verification: {
          status: 'bad_status',
          updatedAt: '2026-12-13T01:00:00Z',
        },
      }),
    ).toBeNull();
  });
});
