/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  extractToolPhaseBreakdown as protocolExtractToolPhaseBreakdown,
  extractTranscriptTiming as protocolExtractTranscriptTiming,
  normalizeTranscriptTraceId as protocolNormalizeTranscriptTraceId,
  type DaemonTranscriptTimingMeta as ProtocolTimingMeta,
  type DaemonTranscriptToolPhaseBreakdown as ProtocolPhaseBreakdown,
} from '@qwen-code/sdk-protocol';
import {
  extractToolPhaseBreakdown as protocolUtilsExtractToolPhaseBreakdown,
  extractTranscriptTiming as protocolUtilsExtractTranscriptTiming,
  normalizeTranscriptTraceId as protocolUtilsNormalizeTranscriptTraceId,
} from '@qwen-code/sdk-protocol/ui/utils';
import type {
  DaemonTranscriptTimingMeta as ProtocolUiTimingMeta,
  DaemonTranscriptToolPhaseBreakdown as ProtocolUiPhaseBreakdown,
} from '@qwen-code/sdk-protocol/ui/types';
import {
  extractToolPhaseBreakdown as daemonExtractToolPhaseBreakdown,
  extractTranscriptTiming as daemonExtractTranscriptTiming,
  normalizeTranscriptTraceId as daemonNormalizeTranscriptTraceId,
  type DaemonTranscriptTimingMeta as DaemonTimingMeta,
  type DaemonTranscriptToolPhaseBreakdown as DaemonPhaseBreakdown,
} from '../../src/daemon/index.js';
import {
  extractToolPhaseBreakdown,
  extractTranscriptTiming,
  normalizeDaemonEvent,
  normalizeTranscriptTraceId,
  type DaemonTranscriptTimingMeta,
  type DaemonTranscriptToolPhaseBreakdown,
} from '../../src/daemon/ui/index.js';
import { transcriptTimingWireTypesInSync } from '../../src/daemon/types-sync.js';

const VALID_TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';

describe('transcript timing protocol exports and type parity', () => {
  it('re-exports identical runtime helpers across sdk-protocol and SDK subpaths', () => {
    expect(extractTranscriptTiming).toBe(protocolExtractTranscriptTiming);
    expect(extractTranscriptTiming).toBe(protocolUtilsExtractTranscriptTiming);
    expect(extractTranscriptTiming).toBe(daemonExtractTranscriptTiming);

    expect(normalizeTranscriptTraceId).toBe(protocolNormalizeTranscriptTraceId);
    expect(normalizeTranscriptTraceId).toBe(
      protocolUtilsNormalizeTranscriptTraceId,
    );
    expect(normalizeTranscriptTraceId).toBe(daemonNormalizeTranscriptTraceId);

    expect(extractToolPhaseBreakdown).toBe(protocolExtractToolPhaseBreakdown);
    expect(extractToolPhaseBreakdown).toBe(
      protocolUtilsExtractToolPhaseBreakdown,
    );
    expect(extractToolPhaseBreakdown).toBe(daemonExtractToolPhaseBreakdown);
  });

  it('keeps protocol, daemon/ui, daemon, and bridge timing types in sync', () => {
    expect(transcriptTimingWireTypesInSync).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
    ]);
    expectTypeOf<DaemonTranscriptTimingMeta>().toEqualTypeOf<ProtocolTimingMeta>();
    expectTypeOf<DaemonTranscriptTimingMeta>().toEqualTypeOf<ProtocolUiTimingMeta>();
    expectTypeOf<DaemonTranscriptTimingMeta>().toEqualTypeOf<DaemonTimingMeta>();
    expectTypeOf<DaemonTranscriptToolPhaseBreakdown>().toEqualTypeOf<ProtocolPhaseBreakdown>();
    expectTypeOf<DaemonTranscriptToolPhaseBreakdown>().toEqualTypeOf<ProtocolUiPhaseBreakdown>();
    expectTypeOf<DaemonTranscriptToolPhaseBreakdown>().toEqualTypeOf<DaemonPhaseBreakdown>();
    expectTypeOf<DaemonTranscriptTimingMeta['traceId']>().toEqualTypeOf<
      string | undefined
    >();
    expectTypeOf<DaemonTranscriptTimingMeta['phaseBreakdown']>().toEqualTypeOf<
      DaemonTranscriptToolPhaseBreakdown | undefined
    >();
  });
});

describe('normalizeTranscriptTraceId', () => {
  it.each([
    VALID_TRACE_ID,
    '00000000000000000000000000000001',
    'ffffffffffffffffffffffffffffffff',
    '0123456789abcdef0123456789abcdef',
  ])('accepts valid 32-char lowercase W3C trace ID %s', (traceId) => {
    expect(normalizeTranscriptTraceId(traceId)).toBe(traceId);
  });

  it.each([
    ['all-zero W3C trace ID', '0'.repeat(32)],
    ['31 hex chars (too short)', 'a'.repeat(31)],
    ['33 hex chars (too long)', 'a'.repeat(33)],
    ['uppercase hex', VALID_TRACE_ID.toUpperCase()],
    ['mixed-case hex', `${VALID_TRACE_ID.slice(0, 31)}A`],
    ['non-hex character', `${VALID_TRACE_ID.slice(0, 31)}g`],
    ['hyphenated UUID', '4bf92f35-77b3-4da6-a3ce-929d0e0e'],
    ['0x-prefixed hex', `0x${'a'.repeat(30)}`],
    ['full W3C traceparent', `00-${VALID_TRACE_ID}-00f067aa0ba902b7-01`],
    ['W3C tracestate', 'congo=t61rcWkgMzE,rojo=00f067aa0ba902b7'],
    ['leading space', ` ${VALID_TRACE_ID}`],
    ['trailing space', `${VALID_TRACE_ID} `],
    ['trailing newline', `${VALID_TRACE_ID}\n`],
    ['empty string', ''],
    ['whitespace only', '   '],
    ['undefined', undefined],
    ['null', null],
    ['number', 12345],
    ['boolean', true],
    ['object', { traceId: VALID_TRACE_ID }],
    ['array', [VALID_TRACE_ID]],
  ])('rejects invalid traceId: %s', (_label, raw) => {
    expect(normalizeTranscriptTraceId(raw)).toBeUndefined();
  });
});

describe('extractToolPhaseBreakdown', () => {
  it('accepts all four whitelisted phase durations including zero and MAX_SAFE_INTEGER', () => {
    expect(
      extractToolPhaseBreakdown({
        approvalWaitMs: 0,
        runtimeWaitMs: 120,
        brokerDispatchMs: 35,
        deliveryMs: Number.MAX_SAFE_INTEGER,
      }),
    ).toEqual({
      approvalWaitMs: 0,
      runtimeWaitMs: 120,
      brokerDispatchMs: 35,
      deliveryMs: Number.MAX_SAFE_INTEGER,
    });
  });

  it('normalizes -0 to canonical 0', () => {
    const result = extractToolPhaseBreakdown({ approvalWaitMs: -0 });
    expect(result).toEqual({ approvalWaitMs: 0 });
    expect(Object.is(result?.approvalWaitMs, 0)).toBe(true);
  });

  it('preserves only the present whitelisted keys without undefined placeholders', () => {
    const input = { runtimeWaitMs: 42 };
    const result = extractToolPhaseBreakdown(input);
    expect(result).toEqual({ runtimeWaitMs: 42 });
    expect(result).not.toBe(input);
    expect(Object.keys(result ?? {})).toEqual(['runtimeWaitMs']);
  });

  it('strips unknown and topology fields while keeping valid phase keys', () => {
    const result = extractToolPhaseBreakdown({
      approvalWaitMs: 250,
      deliveryMs: 18,
      instanceId: 'inst-secret-1',
      bootId: 'boot-secret-2',
      host: 'worker-01.internal',
      hostname: 'worker-01',
      workerUrl: 'http://10.0.0.5:8080',
      queueWaitMs: 99,
      totalMs: 400,
    });
    expect(result).toEqual({
      approvalWaitMs: 250,
      deliveryMs: 18,
    });
    expect(Object.keys(result ?? {})).toEqual(['approvalWaitMs', 'deliveryMs']);
  });

  it('strips a numeric non-allowlisted key named host', () => {
    const result = extractToolPhaseBreakdown({
      approvalWaitMs: 120,
      host: 42,
      hostname: 43,
      instanceId: 44,
    });
    expect(result).toEqual({ approvalWaitMs: 120 });
    expect(Object.keys(result ?? {})).toEqual(['approvalWaitMs']);
  });

  it.each([
    ['negative integer', -1],
    ['fractional number', 12.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['unsafe integer', Number.MAX_SAFE_INTEGER + 1],
    ['numeric string', '15'],
    ['null', null],
    ['undefined', undefined],
    ['boolean', true],
    ['object', { ms: 10 }],
    ['array', [10]],
  ])(
    'drops invalid field value (%s) without dropping valid sibling keys',
    (_label, badValue) => {
      expect(
        extractToolPhaseBreakdown({
          approvalWaitMs: badValue,
          runtimeWaitMs: 80,
          brokerDispatchMs: badValue,
          deliveryMs: 5,
        }),
      ).toEqual({
        runtimeWaitMs: 80,
        deliveryMs: 5,
      });
    },
  );

  it.each([
    ['empty object', {}],
    [
      'only unknown topology keys',
      { instanceId: 'i-1', bootId: 'b-1', host: 'h-1' },
    ],
    [
      'all four keys invalid',
      {
        approvalWaitMs: -5,
        runtimeWaitMs: 1.25,
        brokerDispatchMs: Number.NaN,
        deliveryMs: '10',
      },
    ],
    ['null', null],
    ['undefined', undefined],
    ['string', '100'],
    ['number', 100],
    ['array', [10, 20]],
  ])('returns undefined instead of empty object for %s', (_label, input) => {
    expect(extractToolPhaseBreakdown(input)).toBeUndefined();
  });

  it('ignores inherited prototype properties and supports null-prototype objects', () => {
    const inherited = Object.create({ approvalWaitMs: 50 });
    expect(extractToolPhaseBreakdown(inherited)).toBeUndefined();

    const nullProto = Object.assign(
      Object.create(null) as Record<string, unknown>,
      {
        brokerDispatchMs: 14,
        instanceId: 'hidden',
      },
    );
    expect(extractToolPhaseBreakdown(nullProto)).toEqual({
      brokerDispatchMs: 14,
    });
  });
});

describe('extractTranscriptTiming with traceId and phaseBreakdown', () => {
  it('preserves exact legacy output for request and tool frames without new fields', () => {
    const requestTiming = extractTranscriptTiming({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        timing: {
          kind: 'request',
          executionId: 'exec-1',
          status: 'ok',
          durationMs: 6544,
          ttftMs: 2344,
          firstVisibleOffsetMs: 2544,
          startedAt: 1_760_000_000_000,
          responseId: 'chatcmpl-abc',
          promptId: 'session-1########0',
          model: 'qwen3.8-max',
        },
      },
    });
    expect(requestTiming).toEqual({
      kind: 'request',
      executionId: 'exec-1',
      status: 'ok',
      durationMs: 6544,
      ttftMs: 2344,
      firstVisibleOffsetMs: 2544,
      startedAt: 1_760_000_000_000,
      responseId: 'chatcmpl-abc',
      promptId: 'session-1########0',
      model: 'qwen3.8-max',
    });
    expect(requestTiming).not.toHaveProperty('traceId');
    expect(requestTiming).not.toHaveProperty('phaseBreakdown');

    const toolTiming = extractTranscriptTiming({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        timing: {
          kind: 'tool',
          durationMs: 16,
          startedAt: 1_760_000_001_000,
          callId: 'call-1',
          toolName: 'read_file',
          toolStatus: 'success',
          responseId: 'chatcmpl-abc',
        },
      },
    });
    expect(toolTiming).toEqual({
      kind: 'tool',
      durationMs: 16,
      startedAt: 1_760_000_001_000,
      callId: 'call-1',
      toolName: 'read_file',
      toolStatus: 'success',
      responseId: 'chatcmpl-abc',
    });
    expect(toolTiming).not.toHaveProperty('traceId');
    expect(toolTiming).not.toHaveProperty('phaseBreakdown');
  });

  it('extracts valid traceId on request frames and always strips phaseBreakdown on request frames', () => {
    const update = {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        timing: {
          kind: 'request',
          durationMs: 1200,
          status: 'ok',
          traceId: VALID_TRACE_ID,
          phaseBreakdown: {
            approvalWaitMs: 10,
            runtimeWaitMs: 20,
            brokerDispatchMs: 30,
            deliveryMs: 40,
          },
        },
      },
    };
    const timing = extractTranscriptTiming(update);
    expect(timing).toEqual({
      kind: 'request',
      durationMs: 1200,
      status: 'ok',
      traceId: VALID_TRACE_ID,
    });
    expect(timing).not.toHaveProperty('phaseBreakdown');
    expect(
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: { update },
      }),
    ).toEqual([]);
  });

  it('extracts valid traceId and redacted phaseBreakdown on tool frames', () => {
    const update = {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        timing: {
          kind: 'tool',
          durationMs: 500,
          callId: 'call-managed-1',
          toolName: 'run_shell_command',
          toolStatus: 'success',
          traceId: VALID_TRACE_ID,
          phaseBreakdown: {
            approvalWaitMs: 900,
            runtimeWaitMs: 150,
            brokerDispatchMs: 25,
            deliveryMs: 10,
            instanceId: 'inst-1',
            bootId: 'boot-1',
            host: '10.0.0.1',
          },
        },
      },
    };
    const timing = extractTranscriptTiming(update);
    expect(timing).toEqual({
      kind: 'tool',
      durationMs: 500,
      callId: 'call-managed-1',
      toolName: 'run_shell_command',
      toolStatus: 'success',
      traceId: VALID_TRACE_ID,
      phaseBreakdown: {
        approvalWaitMs: 900,
        runtimeWaitMs: 150,
        brokerDispatchMs: 25,
        deliveryMs: 10,
      },
    });
    expect(
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: { update },
      }),
    ).toEqual([]);
  });

  it('extracts traceId and phaseBreakdown independently on tool frames', () => {
    const withTraceIdOnly = extractTranscriptTiming({
      _meta: {
        timing: {
          kind: 'tool',
          durationMs: 75,
          callId: 'call-trace-only',
          traceId: VALID_TRACE_ID,
        },
      },
    });
    expect(withTraceIdOnly).toEqual({
      kind: 'tool',
      durationMs: 75,
      callId: 'call-trace-only',
      traceId: VALID_TRACE_ID,
    });
    expect(withTraceIdOnly).not.toHaveProperty('phaseBreakdown');

    const withBreakdownOnly = extractTranscriptTiming({
      _meta: {
        timing: {
          kind: 'tool',
          durationMs: 75,
          callId: 'call-breakdown-only',
          phaseBreakdown: { deliveryMs: 12 },
        },
      },
    });
    expect(withBreakdownOnly).toEqual({
      kind: 'tool',
      durationMs: 75,
      callId: 'call-breakdown-only',
      phaseBreakdown: { deliveryMs: 12 },
    });
    expect(withBreakdownOnly).not.toHaveProperty('traceId');
  });

  it('omits invalid traceId and all-invalid phaseBreakdown without dropping the timing frame', () => {
    const requestTiming = extractTranscriptTiming({
      _meta: {
        timing: {
          kind: 'request',
          durationMs: 300,
          traceId: `00-${VALID_TRACE_ID}-00f067aa0ba902b7-01`,
        },
      },
    });
    expect(requestTiming).toEqual({ kind: 'request', durationMs: 300 });
    expect(requestTiming).not.toHaveProperty('traceId');

    const toolTiming = extractTranscriptTiming({
      _meta: {
        timing: {
          kind: 'tool',
          durationMs: 300,
          callId: 'call-2',
          traceId: '0'.repeat(32),
          phaseBreakdown: {
            approvalWaitMs: -1,
            runtimeWaitMs: Number.NaN,
            brokerDispatchMs: 1.5,
            deliveryMs: '12',
            instanceId: 'inst-2',
          },
        },
      },
    });
    expect(toolTiming).toEqual({
      kind: 'tool',
      durationMs: 300,
      callId: 'call-2',
    });
    expect(toolTiming).not.toHaveProperty('traceId');
    expect(toolTiming).not.toHaveProperty('phaseBreakdown');
  });

  it('ignores inherited traceId and phaseBreakdown properties on timing', () => {
    const inheritedTiming = Object.assign(
      Object.create({
        traceId: VALID_TRACE_ID,
        phaseBreakdown: { approvalWaitMs: 100 },
      }) as Record<string, unknown>,
      { kind: 'tool', durationMs: 40, callId: 'call-3' },
    );
    const timing = extractTranscriptTiming({
      _meta: { timing: inheritedTiming },
    });
    expect(timing).toEqual({
      kind: 'tool',
      durationMs: 40,
      callId: 'call-3',
    });
    expect(timing).not.toHaveProperty('traceId');
    expect(timing).not.toHaveProperty('phaseBreakdown');
  });
});
