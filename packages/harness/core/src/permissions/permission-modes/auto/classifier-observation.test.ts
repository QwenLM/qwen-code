/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { createClassifierStageObservation } from './classifier-observation.js';

describe('Classifier request correlation', () => {
  it.each(['jev', 'fast', 'thinking'] as const)(
    'prefers server IDs while accounting with the original local ID in %s',
    (stage) => {
      const recorder = createClassifierStageObservation(stage);
      recorder.onMetadata({
        model: 'selected',
        requestId: 'local-1',
        requestIdIsLocal: true,
      });
      recorder.onMetadata({
        model: 'selected',
        requestId: 'local-1',
        requestIdIsLocal: true,
        serverRequestId: 'server-1',
        messageId: 'message-not-request',
        usage: { inputTokens: 10, outputTokens: 2 },
      });
      expect(recorder.complete('allow')).toMatchObject({
        request_count: 1,
        request_ids: ['server-1'],
        usage_by_model: [{ usage: { inputTokens: 10, outputTokens: 2 } }],
      });
    },
  );
  it('does not deduplicate local accounting by a shared server ID', () => {
    const recorder = createClassifierStageObservation('thinking');
    for (const requestId of ['local-1', 'local-2']) {
      recorder.onMetadata({
        model: 'selected',
        requestId,
        requestIdIsLocal: true,
        serverRequestId: 'shared-server',
        usage: { inputTokens: 10, outputTokens: 2 },
      });
    }
    expect(recorder.complete('allow')).toMatchObject({
      request_count: 2,
      request_ids: ['shared-server'],
      usage_by_model: [{ usage: { inputTokens: 20, outputTokens: 4 } }],
    });
  });
  it.each(['jev', 'fast', 'thinking'] as const)(
    'does not promote local or message IDs into %s platform join keys',
    (stage) => {
      const recorder = createClassifierStageObservation(stage);
      recorder.onMetadata({
        model: 'selected',
        requestId: 'local-only',
        requestIdIsLocal: true,
        messageId: 'not-an-http-id',
        usage: { inputTokens: 3 },
      });
      expect(recorder.complete('allow')).toMatchObject({
        request_count: 1,
        request_ids: [],
        usage_state: 'partial',
      });
    },
  );
  it.each(['jev', 'fast', 'thinking'] as const)(
    'preserves IDs actually sent by Bailian / Qoder in %s',
    (stage) => {
      const recorder = createClassifierStageObservation(stage);
      recorder.onMetadata({ model: 'managed', requestId: 'sent-request' });
      expect(recorder.complete('allow')).toMatchObject({
        request_count: 1,
        request_ids: ['sent-request'],
      });
      recorder.onMetadata({
        model: 'managed',
        requestId: 'sent-request',
        serverRequestId: 'server-request',
      });
      expect(recorder.complete('allow')).toMatchObject({
        request_count: 1,
        request_ids: ['server-request'],
      });
    },
  );
  it('counts a JEV call with only a server ID without inventing a local ID', () => {
    const recorder = createClassifierStageObservation('jev');
    recorder.onMetadata({ model: 'managed', serverRequestId: 'server-only' });
    expect(recorder.complete('allow')).toMatchObject({
      request_count: 1,
      request_ids: ['server-only'],
    });
  });
});
