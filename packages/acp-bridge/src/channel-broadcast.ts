/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BridgeChannelClosedError,
  BridgeTimeoutError,
  SERVE_CONTROL_EXT_METHODS,
  type ServeWorkspaceSkillsRefreshResult,
} from './status.js';
import type { HarnessChannel } from './channel-lifecycle.js';
import { WorkspaceChangePartiallyAppliedError } from './bridgeErrors.js';
import { raceLongLived } from './race-long-lived.js';
import { withTimeout } from './with-timeout.js';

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
  readonly retireUnacknowledged?: (target: T) => Promise<unknown>;
}

const DIRECT_FANOUT_METHODS = new Set<string>([
  SERVE_CONTROL_EXT_METHODS.workspaceReload,
  SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
  SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
  SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow,
  SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart,
  SERVE_CONTROL_EXT_METHODS.workspaceDirectories,
  SERVE_CONTROL_EXT_METHODS.projectHooksApprove,
]);

const PERMISSIONS_SET_RULES_METHOD = 'qwen/permissions/setRules';

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function throwIfUnacknowledged<T extends ShardBroadcastTarget>(
  ctx: ShardBroadcastContext<T>,
  settled: ReadonlyArray<PromiseSettledResult<Record<string, unknown>>>,
  siblings: readonly T[],
  kind: string,
  result: unknown,
): Promise<void> {
  const failed = siblings.filter(
    (_, index) => settled[index]?.status === 'rejected',
  );
  if (failed.length > 0) {
    await Promise.allSettled(
      failed.map((sibling) => ctx.retireUnacknowledged?.(sibling)),
    );
    throw new WorkspaceChangePartiallyAppliedError(
      0,
      kind,
      failed.map((sibling) => sibling.id),
      result,
    );
  }
}

function mergeWorkspaceCommandResult(
  primaryResult: unknown,
  settled: ReadonlyArray<PromiseSettledResult<Record<string, unknown>>>,
): unknown {
  if (!isObjectRecord(primaryResult)) return primaryResult;
  const responses = [
    primaryResult,
    ...settled.flatMap((outcome) =>
      outcome.status === 'fulfilled' && isObjectRecord(outcome.value)
        ? [outcome.value]
        : [],
    ),
  ];
  const merged = { ...primaryResult };
  for (const key of [
    'configsRefreshed',
    'configsFailed',
    'sessionsRefreshed',
    'sessionsFailed',
  ]) {
    let count = 0;
    let seen = false;
    for (const response of responses) {
      const value = response[key];
      if (typeof value === 'number' && Number.isFinite(value)) {
        seen = true;
        count += value;
      }
    }
    if (seen) merged[key] = count;
  }
  for (const key of ['sessionsSkipped', 'warnings', 'errors']) {
    const values = responses.flatMap((response) => {
      const value = response[key];
      return Array.isArray(value) ? [value] : [];
    });
    if (values.length > 0) merged[key] = values.flat();
  }
  return merged;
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

  const isDirectories =
    method === SERVE_CONTROL_EXT_METHODS.workspaceDirectories;
  const fanoutMethod =
    isPermissions || isDirectories
      ? SERVE_CONTROL_EXT_METHODS.workspaceChange
      : method;
  const fanoutParams: Record<string, unknown> = isDirectories
    ? {
        v: 1,
        revision: 0,
        kind: 'directories',
        tightening: false,
        cwd: params?.['cwd'] ?? ctx.boundWorkspace,
        action: params?.['action'],
        path: params?.['path'],
      }
    : isPermissions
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
    const count = (value: unknown): number =>
      typeof value === 'number' && Number.isFinite(value) ? value : 0;
    const merged: ServeWorkspaceSkillsRefreshResult = {
      sessionsRefreshed: count(primaryResult['sessionsRefreshed']),
      sessionsFailed: count(primaryResult['sessionsFailed']),
      configsRefreshed: count(primaryResult['configsRefreshed']),
      configsFailed: count(primaryResult['configsFailed']),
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
        merged.sessionsRefreshed += count(val['sessionsRefreshed']);
        merged.sessionsFailed += count(val['sessionsFailed']);
        merged.configsRefreshed =
          (merged.configsRefreshed ?? 0) + count(val['configsRefreshed']);
        merged.configsFailed =
          (merged.configsFailed ?? 0) + count(val['configsFailed']);
      } else {
        ctx.onWarning(
          `qwen serve: workspace command ${method} fan-out failed on ACP shard ${siblings[idx]?.id}: ${outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)}`,
        );
      }
    });
    return merged;
  }

  if (
    isPermissions ||
    isDirectories ||
    method === SERVE_CONTROL_EXT_METHODS.projectHooksApprove
  ) {
    await throwIfUnacknowledged(
      ctx,
      settled,
      siblings,
      isDirectories
        ? 'directories'
        : isPermissions
          ? 'permissions'
          : 'projectHooksApprove',
      primaryResult,
    );
  }

  settled.forEach((outcome, idx) => {
    if (outcome.status === 'rejected') {
      ctx.onWarning(
        `qwen serve: workspace command ${method} fan-out failed on ACP shard ${siblings[idx]?.id}: ${outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)}`,
      );
    }
  });
  return mergeWorkspaceCommandResult(primaryResult, settled);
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
  requiredChange?: { kind: string; result: unknown },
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
  if (requiredChange) {
    await throwIfUnacknowledged(
      ctx,
      settled,
      siblings,
      requiredChange.kind,
      requiredChange.result,
    );
    return;
  }
  settled.forEach((outcome, idx) => {
    if (outcome.status === 'rejected') {
      ctx.onWarning(
        `qwen serve: ${method} fan-out failed on ACP shard ${siblings[idx]?.id}: ${outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)}`,
      );
    }
  });
}

/**
 * Build the per-workspace broadcast context. Kept here so the control plane
 * only supplies the closures it owns (channel lookup, closed-channel rejection,
 * approval-mode reload tracking, retirement) rather than the wire mechanics.
 */
export function createShardBroadcastContext<
  T extends ShardBroadcastTarget,
>(deps: {
  boundWorkspace: string;
  liveChannels: () => T[];
  withWorkspaceControl: ShardBroadcastContext<T>['withWorkspaceControl'];
  closedReject: (target: T) => Promise<never>;
  trackReload: (
    target: T,
    pending: Promise<Record<string, unknown>>,
  ) => Promise<Record<string, unknown>>;
  onWarning: (message: string) => void;
  retire: (target: T) => Promise<unknown>;
}): ShardBroadcastContext<T> {
  return {
    boundWorkspace: deps.boundWorkspace,
    liveChannels: deps.liveChannels,
    withWorkspaceControl: deps.withWorkspaceControl,
    invokeChannel: async (target, method, params, timeoutMs) => {
      const pending = raceLongLived(
        target.connection.extMethod(method, params),
        deps.closedReject(target),
      );
      return await withTimeout(
        method === SERVE_CONTROL_EXT_METHODS.workspaceReload &&
          params['generatedUiOnly'] !== true
          ? deps.trackReload(target, pending)
          : pending,
        timeoutMs,
        method,
      );
    },
    onWarning: deps.onWarning,
    retireUnacknowledged: deps.retire,
  };
}

/**
 * A wedged shard must not fail the whole create. A failed `newSession` marks
 * the shard `emptyReapPending`, which excludes it from selection, so retry once
 * on a healthy sibling (or a new child). Called only after the caller released
 * admission and the requested-sessionId reservation, which the retry re-takes;
 * an abandoned attempt defers that release, so it is not retried here.
 */
export function planWedgedShardRetry<T extends object>(
  error: unknown,
  opts: {
    shardingEnabled: boolean;
    shuttingDown: boolean;
    /** An abandoned attempt defers release to settlement; retrying now spins. */
    abandoned: boolean;
    retried: WeakSet<T>;
    request: T;
    /** The entry consumed the trust token; the retry must restore it. */
    trustRequests: WeakMap<T, { dispatched: boolean }>;
    trustToken: { dispatched: boolean } | undefined;
  },
): boolean {
  if (
    !opts.shardingEnabled ||
    opts.shuttingDown ||
    opts.abandoned ||
    opts.retried.has(opts.request) ||
    !(
      error instanceof BridgeChannelClosedError ||
      error instanceof BridgeTimeoutError
    )
  ) {
    return false;
  }
  opts.retried.add(opts.request);
  if (opts.trustToken) {
    opts.trustRequests.set(opts.request, opts.trustToken);
  }
  return true;
}
