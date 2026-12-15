/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { matchRoute } from '../../src/daemon/acpTransportUtils.js';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import type { DaemonSessionContextCompositionStatus } from '../../src/daemon/context-composition-types.js';

describe('context composition SDK route and client', () => {
  it('maps GET /session/:id/context-composition to _qwen/session/context_composition', () => {
    const matched = matchRoute('/session/sess-42/context-composition', 'GET');
    expect(matched).not.toBeNull();
    expect(matched?.mapping.method).toBe('_qwen/session/context_composition');
    expect(
      matched?.mapping.extractParams(
        matched.segments,
        undefined,
        'GET',
        new URLSearchParams(),
      ),
    ).toEqual({
      sessionId: 'sess-42',
    });
  });

  it('fetches GET /session/:id/context-composition via DaemonClient.sessionContextComposition', async () => {
    const payload: DaemonSessionContextCompositionStatus = {
      v: 1,
      sessionId: 'sess-42',
      collectedAt: '2026-12-15T10:00:00.000Z',
      composition: {
        modelName: 'test-model',
        contextWindowSize: 128_000,
        contextWindowKnown: true,
        activeHistoryAvailable: true,
        overallAccuracy: 'estimated',
        isCompressed: false,
        redactionStats: {
          internalLayersWithheld: 1,
          hiddenThoughtsOmitted: 0,
          secretsRedactedCount: 0,
        },
        systemPrompt: {
          estimatedTokens: 1000,
          accuracy: 'estimated',
          layers: [],
        },
        startupContext: {
          estimatedTokens: 200,
          accuracy: 'estimated',
          skipped: false,
          items: [],
        },
        compression: {
          isCompressed: false,
          accuracy: 'estimated',
          summaryEstimatedTokens: 0,
          attachmentsEstimatedTokens: 0,
          restoredAttachmentCount: 0,
          hasRetainedTail: false,
          visibility: 'unavailable',
        },
        turns: {
          estimatedTokens: 300,
          accuracy: 'estimated',
          totalTurns: 1,
          truncated: false,
          omittedEarlierTurns: 0,
          items: [],
        },
      },
    };

    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );

    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:4170',
      fetch: fetchMock as unknown as typeof fetch,
    });

    const result = await client.sessionContextComposition(
      'sess-42',
      'client-1',
    );
    expect(result).toEqual(payload);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'http://127.0.0.1:4170/session/sess-42/context-composition',
    );
    expect((init.headers as Record<string, string>)['X-Qwen-Client-Id']).toBe(
      'client-1',
    );
  });
});
