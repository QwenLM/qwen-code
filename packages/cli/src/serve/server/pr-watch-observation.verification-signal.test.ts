/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  detectPrTransitions,
  type PrWatchObservation,
} from './pr-watch-observation.js';
import { parsePrWatchState, type PrWatchIdentity } from './pr-watch-store.js';

const IDENTITY: PrWatchIdentity = {
  host: 'github.com',
  repo: 'owner/repo',
  number: 42,
};
const T0 = '2026-12-19T00:00:00.000Z';
const T1 = '2026-12-19T00:01:00.000Z';
const T2 = '2026-12-19T00:02:00.000Z';

function makeObservation(
  overrides: Partial<PrWatchObservation> = {},
): PrWatchObservation {
  return {
    state: 'open',
    headSha: 'abc1234deadbeef',
    checks: 'passing',
    mergeable: 'mergeable',
    checkEntries: [{ name: 'unit', status: 'success', required: true }],
    ...overrides,
  };
}

function failedVerification(
  headSha: string,
  updatedAt: string,
): NonNullable<PrWatchObservation['verification']> {
  return { status: 'failed', reason: 'blocked', headSha, updatedAt };
}

function tick(
  state: Parameters<typeof detectPrTransitions>[1],
  verification: PrWatchObservation['verification'],
  at: string,
  headSha = 'abc1234deadbeef',
) {
  return detectPrTransitions(
    IDENTITY,
    state,
    makeObservation({
      headSha,
      ...(verification ? { verification } : {}),
    }),
    at,
  );
}

describe('detectPrTransitions verification-failed end-to-end wiring', () => {
  it('emits ci_failure once when current-head verification transitions to failed and deduplicates across disk round-trip', () => {
    const baseline = tick(
      undefined,
      { status: 'running', headSha: 'abc1234', updatedAt: T0 },
      T0,
    );
    expect(baseline.transitions).toHaveLength(0);

    const failedTick = tick(
      baseline.state,
      failedVerification('abc1234', T1),
      T1,
    );
    expect(failedTick.transitions).toHaveLength(1);
    expect(failedTick.transitions[0]?.type).toBe('ci_failure');
    expect(failedTick.transitions[0]?.key).toBe(
      'pr-state:owner/repo#42:ci_failure:verification:abc1234deadbeef',
    );
    expect(failedTick.transitions[0]?.summary).toContain(
      'sandboxed verification failed (blocked)',
    );

    const persisted = parsePrWatchState(
      JSON.parse(JSON.stringify(failedTick.state)),
      IDENTITY,
    );
    expect(persisted).not.toBeNull();
    expect(persisted?.evalState?.verification).toMatchObject({
      status: 'failed',
      headSha: 'abc1234',
    });
    expect(persisted?.evalState?.verificationFailureReportedHeadSha).toBe(
      'abc1234deadbeef',
    );
    expect(persisted?.evalState?.verificationFailureReportedHeads).toEqual([
      'abc1234deadbeef',
    ]);

    const repeatTick = tick(persisted!, failedVerification('abc1234', T2), T2);
    expect(repeatTick.transitions).toHaveLength(0);

    const headBTick = tick(
      repeatTick.state,
      failedVerification('feedface9', T2),
      T2,
      'feedface9',
    );
    expect(
      headBTick.transitions.filter(
        (transition) => transition.type === 'ci_failure',
      ),
    ).toHaveLength(1);
    const persistedB = parsePrWatchState(
      JSON.parse(JSON.stringify(headBTick.state)),
      IDENTITY,
    );
    expect(persistedB?.evalState?.verificationFailureReportedHeads).toEqual([
      'abc1234deadbeef',
      'feedface9',
    ]);
    const backToATick = tick(
      persistedB!,
      failedVerification('abc1234', T2),
      T2,
    );
    expect(
      backToATick.transitions.filter(
        (transition) => transition.type === 'ci_failure',
      ),
    ).toHaveLength(0);
  });

  it('ignores stale-head verification failures', () => {
    const baseline = tick(undefined, undefined, T0, 'newhead9999');
    const staleTick = tick(
      baseline.state,
      failedVerification('oldhead1111', T1),
      T1,
      'newhead9999',
    );
    expect(staleTick.transitions).toHaveLength(0);
  });

  it('sanitizes oversized/control-character verification reasons so evalState remains parseable on disk round-trip', () => {
    const baseline = tick(undefined, undefined, T0);
    const failedTick = tick(
      baseline.state,
      {
        status: 'failed',
        reason: `bad\u0007\nreason ${'x'.repeat(400)}` as NonNullable<
          PrWatchObservation['verification']
        >['reason'],
        headSha: 'abc1234',
        updatedAt: T1,
      },
      T1,
    );
    expect(failedTick.transitions).toHaveLength(1);
    const evalSummary = failedTick.state.evalState?.verification?.summary ?? '';
    expect(evalSummary.length).toBeGreaterThan(0);
    expect(evalSummary.length).toBeLessThanOrEqual(256);
    expect(evalSummary).not.toMatch(/\p{Cc}/u);

    // Strip the synthetic invalid top-level reason to verify parseEvalState accepts the sanitized evalState.
    const serialized = JSON.parse(JSON.stringify(failedTick.state));
    delete serialized.verification;
    const persisted = parsePrWatchState(serialized, IDENTITY);
    expect(persisted?.evalState?.verification?.status).toBe('failed');
    expect(persisted?.evalState?.verification?.summary).toBe(evalSummary);

    // Store bounds: 256-char summary accepted, 257-char summary and 65-char status rejected.
    const mutated = (mutate: (state: typeof serialized) => void) => {
      const copy = JSON.parse(JSON.stringify(serialized));
      mutate(copy);
      return parsePrWatchState(copy, IDENTITY);
    };
    expect(
      mutated((s) => {
        s.evalState.verification.summary = 's'.repeat(256);
      })?.evalState?.verification?.summary?.length,
    ).toBe(256);
    expect(
      mutated((s) => {
        s.evalState.verification.summary = 's'.repeat(257);
      }),
    ).toBeNull();
    expect(
      mutated((s) => {
        s.evalState.verification.status = 'f'.repeat(65);
      }),
    ).toBeNull();
  });
});
