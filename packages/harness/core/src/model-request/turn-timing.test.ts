/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { EVENT_NAMES } from '../telemetry/eventNames.js';
import { TurnTiming } from './turn-timing.js';

const mocks = vi.hoisted(() => ({ recordEvent: vi.fn() }));

vi.mock('../utils/runLogger.js', () => ({
  runLogger: {
    debug: (_tag: string, fields: { event: string }) =>
      mocks.recordEvent(fields.event, fields),
  },
}));
beforeEach(() => vi.clearAllMocks());
describe('read-only metrics snapshot', () => {
  it('includes preparation without closing intervals or reporting telemetry', () => {
    let clock = 20;
    const turn = new TurnTiming(5, () => clock);
    turn.start(context);
    expect(turn.snapshot()).toEqual({
      submittedAtMs: 5,
      observedAtMs: 20,
      durationMs: 15,
    });
    expect(mocks.recordEvent).toHaveBeenCalledTimes(1);
    clock = 40;
    turn.finish();
    expect(finished()['duration_ms']).toBe(35);
  });
  it.each([NaN, Infinity, -1, 4])(
    'omits duration for invalid clock %s',
    (clock) => {
      expect(
        new TurnTiming(5, () => clock).snapshot().durationMs,
      ).toBeUndefined();
    },
  );
});
const context = {
  sessionId: 'session',
  requestSetId: 'turn',
  promptId: 'prompt',
  querySource: 'tui',
};
const debugContext = {
  ...context,
  config: { getDebugMode: () => true } as Config,
};
const finished = () =>
  mocks.recordEvent.mock.calls.find(
    (c) => c[0] === EVENT_NAMES.TURN_FINISHED,
  )![1];
describe('submission timeline', () => {
  it('accounts for preparation, retries, overlapping tools and cleanup exactly once', () => {
    let clock = 10;
    const turn = new TurnTiming(0, () => clock);
    turn.start(context);
    const ready1 = turn.begin('ready_wait');
    clock = 20;
    const ready2 = turn.begin('ready_wait');
    clock = 30;
    ready1();
    clock = 40;
    ready2();
    turn.phase('request_prepare');
    clock = 50;
    const network = turn.begin('model_request');
    clock = 60;
    const tools = turn.begin('tools');
    clock = 80;
    network();
    turn.phase('orchestration');
    clock = 90;
    tools();
    const recovery = turn.begin('recovery_wait');
    clock = 100;
    recovery();
    turn.phase('request_prepare');
    clock = 110;
    const second = turn.begin('model_request');
    clock = 130;
    second();
    turn.terminal('end_turn');
    clock = 140;
    turn.finish();
    turn.finish();
    const event = finished();
    expect(event).toMatchObject({
      duration_ms: 140,
      outcome: 'completed',
      unattributed_ms: 0,
      timing_complete: true,
      session_id: 'session',
      request_set_id: 'turn',
    });
    expect(JSON.parse(event['phase_timing_json'] as string).phases_ms).toEqual({
      input_prepare: 10,
      ready_wait: 30,
      request_prepare: 20,
      model_request: 50,
      tools: 10,
      recovery_wait: 10,
      finalization: 10,
    });
    expect(JSON.parse(event['phase_timing_json'] as string)).not.toHaveProperty(
      'intervals',
    );
    expect(
      Buffer.byteLength(event['phase_timing_json'] as string),
    ).toBeLessThan(1024);
    expect(mocks.recordEvent).toHaveBeenCalledTimes(2);
  });
  it.each([
    ['blocked', 'blocked'],
    ['error', 'failed'],
    ['abort', 'cancelled'],
    ['no_query', 'no_query'],
  ])('records %s before any model request', (reason, outcome) => {
    let clock = 0;
    const turn = new TurnTiming(0, () => clock);
    turn.start(context);
    clock = 50;
    turn.terminal(reason);
    clock = 60;
    turn.finish();
    expect(finished()).toMatchObject({
      outcome,
      duration_ms: 60,
      unattributed_ms: 0,
    });
  });
  it('separates a 30-second post-result tail while preserving the full total', () => {
    let clock = 100;
    const turn = new TurnTiming(100, () => clock);
    turn.start(context);
    clock = 230;
    turn.terminal('end_turn');
    clock = 240;
    turn.resultReady();
    clock = 30_240;
    turn.resultReady();
    turn.finish();
    const event = finished();
    const timeline = JSON.parse(event['phase_timing_json'] as string);
    expect(event).toMatchObject({
      outcome: 'completed',
      duration_ms: 30_140,
      unattributed_ms: 0,
      timing_complete: true,
    });
    expect(timeline).toMatchObject({
      result_ready_ms: 140,
      phases_ms: {
        input_prepare: 130,
        finalization: 10,
        post_result: 30_000,
      },
    });
    expect(
      Object.values(timeline.phases_ms).reduce<number>(
        (a, b) => a + Number(b),
        0,
      ),
    ).toBe(event['duration_ms']);
  });
  it('uses one clock observation at the result boundary without a phase gap', () => {
    let clock = 100;
    const turn = new TurnTiming(100, () => ++clock);
    turn.start(debugContext);
    turn.terminal('end_turn');
    turn.resultReady();
    turn.finish();
    const event = finished();
    const timeline = JSON.parse(event['phase_timing_json'] as string);
    expect(event).toMatchObject({ timing_complete: true, unattributed_ms: 0 });
    expect(
      timeline.intervals.find(
        (interval: { phase: string }) => interval.phase === 'finalization',
      ).end_ms,
    ).toBe(timeline.result_ready_ms);
    const postResult = timeline.intervals.find(
      (interval: { phase: string }) => interval.phase === 'post_result',
    );
    expect(postResult.start_ms).toBe(timeline.result_ready_ms);
    expect(postResult.end_ms).toBe(event['duration_ms']);
  });
  it('keeps a later terminal in post_result without changing the readiness marker', () => {
    let clock = 0;
    const turn = new TurnTiming(0, () => clock);
    turn.start(context);
    clock = 10;
    turn.terminal('end_turn');
    clock = 20;
    turn.resultReady();
    clock = 30;
    turn.terminal('error');
    clock = 40;
    turn.finish();
    expect(finished()).toMatchObject({ outcome: 'failed', duration_ms: 40 });
    expect(JSON.parse(finished()['phase_timing_json'] as string)).toMatchObject(
      {
        result_ready_ms: 20,
        phases_ms: { finalization: 10, post_result: 20 },
      },
    );
  });
  it('preserves cancellation when a consumer closes without a terminal', () => {
    const turn = new TurnTiming(0, () => 25);
    turn.start(context);
    turn.finish();
    expect(finished()).toMatchObject({ outcome: 'cancelled', duration_ms: 25 });
    expect(
      JSON.parse(finished()['phase_timing_json'] as string),
    ).not.toHaveProperty('result_ready_ms');
  });
  it('keeps concurrent submissions isolated', () => {
    let clock = 10;
    const a = new TurnTiming(0, () => clock);
    const b = new TurnTiming(10, () => clock);
    a.start(context);
    b.start({ ...context, requestSetId: 'other' });
    clock = 20;
    a.terminal('end_turn');
    a.finish();
    clock = 40;
    b.terminal('error');
    b.finish();
    const events = mocks.recordEvent.mock.calls
      .filter((c) => c[0] === EVENT_NAMES.TURN_FINISHED)
      .map((c) => c[1]);
    expect(events).toMatchObject([
      { request_set_id: 'turn', duration_ms: 20, outcome: 'completed' },
      { request_set_id: 'other', duration_ms: 30, outcome: 'failed' },
    ]);
  });
  it.each([context, debugContext])(
    'preserves truncation and the unobserved tail (%j)',
    (turnContext) => {
      let clock = 0;
      const turn = new TurnTiming(0, () => clock);
      turn.start(turnContext);
      for (let i = 0; i < 300; i++) {
        clock++;
        turn.phase('request_prepare');
      }
      clock = 400;
      turn.finish();
      expect(finished()).toMatchObject({
        timing_complete: false,
        duration_ms: 400,
        unattributed_ms: 144,
      });
      const timeline = JSON.parse(finished()['phase_timing_json'] as string);
      expect(timeline).toMatchObject({
        truncated: true,
        phases_ms: { input_prepare: 1, request_prepare: 255 },
      });
      if (turnContext === debugContext) {
        expect(timeline.intervals).toHaveLength(256);
      } else {
        expect(timeline).not.toHaveProperty('intervals');
      }
    },
  );
  it('does not fabricate a total for an invalid submission clock', () => {
    const turn = new TurnTiming(Number.NaN, () => 20);
    turn.start(context);
    turn.finish();
    expect(finished()).toMatchObject({
      timing_complete: false,
      duration_ms: undefined,
      unattributed_ms: undefined,
    });
  });
  it.each([Number.NaN, 99])(
    'does not fabricate readiness for an invalid result clock %s',
    (resultClock) => {
      let clock = 100;
      const turn = new TurnTiming(100, () => clock);
      turn.start(context);
      clock = resultClock;
      turn.resultReady();
      clock = 200;
      turn.finish();
      expect(finished()).toMatchObject({
        timing_complete: false,
        duration_ms: 100,
      });
      expect(
        JSON.parse(finished()['phase_timing_json'] as string),
      ).not.toHaveProperty('result_ready_ms');
    },
  );
});
