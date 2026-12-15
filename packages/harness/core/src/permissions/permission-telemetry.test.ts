/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Per-session permission telemetry.
 *
 * The point of these tests is the isolation, not the bookkeeping: both members
 * used to be one process-wide map, so the interesting failure is a second
 * session reading — or consuming — what the first one recorded. The counting
 * and merge rules are asserted only as far as they define that boundary.
 */

import { describe, it, expect } from 'vitest';
import { PermissionTelemetry } from './permission-telemetry.js';
import { createAskMetricsStore } from './ask-handler/permission-ask-metrics.js';
import { createPermissionCheckSeqTracker } from './permission-check-seq.js';

describe('PermissionTelemetry — check sequence', () => {
  it('numbers repeat checks on one tool call from 1', () => {
    const { checkSeq } = new PermissionTelemetry();

    expect(checkSeq.next('call-1')).toBe(1);
    expect(checkSeq.next('call-1')).toBe(2);
    expect(checkSeq.next('call-1')).toBe(3);
  });

  it('counts each tool call separately', () => {
    const { checkSeq } = new PermissionTelemetry();

    expect(checkSeq.next('call-1')).toBe(1);
    expect(checkSeq.next('call-2')).toBe(1);
    expect(checkSeq.next('call-1')).toBe(2);
  });

  it('does not let one session inherit another session sequence', () => {
    const first = new PermissionTelemetry();
    const second = new PermissionTelemetry();

    expect(first.checkSeq.next('call-1')).toBe(1);
    expect(first.checkSeq.next('call-1')).toBe(2);
    // Same tool call id, different session: the count starts over rather than
    // continuing the other session's, which is what a shared map did.
    expect(second.checkSeq.next('call-1')).toBe(1);
    expect(first.checkSeq.next('call-1')).toBe(3);
  });
});

describe('PermissionTelemetry — ask metrics', () => {
  it('merges a later record into the facts already held for that call', () => {
    const { askMetrics } = new PermissionTelemetry();

    askMetrics.record('call-1', { winnerParty: 'prompt' });
    askMetrics.record('call-1', { outcome: 'approved' });

    expect(askMetrics.peek('call-1')).toEqual({
      winnerParty: 'prompt',
      outcome: 'approved',
    });
  });

  it('ignores a record with no tool call id to key it by', () => {
    const { askMetrics } = new PermissionTelemetry();

    askMetrics.record('', { winnerParty: 'prompt' });

    expect(askMetrics.peek('')).toBeUndefined();
  });

  it('consume reads once, so a later check cannot inherit stale facts', () => {
    const { askMetrics } = new PermissionTelemetry();
    askMetrics.record('call-1', { winnerParty: 'hook' });

    expect(askMetrics.consume('call-1')).toEqual({ winnerParty: 'hook' });
    expect(askMetrics.consume('call-1')).toBeUndefined();
  });

  it('does not let one session consume another session ask facts', () => {
    const first = new PermissionTelemetry();
    const second = new PermissionTelemetry();
    first.askMetrics.record('call-1', { winnerParty: 'hook' });

    // The collision a process-wide map allowed: the same tool call id in two
    // sessions, where the second one's consume emptied the first one's entry
    // and misattributed who answered the ask.
    expect(second.askMetrics.consume('call-1')).toBeUndefined();
    expect(first.askMetrics.consume('call-1')).toEqual({ winnerParty: 'hook' });
  });

  it('clear drops everything the session recorded', () => {
    const { askMetrics } = new PermissionTelemetry();
    askMetrics.record('call-1', { winnerParty: 'prompt' });
    askMetrics.record('call-2', { winnerParty: 'recheck' });

    askMetrics.clear();

    expect(askMetrics.peek('call-1')).toBeUndefined();
    expect(askMetrics.peek('call-2')).toBeUndefined();
  });
});

describe('createAskMetricsStore', () => {
  it('evicts the oldest entry past the cap rather than growing without limit', () => {
    const store = createAskMetricsStore();
    for (let i = 0; i <= 2000; i++) {
      store.record(`call-${i}`, { winnerParty: 'prompt' });
    }

    expect(store.peek('call-0')).toBeUndefined();
    expect(store.peek('call-2000')).toEqual({ winnerParty: 'prompt' });
  });
});

describe('createPermissionCheckSeqTracker', () => {
  it('restarts a tool call count once the cap evicted it', () => {
    const tracker = createPermissionCheckSeqTracker();
    expect(tracker.next('call-0')).toBe(1);
    for (let i = 1; i <= 2000; i++) {
      tracker.next(`call-${i}`);
    }

    // Documented ceiling, not a guarantee: the cap is what keeps a long session
    // bounded, and an evicted call loses its place in the sequence.
    expect(tracker.next('call-0')).toBe(1);
  });
});
