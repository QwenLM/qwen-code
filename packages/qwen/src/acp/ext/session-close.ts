/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import {
  ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM,
  type ActiveWorkHoldV1,
  type SessionCloseParams,
  type SessionCloseResult,
} from '@qwen-code/acp-protocol/child/families/lifecycle.js';
import { asWireRecord } from '../child-protocol.js';
import { normalizeSessionId } from '../session-id.js';

export interface SessionCloseHost {
  isLive(sessionId: string): boolean;
  /** Rejects when the transcript cannot be written. */
  persist(sessionId: string): Promise<void>;
  close(
    sessionId: string,
    options?: { drainTimeoutMs?: number },
  ): Promise<void>;
  collectHolds?(
    sessionId: string,
    options?: { includeScheduledTasks?: boolean },
  ): ActiveWorkHoldV1[];
}

export async function handleSessionClose(
  params: SessionCloseParams,
  host: SessionCloseHost,
): Promise<SessionCloseResult> {
  const raw = asWireRecord(params);
  const rawSessionId = raw['sessionId'];
  if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  const sessionId = normalizeSessionId(rawSessionId);
  // Validated here, then forwarded to close(): the child caps pending
  // shell-history idle drain at 40% of this budget (max 5 s) and rejects
  // session/close if the flush fails or times out.
  const drainTimeoutMs = raw['drainTimeoutMs'];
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
  const cancelReason = raw['cancelReason'];
  if (cancelReason !== undefined && cancelReason !== 'user') {
    throw RequestError.invalidParams(
      undefined,
      'Invalid session close cancellation reason',
    );
  }
  const operationId = raw['retirementOperationId'];
  if (
    operationId !== undefined &&
    (typeof operationId !== 'string' ||
      operationId.length !== 36 ||
      raw['requireFlush'] !== true ||
      raw[ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM] !== true ||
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
    const holds =
      host.collectHolds?.(sessionId, { includeScheduledTasks: true }) ?? [];
    return {
      sessionId,
      closed: false,
      holds,
      retirementUnavailable: true,
      retirementOperationId: operationId,
    };
  }
  const onlyIfUnheld = raw[ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM] === true;
  if (live && onlyIfUnheld) {
    if (!host.collectHolds) {
      return { sessionId, closed: false, holds: [] };
    }
    const holds = host.collectHolds(sessionId, { includeScheduledTasks: true });
    if (holds.length > 0) {
      return { sessionId, closed: false, holds };
    }
  }
  if (live && raw['requireFlush'] === true) {
    await host.persist(sessionId);
    if (onlyIfUnheld) {
      if (!host.isLive(sessionId)) {
        return { sessionId, closed: true };
      }
      const holdsAfterFlush =
        host.collectHolds?.(sessionId, { includeScheduledTasks: true }) ?? [];
      if (holdsAfterFlush.length > 0) {
        return { sessionId, closed: false, holds: holdsAfterFlush };
      }
    }
  }
  await host.close(
    sessionId,
    drainTimeoutMs !== undefined ? { drainTimeoutMs } : undefined,
  );
  return { sessionId, closed: true };
}
