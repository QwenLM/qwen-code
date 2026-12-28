/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import { normalizeSessionId } from '../session-id.js';

export interface SessionCloseHost {
  isLive(sessionId: string): boolean;
  /** Rejects when the transcript cannot be written. */
  persist(sessionId: string): Promise<void>;
  close(sessionId: string): Promise<void>;
}

export async function handleSessionClose(
  params: Record<string, unknown>,
  host: SessionCloseHost,
): Promise<Record<string, unknown>> {
  const rawSessionId = params['sessionId'];
  if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  const sessionId = normalizeSessionId(rawSessionId);
  // Validated for the contract only: the kernel bounds its own close.
  const drainTimeoutMs = params['drainTimeoutMs'];
  if (
    drainTimeoutMs !== undefined &&
    (typeof drainTimeoutMs !== 'number' ||
      !Number.isSafeInteger(drainTimeoutMs) ||
      drainTimeoutMs < 1 ||
      drainTimeoutMs > 2_147_483_647)
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid session close drain timeout',
    );
  }
  const cancelReason = params['cancelReason'];
  if (cancelReason !== undefined && cancelReason !== 'user') {
    throw RequestError.invalidParams(
      undefined,
      'Invalid session close cancellation reason',
    );
  }
  const operationId = params['retirementOperationId'];
  if (
    operationId !== undefined &&
    (typeof operationId !== 'string' ||
      operationId.length !== 36 ||
      params['requireFlush'] !== true ||
      params['onlyIfUnheld'] !== true ||
      cancelReason !== undefined)
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid strict retirement request',
    );
  }

  const live = host.isLive(sessionId);
  if (operationId !== undefined) {
    if (!live) throw new Error('Retirement requires a live native session');
    return {
      sessionId,
      closed: false,
      holds: [],
      retirementUnavailable: true,
      retirementOperationId: operationId,
    };
  }
  // Active work is not tracked yet, so a live session cannot be proven idle.
  if (live && params['onlyIfUnheld'] === true) {
    return { sessionId, closed: false, holds: [] };
  }
  if (live && params['requireFlush'] === true) await host.persist(sessionId);
  await host.close(sessionId);
  return { sessionId, closed: true };
}
