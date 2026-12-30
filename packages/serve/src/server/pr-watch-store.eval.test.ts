/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { parsePrWatchState } from './pr-watch-store.js';

const identity = { host: 'github.com', repo: 'owner/repo', number: 42 };
const startedAt = '2026-12-16T00:00:00.000Z';
const observedAt = '2026-12-16T00:05:00.000Z';
const headSha = 'a'.repeat(40);

function evalState(overrides: Record<string, unknown> = {}) {
  return {
    startedAt,
    headSha,
    failedChecks: ['unit'],
    passed: true,
    passedChecks: ['lint'],
    owedChecks: ['advisory'],
    awaitingApproval: ['https://github.com/o/r/actions/runs/77'],
    approvalAnnounced: true,
    checksPending: true,
    checksAwaitedSince: startedAt,
    conflicting: true,
    mergeQueueRemovalId: 'MQ_1',
    ...overrides,
  };
}

function state(overrides: Record<string, unknown> = {}) {
  return {
    pr: identity,
    state: 'open',
    headSha,
    observedAt,
    awaitingApprovalChecks: ['deploy-preview'],
    awaitingApprovalChecksTotal: 2,
    evalState: evalState(),
    endedWatch: evalState({ passed: false, failedChecks: [] }),
    watchFingerprint: {
      status: `OPEN MERGEABLE ${headSha} SUCCESS:1`,
      remarks: '1 1 0',
      observedAt,
      inFlight: false,
      remarksComplete: true,
    },
    ...overrides,
  };
}

describe('pr-watch-store evaluator state schema', () => {
  it('round-trips the persisted evaluator, endedWatch, fingerprint and approval fields', () => {
    const input = state();
    expect(parsePrWatchState(input, identity)).toEqual(input);
  });

  it('accepts awaitingBaseline values and drops removed legacy comment fields', () => {
    const parsed = parsePrWatchState(
      state({
        evalState: evalState({
          awaitingBaseline: 'checks',
          // Fields from the pre-review evaluator sketch must not poison a state.
          remarksThrough: startedAt,
          remarkIds: ['IC_1'],
          wakes: 3,
          rebaseRequired: true,
        }),
      }),
      identity,
    );
    expect(parsed?.evalState).toMatchObject({
      awaitingBaseline: 'checks',
      passed: true,
      owedChecks: ['advisory'],
      awaitingApproval: ['https://github.com/o/r/actions/runs/77'],
      approvalAnnounced: true,
      mergeQueueRemovalId: 'MQ_1',
    });
    expect(parsed?.evalState).not.toHaveProperty('remarksThrough');
    expect(parsed?.evalState).not.toHaveProperty('remarkIds');
    expect(parsed?.evalState).not.toHaveProperty('wakes');
    expect(parsed?.evalState).not.toHaveProperty('rebaseRequired');
  });

  it('ignores an unexpected headSha left in a stored fingerprint', () => {
    const input = state({
      watchFingerprint: {
        status: `OPEN MERGEABLE ${headSha} SUCCESS:1`,
        remarks: '1 1 0',
        observedAt,
        inFlight: true,
        remarksComplete: false,
        headSha,
      },
    });
    const parsed = parsePrWatchState(input, identity);
    expect(parsed?.watchFingerprint).toEqual({
      status: `OPEN MERGEABLE ${headSha} SUCCESS:1`,
      remarks: '1 1 0',
      observedAt,
      inFlight: true,
      remarksComplete: false,
    });
  });

  it.each([
    [
      'a failedChecks list over the cap',
      state({
        evalState: evalState({
          failedChecks: Array.from({ length: 201 }, (_, i) => `job-${i}`),
        }),
      }),
    ],
    [
      'a passedChecks list over the cap',
      state({
        evalState: evalState({
          passedChecks: Array.from({ length: 201 }, (_, i) => `job-${i}`),
        }),
      }),
    ],
    [
      'a control character in failedChecks',
      state({ evalState: evalState({ failedChecks: ['bad\nname'] }) }),
    ],
    [
      'a failedChecks string over 512 units',
      state({ evalState: evalState({ failedChecks: ['x'.repeat(513)] }) }),
    ],
    [
      'a non-array failedChecks',
      state({ evalState: evalState({ failedChecks: 'unit' }) }),
    ],
    [
      'an invalid startedAt',
      state({ evalState: evalState({ startedAt: 'not-a-date' }) }),
    ],
    [
      'a startedAt over 64 units',
      state({
        evalState: evalState({ startedAt: `${startedAt}${' '.repeat(64)}` }),
      }),
    ],
    [
      'a non-boolean passed',
      state({ evalState: evalState({ passed: 'yes' }) }),
    ],
    [
      'a non-boolean conflicting',
      state({ evalState: evalState({ conflicting: 1 }) }),
    ],
    [
      'an unknown awaitingBaseline',
      state({ evalState: evalState({ awaitingBaseline: 'none' }) }),
    ],
    [
      'a non-array owedChecks',
      state({ evalState: evalState({ owedChecks: 'advisory' }) }),
    ],
    [
      'an invalid checksAwaitedSince',
      state({ evalState: evalState({ checksAwaitedSince: 'yesterday' }) }),
    ],
    [
      'a mergeQueueRemovalId with a control character',
      state({ evalState: evalState({ mergeQueueRemovalId: 'MQ\u0000' }) }),
    ],
    [
      'a mergeQueueRemovalId over 256 units',
      state({ evalState: evalState({ mergeQueueRemovalId: 'm'.repeat(257) }) }),
    ],
    [
      'a malformed endedWatch',
      state({ endedWatch: evalState({ passed: 'true' }) }),
    ],
    [
      'a watchFingerprint with an invalid timestamp',
      state({
        watchFingerprint: {
          status: 'OPEN',
          remarks: '0 0 0',
          observedAt: 'not-a-date',
          inFlight: false,
          remarksComplete: true,
        },
      }),
    ],
    [
      'a watchFingerprint status over 2048 units',
      state({
        watchFingerprint: {
          status: 's'.repeat(2049),
          remarks: '0 0 0',
          observedAt,
          inFlight: false,
          remarksComplete: true,
        },
      }),
    ],
    [
      'a watchFingerprint remarks value with a control character',
      state({
        watchFingerprint: {
          status: 'OPEN',
          remarks: 'bad\u0007',
          observedAt,
          inFlight: false,
          remarksComplete: true,
        },
      }),
    ],
    [
      'a non-boolean watchFingerprint inFlight',
      state({
        watchFingerprint: {
          status: 'OPEN',
          remarks: '0 0 0',
          observedAt,
          inFlight: 'false',
          remarksComplete: true,
        },
      }),
    ],
    [
      'awaitingApprovalChecks over the display cap',
      state({
        awaitingApprovalChecks: Array.from({ length: 6 }, (_, i) => `job-${i}`),
      }),
    ],
    [
      'a control character in awaitingApprovalChecks',
      state({ awaitingApprovalChecks: ['bad\njob'] }),
    ],
    [
      'awaitingApprovalChecksTotal at zero',
      state({ awaitingApprovalChecksTotal: 0 }),
    ],
    [
      'a non-integer awaitingApprovalChecksTotal',
      state({ awaitingApprovalChecksTotal: 1.5 }),
    ],
  ] as ReadonlyArray<readonly [string, Record<string, unknown>]>)(
    'rejects %s',
    (_label, input) => {
      expect(parsePrWatchState(input, identity)).toBeNull();
    },
  );
});
