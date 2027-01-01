/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentSideConnection } from '@agentclientprotocol/sdk';
import type {
  ChildToDaemonRequests,
  ParamsOf,
  ResultOf,
} from '@qwen-code/acp-protocol/child/contract.js';
import type {
  CreateSubSessionParams,
  SubSessionsRequestsToDaemon,
} from '@qwen-code/acp-protocol/child/families/sub-sessions.js';
import type { SubSessionSpawnRequest } from '@qwen-code/qwen-code-core/config/config.js';
import { requestDaemon } from '../child-protocol.js';

/** Sends a request in the name of one session. */
export type SubSessionRequester = <M extends keyof SubSessionsRequestsToDaemon>(
  method: M,
  params: Omit<ParamsOf<ChildToDaemonRequests, M>, 'callerSessionId'>,
) => Promise<ResultOf<ChildToDaemonRequests, M>>;

export function createSubSessionRequester(
  connection: Pick<AgentSideConnection, 'extMethod'>,
  callerSessionId: string,
): SubSessionRequester {
  return async <M extends keyof SubSessionsRequestsToDaemon>(
    method: M,
    params: Omit<ParamsOf<ChildToDaemonRequests, M>, 'callerSessionId'>,
  ) => {
    try {
      return await requestDaemon(connection, method, {
        ...params,
        callerSessionId,
      } as unknown as ParamsOf<ChildToDaemonRequests, M>);
    } catch (error) {
      // The daemon's refusal reason arrives as the RPC error's data.details.
      const details = (error as { data?: { details?: unknown } } | undefined)
        ?.data?.details;
      if (typeof details === 'string' && details.length > 0) {
        throw new Error(details);
      }
      throw error;
    }
  };
}

/** The `createSubSession` params for a spawn request, without unset options. */
export function subSessionCreateParams(
  req: SubSessionSpawnRequest,
): Omit<CreateSubSessionParams, 'callerSessionId'> {
  return {
    prompt: req.prompt,
    ...(req.planApprovalId ? { planApprovalId: req.planApprovalId } : {}),
    completion: req.completion,
    ...(req.notifyOnCompletion
      ? { notifyOnCompletion: req.notifyOnCompletion }
      : {}),
    ...(req.isolation ? { isolation: req.isolation } : {}),
    ...(req.baseSessionId ? { baseSessionId: req.baseSessionId } : {}),
    ...(req.baseRef ? { baseRef: req.baseRef } : {}),
    ...(req.dependsOnSessionIds
      ? { dependsOnSessionIds: req.dependsOnSessionIds }
      : {}),
    ...(req.model ? { model: req.model } : {}),
    ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort } : {}),
    ...(req.name ? { name: req.name } : {}),
    ...(req.workspace !== undefined
      ? {
          workspace: req.workspace,
          workspaceGeneration: req.workspaceGeneration,
          ...(req.idempotencyKey ? { idempotencyKey: req.idempotencyKey } : {}),
          ...(req.daemon ? { daemon: req.daemon } : {}),
          ...(req.requiresYolo ? { requiresYolo: req.requiresYolo } : {}),
          ...(req.requiresAutoMode
            ? { requiresAutoMode: req.requiresAutoMode }
            : {}),
        }
      : {}),
    ...(req.sessionId ? { sessionId: req.sessionId } : {}),
  };
}
