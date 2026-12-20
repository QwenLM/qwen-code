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

describe('detectPrTransitions verification-failed end-to-end wiring', () => {
  it('emits ci_failure once when current-head verification transitions to failed and deduplicates across disk round-trip', () => {
    const baseline = detectPrTransitions(
      IDENTITY,
      undefined,
      makeObservation({
        verification: {
          status: 'running',
          headSha: 'abc1234',
          updatedAt: '2026-12-19T00:00:00.000Z',
        },
      }),
      '2026-12-19T00:00:00.000Z',
    );
    expect(baseline.transitions).toHaveLength(0);

    const failedTick = detectPrTransitions(
      IDENTITY,
      baseline.state,
      makeObservation({
        verification: {
          status: 'failed',
          reason: 'blocked',
          headSha: 'abc1234',
          updatedAt: '2026-12-19T00:01:00.000Z',
        },
      }),
      '2026-12-19T00:01:00.000Z',
    );
    expect(failedTick.transitions).toHaveLength(1);
    expect(failedTick.transitions[0]?.type).toBe('ci_failure');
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

    const repeatTick = detectPrTransitions(
      IDENTITY,
      persisted!,
      makeObservation({
        verification: {
          status: 'failed',
          reason: 'blocked',
          headSha: 'abc1234',
          updatedAt: '2026-12-19T00:02:00.000Z',
        },
      }),
      '2026-12-19T00:02:00.000Z',
    );
    expect(repeatTick.transitions).toHaveLength(0);
  });

  it('ignores stale-head verification failures', () => {
    const baseline = detectPrTransitions(
      IDENTITY,
      undefined,
      makeObservation({ headSha: 'newhead9999' }),
      '2026-12-19T00:00:00.000Z',
    );
    const staleTick = detectPrTransitions(
      IDENTITY,
      baseline.state,
      makeObservation({
        headSha: 'newhead9999',
        verification: {
          status: 'failed',
          reason: 'blocked',
          headSha: 'oldhead1111',
          updatedAt: '2026-12-19T00:01:00.000Z',
        },
      }),
      '2026-12-19T00:01:00.000Z',
    );
    expect(staleTick.transitions).toHaveLength(0);
  });

  it('sanitizes oversized/control-character verification reasons so evalState remains parseable on disk round-trip', () => {
    const baseline = detectPrTransitions(
      IDENTITY,
      undefined,
      makeObservation({ headSha: 'abc1234deadbeef' }),
      '2026-12-19T00:00:00.000Z',
    );
    const failedTick = detectPrTransitions(
      IDENTITY,
      baseline.state,
      makeObservation({
        headSha: 'abc1234deadbeef',
        verification: {
          status: 'failed',
          reason: `bad\u0007\nreason ${'x'.repeat(400)}` as NonNullable<
            PrWatchObservation['verification']
          >['reason'],
          headSha: 'abc1234',
          updatedAt: '2026-12-19T00:01:00.000Z',
        },
      }),
      '2026-12-19T00:01:00.000Z',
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
    const atLimit = JSON.parse(JSON.stringify(serialized));
    atLimit.evalState.verification.summary = 's'.repeat(256);
    expect(
      parsePrWatchState(atLimit, IDENTITY)?.evalState?.verification?.summary
        ?.length,
    ).toBe(256);

    const overSummary = JSON.parse(JSON.stringify(serialized));
    overSummary.evalState.verification.summary = 's'.repeat(257);
    expect(parsePrWatchState(overSummary, IDENTITY)).toBeNull();

    const overStatus = JSON.parse(JSON.stringify(serialized));
    overStatus.evalState.verification.status = 'f'.repeat(65);
    expect(parsePrWatchState(overStatus, IDENTITY)).toBeNull();
  });
});
