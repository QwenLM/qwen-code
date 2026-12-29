/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BridgeChannelClosedError,
  BridgeTimeoutError,
  SERVE_CONTROL_EXT_METHODS,
  type ServeWorkspaceMcpStatus,
} from '../status.js';
import type { WorkspaceChangeParams } from '@qwen-code/acp-protocol/child/families/lifecycle.js';
import {
  MCP_OAUTH_CLEAR_PARTIAL_MESSAGE,
  toPublicWorkspaceMcpManageResult,
  type RestartMcpServerResult,
  type WorkspaceMcpManageResult,
} from '@qwen-code/acp-protocol/child/families/mcp.js';
import { PERMISSIONS_SET_RULES_METHOD } from '@qwen-code/acp-protocol/child/methods.js';
import { isMcpEndpointId } from '@qwen-code/acp-protocol/child/mcp-endpoint.js';
import type { HarnessChannel } from './channel-lifecycle.js';
import { WorkspaceChangePartiallyAppliedError } from '../bridgeErrors.js';
import { raceLongLived } from '../utils/race-long-lived.js';
import { withTimeout } from '../utils/with-timeout.js';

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
    recordUse?: boolean,
    retireOnTimeout?: boolean,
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

function liveSiblingShards<T extends ShardBroadcastTarget>(
  ctx: ShardBroadcastContext<T>,
  primary: T,
): T[] {
  return ctx
    .liveChannels()
    .filter((candidate) => candidate !== primary && !candidate.harness.isDying);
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
  settled: ReadonlyArray<PromiseSettledResult<Record<string, unknown>>>,
  siblings: readonly T[],
  kind: string,
  result: unknown,
  validateFulfilled?: (value: Record<string, unknown>) => string | undefined,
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

function mcpEndpointRestartOutcome(result: Record<string, unknown>) {
  if (Array.isArray(result['entries'])) {
    return result['entries'].every(
      (entry) => isObjectRecord(entry) && entry['restarted'] === true,
    )
      ? 'complete'
      : 'failed';
  }
  if (result['restarted'] === true) return 'complete';
  if (result['skipped'] === true) {
    if (result['reason'] === 'disabled') return 'complete';
    if (result['reason'] === 'in_flight') return 'in_flight';
  }
  return 'failed';
}

async function finishMcpEndpointRestart<T extends ShardBroadcastTarget>(
  ctx: ShardBroadcastContext<T> | undefined,
  primary: T,
  siblings: readonly T[],
  serverName: string,
  endpointId: string,
  timeoutMs: number,
  result: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const settled = await Promise.allSettled(
    ctx
      ? siblings.map((sibling) =>
          ctx.withWorkspaceControl(
            sibling.harness,
            () =>
              ctx.invokeChannel(
                sibling,
                SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart,
                {
                  serverName,
                  entryIndex: 'endpoint',
                  endpointId,
                  cwd: ctx.boundWorkspace,
                },
                timeoutMs,
              ),
            true,
            false,
          ),
        )
      : [],
  );
  const outcomes = [
    { id: primary.id, state: mcpEndpointRestartOutcome(result) },
    ...siblings.map(({ id }, index) => {
      const outcome = settled[index];
      const state =
        outcome?.status === 'fulfilled' &&
        isObjectRecord(outcome.value) &&
        outcome.value['restartEndpointId'] === endpointId
          ? mcpEndpointRestartOutcome(outcome.value)
          : 'failed';
      return { id, state };
    }),
  ];
  const failed = outcomes.filter(({ state }) => state === 'failed');
  if (failed.length > 0) {
    throw new WorkspaceChangePartiallyAppliedError(
      0,
      'mcpRestart',
      failed.map(({ id }) => id),
      result,
    );
  }
  if (outcomes.some(({ state }) => state === 'in_flight')) {
    return {
      serverName,
      restarted: false,
      skipped: true,
      reason: 'in_flight',
    } satisfies RestartMcpServerResult;
  }
  return result;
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
  ctx: ShardBroadcastContext<T> | undefined,
  primary: T,
  primaryResult: unknown,
  method: string,
  params: Record<string, unknown> | undefined,
  timeoutMs: number,
): Promise<unknown> {
  const isDirect = DIRECT_FANOUT_METHODS.has(method);
  const isPermissions = method === PERMISSIONS_SET_RULES_METHOD;
  if (!isDirect && !isPermissions) return primaryResult;

  const siblings = ctx ? liveSiblingShards(ctx, primary) : [];
  if (
    method === SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart &&
    isObjectRecord(primaryResult)
  ) {
    const { restartEndpointId, ...result } = primaryResult;
    const shouldRestart =
      result['skipped'] !== true ||
      mcpEndpointRestartOutcome(result) === 'in_flight';
    if (
      isMcpEndpointId(restartEndpointId) &&
      typeof params?.['serverName'] === 'string'
    ) {
      if (shouldRestart) {
        return await finishMcpEndpointRestart(
          ctx,
          primary,
          siblings,
          params['serverName'],
          restartEndpointId,
          timeoutMs,
          result,
        );
      }
      return result;
    }
    if (
      restartEndpointId !== undefined ||
      params?.['entryIndex'] === 'configured'
    ) {
      if (siblings.length > 0 && shouldRestart) {
        throw new WorkspaceChangePartiallyAppliedError(
          0,
          'mcpRestart',
          siblings.map(({ id }) => id),
          result,
        );
      }
      return result;
    }
  }
  if (!ctx || siblings.length === 0) return primaryResult;

  const isDirectories =
    method === SERVE_CONTROL_EXT_METHODS.workspaceDirectories;
  const fanoutMethod =
    isPermissions || isDirectories
      ? SERVE_CONTROL_EXT_METHODS.workspaceChange
      : method;
  const fanoutParams: Record<string, unknown> = isDirectories
    ? ({
        v: 1,
        revision: 0,
        kind: 'directories',
        tightening: false,
        cwd: ctx.boundWorkspace,
        action: params?.['action'],
        path: params?.['path'],
      } as WorkspaceChangeParams)
    : isPermissions
      ? ({
          v: 1,
          revision: 0,
          kind: 'permissions',
          tightening: false,
          cwd: ctx.boundWorkspace,
          ...(params?.['scope'] === 'user' || params?.['scope'] === 'workspace'
            ? { scope: params['scope'] }
            : {}),
        } satisfies WorkspaceChangeParams)
      : (params ?? {});

  const isModelPreferencesReload =
    method === SERVE_CONTROL_EXT_METHODS.workspaceReload &&
    params?.['modelPreferencesOnly'] === true;
  const settled = await Promise.allSettled(
    siblings.map((sibling) =>
      ctx.withWorkspaceControl(
        sibling.harness,
        () => ctx.invokeChannel(sibling, fanoutMethod, fanoutParams, timeoutMs),
        true,
        !isModelPreferencesReload,
      ),
    ),
  );

  const isSettingsReload =
    method === SERVE_CONTROL_EXT_METHODS.workspaceReload &&
    params?.['generatedUiOnly'] !== true &&
    params?.['modelPreferencesOnly'] !== true;
  const validateCompiledIndexAck =
    method === SERVE_CONTROL_EXT_METHODS.compiledIndexReload
      ? (value: Record<string, unknown>): string | undefined => {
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
            params?.['restorePrevious'] !== true &&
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
            outcome.value?.['reloaded'] === true,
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
>(
  ctx: ShardBroadcastContext<T>,
  primary: T,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
  requiredChange?: { kind: string; result: unknown },
): Promise<Array<PromiseSettledResult<Record<string, unknown>>>> {
  const siblings = liveSiblingShards(ctx, primary);
  if (siblings.length === 0) return [];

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
    return settled;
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
  return settled;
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

/** The rows of an earlier status, with what the current owner supports. */
export function retainWorkspaceMcpStatus(
  previous: ServeWorkspaceMcpStatus,
  current: ServeWorkspaceMcpStatus,
): ServeWorkspaceMcpStatus {
  return {
    ...previous,
    runtimeEpoch: current.runtimeEpoch,
    source: current.source,
    configuredRestartSupportedByOwner:
      current.configuredRestartSupportedByOwner,
    // The rows may describe endpoints from the previous snapshot.
    endpointScopedMcpAuthSupportedByOwner: undefined,
  };
}

interface WorkspaceMcpAuthenticationAttempt {
  release?: () => void;
  id?: string;
  timer?: NodeJS.Timeout;
}

interface McpAuthenticationStatusRow {
  name: string;
  authenticationState?: string;
}

export class WorkspaceMcpAuthentications {
  private readonly attempts = new Map<
    string,
    WorkspaceMcpAuthenticationAttempt
  >();

  get size(): number {
    return this.attempts.size;
  }

  get serverNames(): Iterable<string> {
    return this.attempts.keys();
  }

  begin(serverName: string, release: (() => void) | undefined): void {
    this.settle(serverName);
    this.attempts.set(serverName, { release });
  }

  observeStart(
    serverName: string,
    response: Pick<WorkspaceMcpManageResult, 'pending' | 'oauthAttemptId'>,
    timeoutMs: number,
    onTimeout: (timer: NodeJS.Timeout) => void,
  ): void {
    if (!response.pending) {
      this.settle(serverName);
      return;
    }
    const attempt = this.attempts.get(serverName);
    if (!attempt) return;
    attempt.id = response.oauthAttemptId;
    const timer = setTimeout(() => onTimeout(timer), timeoutMs);
    timer.unref();
    attempt.timer = timer;
  }

  isCurrentTimer(serverName: string, timer: NodeJS.Timeout): boolean {
    return this.attempts.get(serverName)?.timer === timer;
  }

  settle(serverName: string): void {
    const attempt = this.attempts.get(serverName);
    this.attempts.delete(serverName);
    if (attempt?.timer) clearTimeout(attempt.timer);
    attempt?.release?.();
  }

  close(): void {
    for (const name of this.attempts.keys()) this.settle(name);
  }

  watch() {
    const waiting = [...this.attempts].filter(([, attempt]) => attempt.timer);
    const ids = waiting.flatMap(([, attempt]) =>
      attempt.id ? [attempt.id] : [],
    );
    return {
      params: ids.length > 0 ? { oauthAttemptIds: ids } : {},
      complete: (
        servers: readonly McpAuthenticationStatusRow[],
        outcomes: unknown,
      ): Array<{ serverName: string; endpointId: string }> => {
        const successful: Array<{ serverName: string; endpointId: string }> =
          [];
        for (const [serverName, attempt] of waiting) {
          if (this.attempts.get(serverName) !== attempt) continue;
          if (attempt.id) {
            if (!Array.isArray(outcomes)) continue;
            const outcome = outcomes
              .filter(isObjectRecord)
              .find((row) => row['id'] === attempt.id);
            const state = outcome?.['state'];
            // A current child that omitted the ID has cleared or replaced the attempt.
            if (outcome && state !== 'succeeded' && state !== 'failed')
              continue;
            const endpointId = outcome?.['endpointId'];
            if (state === 'succeeded' && typeof endpointId === 'string') {
              successful.push({ serverName, endpointId });
            }
          } else {
            const server = servers.find((row) => row.name === serverName);
            if (!server || server.authenticationState === 'pending') {
              continue;
            }
          }
          this.settle(serverName);
        }
        return successful;
      },
    };
  }
}

async function reconcileWorkspaceMcpOAuth<T extends ShardBroadcastTarget>(
  ctx: ShardBroadcastContext<T> | undefined,
  primary: T,
  target: {
    serverName: string;
    action: 'authenticate' | 'clear-auth';
    endpointId?: string | null;
  },
  timeoutMs: number,
): Promise<boolean> {
  const { serverName, action, endpointId } = target;
  if (!ctx || endpointId === null) return true;
  // An older owner may not be able to prove which endpoint it cleared.
  if (!isMcpEndpointId(endpointId)) {
    return liveSiblingShards(ctx, primary).length === 0;
  }
  const outcomes = await fanOutExtMethodToSiblingShards(
    ctx,
    primary,
    SERVE_CONTROL_EXT_METHODS.workspaceChange,
    {
      v: 1,
      revision: 0,
      kind: 'mcpOAuth',
      tightening: false,
      cwd: ctx.boundWorkspace,
      serverName,
      action,
      endpointId,
    } satisfies WorkspaceChangeParams,
    timeoutMs,
  );
  return outcomes.every(
    (outcome) =>
      outcome.status === 'fulfilled' &&
      outcome.value?.['v'] === 1 &&
      outcome.value['revision'] === 0 &&
      outcome.value['acknowledged'] === true &&
      outcome.value['skipped'] !== true,
  );
}

export async function finishWorkspaceMcpManage<T extends ShardBroadcastTarget>(
  ctx: ShardBroadcastContext<T> | undefined,
  primary: T,
  result: WorkspaceMcpManageResult,
  timeoutMs: number,
) {
  const { oauthEndpointId } = result;
  const response = toPublicWorkspaceMcpManageResult(result);
  if (
    !ctx ||
    response.action !== 'clear-auth' ||
    (oauthEndpointId === undefined && !response.changed)
  ) {
    return response;
  }
  const complete = await reconcileWorkspaceMcpOAuth(
    ctx,
    primary,
    {
      serverName: response.serverName,
      action: 'clear-auth',
      endpointId: oauthEndpointId,
    },
    timeoutMs,
  );
  return complete
    ? response
    : {
        ...response,
        messages: [
          ...(response.messages ?? []),
          MCP_OAUTH_CLEAR_PARTIAL_MESSAGE,
        ],
      };
}

export async function reconcileCompletedMcpAuthentications<
  T extends ShardBroadcastTarget & {
    workspaceMcpAuthentications: WorkspaceMcpAuthentications;
  },
>(
  ctx: ShardBroadcastContext<T> | undefined,
  primary: T,
  watch: ReturnType<WorkspaceMcpAuthentications['watch']> | undefined,
  servers: readonly McpAuthenticationStatusRow[],
  outcomes: unknown,
  timeoutMs: number,
): Promise<void> {
  const outstanding = primary.workspaceMcpAuthentications.size;
  const successful = watch?.complete(servers, outcomes) ?? [];
  if (primary.workspaceMcpAuthentications.size !== outstanding) {
    primary.harness.lastUsedAt = Date.now();
  }
  for (const target of successful) {
    await reconcileWorkspaceMcpOAuth(
      ctx,
      primary,
      { ...target, action: 'authenticate' },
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
