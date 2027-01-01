/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentSideConnection } from '@agentclientprotocol/sdk';
import type {
  ChildRequestHandlers,
  ChildToDaemonNotifications,
  ChildToDaemonRequests,
  DaemonToChildRequests,
  ParamsOf,
  ResultOf,
} from '@qwen-code/acp-protocol/child/contract.js';

export type DaemonNotificationSender = <
  M extends keyof ChildToDaemonNotifications,
>(
  method: M,
  params: ParamsOf<ChildToDaemonNotifications, M>,
) => Promise<void>;

export type DaemonRequestSender = <M extends keyof ChildToDaemonRequests>(
  method: M,
  params: ParamsOf<ChildToDaemonRequests, M>,
) => Promise<ResultOf<ChildToDaemonRequests, M>>;

export type ProtocolHandler<M extends keyof DaemonToChildRequests> =
  ChildRequestHandlers[M];

export type ProtocolHandlerEntry<M extends keyof DaemonToChildRequests> = {
  [K in M]: readonly [K, ChildRequestHandlers[K]];
}[M];

export type ProtocolHandlerTable = Partial<ChildRequestHandlers>;

export function protocolEntry<M extends keyof DaemonToChildRequests>(
  method: M,
  handler: ChildRequestHandlers[M],
): ProtocolHandlerEntry<M> {
  return [method, handler] as ProtocolHandlerEntry<M>;
}

export function protocolHandlersFromEntries<
  E extends ProtocolHandlerEntry<keyof DaemonToChildRequests>,
>(entries: readonly E[]): Pick<ChildRequestHandlers, E[0]> {
  return Object.fromEntries(entries) as unknown as Pick<
    ChildRequestHandlers,
    E[0]
  >;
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

/** Views a typed wire parameter object as an untrusted record for runtime validation. */
export function asWireRecord(params: unknown): Record<string, unknown> {
  return params !== null && typeof params === 'object' && !Array.isArray(params)
    ? (params as Record<string, unknown>)
    : {};
}
