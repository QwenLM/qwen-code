/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DaemonCapabilityMissingError,
  DaemonHttpError,
  type SendToSubSessionRequest,
} from '@qwen-code/sdk/daemon';
import { isDaemonUnavailableError } from '../../daemon/availability.js';
import type { BatchResultItem } from './SubSessionsOverview';

const CALLER_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// The daemon canonicalizes caller UUIDs but preserves internal and legacy IDs.
function canonicalSessionId(value: string): string {
  return CALLER_UUID.test(value) ? value.toLowerCase() : value;
}

export function matchesFollowUpTarget(
  actual: unknown,
  target: string,
): boolean {
  return (
    typeof actual === 'string' &&
    canonicalSessionId(actual) === canonicalSessionId(target)
  );
}

export function isFollowUpRefused(error: unknown, linked: boolean): boolean {
  // A generic 409 can include a timeout after dispatch. Linked sends also
  // preflight /capabilities, so their HTTP errors are ambiguous.
  return (
    error instanceof DaemonCapabilityMissingError ||
    isDaemonUnavailableError(error) ||
    (!linked &&
      error instanceof DaemonHttpError &&
      ([400, 401, 403, 404, 413, 422, 429, 501].includes(error.status) ||
        (error.status === 409 &&
          typeof error.body === 'object' &&
          error.body !== null &&
          'code' in error.body &&
          error.body.code === 'managed_sub_session_binding_mismatch')))
  );
}

export async function sendFollowUpBatch(
  targets: readonly {
    row: { key: string; label: string };
    request: SendToSubSessionRequest;
  }[],
  send: (request: SendToSubSessionRequest) => Promise<{ sessionId: string }>,
  signal: AbortSignal,
  publish: (items: BatchResultItem[]) => void,
) {
  const items: BatchResultItem[] = targets.map(({ row }) => ({
    key: row.key,
    label: row.label,
    status: 'queued',
  }));
  let next = 0;
  const stop = () => {
    while (next < items.length) {
      items[next] = { ...items[next]!, status: 'unsent' };
      next++;
    }
    publish(items.slice());
  };
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  async function worker() {
    while (next < targets.length) {
      const index = next++;
      const item = items[index]!;
      const { request } = targets[index]!;
      items[index] = { ...item, status: 'sending' };
      publish(items.slice());
      try {
        const result = await send(request);
        items[index] = {
          ...item,
          status:
            typeof request.targetSessionId === 'string' &&
            matchesFollowUpTarget(result?.sessionId, request.targetSessionId)
              ? 'success'
              : 'unknown',
        };
      } catch (error) {
        const refused = isFollowUpRefused(error, request.daemon !== undefined);
        items[index] = {
          ...item,
          status: refused ? 'failure' : 'unknown',
          error: error instanceof Error ? error.message : String(error),
        };
      }
      publish(items.slice());
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(4, targets.length) }, worker),
  );
  signal.removeEventListener('abort', stop);
  return items;
}
