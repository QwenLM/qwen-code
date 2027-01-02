/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DaemonCapabilityMissingError,
  DaemonHttpError,
  isSubSessionSendPreflightRefusal,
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

const PRE_DISPATCH_MANAGED_CODES = new Set([
  'worker_node_offline',
  'worker_workspace_unavailable',
  'worker_gateway_unavailable',
]);

const PRE_DISPATCH_LAUNCH_REFUSAL_REASONS = new Set([
  'too_many',
  'session_not_found',
  'parent_not_persisted',
  'unauthorized',
  'approval_mode_incompatible',
  'model_policy_rejected',
  'disk_space_critical',
]);

function managedPreDispatchRefusal(error: DaemonHttpError): boolean {
  const body = error.body;
  if (typeof body !== 'object' || body === null) return false;
  const code =
    'code' in body && typeof body.code === 'string' ? body.code : undefined;
  return code !== undefined && PRE_DISPATCH_MANAGED_CODES.has(code);
}

function launchPreDispatchRefusal(error: DaemonHttpError): boolean {
  if (error.status !== 409) return false;
  const body = error.body;
  if (typeof body !== 'object' || body === null) return false;
  if (
    !('code' in body) ||
    body.code !== 'sub_session_send_refused' ||
    !('reason' in body) ||
    typeof body.reason !== 'string'
  ) {
    return false;
  }
  return PRE_DISPATCH_LAUNCH_REFUSAL_REASONS.has(body.reason);
}

export function isFollowUpRefused(error: unknown): boolean {
  // A generic 409 can include a timeout after dispatch. Explicit refusal
  // statuses and errors marked by the SDK's own preflight happen before POST.
  return (
    isSubSessionSendPreflightRefusal(error) ||
    error instanceof DaemonCapabilityMissingError ||
    isDaemonUnavailableError(error) ||
    (error instanceof DaemonHttpError &&
      ([400, 401, 403, 404, 413, 422, 429, 501].includes(error.status) ||
        (error.status === 409 &&
          typeof error.body === 'object' &&
          error.body !== null &&
          'code' in error.body &&
          error.body.code === 'managed_sub_session_binding_mismatch') ||
        managedPreDispatchRefusal(error) ||
        launchPreDispatchRefusal(error)))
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
        const refused = isFollowUpRefused(error);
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
