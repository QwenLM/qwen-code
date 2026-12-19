/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createLoadAdmissionMonitor,
  DISABLED_LOAD_ADMISSION_SNAPSHOT,
  EVENT_LOOP_LAG_ENTER_MS,
  EVENT_LOOP_LAG_EXIT_MS,
  hostLoadRatio,
  LOAD_ADMISSION_SAMPLE_MS,
  LOAD_ADMISSION_SUSTAIN_SAMPLES,
  LOAD_CORROBORATION_ENTER_MS,
  LOAD_CORROBORATION_EXIT_MS,
  LOAD_RATIO_ENTER,
  LOAD_RATIO_EXIT,
  type LoadAdmissionSignals,
} from './load-admission.js';
import { SystemOverloadedError } from './acp-session-bridge.js';
import { createTotalSessionAdmissionController } from './total-session-admission.js';

describe('createLoadAdmissionMonitor', () => {
  let signals: LoadAdmissionSignals;

  beforeEach(() => {
    vi.useFakeTimers();
    signals = { loadRatio: 0.2, eventLoopLagP99Ms: 5 };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const makeMonitor = () =>
    createLoadAdmissionMonitor({ readSignals: () => signals });

  const tick = (times = 1) => {
    for (let i = 0; i < times; i++) {
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    }
  };

  it('starts fail-open with an unsampled snapshot', () => {
    const monitor = makeMonitor();
    expect(monitor.snapshot()).toEqual({
      enabled: true,
      overloaded: false,
      reason: null,
      loadRatio: 0,
      eventLoopLagP99Ms: 0,
      sampledAtMs: 0,
      thresholds: {
        loadRatioEnter: LOAD_RATIO_ENTER,
        loadRatioExit: LOAD_RATIO_EXIT,
        loadCorroborationEnterMs: LOAD_CORROBORATION_ENTER_MS,
        loadCorroborationExitMs: LOAD_CORROBORATION_EXIT_MS,
        eventLoopLagEnterMs: EVENT_LOOP_LAG_ENTER_MS,
        eventLoopLagExitMs: EVENT_LOOP_LAG_EXIT_MS,
        sustainSamples: LOAD_ADMISSION_SUSTAIN_SAMPLES,
        sampleIntervalMs: LOAD_ADMISSION_SAMPLE_MS,
      },
    });
    monitor.dispose();
  });

  it('engages the CPU signal only after sustained enter readings', () => {
    const monitor = makeMonitor();
    signals = { loadRatio: LOAD_RATIO_ENTER, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES - 1);
    expect(monitor.snapshot().overloaded).toBe(false);
    tick(1);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: true,
      reason: 'cpu_load',
      loadRatio: LOAD_RATIO_ENTER,
    });
    monitor.dispose();
  });

  it('resets the enter streak on a single low reading', () => {
    const monitor = makeMonitor();
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES - 1);
    signals = { loadRatio: 0.5, eventLoopLagP99Ms: 300 };
    tick(1);
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES - 1);
    expect(monitor.snapshot().overloaded).toBe(false);
    tick(1);
    expect(monitor.snapshot().overloaded).toBe(true);
    monitor.dispose();
  });

  it('releases the CPU signal only below the exit threshold, sustained', () => {
    const monitor = makeMonitor();
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot().overloaded).toBe(true);

    // Inside the hysteresis band: stays overloaded.
    signals = {
      loadRatio: (LOAD_RATIO_ENTER + LOAD_RATIO_EXIT) / 2,
      eventLoopLagP99Ms: 300,
    };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES * 2);
    expect(monitor.snapshot().overloaded).toBe(true);

    signals = { loadRatio: LOAD_RATIO_EXIT - 0.1, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES - 1);
    expect(monitor.snapshot().overloaded).toBe(true);
    tick(1);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: false,
      reason: null,
    });
    monitor.dispose();
  });

  it('holds at the exact ratio exit boundary', () => {
    const monitor = makeMonitor();
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot().overloaded).toBe(true);

    // Literal 1.0 pins the documented ratio exit: the strict `<` matters.
    // At exactly 1.0 with the loop still pressured (300 ms, inside the
    // corroboration hold band) neither exit operand holds, so the gate
    // stays engaged — a `<=` or a raised exit threshold would release here.
    signals = { loadRatio: 1.0, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES * 2);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: true,
      reason: 'cpu_load',
    });
    monitor.dispose();
  });

  it('releases at the literal ratio exit boundary with the loop pressured', () => {
    const monitor = makeMonitor();
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot().overloaded).toBe(true);

    // Literal 0.9 < 1.0 releases via the ratio operand even though 300 ms
    // keeps the corroboration exit false; a lowered exit threshold would
    // stick here instead of releasing as the docs promise.
    signals = { loadRatio: 0.9, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: false,
      reason: null,
    });
    monitor.dispose();
  });

  it('engages and releases the lag signal independently of CPU load', () => {
    const monitor = makeMonitor();
    signals = { loadRatio: 0.2, eventLoopLagP99Ms: EVENT_LOOP_LAG_ENTER_MS };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: true,
      reason: 'event_loop_lag',
    });

    signals = { loadRatio: 0.2, eventLoopLagP99Ms: EVENT_LOOP_LAG_EXIT_MS };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES * 2);
    expect(monitor.snapshot().overloaded).toBe(true);

    signals = {
      loadRatio: 0.2,
      eventLoopLagP99Ms: EVENT_LOOP_LAG_EXIT_MS - 1,
    };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot().overloaded).toBe(false);
    monitor.dispose();
  });

  it('uses the documented one-second lag enter boundary', () => {
    const monitor = makeMonitor();
    signals = { loadRatio: 0.2, eventLoopLagP99Ms: 999 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES * 2);
    expect(monitor.snapshot().overloaded).toBe(false);

    signals = { loadRatio: 0.2, eventLoopLagP99Ms: 1000 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES - 1);
    expect(monitor.snapshot().overloaded).toBe(false);
    tick(1);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: true,
      reason: 'event_loop_lag',
    });
    monitor.dispose();
  });

  it('holds and releases at the literal lag exit boundary', () => {
    const monitor = makeMonitor();
    signals = { loadRatio: 0.2, eventLoopLagP99Ms: EVENT_LOOP_LAG_ENTER_MS };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot().reason).toBe('event_loop_lag');

    // Literal 250 holds / 249 releases pin the documented lag exit
    // independently of the exported constant; a lowered exit would release
    // at 250 instead of holding.
    signals = { loadRatio: 0.2, eventLoopLagP99Ms: 250 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES * 2);
    expect(monitor.snapshot().overloaded).toBe(true);

    signals = { loadRatio: 0.2, eventLoopLagP99Ms: 249 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot().overloaded).toBe(false);
    monitor.dispose();
  });

  it('ORs the two signals and prefers cpu_load when both are active', () => {
    const monitor = makeMonitor();
    signals = {
      loadRatio: LOAD_RATIO_ENTER + 1,
      eventLoopLagP99Ms: EVENT_LOOP_LAG_ENTER_MS + 1,
    };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot().reason).toBe('cpu_load');

    // CPU recovers while lag stays high: still overloaded, reason flips.
    signals = {
      loadRatio: 0.2,
      eventLoopLagP99Ms: EVENT_LOOP_LAG_ENTER_MS + 1,
    };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: true,
      reason: 'event_loop_lag',
    });
    monitor.dispose();
  });

  it('reports the latest readings and a moving sample timestamp', () => {
    const monitor = makeMonitor();
    signals = { loadRatio: 1.25, eventLoopLagP99Ms: 42 };
    tick(1);
    const first = monitor.snapshot();
    expect(first.loadRatio).toBe(1.25);
    expect(first.eventLoopLagP99Ms).toBe(42);
    expect(first.sampledAtMs).toBeGreaterThan(0);
    // sampledAtMs is a public wire field carrying wall-clock epoch ms, not
    // the monotonic uptime — pin it so a switch to the monotonic clock fails.
    expect(first.sampledAtMs).toBe(Date.now());
    tick(1);
    expect(monitor.snapshot().sampledAtMs).toBeGreaterThan(first.sampledAtMs);
    monitor.dispose();
  });

  it('rounds wire scalar readings to protect the health payload byte budget', () => {
    const monitor = makeMonitor();
    signals = {
      loadRatio: 0.28846153846153844,
      eventLoopLagP99Ms: 123.45678901234567,
    };
    tick(1);
    const snapshot = monitor.snapshot();
    expect(snapshot.loadRatio).toBe(0.288);
    expect(snapshot.eventLoopLagP99Ms).toBe(123.5);
    monitor.dispose();
  });

  it('stops sampling after dispose and tolerates double dispose', () => {
    const monitor = makeMonitor();
    tick(1);
    const frozen = monitor.snapshot();
    monitor.dispose();
    monitor.dispose();
    signals = { loadRatio: 99, eventLoopLagP99Ms: 99_999 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES * 2);
    expect(monitor.snapshot()).toEqual(frozen);
  });

  it('cross-resets both streaks so a re-engage or re-release needs full sustain', () => {
    const monitor = makeMonitor();
    // Engage, then release: leaves stale enter/exit streaks behind unless
    // each flip clears the opposite counter.
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    signals = { loadRatio: LOAD_RATIO_EXIT - 0.1, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot().overloaded).toBe(false);

    // One high reading must not re-engage immediately (stale enter streak).
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    tick(1);
    expect(monitor.snapshot().overloaded).toBe(false);
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES - 1);
    expect(monitor.snapshot().overloaded).toBe(true);

    // One low reading must not release immediately (stale exit streak).
    signals = { loadRatio: LOAD_RATIO_EXIT - 0.1, eventLoopLagP99Ms: 300 };
    tick(1);
    expect(monitor.snapshot().overloaded).toBe(true);
    monitor.dispose();
  });

  it('honors a custom sample cadence', () => {
    const monitor = createLoadAdmissionMonitor({
      readSignals: () => signals,
      sampleMs: 500,
    });
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    vi.advanceTimersByTime(500 * (LOAD_ADMISSION_SUSTAIN_SAMPLES - 1));
    expect(monitor.snapshot().overloaded).toBe(false);
    vi.advanceTimersByTime(500);
    expect(monitor.snapshot().overloaded).toBe(true);
    monitor.dispose();
  });

  it('builds the real os/perf_hooks reader when no seam is injected', () => {
    const monitor = createLoadAdmissionMonitor();
    // Tick the real reader: the initial zero snapshot would make every
    // assertion below vacuously true.
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    const snapshot = monitor.snapshot();
    expect(snapshot.enabled).toBe(true);
    expect(snapshot.overloaded).toBe(false);
    expect(snapshot.sampledAtMs).toBeGreaterThan(0);
    expect(Number.isFinite(snapshot.loadRatio)).toBe(true);
    expect(snapshot.loadRatio).toBeGreaterThanOrEqual(0);
    // perf_hooks reports nanoseconds; a missing ns→ms conversion would
    // surface here as a multi-million "ms" p99.
    expect(snapshot.eventLoopLagP99Ms).toBeGreaterThanOrEqual(0);
    expect(snapshot.eventLoopLagP99Ms).toBeLessThan(60_000);
    monitor.dispose();
  });

  it('publishes a disabled snapshot shape for opt-out status reporting', () => {
    expect(DISABLED_LOAD_ADMISSION_SNAPSHOT).toEqual({
      enabled: false,
      overloaded: false,
      reason: null,
      loadRatio: 0,
      eventLoopLagP99Ms: 0,
      sampledAtMs: 0,
    });
  });

  it('never engages on the 2026-11-26 Spotlight storm shape', () => {
    // Incident replay: load ratio 10.8 with a healthy 25 ms loop must not
    // refuse creations, no matter how long the storm lasts.
    const monitor = makeMonitor();
    signals = { loadRatio: 10.8, eventLoopLagP99Ms: 25 };
    tick(30);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: false,
      reason: null,
      loadRatio: 10.8,
    });
    monitor.dispose();
  });

  it('pins the admission thresholds to the documented contract', () => {
    // The user-facing docs promise these exact values; pin every exported
    // constant so a drift fails here rather than silently moving the
    // constant-relative boundary cells along with the implementation.
    expect(LOAD_RATIO_ENTER).toBe(2.0);
    expect(LOAD_RATIO_EXIT).toBe(1.0);
    expect(LOAD_CORROBORATION_ENTER_MS).toBe(250);
    expect(LOAD_CORROBORATION_EXIT_MS).toBe(100);
    expect(EVENT_LOOP_LAG_ENTER_MS).toBe(1000);
    expect(EVENT_LOOP_LAG_EXIT_MS).toBe(250);
    expect(LOAD_ADMISSION_SAMPLE_MS).toBe(2000);
    expect(LOAD_ADMISSION_SUSTAIN_SAMPLES).toBe(3);
  });

  it('engages at the literal ratio enter boundary and stays inert below it', () => {
    const monitor = makeMonitor();
    // Literal 1.9/2.0 pin the documented ratio enter independently of the
    // exported constant; 300 ms corroborates so the CPU signal is the gate.
    signals = { loadRatio: 1.9, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES * 2);
    expect(monitor.snapshot().overloaded).toBe(false);

    signals = { loadRatio: 2.0, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: true,
      reason: 'cpu_load',
    });
    monitor.dispose();
  });

  it('engages only when the lag corroborates the high ratio', () => {
    const monitor = makeMonitor();
    // Literal 249/250 ms pin the documented enter boundary independently
    // of the exported constant.
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 249 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES * 2);
    expect(monitor.snapshot().overloaded).toBe(false);

    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 250 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES - 1);
    expect(monitor.snapshot().overloaded).toBe(false);
    tick(1);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: true,
      reason: 'cpu_load',
    });
    monitor.dispose();
  });

  it('leaves the CPU signal inert below the ratio enter even with extreme lag', () => {
    const monitor = makeMonitor();
    signals = {
      loadRatio: LOAD_RATIO_ENTER - 0.1,
      eventLoopLagP99Ms: EVENT_LOOP_LAG_ENTER_MS,
    };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: true,
      reason: 'event_loop_lag',
    });
    monitor.dispose();
  });

  it('releases when the loop turns healthy even while host load stays high', () => {
    const monitor = makeMonitor();
    // 300 ms corroborates the CPU enter but is far below the lag signal's
    // 1000 ms enter, so only cpu_load is armed here — the release below is
    // the corroboration exit path, not the lag signal draining.
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: true,
      reason: 'cpu_load',
    });

    // Literal 99 ms pins the documented exit boundary.
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 99 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES - 1);
    expect(monitor.snapshot().overloaded).toBe(true);
    tick(1);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: false,
      reason: null,
    });
    monitor.dispose();
  });

  it('releases a cpu_load-only gate at 50 ms with the ratio still above enter', () => {
    // Arm at 260 ms: corroborates the CPU enter (>= 250) yet stays inside
    // the lag signal's inactive band (< 1000), so the lag signal never
    // engages. Dropping to 50 ms must release via the corroboration exit
    // alone while the ratio remains above 2.0.
    const monitor = makeMonitor();
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 260 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: true,
      reason: 'cpu_load',
    });

    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 50 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: false,
      reason: null,
      loadRatio: LOAD_RATIO_ENTER + 1,
    });
    monitor.dispose();
  });

  it('stays engaged while the lag hovers inside the corroboration band', () => {
    const monitor = makeMonitor();
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot().overloaded).toBe(true);

    signals = {
      loadRatio: LOAD_RATIO_ENTER + 1,
      eventLoopLagP99Ms:
        (LOAD_CORROBORATION_ENTER_MS + LOAD_CORROBORATION_EXIT_MS) / 2,
    };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES * 2);
    expect(monitor.snapshot().overloaded).toBe(true);
    monitor.dispose();
  });

  it('debounces the corroboration: alternating healthy lag resets the streak', () => {
    const monitor = makeMonitor();
    for (let i = 0; i < LOAD_ADMISSION_SUSTAIN_SAMPLES * 2; i++) {
      signals = {
        loadRatio: LOAD_RATIO_ENTER + 1,
        eventLoopLagP99Ms: i % 2 === 0 ? 300 : 5,
      };
      tick(1);
      expect(monitor.snapshot().overloaded).toBe(false);
    }
    monitor.dispose();
  });

  it('holds at the exact corroboration exit boundary', () => {
    const monitor = makeMonitor();
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot().overloaded).toBe(true);

    // Literal 100 ms is inside the hold band: the strict `<` matters, a
    // `<=` here would release the gate early.
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 100 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES * 2);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: true,
      reason: 'cpu_load',
    });
    monitor.dispose();
  });

  it('debounces the corroboration exit: a non-exit reading resets the streak', () => {
    const monitor = makeMonitor();
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot().overloaded).toBe(true);

    for (let i = 0; i < LOAD_ADMISSION_SUSTAIN_SAMPLES * 2; i++) {
      signals = {
        loadRatio: LOAD_RATIO_ENTER + 1,
        eventLoopLagP99Ms: i % 2 === 0 ? 99 : 300,
      };
      tick(1);
      expect(monitor.snapshot().overloaded).toBe(true);
    }
    monitor.dispose();
  });
});

describe('load admission observation-gap latch', () => {
  let signals: LoadAdmissionSignals;
  let monoNow: number;

  beforeEach(() => {
    vi.useFakeTimers();
    signals = { loadRatio: 0.2, eventLoopLagP99Ms: 5 };
    monoNow = 1_000;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const makeMonitor = () =>
    createLoadAdmissionMonitor({
      readSignals: () => signals,
      now: () => monoNow,
    });

  it('stays fail-open before the first tick even at a large process uptime', () => {
    // A runtime rebuild creates a fresh monitor in a long-lived daemon
    // whose monotonic clock is already far past three intervals. The
    // cold-start null guard must keep the pre-tick snapshot fail-open
    // instead of latching observation_gap from (uptime - 0); fake-timer
    // clocks start at 0 and cannot expose that, so inject a large epoch.
    monoNow = 100_000;
    const monitor = makeMonitor();
    expect(monitor.snapshot()).toMatchObject({
      overloaded: false,
      reason: null,
      sampledAtMs: 0,
    });
    monitor.dispose();
  });

  it('latches a sampling blackout as non-admissible with its own reason', () => {
    const monitor = makeMonitor();
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().overloaded).toBe(false);

    // Monotonic clock jumps past three intervals without any tick firing
    // (a stalled event loop): the cached healthy verdict must not admit.
    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    const gap = monitor.snapshot();
    expect(gap.overloaded).toBe(true);
    expect(gap.reason).toBe('observation_gap');

    const admission = createTotalSessionAdmissionController({
      getBridges: () => [],
      loadAdmission: monitor,
    });
    let caught: unknown;
    try {
      admission.admit({ operation: 'spawn', workspaceCwd: '/work/a' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SystemOverloadedError);
    expect(caught).toMatchObject({ reason: 'observation_gap' });
    monitor.dispose();
  });

  it('clears the latch only after three timely healthy ticks', () => {
    const monitor = makeMonitor();
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    expect(monitor.snapshot().reason).toBe('observation_gap');

    // The first tick after the stall is untimely (its age spans the gap) and
    // must not count; three timely healthy ticks then clear the latch.
    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().reason).toBe('observation_gap');
    for (let i = 0; i < LOAD_ADMISSION_SUSTAIN_SAMPLES - 1; i++) {
      monoNow += LOAD_ADMISSION_SAMPLE_MS;
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
      expect(monitor.snapshot().reason).toBe('observation_gap');
    }
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: false,
      reason: null,
    });
    monitor.dispose();
  });

  it('does not count an untimely tick as a healthy reading', () => {
    const monitor = makeMonitor();
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    expect(monitor.snapshot().reason).toBe('observation_gap');

    // One late tick (the stall ended) is not enough to clear the latch.
    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().reason).toBe('observation_gap');
    monitor.dispose();
  });

  it('latches on the overdue tick itself even when no read precedes it', () => {
    const monitor = makeMonitor();
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().overloaded).toBe(false);

    // Tick-first ordering (timers phase runs before queued HTTP handlers):
    // do NOT read snapshot() before the overdue tick fires.
    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);

    const afterTick = monitor.snapshot();
    expect(afterTick.overloaded).toBe(true);
    expect(afterTick.reason).toBe('observation_gap');

    const admission = createTotalSessionAdmissionController({
      getBridges: () => [],
      loadAdmission: monitor,
    });
    let caught: unknown;
    try {
      admission.admit({ operation: 'spawn', workspaceCwd: '/work/a' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SystemOverloadedError);
    expect(caught).toMatchObject({ reason: 'observation_gap' });
    monitor.dispose();
  });

  it('uses a monotonic default clock that ignores wall-clock jumps', () => {
    const dateNowSpy = vi.spyOn(Date, 'now');
    let wall = 1_700_000_000_000;
    dateNowSpy.mockImplementation(() => wall);
    const monitor = createLoadAdmissionMonitor({
      readSignals: () => signals,
    });
    try {
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
      expect(monitor.snapshot().overloaded).toBe(false);

      // Step ONLY wall clock forward by 60 s (NTP jump) without moving
      // monotonic time: an idle daemon must not latch observation_gap.
      wall += 60_000;
      const verdict = monitor.snapshot();
      expect(verdict.overloaded).toBe(false);
      expect(verdict.reason).toBeNull();
    } finally {
      monitor.dispose();
      dateNowSpy.mockRestore();
    }
  });

  it('keeps the gap latch while CPU load stays overloaded across timely ticks', () => {
    const monitor = makeMonitor();
    // Arm CPU overload first, then stall to also latch observation_gap.
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    for (let i = 0; i < LOAD_ADMISSION_SUSTAIN_SAMPLES; i++) {
      monoNow += LOAD_ADMISSION_SAMPLE_MS;
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    }
    expect(monitor.snapshot().reason).toBe('cpu_load');

    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().reason).toBe('observation_gap');

    // Timely ticks while CPU is still overloaded must not release the latch.
    for (let i = 0; i < LOAD_ADMISSION_SUSTAIN_SAMPLES + 1; i++) {
      monoNow += LOAD_ADMISSION_SAMPLE_MS;
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
      expect(monitor.snapshot().reason).toBe('observation_gap');
    }
    monitor.dispose();
  });

  it('keeps the gap latch while event-loop lag stays overloaded across timely ticks', () => {
    const monitor = makeMonitor();
    signals = { loadRatio: 0.2, eventLoopLagP99Ms: EVENT_LOOP_LAG_ENTER_MS };
    for (let i = 0; i < LOAD_ADMISSION_SUSTAIN_SAMPLES; i++) {
      monoNow += LOAD_ADMISSION_SAMPLE_MS;
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    }
    expect(monitor.snapshot().reason).toBe('event_loop_lag');

    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().reason).toBe('observation_gap');

    for (let i = 0; i < LOAD_ADMISSION_SUSTAIN_SAMPLES + 1; i++) {
      monoNow += LOAD_ADMISSION_SAMPLE_MS;
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
      expect(monitor.snapshot().reason).toBe('observation_gap');
    }
    monitor.dispose();
  });

  it('requires three fresh timely ticks after a second stall following release', () => {
    const monitor = makeMonitor();
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);

    // First stall and release.
    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    for (let i = 0; i < LOAD_ADMISSION_SUSTAIN_SAMPLES; i++) {
      monoNow += LOAD_ADMISSION_SAMPLE_MS;
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    }
    expect(monitor.snapshot().overloaded).toBe(false);

    // Second stall (tick-first): must still require three full timely ticks
    // to clear, never reusing the streak from the first release.
    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().reason).toBe('observation_gap');
    for (let i = 0; i < LOAD_ADMISSION_SUSTAIN_SAMPLES - 1; i++) {
      monoNow += LOAD_ADMISSION_SAMPLE_MS;
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
      expect(monitor.snapshot().reason).toBe('observation_gap');
    }
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().overloaded).toBe(false);
    monitor.dispose();
  });

  it('enforces the exact three-interval timeliness bound (four intervals latches)', () => {
    const monitor = makeMonitor();
    // Build a pre-stall healthy streak of 3 timely ticks.
    for (let i = 0; i < LOAD_ADMISSION_SUSTAIN_SAMPLES; i++) {
      monoNow += LOAD_ADMISSION_SAMPLE_MS;
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    }
    expect(monitor.snapshot().overloaded).toBe(false);

    // Exactly three intervals is still timely (inclusive bound) on both
    // snapshot() (> 3 * sampleMs) and tick() (<= 3 * sampleMs).
    monoNow += 3 * LOAD_ADMISSION_SAMPLE_MS;
    expect(monitor.snapshot()).toMatchObject({
      overloaded: false,
      reason: null,
    });
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: false,
      reason: null,
    });

    // One millisecond past three intervals latches on snapshot().
    monoNow += 3 * LOAD_ADMISSION_SAMPLE_MS + 1;
    expect(monitor.snapshot()).toMatchObject({
      overloaded: true,
      reason: 'observation_gap',
    });

    // And a fresh monitor with a 4-interval overdue tick latches on tick().
    monitor.dispose();
    const monitor2 = makeMonitor();
    for (let i = 0; i < LOAD_ADMISSION_SUSTAIN_SAMPLES; i++) {
      monoNow += LOAD_ADMISSION_SAMPLE_MS;
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    }
    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor2.snapshot()).toMatchObject({
      overloaded: true,
      reason: 'observation_gap',
    });
    monitor2.dispose();
  });

  it('resets a partial post-gap healthy streak on an untimely tick', () => {
    const monitor = makeMonitor();
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);

    // Latch gap via an overdue tick.
    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().reason).toBe('observation_gap');

    // Two timely healthy ticks (one short of release).
    for (let i = 0; i < LOAD_ADMISSION_SUSTAIN_SAMPLES - 1; i++) {
      monoNow += LOAD_ADMISSION_SAMPLE_MS;
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    }
    expect(monitor.snapshot().reason).toBe('observation_gap');

    // One untimely tick interrupts recovery and must zero the partial streak.
    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);

    // One more timely tick must NOT complete the earlier 2-tick streak.
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().reason).toBe('observation_gap');
    monitor.dispose();
  });

  it('resets a partial post-gap healthy streak when a signal overloads mid-recovery', () => {
    const monitor = makeMonitor();
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);

    // Overdue tick lands with high CPU: latches gap (streak 0) and starts
    // CPU enterStreak = 1.
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().reason).toBe('observation_gap');

    // Timely tick #1 with high CPU: cpu.overloaded is still false (enterStreak
    // = 2), so healthyTimelyStreak advances to 1.
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().reason).toBe('observation_gap');

    // Timely tick #2 with high CPU: cpu.overloaded flips true (enterStreak = 3),
    // which MUST reset healthyTimelyStreak from 1 back to 0.
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().reason).toBe('observation_gap');

    // CPU exits over 3 low ticks: on the 3rd exit tick cpu.overloaded flips
    // false, counting as healthy tick #1 (not #2).
    signals = { loadRatio: LOAD_RATIO_EXIT - 0.1, eventLoopLagP99Ms: 5 };
    for (let i = 0; i < LOAD_ADMISSION_SUSTAIN_SAMPLES; i++) {
      monoNow += LOAD_ADMISSION_SAMPLE_MS;
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    }
    expect(monitor.snapshot().reason).toBe('observation_gap');

    // Next timely healthy tick is #2: without the overload reset, the streak
    // carried from before cpu.overloaded would reach 3 and release early here.
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().reason).toBe('observation_gap');

    // Third fresh timely healthy tick completes release.
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: false,
      reason: null,
    });
    monitor.dispose();
  });

  it('freezes on dispose even if snapshot() was never called beforehand', () => {
    const monitor = makeMonitor();
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    monitor.dispose();
    monoNow += 10 * LOAD_ADMISSION_SAMPLE_MS;
    expect(monitor.snapshot()).toMatchObject({
      overloaded: false,
      reason: null,
    });
  });
});

describe('load admission real event-loop stall', () => {
  it('latches observation_gap across a genuine synchronous busy-wait stall', async () => {
    // Real timers + real monotonic performance.now() on a 100 ms cadence:
    // 3 * sampleMs = 300 ms gives generous scheduler headroom for the
    // healthy precondition under CI load, while a 360 ms synchronous stall
    // reliably exceeds it even when the overdue tick fires before the read.
    const monitor = createLoadAdmissionMonitor({
      readSignals: () => ({ loadRatio: 0.1, eventLoopLagP99Ms: 1 }),
      sampleMs: 100,
    });
    try {
      await new Promise((r) => setTimeout(r, 160));
      expect(monitor.snapshot().overloaded).toBe(false);

      const stallEnd = performance.now() + 360;
      while (performance.now() < stallEnd) {
        // deliberate synchronous stall
      }
      // Yield once so the overdue timer callback runs before the read
      // (matching Node's real timers-before-poll ordering).
      await new Promise((r) => setTimeout(r, 0));
      expect(monitor.snapshot()).toMatchObject({
        overloaded: true,
        reason: 'observation_gap',
      });
    } finally {
      monitor.dispose();
    }
  });
});

describe('load admission with an unreadable core count (Android/Termux)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('hostLoadRatio never returns Infinity or NaN', () => {
    expect(hostLoadRatio(42.85, 0)).toBe(0);
    expect(hostLoadRatio(0, 0)).toBe(0);
    expect(hostLoadRatio(Number.NaN, 8)).toBe(0);
    expect(hostLoadRatio(4, 8)).toBe(0.5);
  });

  const sampleDefaultReader = async () => {
    const monitor = createLoadAdmissionMonitor({ sampleMs: 20 });
    try {
      await new Promise((r) => setTimeout(r, 140));
      return monitor.snapshot();
    } finally {
      monitor.dispose();
    }
  };

  it('does not latch cpu_load when os.cpus() is empty but loadavg is high', async () => {
    vi.spyOn(os, 'cpus').mockReturnValue([]);
    vi.spyOn(os, 'loadavg').mockReturnValue([42.85, 40, 30]);
    const snap = await sampleDefaultReader();
    expect(snap.sampledAtMs).toBeGreaterThan(0);
    expect(Number.isFinite(snap.loadRatio)).toBe(true);
    expect(snap.overloaded).toBe(false);
  });

  it('still divides by the core count when it is readable', async () => {
    vi.spyOn(os, 'cpus').mockReturnValue(new Array(2).fill({}) as os.CpuInfo[]);
    vi.spyOn(os, 'loadavg').mockReturnValue([1, 1, 1]);
    const snap = await sampleDefaultReader();
    expect(snap.sampledAtMs).toBeGreaterThan(0);
    expect(snap.loadRatio).toBe(0.5);
  });
});

describe('load admission with an unreadable CPU signal (non-reading)', () => {
  let signals: LoadAdmissionSignals;

  beforeEach(() => {
    vi.useFakeTimers();
    signals = { loadRatio: 0.2, eventLoopLagP99Ms: 5 };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const tick = (times = 1) => {
    for (let i = 0; i < times; i++) {
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    }
  };

  it('does not latch cpu_load on an unreadable signal even with high lag', () => {
    const monitor = createLoadAdmissionMonitor({ readSignals: () => signals });
    signals = {
      loadRatio: LOAD_RATIO_ENTER,
      eventLoopLagP99Ms: 300,
      loadReadable: false,
    };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES * 3);
    // The lag signal may engage on its own; the CPU signal must not.
    expect(monitor.snapshot().reason).not.toBe('cpu_load');
    monitor.dispose();
  });

  it('releases a latched cpu_load on a non-reading only once the loop is quiet', () => {
    const monitor = createLoadAdmissionMonitor({ readSignals: () => signals });
    signals = { loadRatio: LOAD_RATIO_ENTER, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot().reason).toBe('cpu_load');
    // Core count drops out while the loop is still busy: a substitute 0
    // would clear the latch through the value arm; a non-reading must not.
    signals = {
      loadRatio: 0,
      eventLoopLagP99Ms: LOAD_CORROBORATION_EXIT_MS,
      loadReadable: false,
    };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES * 3);
    expect(monitor.snapshot().reason).toBe('cpu_load');
    // A quiet loop is a real measurement, so a lasting dropout can not pin
    // the refusal.
    signals = { loadRatio: 0, eventLoopLagP99Ms: 5, loadReadable: false };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot().overloaded).toBe(false);
    monitor.dispose();
  });

  it('prints n/a instead of a substitute ratio in the refusal message', () => {
    const refusal = new SystemOverloadedError('event_loop_lag', 0, 1500, false);
    expect(refusal.message).toContain('load ratio n/a');
    expect(refusal.message).not.toContain('0.00');
  });
});
