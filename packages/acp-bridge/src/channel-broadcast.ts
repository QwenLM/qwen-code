/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  SERVE_CONTROL_EXT_METHODS,
  type ServeWorkspaceSkillsRefreshResult,
} from './status.js';
import type { HarnessChannel } from './channel-lifecycle.js';

export interface ShardBroadcastTarget {
  readonly id: string;
  readonly harness: HarnessChannel;
  readonly connection: {
    extMethod(
      method: string,
      params: Record<string, unknown>,
    ): Promise<Record<string, unknown>>;
  };
}

export interface ShardBroadcastContext<T extends ShardBroadcastTarget> {
  readonly boundWorkspace: string;
  readonly liveChannels: () => T[];
  readonly withWorkspaceControl: <R>(
    channel: HarnessChannel,
    fn: () => Promise<R>,
  ) => Promise<R>;
  readonly invokeChannel: (
    target: T,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ) => Promise<Record<string, unknown>>;
  readonly onWarning: (message: string) => void;
}

const DIRECT_FANOUT_METHODS = new Set<string>([
  SERVE_CONTROL_EXT_METHODS.workspaceReload,
  SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
  SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
  SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow,
  SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart,
]);

const PERMISSIONS_SET_RULES_METHOD = 'qwen/permissions/setRules';

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Fans out a workspace-level control command to sibling shards in
 * single-factory sharding mode. For `qwen/permissions/setRules`, siblings
 * reload rules from disk via `workspaceChange` (`tightening: false`) so only
 * the primary channel writes settings files and running turns are not
 * interrupted.
 */
export async function fanOutWorkspaceCommandToShards<
  T extends ShardBroadcastTarget,
>(
  ctx: ShardBroadcastContext<T>,
  primary: T,
  primaryResult: unknown,
  method: string,
  params: Record<string, unknown> | undefined,
  timeoutMs: number,
): Promise<unknown> {
  const isDirect = DIRECT_FANOUT_METHODS.has(method);
  const isPermissions = method === PERMISSIONS_SET_RULES_METHOD;
  if (!isDirect && !isPermissions) return primaryResult;

  const siblings = ctx
    .liveChannels()
    .filter((candidate) => candidate !== primary && !candidate.harness.isDying);
  if (siblings.length === 0) return primaryResult;

  const fanoutMethod = isPermissions
    ? SERVE_CONTROL_EXT_METHODS.workspaceChange
    : method;
  const fanoutParams: Record<string, unknown> = isPermissions
    ? {
        v: 1,
        revision: 0,
        kind: 'permissions',
        tightening: false,
        cwd: ctx.boundWorkspace,
        ...(params?.['scope'] === 'user' || params?.['scope'] === 'workspace'
          ? { scope: params['scope'] }
          : {}),
      }
    : (params ?? {});

  const settled = await Promise.allSettled(
    siblings.map((sibling) =>
      ctx.withWorkspaceControl(sibling.harness, () =>
        ctx.invokeChannel(sibling, fanoutMethod, fanoutParams, timeoutMs),
      ),
    ),
  );

  if (
    method === SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh &&
    isObjectRecord(primaryResult)
  ) {
    const merged: ServeWorkspaceSkillsRefreshResult = {
      sessionsRefreshed: Number(primaryResult['sessionsRefreshed'] ?? 0),
      sessionsFailed: Number(primaryResult['sessionsFailed'] ?? 0),
      configsRefreshed: Number(primaryResult['configsRefreshed'] ?? 0),
      configsFailed: Number(primaryResult['configsFailed'] ?? 0),
      reason:
        primaryResult['reason'] === 'settings' ||
        primaryResult['reason'] === 'content' ||
        primaryResult['reason'] === 'all'
          ? primaryResult['reason']
          : 'all',
    };
    settled.forEach((outcome, idx) => {
      if (outcome.status === 'fulfilled') {
        const val = outcome.value;
        merged.sessionsRefreshed += Number(val['sessionsRefreshed'] ?? 0);
        merged.sessionsFailed += Number(val['sessionsFailed'] ?? 0);
        merged.configsRefreshed =
          (merged.configsRefreshed ?? 0) + Number(val['configsRefreshed'] ?? 0);
        merged.configsFailed =
          (merged.configsFailed ?? 0) + Number(val['configsFailed'] ?? 0);
      } else {
        ctx.onWarning(
          `qwen serve: workspace command ${method} fan-out failed on ACP shard ${siblings[idx]?.id}: ${outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)}`,
        );
      }
    });
    return merged;
  }

  settled.forEach((outcome, idx) => {
    if (outcome.status === 'rejected') {
      ctx.onWarning(
        `qwen serve: workspace command ${method} fan-out failed on ACP shard ${siblings[idx]?.id}: ${outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)}`,
      );
    }
  });
  return primaryResult;
}

/**
 * Fans out an extMethod call (e.g. `workspaceMcpReload`, runtime MCP add/remove)
 * best-effort to all live sibling shards after the primary channel handled it.
 */
export async function fanOutExtMethodToSiblingShards<
  T extends ShardBroadcastTarget,
>(
  ctx: ShardBroadcastContext<T>,
  primary: T,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
): Promise<void> {
  const siblings = ctx
    .liveChannels()
    .filter((candidate) => candidate !== primary && !candidate.harness.isDying);
  if (siblings.length === 0) return;

  const settled = await Promise.allSettled(
    siblings.map((sibling) =>
      ctx.withWorkspaceControl(sibling.harness, () =>
        ctx.invokeChannel(sibling, method, params, timeoutMs),
      ),
    ),
  );
  settled.forEach((outcome, idx) => {
    if (outcome.status === 'rejected') {
      ctx.onWarning(
        `qwen serve: ${method} fan-out failed on ACP shard ${siblings[idx]?.id}: ${outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)}`,
      );
    }
  });
}
