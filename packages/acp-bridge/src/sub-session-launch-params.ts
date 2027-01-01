/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import {
  INVALID_MANAGED_WORKSPACE,
  isManagedSubSessionKey,
  parseManagedSubSessionWorkspace,
} from '@qwen-code/acp-protocol/child/sub-session-limits.js';
import {
  isValidCronTaskRoutingId,
  MAX_CRON_TASK_ROUTING_ID_LENGTH,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  isValidSubSessionBaseRef,
  mergeSubSessionDependencies,
} from '@qwen-code/qwen-code-core/subSessionConstants';
import {
  MAX_SUB_SESSION_DEPENDENCIES,
  type CreateSubSessionInfo,
} from './bridgeOptions.js';
import { isScheduledTaskRunSource } from './session/session-source.js';

/** What a new worktree starts from. The caller has checked `isolation`. */
export function parseWorktreeStack(
  params: Record<string, unknown>,
): Pick<
  CreateSubSessionInfo,
  'baseSessionId' | 'baseRef' | 'dependsOnSessionIds'
> {
  const baseSessionId = params['baseSessionId'];
  const baseRef = params['baseRef'];
  const rawDependencies = params['dependsOnSessionIds'];
  if (
    (baseSessionId !== undefined ||
      baseRef !== undefined ||
      rawDependencies !== undefined) &&
    params['isolation'] !== 'worktree'
  ) {
    throw RequestError.invalidParams(
      undefined,
      '`baseSessionId`, `baseRef` and `dependsOnSessionIds` require isolation: "worktree".',
    );
  }
  if (baseSessionId !== undefined && baseRef !== undefined) {
    throw RequestError.invalidParams(
      undefined,
      '`baseSessionId` and `baseRef` are mutually exclusive',
    );
  }
  if (baseSessionId !== undefined && !isValidCronTaskRoutingId(baseSessionId)) {
    throw RequestError.invalidParams(
      undefined,
      `\`baseSessionId\` must be a non-empty string of at most ${MAX_CRON_TASK_ROUTING_ID_LENGTH} characters without control characters`,
    );
  }
  if (baseRef !== undefined && !isValidSubSessionBaseRef(baseRef)) {
    throw RequestError.invalidParams(
      undefined,
      '`baseRef` must be a single Git ref or commit SHA: no leading "-", no whitespace or control characters, and no "..", "@{" or "\\"',
    );
  }
  let dependsOnSessionIds: string[] | undefined;
  if (rawDependencies !== undefined) {
    if (
      !Array.isArray(rawDependencies) ||
      rawDependencies.length === 0 ||
      rawDependencies.length > MAX_SUB_SESSION_DEPENDENCIES
    ) {
      throw RequestError.invalidParams(
        undefined,
        `\`dependsOnSessionIds\` must be a non-empty array of at most ${MAX_SUB_SESSION_DEPENDENCIES} session ids`,
      );
    }
    const ids: string[] = [];
    for (const id of rawDependencies) {
      if (!isValidCronTaskRoutingId(id)) {
        throw RequestError.invalidParams(
          undefined,
          `\`dependsOnSessionIds\` entries must be non-empty strings of at most ${MAX_CRON_TASK_ROUTING_ID_LENGTH} characters without control characters`,
        );
      }
      ids.push(id);
    }
    dependsOnSessionIds = ids;
  }
  const dependencies = mergeSubSessionDependencies(
    dependsOnSessionIds,
    typeof baseSessionId === 'string' ? baseSessionId : undefined,
  );
  if (dependencies && dependencies.length > MAX_SUB_SESSION_DEPENDENCIES) {
    throw RequestError.invalidParams(
      undefined,
      `\`dependsOnSessionIds\` plus \`baseSessionId\` exceeds the ${MAX_SUB_SESSION_DEPENDENCIES}-dependency limit after deduplication`,
    );
  }
  return {
    ...(typeof baseSessionId === 'string' ? { baseSessionId } : {}),
    ...(typeof baseRef === 'string' ? { baseRef } : {}),
    ...(dependencies ? { dependsOnSessionIds: dependencies } : {}),
  };
}

export function parseCompletionNotice(
  params: Record<string, unknown>,
  source: Parameters<typeof isScheduledTaskRunSource>[0],
): Pick<CreateSubSessionInfo, 'notifyOnCompletion'> {
  const notifyOnCompletion = params['notifyOnCompletion'];
  if (notifyOnCompletion === undefined) return {};
  if (
    notifyOnCompletion !== true ||
    params['completion'] !== 'sent' ||
    isScheduledTaskRunSource(source)
  ) {
    throw RequestError.invalidParams(
      undefined,
      "`notifyOnCompletion` must be true, requires `completion` 'sent' and is not supported for scheduled-task runs",
    );
  }
  return { notifyOnCompletion };
}

export function parseManagedSubSessionKey(params: Record<string, unknown>) {
  const key = params['idempotencyKey'];
  if (key === undefined) return {};
  const ws = params['workspace'];
  if (
    typeof ws !== 'string' ||
    !parseManagedSubSessionWorkspace(ws.trim()) ||
    !isManagedSubSessionKey(key)
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid Managed delegation idempotencyKey',
    );
  }
  return { idempotencyKey: key };
}

export function assertValidManagedWorkspaceSelector(
  workspace: string,
  daemon: unknown,
  sessionId?: unknown,
): asserts sessionId is string | undefined {
  const id = parseManagedSubSessionWorkspace(workspace.trim());
  if (id === null)
    throw RequestError.invalidParams(undefined, INVALID_MANAGED_WORKSPACE);
  if (
    sessionId !== undefined &&
    (!id || !isValidCronTaskRoutingId(sessionId))
  ) {
    throw RequestError.invalidParams(undefined, 'Invalid Managed session');
  }
  if (id !== undefined && daemon !== undefined)
    throw RequestError.invalidParams(
      undefined,
      'Cannot combine a "managed:" workspace target with `daemon`.',
    );
}
