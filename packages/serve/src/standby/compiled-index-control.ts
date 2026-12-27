/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import type { Application, Request, Response } from 'express';
import {
  SessionNotFoundError,
  WorkspaceChangePartiallyAppliedError,
} from '@qwen-code/acp-bridge/bridgeErrors';
import {
  MAX_WORKSPACE_PATH_LENGTH,
  translateAndCheckAbsoluteWorkspacePath,
} from '@qwen-code/acp-bridge/workspacePaths';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import {
  CompiledExtensionCatalogError,
  SharedCompiledExtensionCatalog,
  type CompiledExtensionCatalogSnapshot,
  type LoadCompiledExtensionCatalogOptions,
} from '@qwen-code/qwen-code-core/extension/compiled-extension-catalog.js';
import { requestWasAuthenticated } from '../auth.js';
import { listenerIdentityOf } from '../local-control/listener-identity.js';
import { getRequestOAuthSession } from '../remote-oauth/csrf.js';
import { writeStderrLine } from '../support/utils/stdioHelpers.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

export interface ActiveCompiledIndexState {
  readonly path: string;
  readonly generation: number;
  readonly rev?: string;
}

export interface CompiledIndexControlHandle {
  getActiveCompiledIndexState(): ActiveCompiledIndexState | undefined;
  sealAndWait(): Promise<void>;
}

export interface RegisterCompiledIndexControlRoutesDeps {
  workspaceRegistry: WorkspaceRegistry;
  safeBody: (req: Request) => Record<string, unknown>;
  isClosing?: () => boolean;
  onDiagnosticLine?: (line: string) => void;
  catalogOptions?: LoadCompiledExtensionCatalogOptions;
  waitForInFlightBind?: () => Promise<boolean>;
}

class CompiledIndexHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CompiledIndexHttpError';
  }
}

export function normalizeCompiledIndexPathInput(
  rawPath: unknown,
): string | null {
  if (
    typeof rawPath !== 'string' ||
    rawPath.trim().length === 0 ||
    rawPath.includes('\0') ||
    rawPath.length > MAX_WORKSPACE_PATH_LENGTH ||
    rawPath.split(/[/\\]/).includes('..')
  ) {
    return null;
  }
  const translated = translateAndCheckAbsoluteWorkspacePath(rawPath);
  if (translated === null) return null;
  const normalizedTranslated = path.normalize(translated);
  const comparableTranslated =
    process.platform === 'win32' ? translated.replace(/\//g, '\\') : translated;
  if (normalizedTranslated !== comparableTranslated) {
    return null;
  }
  return normalizedTranslated;
}

function parseCompiledIndexReloadBody(body: Record<string, unknown>): string {
  const normalized = normalizeCompiledIndexPathInput(body['compiledIndexPath']);
  if (normalized === null) {
    throw new CompiledIndexHttpError(
      400,
      'INVALID_REQUEST',
      'compiledIndexPath must be a non-empty normalized absolute path.',
    );
  }
  return normalized;
}

function isLiveChildRuntime(runtime: WorkspaceRuntime): boolean {
  return (
    (runtime.bridge.isWorkspaceControlLive?.() ??
      runtime.bridge.isChannelLive?.()) === true
  );
}

function isRpcInvalidParamsError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === -32602
  );
}

function isPartiallyAppliedError(error: unknown): boolean {
  return (
    error instanceof WorkspaceChangePartiallyAppliedError ||
    (typeof error === 'object' &&
      error !== null &&
      (error as { name?: unknown }).name ===
        'WorkspaceChangePartiallyAppliedError')
  );
}

/**
 * Process-global control route: `POST /qwen/control/compiled-index/reload`.
 *
 * Mounted ONLY when `--standby-only` is active. Requires verified
 * primary-listener Bearer auth, validates the compiled index before atomic
 * pointer swap, fans out to live ACP children without spawning cold runtimes
 * or claiming parked standby, and rolls back notified children on failure.
 */
export function registerCompiledIndexControlRoutes(
  app: Application,
  deps: RegisterCompiledIndexControlRoutesDeps,
): CompiledIndexControlHandle {
  const catalog = new SharedCompiledExtensionCatalog();
  let activeState: ActiveCompiledIndexState | undefined;
  let reloadGeneration = 0;
  let sealed = false;
  let reloadTail: Promise<void> = Promise.resolve();
  const isClosing = (): boolean => sealed || deps.isClosing?.() === true;

  const reportDiagnostic = (line: string): void => {
    try {
      (deps.onDiagnosticLine ?? writeStderrLine)(line);
    } catch {
      // Best-effort diagnostics.
    }
  };

  const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const result = reloadTail.then(fn, fn);
    reloadTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  app.post(
    '/qwen/control/compiled-index/reload',
    async (req: Request, res: Response) => {
      if (!requestWasAuthenticated(req) || getRequestOAuthSession(req)) {
        res.status(401).json({
          accepted: false,
          code: 'UNAUTHORIZED',
          error: 'Verified bearer authentication is required.',
        });
        return;
      }
      if (listenerIdentityOf(req).kind !== 'primary') {
        res.status(403).json({
          accepted: false,
          code: 'FORBIDDEN',
          error:
            'Compiled index control is only available on the primary listener.',
        });
        return;
      }
      if (isClosing()) {
        res.status(503).json({
          accepted: false,
          code: 'daemon_shutting_down',
          error: 'Daemon is shutting down.',
        });
        return;
      }

      let compiledIndexPath: string;
      try {
        compiledIndexPath = parseCompiledIndexReloadBody(deps.safeBody(req));
      } catch (error) {
        const err = error as CompiledIndexHttpError;
        res.status(err.status).json({
          accepted: false,
          code: err.code,
          error: err.message,
        });
        return;
      }

      const outcome = await runSerialized(
        async (): Promise<{
          status: number;
          body: Record<string, unknown>;
        }> => {
          if (isClosing()) {
            return {
              status: 503,
              body: {
                accepted: false,
                code: 'daemon_shutting_down',
                error: 'Daemon is shutting down.',
              },
            };
          }

          let nextSnapshot: CompiledExtensionCatalogSnapshot;
          try {
            nextSnapshot = catalog.loadFromFile(
              compiledIndexPath,
              deps.catalogOptions,
            );
          } catch (error) {
            if (error instanceof CompiledExtensionCatalogError) {
              return {
                status: error.code === 'INVALID_INDEX_PATH' ? 400 : 422,
                body: {
                  accepted: false,
                  code: error.code,
                  error: error.message,
                },
              };
            }
            return {
              status: 422,
              body: {
                accepted: false,
                code: 'COMPILED_INDEX_INVALID',
                error: error instanceof Error ? error.message : String(error),
              },
            };
          }

          const nextCompiledIndexPath = nextSnapshot.resolvedIndexPath;
          const previousSnapshot = catalog.getSnapshot();
          const previousRev = previousSnapshot?.rev ?? activeState?.rev;
          const previousCompiledIndexPath = activeState?.path;
          const previousResolvedIndexPath = previousSnapshot?.resolvedIndexPath;
          const rollbackPath =
            previousResolvedIndexPath ?? previousCompiledIndexPath;
          // When a mutable regular file is overwritten in place, rollbackPath
          // equals nextCompiledIndexPath and now holds the failing revision;
          // ask touched children to restore their in-memory prior snapshot.
          const canRollbackByPath =
            rollbackPath !== undefined &&
            rollbackPath !== nextCompiledIndexPath;
          const rollbackPayload = canRollbackByPath
            ? { compiledIndexPath: rollbackPath }
            : { restorePrevious: true };
          const notified = new Set<WorkspaceRuntime>();
          const touched: WorkspaceRuntime[] = [];
          let firstFailure: unknown;

          const rollbackTouched = async (): Promise<void> => {
            if (touched.length === 0) return;
            const results = await Promise.allSettled(
              touched.map((runtime) =>
                runtime.bridge.invokeWorkspaceCommand(
                  SERVE_CONTROL_EXT_METHODS.compiledIndexReload,
                  rollbackPayload,
                ),
              ),
            );
            for (let i = 0; i < touched.length; i++) {
              const outcome = results[i]!;
              const runtime = touched[i]!;
              if (outcome.status === 'rejected') {
                const detail =
                  outcome.reason instanceof Error
                    ? outcome.reason.message
                    : String(outcome.reason);
                reportDiagnostic(
                  `qwen serve: POST /qwen/control/compiled-index/reload rollback failed for ${runtime.workspaceCwd}: ${detail}`,
                );
              } else if (
                typeof outcome.value !== 'object' ||
                outcome.value === null ||
                (outcome.value as { accepted?: unknown }).accepted !== true
              ) {
                reportDiagnostic(
                  `qwen serve: POST /qwen/control/compiled-index/reload rollback was not accepted by ${runtime.workspaceCwd}`,
                );
              } else if (
                !canRollbackByPath &&
                (outcome.value as { restored?: unknown }).restored === false
              ) {
                reportDiagnostic(
                  `qwen serve: POST /qwen/control/compiled-index/reload rollback had no previous compiled index snapshot on ${runtime.workspaceCwd}`,
                );
              } else if (
                previousRev !== undefined &&
                (outcome.value as { rev?: unknown }).rev !== previousRev
              ) {
                reportDiagnostic(
                  `qwen serve: POST /qwen/control/compiled-index/reload rollback restored compiled index rev ${String((outcome.value as { rev?: unknown }).rev)} instead of ${previousRev} for ${runtime.workspaceCwd}`,
                );
              }
            }
          };

          for (;;) {
            await deps.waitForInFlightBind?.();
            if (isClosing()) {
              await rollbackTouched();
              return {
                status: 503,
                body: {
                  accepted: false,
                  code: 'daemon_shutting_down',
                  error: 'Daemon is shutting down.',
                },
              };
            }

            const pending = deps.workspaceRegistry
              .listManaged()
              .filter(
                (runtime) =>
                  !notified.has(runtime) && isLiveChildRuntime(runtime),
              );
            if (pending.length === 0) break;
            for (const runtime of pending) notified.add(runtime);

            const settled = await Promise.allSettled(
              pending.map((runtime) =>
                runtime.bridge.invokeWorkspaceCommand(
                  SERVE_CONTROL_EXT_METHODS.compiledIndexReload,
                  { compiledIndexPath: nextCompiledIndexPath },
                ),
              ),
            );

            for (let i = 0; i < pending.length; i++) {
              const result = settled[i]!;
              const runtime = pending[i]!;
              if (result.status === 'fulfilled') {
                const value = result.value;
                const accepted =
                  typeof value === 'object' &&
                  value !== null &&
                  (value as { accepted?: unknown }).accepted === true;
                if (accepted) {
                  touched.push(runtime);
                  const childRev = (value as { rev?: unknown }).rev;
                  if (
                    childRev !== nextSnapshot.rev &&
                    firstFailure === undefined
                  ) {
                    firstFailure = new Error(
                      `Live child for ${runtime.workspaceCwd} loaded compiled index rev ${String(childRev)} instead of ${nextSnapshot.rev}.`,
                    );
                  }
                } else if (firstFailure === undefined) {
                  firstFailure = new Error(
                    `Live child for ${runtime.workspaceCwd} did not accept compiled index reload.`,
                  );
                }
              } else {
                if (isPartiallyAppliedError(result.reason)) {
                  touched.push(runtime);
                }
                if (
                  !(result.reason instanceof SessionNotFoundError) &&
                  firstFailure === undefined
                ) {
                  firstFailure = result.reason;
                }
              }
            }

            if (isClosing()) {
              await rollbackTouched();
              return {
                status: 503,
                body: {
                  accepted: false,
                  code: 'daemon_shutting_down',
                  error: 'Daemon is shutting down.',
                },
              };
            }

            if (firstFailure !== undefined) {
              await rollbackTouched();
              const detail =
                firstFailure instanceof Error
                  ? firstFailure.message
                  : String(firstFailure);
              reportDiagnostic(
                `qwen serve: POST /qwen/control/compiled-index/reload failed on live ACP child: ${detail}`,
              );
              return {
                status: isRpcInvalidParamsError(firstFailure) ? 422 : 500,
                body: {
                  accepted: false,
                  code: 'COMPILED_INDEX_RELOAD_FAILED',
                  error:
                    'Failed to reload compiled extension index on live ACP child.',
                },
              };
            }
          }

          catalog.commitSnapshot(nextSnapshot);
          reloadGeneration += 1;
          activeState = {
            path: nextCompiledIndexPath,
            generation: reloadGeneration,
            rev: nextSnapshot.rev,
          };
          return {
            status: 200,
            body: { accepted: true, rev: nextSnapshot.rev },
          };
        },
      );

      res.status(outcome.status).json(outcome.body);
    },
  );

  return {
    getActiveCompiledIndexState: () => activeState,
    sealAndWait: async () => {
      sealed = true;
      await reloadTail;
    },
  };
}
