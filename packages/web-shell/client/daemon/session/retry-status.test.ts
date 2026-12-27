/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import { updateConnectionFromDaemonEvent } from './mappers.js';
import {
  parseDaemonRetryStatusEvent,
  resolveSessionRetryStatus,
} from './retry-status.js';
import type { DaemonConnectionState } from './types.js';

function applyEvent(
  current: DaemonConnectionState,
  event: DaemonEvent,
): DaemonConnectionState {
  let next = current;
  updateConnectionFromDaemonEvent(event, (update) => {
    next = typeof update === 'function' ? update(next) : update;
  });
  return next;
}

const status = {
  attempt: 3,
  maxRetries: 10,
  delayMs: 252_000,
  retryAt: 1_900_000_000_000,
  statusCode: 503,
  errorMessage: 'upstream overloaded',
};

describe('daemon retry status events', () => {
  it('parses valid active and clear frames and rejects malformed ones', () => {
    expect(
      parseDaemonRetryStatusEvent({
        sessionId: 's1',
        active: true,
        ...status,
      }),
    ).toEqual({ active: true, status });
    expect(parseDaemonRetryStatusEvent({ active: false })).toEqual({
      active: false,
    });
    expect(parseDaemonRetryStatusEvent({ active: true })).toBeUndefined();
    expect(parseDaemonRetryStatusEvent({ active: 'yes' })).toBeUndefined();
  });

  it('stores retryStatus on retry_status and clears it on content, cancel, and turn end', () => {
    const base: DaemonConnectionState = {
      status: 'connected',
      workspaceCwd: '/workspace',
      sessionId: 's1',
    };
    const withRetry = applyEvent(base, {
      type: 'retry_status',
      data: { sessionId: 's1', active: true, ...status },
    } as DaemonEvent);
    expect(withRetry.retryStatus).toEqual(status);

    expect(
      applyEvent(withRetry, {
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'resumed' },
          },
        },
      } as DaemonEvent).retryStatus,
    ).toBeNull();

    expect(
      applyEvent(withRetry, {
        type: 'prompt_cancelled',
        data: { sessionId: 's1' },
      } as DaemonEvent).retryStatus,
    ).toBeNull();

    expect(
      applyEvent(withRetry, {
        type: 'turn_complete',
        data: { sessionId: 's1', stopReason: 'end_turn' },
      } as DaemonEvent).retryStatus,
    ).toBeNull();

    expect(
      applyEvent(withRetry, {
        type: 'retry_status',
        data: { sessionId: 's1', active: false },
      } as DaemonEvent).retryStatus,
    ).toBeNull();
  });

  it('prefers live state, honors an explicit clear, and falls back to the status snapshot', () => {
    expect(resolveSessionRetryStatus(undefined, status)).toEqual(status);
    expect(resolveSessionRetryStatus(null, status)).toBeUndefined();
    expect(resolveSessionRetryStatus(status, undefined)).toEqual(status);
    const explicitClear = applyEvent(
      {
        status: 'connected',
        workspaceCwd: '/workspace',
        sessionId: 's1',
      },
      {
        type: 'retry_status',
        data: { sessionId: 's1', active: false },
      } as DaemonEvent,
    );
    expect(explicitClear.retryStatus).toBeNull();
  });
});
