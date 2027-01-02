/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ChatRecord } from './chatRecordingService.js';
import {
  buildPromptUuidBloom,
  decodePromptUuidBloom,
  promptUuidBloomMayContain,
} from './session-prompt-time-sidecar.js';
import {
  buildCompactTelemetryFilterFromIndex,
  packUuidSet,
  parseCompactTelemetryFilter,
  tryFilterSidecarHooksWithProjection,
  unpackUuidSet,
} from './session-transcript-projection-telemetry-filter.js';

function hookRecord(uuid: string, parentUuid: string): ChatRecord {
  return {
    uuid,
    parentUuid,
    sessionId: 's1',
    timestamp: '2026-12-18T00:00:00.000Z',
    type: 'system',
    subtype: 'ui_telemetry',
    cwd: '/project',
    version: '0.30.6',
    systemPayload: {
      uiEvent: {
        'event.name': 'hook_lifecycle',
        v: 1,
        kind: 'hook',
        executionId: `exec-${uuid}`,
        runtimeId: 'rt-1',
        sessionId: 's1',
        promptId: 'p1',
        agentId: null,
        eventName: 'PreToolUse',
        hookType: 'command',
        source: 'project',
        name: 'check',
        startedAt: 100,
        phase: 'ended',
        endedAt: 110,
        durationMs: 10,
      },
    },
  } as unknown as ChatRecord;
}

function bloomState(uuids: readonly string[]) {
  const state = decodePromptUuidBloom(
    buildPromptUuidBloom(uuids, uuids.length)!,
  );
  if (!state) throw new Error('production bloom builder rejected the fixture');
  return state;
}

function findPhantom(bloom: ReturnType<typeof bloomState>): string {
  for (let i = 0; i < 10_000; i += 1) {
    const candidate = `phantom-${i}`;
    if (promptUuidBloomMayContain(bloom!, candidate)) return candidate;
  }
  throw new Error('no bloom false positive found');
}

const OVERSIZED = Array.from({ length: 100_001 }, (_, i) => `u-${i}`);

describe('compact projection telemetry filter bloom fallback', () => {
  it('fails closed on a bloom false-positive anchor when only linearAllPhysicalActive is available', () => {
    const bloom = bloomState(OVERSIZED);
    const phantom = findPhantom(bloom);
    const filter = buildCompactTelemetryFilterFromIndex({
      runtimeUuids: OVERSIZED,
      physicalRecordCount: OVERSIZED.length,
      byUuidSize: OVERSIZED.length,
      hasGaps: false,
      anchorUuids: [],
    });
    expect(filter.activeUuids).toBeUndefined();
    expect(filter.linearAllPhysicalActive).toBe(true);

    const result = tryFilterSidecarHooksWithProjection({
      rawSidecar: [hookRecord('hk-phantom', phantom)],
      sessionId: 's1',
      telemetryFilter: filter,
      leafUuid: 'leaf',
      knownActiveTurnUuids: () => new Set(),
      uuidBloom: bloom,
    });
    expect(result).toBeUndefined();
  });

  it('fails closed on a real intermediate anchor when the linear flag has no exact activeUuids', () => {
    const bloom = bloomState(OVERSIZED);
    const filter = buildCompactTelemetryFilterFromIndex({
      runtimeUuids: OVERSIZED,
      physicalRecordCount: OVERSIZED.length,
      byUuidSize: OVERSIZED.length,
      hasGaps: false,
      anchorUuids: [],
    });
    const result = tryFilterSidecarHooksWithProjection({
      rawSidecar: [hookRecord('hk-real', 'u-500')],
      sessionId: 's1',
      telemetryFilter: filter,
      leafUuid: 'leaf',
      knownActiveTurnUuids: () => new Set(),
      uuidBloom: bloom,
    });
    expect(result).toBeUndefined();
  });

  it('keeps the exact activeUuids path: real anchors kept, absent anchors dropped', () => {
    const uuids = ['a1', 'a2'];
    const bloom = bloomState(uuids);
    const filter = buildCompactTelemetryFilterFromIndex({
      runtimeUuids: uuids,
      physicalRecordCount: uuids.length,
      byUuidSize: uuids.length,
      hasGaps: false,
      anchorUuids: [],
    });
    expect(filter.activeUuids).toBeDefined();
    const result = tryFilterSidecarHooksWithProjection({
      rawSidecar: [
        hookRecord('hk-real', 'a1'),
        hookRecord('hk-absent', 'zz-absent'),
      ],
      sessionId: 's1',
      telemetryFilter: filter,
      leafUuid: 'leaf',
      knownActiveTurnUuids: () => new Set(),
      uuidBloom: bloom,
    });
    expect(result?.map((r) => r.uuid)).toEqual(['hk-real']);
  });

  it('fails closed on an ambiguous intermediate anchor of a non-linear oversized snapshot', () => {
    const bloom = bloomState(OVERSIZED);
    const filter = buildCompactTelemetryFilterFromIndex({
      runtimeUuids: OVERSIZED,
      physicalRecordCount: OVERSIZED.length + 1,
      byUuidSize: OVERSIZED.length,
      hasGaps: true,
      anchorUuids: [],
    });
    expect(filter.activeUuids).toBeUndefined();
    expect(filter.linearAllPhysicalActive).toBeUndefined();
    const result = tryFilterSidecarHooksWithProjection({
      rawSidecar: [hookRecord('hk-mid', 'u-500')],
      sessionId: 's1',
      telemetryFilter: filter,
      leafUuid: 'leaf',
      knownActiveTurnUuids: () => new Set(),
      uuidBloom: bloom,
    });
    expect(result).toBeUndefined();
  });
});

describe('compact telemetry filter malformed payload rejection', () => {
  const uuids = new Set([
    '11111111-2222-3333-4444-555555555555',
    'legacy-short-id',
  ]);
  const packed = packUuidSet(uuids);
  const packedBuf = Buffer.from(packed, 'base64');

  const unknownTagBuf = Buffer.from(packedBuf);
  unknownTagBuf[1] = 2;

  // Flip an unused padding bit: decodes to the same valid payload bytes, so
  // only the canonical-base64 check can reject it.
  const b64Alphabet =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const lastDataChar = packed[packed.length - 2]!;
  const nonCanonical =
    packed.slice(0, -2) +
    b64Alphabet[b64Alphabet.indexOf(lastDataChar) ^ 1] +
    '=';

  const malformed: Array<[string, string]> = [
    ['truncated base64', packed.slice(0, -1)],
    [
      'truncated payload',
      packedBuf.subarray(0, packedBuf.length - 3).toString('base64'),
    ],
    ['unknown entry tag', unknownTagBuf.toString('base64')],
    [
      'trailing bytes',
      Buffer.concat([packedBuf, Buffer.from([0])]).toString('base64'),
    ],
    ['non-canonical base64', nonCanonical],
  ];

  it('fixture sanity: the intact payload round-trips and the non-canonical form decodes identically', () => {
    expect(unpackUuidSet(packed)).toEqual(uuids);
    expect(parseCompactTelemetryFilter({ u: packed })?.activeUuids).toEqual(
      uuids,
    );
    expect(Buffer.from(nonCanonical, 'base64').equals(packedBuf)).toBe(true);
  });

  it.each(malformed)('unpackUuidSet rejects %s', (_name, b64) => {
    expect(unpackUuidSet(b64)).toBeUndefined();
  });

  it.each(malformed)('parseCompactTelemetryFilter rejects %s', (_name, b64) => {
    expect(parseCompactTelemetryFilter({ u: b64 })).toBeUndefined();
  });

  it('rejects structurally invalid filter envelopes', () => {
    expect(parseCompactTelemetryFilter(null)).toBeUndefined();
    expect(parseCompactTelemetryFilter([])).toBeUndefined();
    expect(parseCompactTelemetryFilter({ u: 42 })).toBeUndefined();
    expect(parseCompactTelemetryFilter({ la: 2 })).toBeUndefined();
    expect(parseCompactTelemetryFilter({ an: [''] })).toBeUndefined();
    expect(parseCompactTelemetryFilter({ dp: [42] })).toBeUndefined();
    expect(parseCompactTelemetryFilter({ dl: 'x' })).toBeUndefined();
  });
});
