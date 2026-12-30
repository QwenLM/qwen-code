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
            typeof result?.sessionId === 'string' &&
            typeof request.targetSessionId === 'string' &&
            canonicalSessionId(result.sessionId) ===
              canonicalSessionId(request.targetSessionId)
              ? 'success'
              : 'unknown',
        };
      } catch (error) {
        // 409 sub_session_send_refused also covers timeouts after dispatch.
        // Linked sends preflight GET /capabilities, so HTTP errors may precede
        // dispatch and cannot be distinguished from post-dispatch failures.
        const refused =
          error instanceof DaemonCapabilityMissingError ||
          isDaemonUnavailableError(error) ||
          (request.daemon === undefined &&
            error instanceof DaemonHttpError &&
            [400, 401, 403, 404, 413, 422, 429, 501].includes(error.status));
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
