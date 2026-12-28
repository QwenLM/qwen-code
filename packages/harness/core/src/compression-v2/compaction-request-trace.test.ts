/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { ModelRequestObservation } from '../model-request/types.js';

import {
  createCompactionRequestTrace,
  type CompactionRequestTraceEnvelope,
} from './compaction-request-trace.js';

vi.mock('../telemetry/eventNames.js', () => ({
  EVENT_NAMES: {
    COMPACTION_REQUEST_TRACE: 'qwen_compaction_request_trace',
  },
}));

function observation(
  overrides: Partial<ModelRequestObservation> = {},
): ModelRequestObservation {
  return {
    kind: 'request_started',
    request_id: 'request-1',
    initial_request_id: 'request-1',
    model: 'compact-model',
    at_ms: 1100,
    data: {},
    ...overrides,
  };
}

describe('compaction request trace', () => {
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(1000);
    vi.spyOn(performance, 'now').mockReturnValue(500);
  });

  afterEach(() => vi.restoreAllMocks());

  it('correlates forks, renewed requests and recovery with one ordered run', () => {
    const config = { getSessionId: () => 'parent-session' } as Config;
    const trace = createCompactionRequestTrace({
      config,
      sessionId: 'parent-session',
      taskId: 'task',
    });
    vi.mocked(performance.now).mockReturnValue(600);
    const first = trace.beginFork();
    first.onObservation(observation({ attempt: 1 }));
    first.onObservation(
      observation({
        kind: 'retry_decision',
        data: { will_retry: true, planned_delay_ms: 500 },
      }),
    );
    first.onObservation(observation({ request_id: 'request-2', attempt: 2 }));
    trace.recordRecovery({
      action: 'drop_messages',
      will_retry: true,
      dropped_messages: 4,
    });
    const second = trace.beginFork();
    second.onObservation(
      observation({ request_id: 'request-3', initial_request_id: 'request-3' }),
    );

    const result = trace.snapshot();
    expect(first.index).toBe(1);
    expect(second.index).toBe(2);
    expect(result).toMatchObject({
      version: 1,
      run_id: trace.runId,
      truncated: false,
      dropped_records: 0,
    });
    expect(
      result.records.map((record) => [
        record.seq,
        record.fork_index,
        record.kind,
      ]),
    ).toEqual([
      [1, 1, 'request_started'],
      [2, 1, 'retry_decision'],
      [3, 1, 'request_started'],
      [4, 1, 'recovery'],
      [5, 2, 'request_started'],
    ]);
    expect(result.records[2]).toMatchObject({
      request_id: 'request-2',
      initial_request_id: 'request-1',
      model: 'compact-model',
      at_ms: 1100,
      elapsed_ms: 100,
      data: { attempt: 2 },
    });
    expect(result.records[3].data).toEqual({
      action: 'drop_messages',
      will_retry: true,
      dropped_messages: 4,
      from_fork_index: 1,
      next_fork_index: 2,
    });
  });

  it('keeps an unobserved trace empty and measures elapsed time monotonically', () => {
    const trace = createCompactionRequestTrace({ sessionId: 'session' });
    expect(trace.snapshot()).toEqual({
      version: 1,
      run_id: trace.runId,
      records: [],
      truncated: false,
      dropped_records: 0,
    });

    vi.mocked(Date.now).mockReturnValue(100);
    vi.mocked(performance.now).mockReturnValue(650);
    trace.beginFork().onObservation(observation({ at_ms: 100 }));
    expect(trace.snapshot().records[0]).toMatchObject({
      at_ms: 100,
      elapsed_ms: 150,
    });
  });

  it('does not invent a next fork after stopped or aborted recovery', () => {
    const trace = createCompactionRequestTrace({ sessionId: 'session' });
    trace.beginFork();
    trace.recordRecovery({ outcome: 'stopped', will_retry: false });
    trace.recordRecovery({ outcome: 'aborted' });
    trace.recordRecovery({ outcome: 'ready' });
    trace.recordRecovery({ outcome: 'stopped', next_fork_index: 4 });
    const data = trace.snapshot().records.map((record) => record.data);
    expect(data[0]).not.toHaveProperty('next_fork_index');
    expect(data[1]).not.toHaveProperty('next_fork_index');
    expect(data[2]).toHaveProperty('next_fork_index', 2);
    expect(data[3]).toHaveProperty('next_fork_index', 4);
    expect(data.every((item) => item['from_fork_index'] === 1)).toBe(true);
  });

  it('reconstructs attempts and outer recovery from deduplicated incremental and final records', () => {
    const trace = createCompactionRequestTrace({ sessionId: 'parent-session' });
    const first = trace.beginFork();
    const emit = (
      fork: ReturnType<typeof trace.beginFork>,
      requestId: string,
      initialRequestId: string,
      attempt: number,
      kind: ModelRequestObservation['kind'],
      at: number,
      data: Record<string, unknown>,
    ) => {
      vi.mocked(performance.now).mockReturnValue(at - 500);
      fork.onObservation(
        observation({
          request_id: requestId,
          initial_request_id: initialRequestId,
          attempt,
          kind,
          at_ms: at,
          data,
        }),
      );
    };
    emit(first, 'failed', 'failed', 1, 'request_started', 1100, {});
    emit(first, 'failed', 'failed', 1, 'physical', 1101, {
      stage: 'physical_send',
      attempt_index: 1,
    });
    emit(first, 'failed', 'failed', 1, 'request_finished', 1190, {
      status: 'error',
      status_code: 503,
      latency_ms: 90,
    });
    emit(first, 'failed', 'failed', 1, 'retry_decision', 1190, {
      will_retry: true,
      planned_delay_ms: 500,
      delay_source: 'backoff',
    });
    emit(first, 'failed', 'failed', 1, 'retry_finished', 1715, {
      planned_delay_ms: 500,
      actual_wait_ms: 525,
      wait_status: 'ready',
      next_request_id: 'retried',
    });
    emit(first, 'retried', 'failed', 2, 'request_started', 1720, {});
    emit(first, 'retried', 'failed', 2, 'physical', 1721, {
      stage: 'physical_send',
      attempt_index: 1,
    });
    emit(first, 'retried', 'failed', 2, 'request_finished', 1800, {
      status: 'success',
      latency_ms: 80,
    });
    vi.mocked(Date.now).mockReturnValue(1850);
    vi.mocked(performance.now).mockReturnValue(1350);
    trace.recordRecovery({
      action: 'truncate_head',
      outcome: 'ready',
      will_retry: true,
      before_messages: 20,
      remaining_messages: 12,
      dropped_messages: 8,
    });
    const second = trace.beginFork();
    emit(second, 'recovered', 'recovered', 1, 'request_started', 1900, {});
    emit(second, 'recovered', 'recovered', 1, 'physical', 1901, {
      stage: 'physical_send',
      attempt_index: 1,
    });
    emit(second, 'recovered', 'recovered', 1, 'request_finished', 1950, {
      status: 'success',
      latency_ms: 50,
    });

    const snapshot = trace.snapshot();

    const rebuilt = new Map<
      string,
      CompactionRequestTraceEnvelope['records'][number]
    >();
    // The collector can deliver the final result before delayed incremental logs.
    for (const envelope of [snapshot, snapshot]) {
      for (const record of envelope.records)
        rebuilt.set(`${envelope.run_id}:${record.seq}`, record);
    }
    const records = [...rebuilt.values()].sort(
      (left, right) => left.seq - right.seq,
    );
    expect(records).toEqual(snapshot.records);
    expect(records).toHaveLength(12);
    const attempts = records
      .filter((record) => record.kind === 'request_finished')
      .map((record) => ({
        request_id: record.request_id,
        initial_request_id: record.initial_request_id,
        fork_index: record.fork_index,
        attempt: record.data['attempt'],
        status: record.data['status'],
        latency_ms: record.data['latency_ms'],
      }));
    expect(attempts).toEqual([
      {
        request_id: 'failed',
        initial_request_id: 'failed',
        fork_index: 1,
        attempt: 1,
        status: 'error',
        latency_ms: 90,
      },
      {
        request_id: 'retried',
        initial_request_id: 'failed',
        fork_index: 1,
        attempt: 2,
        status: 'success',
        latency_ms: 80,
      },
      {
        request_id: 'recovered',
        initial_request_id: 'recovered',
        fork_index: 2,
        attempt: 1,
        status: 'success',
        latency_ms: 50,
      },
    ]);
    expect(
      records.find((record) => record.kind === 'retry_decision'),
    ).toMatchObject({
      request_id: 'failed',
      data: {
        will_retry: true,
        planned_delay_ms: 500,
        delay_source: 'backoff',
      },
    });
    expect(
      records.find((record) => record.kind === 'retry_finished'),
    ).toMatchObject({
      request_id: 'failed',
      data: {
        planned_delay_ms: 500,
        actual_wait_ms: 525,
        wait_status: 'ready',
        next_request_id: 'retried',
      },
    });
    expect(records.find((record) => record.kind === 'recovery')).toMatchObject({
      fork_index: 1,
      data: {
        action: 'truncate_head',
        from_fork_index: 1,
        next_fork_index: 2,
        dropped_messages: 8,
      },
    });
    expect(
      records
        .filter((record) => record.kind === 'physical')
        .map((record) => record.request_id),
    ).toEqual(['failed', 'retried', 'recovered']);
  });

  it('caps the accumulated record count but keeps emitting terminal observations', () => {
    const trace = createCompactionRequestTrace({ sessionId: 'session' });
    const fork = trace.beginFork();
    for (let index = 0; index < 270; index++) {
      fork.onObservation(
        observation({
          kind: index === 269 ? 'request_finished' : 'physical',
          data: { status: 'abort' },
        }),
      );
    }
    const result = trace.snapshot();
    expect(result.records).toHaveLength(256);
    expect(result).toMatchObject({ truncated: true, dropped_records: 14 });
    expect(result.records.at(-1)?.seq).toBe(256);
  });

  it('also bounds the snapshot by UTF-8 bytes and marks omitted records', () => {
    const trace = createCompactionRequestTrace({ sessionId: 'session' });
    const fork = trace.beginFork();
    const data = Object.fromEntries(
      Array.from({ length: 16 }, (_, index) => [
        `detail_${index}`,
        '汉字'.repeat(1000),
      ]),
    );
    for (let index = 0; index < 40; index++)
      fork.onObservation(observation({ data }));
    const result = trace.snapshot();
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(
      128 * 1024,
    );
    expect(result.records.length).toBeLessThan(40);
    expect(result.dropped_records).toBe(40 - result.records.length);
    expect(result.truncated).toBe(true);
    expect(result.records[0].data['trace_data_truncated']).toBe(true);
  });

  it('keeps missing numeric facts missing and strips bodies and credentials', () => {
    const trace = createCompactionRequestTrace({ sessionId: 'session' });
    trace.beginFork().onObservation(
      observation({
        data: {
          ttft_ms: undefined,
          latency_ms: Number.NaN,
          status_code: Number.POSITIVE_INFINITY,
          retry_count: 0,
          billable: false,
          error_message: 'Authorization: Bearer PRIVATE-TOKEN',
          endpoint: 'https://user:password@api.example/v1?token=PRIVATE-QUERY',
          prompt: 'PRIVATE-PROMPT',
          messages: [{ content: 'PRIVATE-MESSAGE' }],
          raw_response: 'PRIVATE-RESPONSE',
          headers: { authorization: 'PRIVATE-HEADER' },
          usage: { input_tokens: 10, output_tokens: 2 },
        },
      }),
    );
    const data = trace.snapshot().records[0].data;
    expect(data).not.toHaveProperty('ttft_ms');
    expect(data).not.toHaveProperty('latency_ms');
    expect(data).not.toHaveProperty('status_code');
    expect(data).toMatchObject({
      retry_count: 0,
      billable: false,
      endpoint: 'https://api.example/v1',
      usage: { input_tokens: 10, output_tokens: 2 },
    });
    expect(JSON.stringify(data)).not.toMatch(/PRIVATE|password/);
  });

  it('returns independent snapshots and does not retain caller objects', () => {
    const trace = createCompactionRequestTrace({ sessionId: 'session' });
    const data = { usage: { input_tokens: 10 } };
    trace.beginFork().onObservation(observation({ data }));
    data.usage.input_tokens = 500;
    const first = trace.snapshot();
    (first.records[0].data['usage'] as Record<string, number>)['input_tokens'] =
      1000;
    first.records.length = 0;
    expect(trace.snapshot().records[0].data['usage']).toEqual({
      input_tokens: 10,
    });
  });

  it('survives hostile metadata, cycles and reporter failures', () => {
    const trace = createCompactionRequestTrace({ sessionId: 'session' });
    const fork = trace.beginFork();
    const getter = vi.fn(() => {
      throw new Error('do not invoke');
    });
    const data: Record<string, unknown> = { retry_count: 1 };
    data['cycle'] = data;
    Object.defineProperty(data, 'unsafe', { enumerable: true, get: getter });
    expect(() => fork.onObservation(observation({ data }))).not.toThrow();
    expect(() =>
      fork.onObservation(
        observation({
          data: new Proxy(
            {},
            {
              ownKeys() {
                throw new Error('invalid metadata');
              },
            },
          ),
        }),
      ),
    ).not.toThrow();
    expect(() =>
      fork.onObservation(null as unknown as ModelRequestObservation),
    ).not.toThrow();
    expect(() => trace.recordRecovery({ outcome: 'aborted' })).not.toThrow();
    expect(getter).not.toHaveBeenCalled();
    const result = trace.snapshot();
    expect(result.records).toHaveLength(3);
    expect(result.records[0].data).toEqual({
      retry_count: 1,
      trace_data_truncated: true,
    });
    expect(result).toMatchObject({ truncated: true, dropped_records: 1 });
    expect(result.records.map((record) => record.seq)).toEqual([1, 2, 4]);
  });
});
