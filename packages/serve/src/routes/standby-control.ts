/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Application, Request, Response } from 'express';
import { MAX_WORKSPACE_PATH_LENGTH } from '@qwen-code/acp-bridge/workspacePaths';
import { isWithinRoot } from '@qwen-code/settings/config/path-comparison.js';
import { requestWasAuthenticated } from '../auth.js';
import { listenerIdentityOf } from '../local-control/listener-identity.js';
import {
  isScratchRootCompatible,
  type ManagedScratchRoot,
  type WorkspaceRuntimeProvenance,
} from '../managed-scratch-workspace.js';
import { getRequestOAuthSession } from '../remote-oauth/csrf.js';
import {
  WorkspaceMemoryPathCollisionError,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import {
  WorkspaceRegistrationRejectedError,
  type WorkspaceManagementHandle,
} from './workspace-management.js';

const STANDBY_BIND_KEEP_ALIVE_MS = 10 * 60_000;

export interface PendingDirectBindRequest {
  readonly standbyOnlyLightweightBootstrap?: boolean;
}

export interface StandbyBindStateReader {
  isBound(): boolean;
  isBinding(): boolean;
  sealAndWait(): Promise<void>;
}

export interface RegisterStandbyControlRoutesDeps {
  workspaceRegistry: WorkspaceRegistry;
  safeBody: (req: Request) => Record<string, unknown>;
  maxRegisteredWorkspaces?: number;
  managedScratchRoot?: ManagedScratchRoot;
  reservedWorkspaceRoots?: readonly string[];
  isClosing?: () => boolean;
  createWorkspaceRuntime?: (
    cwd: string,
    options: { provenance: WorkspaceRuntimeProvenance; trusted?: boolean },
  ) => Promise<WorkspaceRuntime>;
  disposeUnpublishedRuntime?: (runtime: WorkspaceRuntime) => Promise<void>;
  publishStandbyBoundRuntime?: WorkspaceManagementHandle['publishStandbyBoundRuntime'];
  runWorkspaceTrustOperation?: <T>(operation: () => Promise<T>) => Promise<T>;
  onWorkspaceRuntimeAdded?: (runtime: WorkspaceRuntime) => Promise<void>;
  registerPendingDirectBind?: (
    canonicalWorkspaceCwd: string,
    request: PendingDirectBindRequest,
  ) => () => void;
}

class StandbyBindHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'StandbyBindHttpError';
  }
}

type StandbyBindState =
  | { readonly status: 'unbound' }
  | {
      readonly status: 'binding';
      readonly canonicalCwd: string;
      readonly promise: Promise<{ readonly acpPid: number }>;
    }
  | {
      readonly status: 'bound';
      readonly canonicalCwd: string;
      readonly acpPid: number;
    };

interface ParsedStandbyBindBody {
  readonly requestedWorkspaceCwd: string;
  readonly canonicalCwd: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function canonicalizeIfPresent(candidate: string): string {
  const resolved = path.resolve(candidate);
  let current = resolved;
  const missing: string[] = [];
  for (;;) {
    try {
      const canonical = fs.realpathSync.native(current);
      return missing.length === 0
        ? canonical
        : path.join(canonical, ...missing.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

function parseStandbyBindBody(
  body: Record<string, unknown>,
): ParsedStandbyBindBody {
  const rawWorkspaceCwd = body['workspaceCwd'];
  if (
    typeof rawWorkspaceCwd !== 'string' ||
    rawWorkspaceCwd.trim().length === 0 ||
    rawWorkspaceCwd.includes('\0') ||
    !path.isAbsolute(rawWorkspaceCwd) ||
    rawWorkspaceCwd.split(/[/\\]/).includes('..')
  ) {
    throw new StandbyBindHttpError(
      400,
      'INVALID_REQUEST',
      'workspaceCwd must be a non-empty absolute normalized path.',
    );
  }
  if (rawWorkspaceCwd.length > MAX_WORKSPACE_PATH_LENGTH) {
    throw new StandbyBindHttpError(
      400,
      'INVALID_REQUEST',
      `workspaceCwd exceeds the ${MAX_WORKSPACE_PATH_LENGTH}-character limit.`,
    );
  }
  const normalizedRequested = path.normalize(rawWorkspaceCwd);
  if (
    normalizedRequested !== rawWorkspaceCwd &&
    !(
      rawWorkspaceCwd.length > 1 &&
      rawWorkspaceCwd.endsWith(path.sep) &&
      normalizedRequested === rawWorkspaceCwd.slice(0, -1)
    )
  ) {
    throw new StandbyBindHttpError(
      400,
      'INVALID_REQUEST',
      'workspaceCwd must be a normalized absolute path.',
    );
  }

  let canonicalCwd: string;
  try {
    canonicalCwd = fs.realpathSync.native(path.resolve(rawWorkspaceCwd));
    if (!fs.statSync(canonicalCwd).isDirectory()) {
      throw new Error('not a directory');
    }
  } catch {
    throw new StandbyBindHttpError(
      400,
      'INVALID_WORKSPACE_CWD',
      'workspaceCwd must refer to an existing directory.',
    );
  }

  if (body['compiledIndexPath'] !== undefined) {
    if (
      typeof body['compiledIndexPath'] !== 'string' ||
      body['compiledIndexPath'].includes('\0')
    ) {
      throw new StandbyBindHttpError(
        400,
        'INVALID_REQUEST',
        'compiledIndexPath must be a string without NUL bytes.',
      );
    }
  }

  if (body['extensionPins'] !== undefined && body['extensionPins'] !== null) {
    if (!Array.isArray(body['extensionPins'])) {
      throw new StandbyBindHttpError(
        400,
        'INVALID_REQUEST',
        'extensionPins must be an array or null.',
      );
    }
    for (const rawPin of body['extensionPins']) {
      if (!isPlainRecord(rawPin)) {
        throw new StandbyBindHttpError(
          400,
          'INVALID_REQUEST',
          'Each extensionPins entry must be an object with name, version, and sha256.',
        );
      }
      const { name, version, sha256 } = rawPin;
      if (
        typeof name !== 'string' ||
        name.trim().length === 0 ||
        typeof version !== 'string' ||
        version.trim().length === 0 ||
        typeof sha256 !== 'string' ||
        sha256.trim().length === 0
      ) {
        throw new StandbyBindHttpError(
          400,
          'INVALID_REQUEST',
          'Each extensionPins entry requires non-empty string name, version, and sha256.',
        );
      }
    }
  }

  if (body['modelSpec'] !== undefined) {
    if (!isPlainRecord(body['modelSpec'])) {
      throw new StandbyBindHttpError(
        400,
        'INVALID_REQUEST',
        'modelSpec must be an object.',
      );
    }
    const { provider, model, mode } = body['modelSpec'];
    if (
      (provider !== undefined && typeof provider !== 'string') ||
      (model !== undefined && typeof model !== 'string') ||
      (mode !== undefined && typeof mode !== 'string')
    ) {
      throw new StandbyBindHttpError(
        400,
        'INVALID_REQUEST',
        'modelSpec fields provider, model, and mode must be strings.',
      );
    }
  }

  if (
    body['deferMcpDiscovery'] !== undefined &&
    typeof body['deferMcpDiscovery'] !== 'boolean'
  ) {
    throw new StandbyBindHttpError(
      400,
      'INVALID_REQUEST',
      'deferMcpDiscovery must be a boolean.',
    );
  }

  return {
    requestedWorkspaceCwd: rawWorkspaceCwd,
    canonicalCwd,
  };
}

function sendBindError(res: Response, error: unknown): void {
  if (
    error instanceof StandbyBindHttpError ||
    error instanceof WorkspaceRegistrationRejectedError
  ) {
    res.status(error.status).json({
      code: error.code,
      error: error.message,
    });
    return;
  }
  if (error instanceof WorkspaceMemoryPathCollisionError) {
    res.status(409).json({
      code: 'workspace_memory_path_collision',
      error: error.message,
    });
    return;
  }
  const message =
    error instanceof Error ? error.message : 'Failed to bind standby ACP.';
  res.status(500).json({
    code: 'STANDBY_BIND_FAILED',
    error: message,
  });
}

/**
 * Process-global control route: `POST /qwen/control/standby/bind`.
 *
 * Mounted ONLY when `--standby-only` is active. Requires a verified
 * primary-listener Bearer token (rejects OAuth cookie sessions, open loopback,
 * and non-primary listeners) and enforces a synchronous one-way
 * `unbound -> binding -> bound` latch keyed by realpath-canonicalized
 * `workspaceCwd`.
 */
export function registerStandbyControlRoutes(
  app: Application,
  deps: RegisterStandbyControlRoutesDeps,
): StandbyBindStateReader {
  let state: StandbyBindState = { status: 'unbound' };
  let sealed = false;
  const reservedWorkspaceRoots = deps.reservedWorkspaceRoots ?? [];
  const isClosing = (): boolean => sealed || deps.isClosing?.() === true;

  const isReservedWorkspacePath = (canonicalCwd: string): boolean =>
    reservedWorkspaceRoots.some((configuredRoot) => {
      const resolvedRoot = path.resolve(configuredRoot);
      const canonicalRoot = canonicalizeIfPresent(configuredRoot);
      return (
        canonicalCwd === resolvedRoot ||
        isWithinRoot(canonicalCwd, resolvedRoot) ||
        canonicalCwd === canonicalRoot ||
        isWithinRoot(canonicalCwd, canonicalRoot)
      );
    });

  const assertNewWorkspaceRegistrationAllowed = (
    canonicalCwd: string,
  ): void => {
    if (isClosing()) {
      throw new StandbyBindHttpError(
        503,
        'daemon_shutting_down',
        'Daemon is shutting down.',
      );
    }
    if (isReservedWorkspacePath(canonicalCwd)) {
      throw new StandbyBindHttpError(
        409,
        'conversation_workspace_reserved',
        'Workspace path is reserved for Conversations.',
      );
    }
    if (
      deps.managedScratchRoot &&
      !isScratchRootCompatible(
        canonicalCwd,
        deps.managedScratchRoot.canonicalRoot,
      )
    ) {
      throw new StandbyBindHttpError(
        409,
        'scratch_root_conflict',
        'Workspace path conflicts with the managed scratch root.',
      );
    }
    const managed = deps.workspaceRegistry.listManaged();
    const nested = managed.some((runtime) => {
      if (runtime.workspaceCwd === canonicalCwd) return false;
      if (isWithinRoot(canonicalCwd, runtime.workspaceCwd)) return true;
      return (
        runtime.provenance !== 'live-conversation' &&
        isWithinRoot(runtime.workspaceCwd, canonicalCwd)
      );
    });
    if (nested) {
      throw new StandbyBindHttpError(
        409,
        'workspace_nested',
        'Workspace path nests with an existing workspace.',
      );
    }
    if (deps.maxRegisteredWorkspaces !== undefined) {
      const nonInternalCount = managed.filter(
        (runtime) => !isInternalWorkspaceRuntime(runtime),
      ).length;
      if (nonInternalCount >= deps.maxRegisteredWorkspaces) {
        throw new StandbyBindHttpError(
          409,
          'workspace_limit_reached',
          'Workspace registration limit reached.',
        );
      }
    }
  };

  const disposeUnpublished = async (
    runtime: WorkspaceRuntime,
  ): Promise<void> => {
    runtime.generationGuard?.close();
    try {
      if (deps.disposeUnpublishedRuntime) {
        await deps.disposeUnpublishedRuntime(runtime);
      } else {
        await runtime.bridge.shutdown?.({ reason: 'workspace_removed' });
      }
    } catch {
      try {
        runtime.bridge.killAllSync?.();
      } catch {
        // Preserve the primary bind error.
      }
    }
  };

  const reader: StandbyBindStateReader = {
    isBound: () => state.status === 'bound',
    isBinding: () => state.status === 'binding',
    sealAndWait: async () => {
      sealed = true;
      if (state.status === 'binding') {
        await state.promise.catch(() => undefined);
      }
    },
  };

  app.post(
    '/qwen/control/standby/bind',
    async (req: Request, res: Response) => {
      if (!requestWasAuthenticated(req) || getRequestOAuthSession(req)) {
        res.status(401).json({
          code: 'UNAUTHORIZED',
          error: 'Verified bearer authentication is required.',
        });
        return;
      }
      if (listenerIdentityOf(req).kind !== 'primary') {
        res.status(403).json({
          code: 'FORBIDDEN',
          error: 'Standby control is only available on the primary listener.',
        });
        return;
      }

      const startedAt = Date.now();
      let parsed: ParsedStandbyBindBody;
      try {
        parsed = parseStandbyBindBody(deps.safeBody(req));
      } catch (error) {
        sendBindError(res, error);
        return;
      }

      const { requestedWorkspaceCwd, canonicalCwd } = parsed;

      if (state.status === 'bound') {
        if (state.canonicalCwd === canonicalCwd) {
          res.status(200).json({
            bound: true,
            workspaceCwd: requestedWorkspaceCwd,
            acpPid: state.acpPid,
            bindMs: 0,
          });
          return;
        }
        res.status(409).json({
          code: 'STANDBY_ALREADY_BOUND',
          error: 'Standby ACP is already bound to another workspace.',
        });
        return;
      }

      if (state.status === 'binding') {
        if (state.canonicalCwd !== canonicalCwd) {
          res.status(409).json({
            code: 'STANDBY_ALREADY_BOUND',
            error:
              'Standby ACP bind is already in progress for another workspace.',
          });
          return;
        }
        try {
          const result = await state.promise;
          res.status(200).json({
            bound: true,
            workspaceCwd: requestedWorkspaceCwd,
            acpPid: result.acpPid,
            bindMs: Math.max(0, Math.round(Date.now() - startedAt)),
          });
        } catch (error) {
          sendBindError(res, error);
        }
        return;
      }

      if (isClosing()) {
        res.status(503).json({
          code: 'daemon_shutting_down',
          error: 'Daemon is shutting down.',
        });
        return;
      }

      const preheatAndValidatePid = async (
        targetRuntime: WorkspaceRuntime,
      ): Promise<number> => {
        const releasePending = deps.registerPendingDirectBind?.(canonicalCwd, {
          standbyOnlyLightweightBootstrap: true,
        });
        try {
          await targetRuntime.bridge.preheat({
            keepAliveMs: STANDBY_BIND_KEEP_ALIVE_MS,
          });
        } finally {
          releasePending?.();
        }
        if (isClosing()) {
          throw new StandbyBindHttpError(
            503,
            'daemon_shutting_down',
            'Daemon is shutting down.',
          );
        }
        const rawPid = targetRuntime.bridge.getWorkspaceControlPid?.();
        if (
          typeof rawPid !== 'number' ||
          !Number.isInteger(rawPid) ||
          rawPid <= 0
        ) {
          throw new StandbyBindHttpError(
            503,
            'STANDBY_BIND_NO_PID',
            'Bound ACP child did not report a valid process id.',
          );
        }
        return rawPid;
      };

      const runBind = async (): Promise<{ readonly acpPid: number }> => {
        if (isClosing()) {
          throw new StandbyBindHttpError(
            503,
            'daemon_shutting_down',
            'Daemon is shutting down.',
          );
        }

        const existingEntry =
          deps.workspaceRegistry.getManagedEntryByWorkspaceCwd(canonicalCwd);

        if (existingEntry) {
          if (
            existingEntry.internal ||
            isReservedWorkspacePath(canonicalCwd) ||
            (existingEntry.current?.runtime !== undefined &&
              isInternalWorkspaceRuntime(existingEntry.current.runtime))
          ) {
            throw new StandbyBindHttpError(
              409,
              'conversation_workspace_reserved',
              'Workspace path is reserved for Conversations.',
            );
          }
          if (
            existingEntry.state !== 'active' ||
            !existingEntry.current?.runtime ||
            existingEntry.current.guard.closed ||
            existingEntry.current.runtime.generationGuard?.closed === true
          ) {
            throw new StandbyBindHttpError(
              409,
              'WORKSPACE_UNAVAILABLE',
              'Target workspace runtime is not active.',
            );
          }
          if (!existingEntry.current.runtime.trusted) {
            throw new StandbyBindHttpError(
              403,
              'untrusted_workspace',
              'Target workspace is not trusted.',
            );
          }
          const runtime = existingEntry.current.runtime;
          const rawPid = await preheatAndValidatePid(runtime);
          const currentEntry =
            deps.workspaceRegistry.getManagedEntryByWorkspaceCwd(canonicalCwd);
          if (
            !currentEntry ||
            currentEntry.state !== 'active' ||
            currentEntry.current?.runtime !== runtime ||
            currentEntry.current.guard.closed ||
            runtime.generationGuard?.closed === true
          ) {
            throw new StandbyBindHttpError(
              409,
              'WORKSPACE_UNAVAILABLE',
              'Target workspace runtime is no longer active.',
            );
          }
          if (!runtime.trusted) {
            throw new StandbyBindHttpError(
              403,
              'untrusted_workspace',
              'Target workspace is not trusted.',
            );
          }
          state = { status: 'bound', canonicalCwd, acpPid: rawPid };
          return { acpPid: rawPid };
        }

        if (deps.publishStandbyBoundRuntime) {
          let boundPid = 0;
          await deps.publishStandbyBoundRuntime(
            canonicalCwd,
            async () => {
              if (isClosing()) {
                throw new StandbyBindHttpError(
                  503,
                  'daemon_shutting_down',
                  'Daemon is shutting down.',
                );
              }
              if (!deps.createWorkspaceRuntime) {
                throw new StandbyBindHttpError(
                  503,
                  'DYNAMIC_WORKSPACE_UNAVAILABLE',
                  'Dynamic workspace registration is not available.',
                );
              }
              const created = await deps.createWorkspaceRuntime(canonicalCwd, {
                provenance: 'standby-bound',
                trusted: true,
              });
              try {
                boundPid = await preheatAndValidatePid(created);
                return created;
              } catch (error) {
                await disposeUnpublished(created);
                throw error;
              }
            },
            disposeUnpublished,
            isClosing,
          );
          state = { status: 'bound', canonicalCwd, acpPid: boundPid };
          return { acpPid: boundPid };
        }

        const serializeRegistration =
          deps.runWorkspaceTrustOperation ??
          (<T>(operation: () => Promise<T>) => operation());
        assertNewWorkspaceRegistrationAllowed(canonicalCwd);
        if (!deps.createWorkspaceRuntime) {
          throw new StandbyBindHttpError(
            503,
            'DYNAMIC_WORKSPACE_UNAVAILABLE',
            'Dynamic workspace registration is not available.',
          );
        }
        const createdRuntime = await deps.createWorkspaceRuntime(canonicalCwd, {
          provenance: 'standby-bound',
          trusted: true,
        });
        let published = false;
        try {
          const rawPid = await preheatAndValidatePid(createdRuntime);
          await serializeRegistration(async () => {
            if (
              deps.workspaceRegistry.getManagedEntryByWorkspaceCwd(canonicalCwd)
            ) {
              throw new StandbyBindHttpError(
                409,
                'workspace_exists',
                'Workspace is already registered.',
              );
            }
            assertNewWorkspaceRegistrationAllowed(canonicalCwd);
            deps.workspaceRegistry.add(createdRuntime);
            published = true;
            if (deps.onWorkspaceRuntimeAdded) {
              try {
                await deps.onWorkspaceRuntimeAdded(createdRuntime);
              } catch {
                // Runtime registration is already committed; adapter hooks are best-effort.
              }
            }
          });
          state = { status: 'bound', canonicalCwd, acpPid: rawPid };
          return { acpPid: rawPid };
        } catch (error) {
          if (!published) {
            await disposeUnpublished(createdRuntime);
          }
          throw error;
        }
      };

      const bindPromise = runBind().catch((error: unknown) => {
        if (state.status === 'binding' && state.promise === bindPromise) {
          state = { status: 'unbound' };
        }
        throw error;
      });
      // Synchronous latch transition before any `await`.
      state = { status: 'binding', canonicalCwd, promise: bindPromise };

      try {
        const result = await bindPromise;
        res.status(200).json({
          bound: true,
          workspaceCwd: requestedWorkspaceCwd,
          acpPid: result.acpPid,
          bindMs: Math.max(0, Math.round(Date.now() - startedAt)),
        });
      } catch (error) {
        sendBindError(res, error);
      }
    },
  );

  return reader;
}
