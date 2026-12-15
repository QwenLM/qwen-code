/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
  type ServeContextRequestsCaptureAction,
  type ServeSessionContextRequestsStatus,
} from '@qwen-code/acp-bridge/status';
import type { SessionRequestInspector } from '@qwen-code/qwen-code-core/core/request-inspector.js';

export interface ContextRequestSessionHost {
  readonly requestInspector: SessionRequestInspector;
}

const VALID_CAPTURE_ACTIONS = new Set<ServeContextRequestsCaptureAction>([
  'enable',
  'disable',
  'clear',
]);

export function parseContextRequestsCaptureAction(
  value: unknown,
): ServeContextRequestsCaptureAction {
  if (
    typeof value === 'string' &&
    VALID_CAPTURE_ACTIONS.has(value as ServeContextRequestsCaptureAction)
  ) {
    return value as ServeContextRequestsCaptureAction;
  }
  throw RequestError.invalidParams(
    undefined,
    'Invalid capture action: expected enable, disable, or clear',
  );
}

export function readSessionContextRequestsStatus(
  session: ContextRequestSessionHost,
): ServeSessionContextRequestsStatus {
  return session.requestInspector.snapshot();
}

export function applySessionContextRequestsCapture(
  session: ContextRequestSessionHost,
  action: unknown,
): ServeSessionContextRequestsStatus {
  const parsed = parseContextRequestsCaptureAction(action);
  if (parsed === 'enable') return session.requestInspector.setEnabled(true);
  if (parsed === 'disable') return session.requestInspector.setEnabled(false);
  return session.requestInspector.clear();
}

export function handleContextRequestsExtMethod(
  method: string,
  params: Record<string, unknown>,
  resolveSession: (sessionId: string) => ContextRequestSessionHost,
): Record<string, unknown> {
  const sessionId = params['sessionId'];
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  const session = resolveSession(sessionId);
  if (
    session.requestInspector.sessionId !== sessionId ||
    session.requestInspector.isDisposed()
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Session is no longer available',
    );
  }
  if (method === SERVE_STATUS_EXT_METHODS.sessionContextRequests) {
    return readSessionContextRequestsStatus(session) as unknown as Record<
      string,
      unknown
    >;
  }
  if (method === SERVE_CONTROL_EXT_METHODS.sessionContextRequestsCapture) {
    return applySessionContextRequestsCapture(
      session,
      params['action'],
    ) as unknown as Record<string, unknown>;
  }
  throw RequestError.methodNotFound(method);
}
