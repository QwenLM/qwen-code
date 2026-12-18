/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AcpSessionBridge } from '../acp-session-bridge.js';
import type { WorkspaceRuntimeRemovalController } from '../routes/workspace-management.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';

export class WorktreeRetentionFlushError extends AggregateError {
  constructor(errors: readonly unknown[]) {
    super(
      errors,
      'Worktree retention ownership capture is incomplete after shutdown',
    );
    this.name = 'WorktreeRetentionFlushError';
  }
}

// One traversal for both predicates: the escalation gates on the flush
// predicate first, so `uncertain ⇒ flush` must stay an invariant. Two copied
// traversals could drift (a new wrapper form taught to only one) and silently
// disable escalation while the flush gate still passes.
function containsError(
  error: unknown,
  matches: (candidate: unknown) => boolean,
): boolean {
  return (
    matches(error) ||
    (error instanceof AggregateError &&
      error.errors.some((candidate) => containsError(candidate, matches)))
  );
}

export function isWorktreeRetentionFlushError(error: unknown): boolean {
  return containsError(
    error,
    (candidate) => candidate instanceof WorktreeRetentionFlushError,
  );
}

/**
 * Synthesized when a teardown step rejected while forgets are still pending,
 * even though the claim flush itself succeeded. Record-write certainty is
 * unknown, so an update restart must not discard it — but the rejected teardown
 * input is cached for the life of the instance, so a signal-driven retry can
 * never observe a different outcome and must escalate instead of looping.
 */
export class WorktreeRetentionUncertainTeardownError extends WorktreeRetentionFlushError {}

/**
 * Shares the flush predicate's traversal so the escalation keeps firing if a
 * later change wraps the error in an AggregateError.
 */
export function isWorktreeRetentionUncertainTeardownError(
  error: unknown,
): boolean {
  return containsError(
    error,
    (candidate) => candidate instanceof WorktreeRetentionUncertainTeardownError,
  );
}

interface WorkspaceShutdownManagementHandle {
  hasPendingForgetClaims?(): boolean;
  finishDrain?(options?: {
    bridgeShutdownErrors: readonly unknown[];
  }): Promise<unknown[]>;
}

function readWorkspaceManagementHandle(
  locals: Record<string, unknown> | undefined,
): WorkspaceShutdownManagementHandle | undefined {
  return locals?.['workspaceManagementHandle'] as
    | WorkspaceShutdownManagementHandle
    | undefined;
}

export function hasPendingForgetClaimsForApp(
  app: { locals?: Record<string, unknown> } | undefined,
): boolean {
  return (
    readWorkspaceManagementHandle(app?.locals)?.hasPendingForgetClaims?.() ===
    true
  );
}

export async function shutdownWorkspaceBridgesAndDrainRetention(params: {
  locals: Record<string, unknown> | undefined;
  runtimeBridges: readonly AcpSessionBridge[];
  shutdownBridges: WeakSet<AcpSessionBridge>;
  channelWorkerShutdownError: Error | undefined;
  processRegistryShutdown: Promise<Error | undefined> | undefined;
  logError: (message: string, error: Error | null) => void;
}): Promise<Error | undefined> {
  const {
    locals,
    runtimeBridges,
    shutdownBridges,
    channelWorkerShutdownError,
    processRegistryShutdown,
    logError,
  } = params;
  const runtimeRemoval = locals?.['workspaceRuntimeRemoval'] as
    | WorkspaceRuntimeRemovalController
    | undefined;
  const workspaceRegistry = locals?.['workspaceRegistry'] as
    | WorkspaceRegistry
    | undefined;
  const managedRuntimeBridges = new Set<AcpSessionBridge>();
  const bridgeShutdownErrors: unknown[] = [];
  let bridgeShutdownError: Error | undefined;
  if (runtimeRemoval && workspaceRegistry) {
    const managedRuntimes = workspaceRegistry.listManaged();
    for (const workspaceRuntime of managedRuntimes) {
      managedRuntimeBridges.add(workspaceRuntime.bridge);
    }
    await Promise.all(
      managedRuntimes.map((workspaceRuntime) =>
        runtimeRemoval
          .disposeRuntime(workspaceRuntime, 'daemon_shutdown')
          .catch((err: unknown) => {
            bridgeShutdownErrors.push(err);
            logError(
              'workspace runtime shutdown error',
              err instanceof Error ? err : null,
            );
            bridgeShutdownError =
              err instanceof Error ? err : new Error(String(err));
            try {
              workspaceRuntime.bridge.killAllSync();
            } catch {
              // Continue shutting down the remaining runtimes.
            }
          }),
      ),
    );
  }
  for (const bridgeForShutdown of runtimeBridges) {
    if (managedRuntimeBridges.has(bridgeForShutdown)) continue;
    if (shutdownBridges.has(bridgeForShutdown)) continue;
    shutdownBridges.add(bridgeForShutdown);
    await bridgeForShutdown.shutdown().catch((err: unknown) => {
      shutdownBridges.delete(bridgeForShutdown);
      bridgeShutdownErrors.push(err);
      logError('bridge shutdown error', err instanceof Error ? err : null);
      bridgeShutdownError = err instanceof Error ? err : new Error(String(err));
    });
  }
  if (channelWorkerShutdownError) {
    bridgeShutdownErrors.push(channelWorkerShutdownError);
  }
  const processRegistryError = await processRegistryShutdown;
  if (processRegistryError) {
    logError('ACP process registry shutdown error', processRegistryError);
    bridgeShutdownError ??= processRegistryError;
    bridgeShutdownErrors.push(processRegistryError);
  }
  const drainErrors = await readWorkspaceManagementHandle(
    locals,
  )?.finishDrain?.({
    bridgeShutdownErrors,
  });
  const retentionFailure = drainErrors?.find(isWorktreeRetentionFlushError);
  if (retentionFailure) throw retentionFailure;
  if (drainErrors && drainErrors.length > 0) {
    const first = drainErrors[0];
    bridgeShutdownError ??=
      first instanceof Error ? first : new Error(String(first));
  }
  return bridgeShutdownError;
}
