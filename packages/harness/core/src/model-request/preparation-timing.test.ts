/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { RequestPreparationTiming } from './preparation-timing.js';

describe('first request preparation timing', () => {
  it('counts overlapping readiness waits once and clips them at agent start', async () => {
    let now = 0;
    const timing = new RequestPreparationTiming(0, () => now);
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    now = 10;
    const first = timing.waitForReady(() => new Promise<void>(resolve => { releaseFirst = resolve; }));
    now = 20;
    const second = timing.waitForReady(() => new Promise<void>(resolve => { releaseSecond = resolve; }));
    now = 30;
    releaseFirst();
    await first;
    now = 40;
    timing.markAgentStart();
    now = 50;
    releaseSecond();
    await second;
    timing.markTransportStart('first');
    now = 60;
    timing.markNetworkDispatch('first');
    expect(JSON.parse(timing.toJSON('first')!)).toEqual({
      version: 2, ready_wait_ms: 30, input_prepare_ms: 10,
      request_prepare_ms: 10, transport_prepare_ms: 10,
    });
  });

  it('omits invalid timing boundaries rather than emitting negative durations', () => {
    let now = 100;
    const timing = new RequestPreparationTiming(0, () => now);
    timing.markAgentStart();
    now = 90;
    timing.markTransportStart('first');
    expect(timing.toJSON('first')).toBeUndefined();
  });

  it('partitions the critical path and freezes dispatch across retries and later requests', async () => {
    let now = 100;
    const timing = new RequestPreparationTiming(now, () => now);
    await timing.waitForReady(async () => {
      now = 130;
    });
    now = 160;
    timing.markAgentStart();
    now = 200;
    now = 250;
    timing.markTransportStart('first');
    now = 280;
    timing.markNetworkDispatch('first');
    now = 1000;
    timing.markTransportStart('retry');
    timing.markNetworkDispatch('retry');
    timing.markNetworkDispatch('first');
    expect(JSON.parse(timing.toJSON('first')!)).toEqual({
      version: 2,
      ready_wait_ms: 30,
      input_prepare_ms: 30,
      request_prepare_ms: 90,
      transport_prepare_ms: 30,
    });
    expect(timing.toJSON('later')).toBeUndefined();
  });

  it('preserves zero and omits unsupported or unreached network dispatch', () => {
    const timing = new RequestPreparationTiming(0, () => 0);
    expect(timing.toJSON('first')).toBeUndefined();
    timing.markAgentStart();
    timing.markTransportStart('first');
    expect(JSON.parse(timing.toJSON('first')!)).toEqual({
      version: 2,
      ready_wait_ms: 0,
      input_prepare_ms: 0,
      request_prepare_ms: 0,
    });
  });

  it('records failed readiness waits without swallowing their error', async () => {
    let now = 0;
    const timing = new RequestPreparationTiming(now, () => now);
    const failure = new Error('cancelled');
    await expect(
      timing.waitForReady(async () => {
        now = 50;
        throw failure;
      }),
    ).rejects.toBe(failure);
    timing.markAgentStart();
    timing.markTransportStart('first');
    expect(JSON.parse(timing.toJSON('first')!).ready_wait_ms).toBe(50);
  });
});
