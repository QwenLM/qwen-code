/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BridgeChannelClosedError,
  BridgeTimeoutError,
  SERVE_CONTROL_EXT_METHODS,
} from '../status.js';
import type { ClientSideConnection } from '@agentclientprotocol/sdk';
import type {
  DaemonToChildRequests,
  ParamsOf,
  ResultOf,
} from '@qwen-code/acp-protocol/child/contract.js';
import type { WorkspaceChangeParams } from '@qwen-code/acp-protocol/child/families/lifecycle.js';
import { PERMISSIONS_SET_RULES_METHOD } from '@qwen-code/acp-protocol/child/methods.js';
import type { HarnessChannel } from './channel-lifecycle.js';
import { requestChild } from './request-child.js';
import { WorkspaceChangePartiallyAppliedError } from '../bridgeErrors.js';
import { raceLongLived } from '../utils/race-long-lived.js';
import { withTimeout } from '../utils/with-timeout.js';

export interface ShardBroadcastTarget {
  readonly id: string;
  readonly harness: HarnessChannel;
  readonly connection: Pick<ClientSideConnection, 'extMethod'>;
}

export interface ShardBroadcastContext<T extends ShardBroadcastTarget> {
  readonly boundWorkspace: string;
  readonly liveChannels: () => T[];
  readonly withWorkspaceControl: <R>(
    channel: HarnessChannel,
    fn: () => Promise<R>,
    recordUse?: boolean,
    retireOnTimeout?: boolean,
  ) => Promise<R>;
  readonly invokeChannel: <M extends keyof DaemonToChildRequests>(
    target: T,
    method: M,
    params: ParamsOf<DaemonToChildRequests, M>,
    timeoutMs: number,
  ) => Promise<ResultOf<DaemonToChildRequests, M>>;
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
  SERVE_CONTROL_EXT_METHODS.workspaceHooksReload,
  SERVE_CONTROL_EXT_METHODS.compiledIndexReload,
]);

/**
 * Whether a workspace command actually contacts sibling shards. Callers that
 * invalidate sibling state must use the same predicate as the fan-out itself,
 * or an unrelated command wipes caches on channels it never touched.
 */
export function isShardFanoutMethod(method: string): boolean {
  return (
    DIRECT_FANOUT_METHODS.has(method) || method === PERMISSIONS_SET_RULES_METHOD
  );
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function throwIfUnacknowledged<T extends ShardBroadcastTarget>(
  ctx: ShardBroadcastContext<T>,
  settled: ReadonlyArray<PromiseSettledResult<unknown>>,
  siblings: readonly T[],
  kind: string,
  result: unknown,
  validateFulfilled?: (value: unknown) => string | undefined,
): Promise<void> {
  const failures: Array<{ sibling: T; reason: string }> = [];
  siblings.forEach((sibling, index) => {
    const outcome = settled[index];
    if (!outcome) return;
    if (outcome.status === 'rejected') {
      failures.push({
        sibling,
        reason:
          outcome.reason instanceof Error
            ? outcome.reason.message
            : String(outcome.reason),
      });
      return;
    }
    const invalidReason = validateFulfilled?.(outcome.value);
    if (invalidReason) {
      failures.push({ sibling, reason: invalidReason });
    }
  });
  if (failures.length > 0) {
    // Log each reason before retiring: the thrown error carries only channel
    // ids, so without this an operator cannot tell a disk-reload refusal from
    // a transport timeout.
    for (const { sibling, reason } of failures) {
      ctx.onWarning(
        `qwen serve: ${kind} fan-out failed on ACP shard ${sibling.id}: ${reason}`,
      );
    }
    await Promise.allSettled(
      failures.map(({ sibling }) => ctx.retireUnacknowledged?.(sibling)),
    );
    throw new WorkspaceChangePartiallyAppliedError(
      0,
      kind,
      failures.map(({ sibling }) => sibling.id),
      result,
    );
  }
}

function mergeWorkspaceCommandResult(
  primaryResult: unknown,
  settled: ReadonlyArray<PromiseSettledResult<unknown>>,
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
    // The same key carries two shapes in this tree: skills refresh reports
    // numeric counters, workspace reload reports `sessionsRefreshed` as an id
    // array. Merge on the primary's observed type so neither shape is dropped.
    if (Array.isArray(primaryResult[key])) {
      const values = responses.flatMap((response) => {
        const value = response[key];
        return Array.isArray(value) ? [value] : [];
      });
      if (values.length > 0) merged[key] = values.flat();
      continue;
    }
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
  // A rejected sibling applied nothing. Count it in the failure counters the
  // callers already gate on, so a partial refresh is not reported as fully
  // applied and applied-state bookkeeping is not advanced for that shard.
  const rejected = settled.filter(
    (outcome) => outcome.status === 'rejected',
  ).length;
  if (rejected > 0) {
    for (const key of ['sessionsFailed', 'configsFailed']) {
      const value = merged[key];
      if (typeof value === 'number' && Number.isFinite(value)) {
        merged[key] = value + rejected;
      }
    }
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
  M extends keyof DaemonToChildRequests,
>(
  ctx: ShardBroadcastContext<T>,
  primary: T,
  primaryResult: unknown,
  method: M,
  request: ParamsOf<DaemonToChildRequests, M>,
  timeoutMs: number,
): Promise<unknown> {
  const params = request as Record<string, unknown>;
  const isDirect = DIRECT_FANOUT_METHODS.has(method);
  const isPermissions = method === PERMISSIONS_SET_RULES_METHOD;
  if (!isDirect && !isPermissions) return primaryResult;

  const siblings = ctx
    .liveChannels()
    .filter((candidate) => candidate !== primary && !candidate.harness.isDying);
  if (siblings.length === 0) return primaryResult;

  const isDirectories =
    method === SERVE_CONTROL_EXT_METHODS.workspaceDirectories;
  const change: WorkspaceChangeParams | undefined = isDirectories
    ? ({
        v: 1,
        revision: 0,
        kind: 'directories',
        tightening: false,
        cwd: ctx.boundWorkspace,
        action: params['action'],
        path: params['path'],
      } as WorkspaceChangeParams)
    : isPermissions
      ? {
          v: 1,
          revision: 0,
          kind: 'permissions',
          tightening: false,
          cwd: ctx.boundWorkspace,
          ...(params['scope'] === 'user' || params['scope'] === 'workspace'
            ? { scope: params['scope'] }
            : {}),
        }
      : undefined;

  const isModelPreferencesReload =
    method === SERVE_CONTROL_EXT_METHODS.workspaceReload &&
    params['modelPreferencesOnly'] === true;
  const settled = await Promise.allSettled(
    siblings.map((sibling) =>
      ctx.withWorkspaceControl(
        sibling.harness,
        (): Promise<unknown> =>
          change
            ? ctx.invokeChannel(
                sibling,
                SERVE_CONTROL_EXT_METHODS.workspaceChange,
                change,
                timeoutMs,
              )
            : ctx.invokeChannel(sibling, method, request, timeoutMs),
        true,
        !isModelPreferencesReload,
      ),
    ),
  );

  const isSettingsReload =
    method === SERVE_CONTROL_EXT_METHODS.workspaceReload &&
    params['generatedUiOnly'] !== true &&
    params['modelPreferencesOnly'] !== true;
  const validateCompiledIndexAck =
    method === SERVE_CONTROL_EXT_METHODS.compiledIndexReload
      ? (value: unknown): string | undefined => {
          if (!isObjectRecord(value) || value['accepted'] !== true) {
            return 'did not accept compiled index reload';
          }
          if (
            !isObjectRecord(primaryResult) ||
            primaryResult['accepted'] !== true
          ) {
            return 'accepted compiled index reload while primary shard did not';
          }
          if (
            params['restorePrevious'] !== true &&
            typeof primaryResult['rev'] === 'string' &&
            value['rev'] !== primaryResult['rev']
          ) {
            return `loaded compiled index rev ${String(value['rev'])} instead of ${primaryResult['rev']}`;
          }
          return undefined;
        }
      : undefined;
  if (
    isPermissions ||
    isDirectories ||
    isSettingsReload ||
    method === SERVE_CONTROL_EXT_METHODS.projectHooksApprove ||
    method === SERVE_CONTROL_EXT_METHODS.workspaceHooksReload ||
    method === SERVE_CONTROL_EXT_METHODS.compiledIndexReload
  ) {
    await throwIfUnacknowledged(
      ctx,
      settled,
      siblings,
      isDirectories
        ? 'directories'
        : isPermissions
          ? 'permissions'
          : isSettingsReload
            ? 'settings'
            : method === SERVE_CONTROL_EXT_METHODS.projectHooksApprove
              ? 'projectHooksApprove'
              : method === SERVE_CONTROL_EXT_METHODS.compiledIndexReload
                ? 'compiledIndexReload'
                : 'workspaceHooksReload',
      primaryResult,
      validateCompiledIndexAck,
    );
  }
  if (isModelPreferencesReload) {
    const failed = siblings.filter(
      (_, index) => settled[index]?.status === 'rejected',
    );
    if (failed.length > 0) {
      siblings.forEach((sibling, index) => {
        const outcome = settled[index];
        if (outcome?.status !== 'rejected') return;
        ctx.onWarning(
          `qwen serve: modelPreferences fan-out failed on ACP shard ${sibling.id}: ${outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)}`,
        );
      });
      throw new WorkspaceChangePartiallyAppliedError(
        0,
        'settings',
        failed.map((sibling) => sibling.id),
        primaryResult,
      );
    }
  }

  settled.forEach((outcome, idx) => {
    if (outcome.status === 'rejected') {
      ctx.onWarning(
        `qwen serve: workspace command ${method} fan-out failed on ACP shard ${siblings[idx]?.id}: ${outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)}`,
      );
    }
  });
  if (method === SERVE_CONTROL_EXT_METHODS.workspaceHooksReload) {
    return {
      reloaded:
        isObjectRecord(primaryResult) &&
        primaryResult['reloaded'] === true &&
        settled.every(
          (outcome) =>
            outcome.status === 'fulfilled' &&
            isObjectRecord(outcome.value) &&
            outcome.value['reloaded'] === true,
        ),
    };
  }
  const count = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) ? value : 0;
  const normalizedPrimary =
    method === SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh &&
    isObjectRecord(primaryResult)
      ? {
          ...primaryResult,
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
        }
      : primaryResult;
  return mergeWorkspaceCommandResult(normalizedPrimary, settled);
}

/**
 * Fans out an extMethod call (e.g. `workspaceMcpReload`, runtime MCP add/remove)
 * best-effort to all live sibling shards after the primary channel handled it.
 */
export async function fanOutExtMethodToSiblingShards<
  T extends ShardBroadcastTarget,
  M extends keyof DaemonToChildRequests,
>(
  ctx: ShardBroadcastContext<T>,
  primary: T,
  method: M,
  params: ParamsOf<DaemonToChildRequests, M>,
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
      return;
    }
    // A fulfilled `skipped` response means the sibling did not apply the
    // change either; without this the route reports the primary's success
    // while that shard's sessions never get the server's tools.
    if (isObjectRecord(outcome.value) && outcome.value['skipped'] === true) {
      ctx.onWarning(
        `qwen serve: ${method} was skipped on ACP shard ${siblings[idx]?.id}: ${String(outcome.value['reason'] ?? 'not accepted')}`,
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
  trackReload: <R>(target: T, pending: Promise<R>) => Promise<R>;
  onWarning: (message: string) => void;
  retire: (target: T) => Promise<unknown>;
}): ShardBroadcastContext<T> {
  return {
    boundWorkspace: deps.boundWorkspace,
    liveChannels: deps.liveChannels,
    withWorkspaceControl: deps.withWorkspaceControl,
    invokeChannel: async (target, method, request, timeoutMs) => {
      const params = request as Record<string, unknown>;
      const pending = raceLongLived(
        requestChild(target.connection, method, request),
        deps.closedReject(target),
      );
      return await withTimeout(
        method === SERVE_CONTROL_EXT_METHODS.workspaceReload &&
          params['generatedUiOnly'] !== true &&
          params['modelPreferencesOnly'] !== true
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
 * Retire the primary's OAuth bookkeeping for every managed server the status
 * refresh now reports as no longer `pending`. OAuth finishes asynchronously, so
 * siblings reconciled at request time while the server was still pending and
 * hold none of its tools; when `ctx` is given, re-reconcile them against the
 * now-shared credentials. Best effort: this runs inside a status read, and a
 * shard that misses it still replays desired config on its next fresh session.
 * Siblings only reconcile — they never start a second authorization flow.
 */
export async function reconcileCompletedMcpAuthentications<
  T extends ShardBroadcastTarget & {
    workspaceMcpAuthenticationServerNames: Set<string>;
    workspaceMcpAuthenticationTimers: Map<string, NodeJS.Timeout>;
    workspaceMcpAuthenticationReleases: Map<string, () => void>;
  },
>(
  ctx: ShardBroadcastContext<T> | undefined,
  primary: T,
  rawServers: ReadonlyArray<{ name: string; authenticationState?: string }>,
  timeoutMs: number,
): Promise<void> {
  const completed: string[] = [];
  for (const serverName of primary.workspaceMcpAuthenticationServerNames) {
    const server = rawServers.find(
      (candidate) => candidate.name === serverName,
    );
    if (server === undefined || server.authenticationState === 'pending') {
      continue;
    }
    primary.workspaceMcpAuthenticationServerNames.delete(serverName);
    primary.harness.lastUsedAt = Date.now();
    const timer = primary.workspaceMcpAuthenticationTimers.get(serverName);
    if (timer) clearTimeout(timer);
    primary.workspaceMcpAuthenticationTimers.delete(serverName);
    primary.workspaceMcpAuthenticationReleases.get(serverName)?.();
    primary.workspaceMcpAuthenticationReleases.delete(serverName);
    completed.push(serverName);
  }
  if (!ctx) return;
  for (const serverName of completed) {
    await fanOutExtMethodToSiblingShards(
      ctx,
      primary,
      SERVE_CONTROL_EXT_METHODS.workspaceChange,
      {
        v: 1,
        revision: 0,
        kind: 'mcpManage',
        tightening: false,
        cwd: ctx.boundWorkspace,
        serverName,
        action: 'authenticate',
      } satisfies WorkspaceChangeParams,
      timeoutMs,
    );
  }
}

/**
 * A wedged shard must not fail the whole create. Retry once on a healthy
 * sibling (or a new child): a failed attempt's shard is excluded from selection
 * either by `emptyReapPending` or by its unsettled abandoned newSession, and the
 * retry re-takes admission. Only a requested sessionId is fenced here, because
 * its id reservation is released at settlement rather than synchronously.
 */
export function planWedgedShardRetry<T extends object>(
  error: unknown,
  opts: {
    shardingEnabled: boolean;
    shuttingDown: boolean;
    /**
     * A requested sessionId stays fenced until its abandoned attempt settles;
     * retrying it now would hit the id reservation. Callers pass this only for
     * that shape — an anonymous create retries on another shard instead.
     */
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
