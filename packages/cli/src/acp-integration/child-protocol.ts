/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  RequestError,
  type AgentSideConnection,
} from '@agentclientprotocol/sdk';
import type {
  ChildToDaemonNotifications,
  ChildToDaemonRequests,
  DaemonToChildRequests,
  ParamsOf,
  ResultOf,
} from '@qwen-code/acp-protocol/child/contract.js';

/** The session that a private request is about. */
export function sessionIdOf(
  params: Record<string, unknown>,
  pattern?: RegExp,
): string {
  const sessionId = params['sessionId'];
  if (
    typeof sessionId !== 'string' ||
    sessionId.length === 0 ||
    pattern?.test(sessionId) === false
  ) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  return sessionId;
}

/** The MCP server that a private request is about. */
export function serverNameOf(params: Record<string, unknown>): string {
  const serverName = params['serverName'];
  if (typeof serverName !== 'string' || serverName.length === 0) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid or missing serverName',
    );
  }
  return serverName;
}

/** The daemon's id of a private request that it can cancel. */
export function requestIdOf(params: Record<string, unknown>): string {
  const requestId = params['requestId'];
  if (typeof requestId !== 'string' || requestId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing requestId');
  }
  return requestId;
}

/** Checks what a private request answers against the protocol. */
export function childResult<M extends keyof DaemonToChildRequests>(
  _method: M,
  value: ResultOf<DaemonToChildRequests, M>,
): Record<string, unknown> {
  return value as unknown as Record<string, unknown>;
}

export function notifyDaemon<M extends keyof ChildToDaemonNotifications>(
  connection: Pick<AgentSideConnection, 'extNotification'>,
  method: M,
  params: ParamsOf<ChildToDaemonNotifications, M>,
): Promise<void> {
  return connection.extNotification(
    method,
    params as unknown as Record<string, unknown>,
  );
}

/**
 * Sends one of the protocol's private requests. As with the daemon's requests,
 * the result type is what the protocol promises, not something checked here.
 */
export function requestDaemon<M extends keyof ChildToDaemonRequests>(
  connection: Pick<AgentSideConnection, 'extMethod'>,
  method: M,
  params: ParamsOf<ChildToDaemonRequests, M>,
): Promise<ResultOf<ChildToDaemonRequests, M>> {
  return connection.extMethod(
    method,
    params as unknown as Record<string, unknown>,
  ) as Promise<ResultOf<ChildToDaemonRequests, M>>;
}
