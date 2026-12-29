/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Application, Request, Response } from 'express';
import type {
  StandbyExtensionPin,
  StandbyModelSpec,
} from '@qwen-code/acp-bridge/standbyChannelPool';
import {
  canonicalizeWorkspace,
  MAX_WORKSPACE_PATH_LENGTH,
  translateAndCheckAbsoluteWorkspacePath,
} from '@qwen-code/acp-bridge/workspacePaths';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import { isWithinRoot } from '@qwen-code/settings/config/path-comparison.js';
import { requestWasAuthenticated } from '../auth.js';
import { listenerIdentityOf } from '../local-control/listener-identity.js';
import type { WorkspaceRuntimeProvenance } from '../managed-scratch-workspace.js';
import { getRequestOAuthSession } from '../remote-oauth/csrf.js';
import {
  normalizeCompiledIndexPathInput,
  type ActiveCompiledIndexState,
} from '../standby/compiled-index-control.js';
import { writeStderrLine } from '../support/utils/stdioHelpers.js';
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
const EXTENSION_PIN_NAME_RE = /^[A-Za-z0-9_-]{1,128}$/;
const EXTENSION_PIN_VERSION_RE = /^[A-Za-z0-9_.:/-]{1,128}$/;
const EXTENSION_PIN_SHA256_RE = /^[a-f0-9]{64}$/;
const PROTO_PIN_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_COMPILED_INDEX_RECONCILE_PASSES = 4;

export interface PendingDirectBindRequest {
  readonly standbyOnlyLightweightBootstrap?: boolean;
  readonly compiledIndexPath?: string;
  readonly extensionPins?: readonly StandbyExtensionPin[];
  readonly modelSpec?: StandbyModelSpec;
}

export interface PrimarySpawnLatch {
  commit(pid?: number): void;
  rollback(error?: unknown): void;
}

export interface StandbyBindStateReader {
  isBound(): boolean;
  isBinding(): boolean;
  isBindingFromReadyPool(): boolean;
  isBoundWorkspaceCwd(cwd: string): boolean;
  isPinnedWorkspaceCwd(cwd: string): boolean;
  beginPrimarySpawnLatch(
    primaryCwd: string,
    getExpectedRuntime?: () => WorkspaceRuntime | undefined,
  ): PrimarySpawnLatch | undefined;
  bindPrimaryWorkspaceLazily(runtime: WorkspaceRuntime): Promise<boolean>;
  waitForInFlightBind(): Promise<boolean>;
  sealAndWait(): Promise<void>;
}

export interface RegisterStandbyControlRoutesDeps {
  workspaceRegistry: WorkspaceRegistry;
  safeBody: (req: Request) => Record<string, unknown>;
  reservedWorkspaceRoots?: readonly string[];
  isClosing?: () => boolean;
  isStandbyPoolReady?: () => boolean;
  onDiagnosticLine?: (line: string) => void;
  createWorkspaceRuntime?: (
    cwd: string,
    options: { provenance: WorkspaceRuntimeProvenance; trusted?: boolean },
  ) => Promise<WorkspaceRuntime>;
  disposeUnpublishedRuntime?: (runtime: WorkspaceRuntime) => Promise<void>;
  publishStandbyBoundRuntime?: WorkspaceManagementHandle['publishStandbyBoundRuntime'];
  registerPendingDirectBind?: (
    canonicalWorkspaceCwd: string,
    request: PendingDirectBindRequest,
  ) => () => void;
  onPrimaryWorkspaceBound?: (runtime: WorkspaceRuntime) => void;
  getActiveCompiledIndexState?: () => ActiveCompiledIndexState | undefined;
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
      readonly fromReadyPool: boolean;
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
  readonly compiledIndexPath?: string;
  readonly extensionPins?: readonly StandbyExtensionPin[];
  readonly modelSpec?: StandbyModelSpec;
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

function canonicalizeForComparison(cwd: string): string {
  try {
    return canonicalizeWorkspace(cwd);
  } catch {
    return cwd;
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
  const translated = translateAndCheckAbsoluteWorkspacePath(rawWorkspaceCwd);
  if (translated === null) {
    throw new StandbyBindHttpError(
      400,
      'INVALID_REQUEST',
      'workspaceCwd must be a non-empty absolute normalized path.',
    );
  }
  const normalizedTranslated = path.normalize(translated);
  const comparableTranslated =
    process.platform === 'win32' ? translated.replace(/\//g, '\\') : translated;
  if (normalizedTranslated !== comparableTranslated) {
    throw new StandbyBindHttpError(
      400,
      'INVALID_REQUEST',
      'workspaceCwd must be a normalized absolute path.',
    );
  }

  let canonicalCwd: string;
  try {
    const resolvedReal = fs.realpathSync.native(path.resolve(translated));
    if (!fs.statSync(resolvedReal).isDirectory()) {
      throw new Error('not a directory');
    }
    canonicalCwd = canonicalizeWorkspace(translated);
  } catch {
    throw new StandbyBindHttpError(
      400,
      'INVALID_WORKSPACE_CWD',
      'workspaceCwd must refer to an existing directory.',
    );
  }

  let compiledIndexPath: string | undefined;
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
    if (body['compiledIndexPath'].length > 0) {
      const normalized = normalizeCompiledIndexPathInput(
        body['compiledIndexPath'],
      );
      if (normalized === null) {
        throw new StandbyBindHttpError(
          400,
          'INVALID_REQUEST',
          'compiledIndexPath must be a normalized absolute path.',
        );
      }
      compiledIndexPath = normalized;
    }
  }

  let extensionPins: readonly StandbyExtensionPin[] | undefined;
  if (body['extensionPins'] !== undefined && body['extensionPins'] !== null) {
    if (
      !Array.isArray(body['extensionPins']) ||
      body['extensionPins'].length > 64
    ) {
      throw new StandbyBindHttpError(
        400,
        'INVALID_REQUEST',
        'extensionPins must be an array of at most 64 entries or null.',
      );
    }
    const parsedPins: StandbyExtensionPin[] = [];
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
        !EXTENSION_PIN_NAME_RE.test(name) ||
        PROTO_PIN_NAMES.has(name.toLowerCase()) ||
        typeof version !== 'string' ||
        !EXTENSION_PIN_VERSION_RE.test(version) ||
        typeof sha256 !== 'string' ||
        !EXTENSION_PIN_SHA256_RE.test(sha256)
      ) {
        throw new StandbyBindHttpError(
          400,
          'INVALID_REQUEST',
          'Each extensionPins entry requires valid name, version, and 64-char hex sha256.',
        );
      }
      parsedPins.push({ name, version, sha256 });
    }
    if (parsedPins.length > 0) {
      extensionPins = Object.freeze(parsedPins);
    }
  }

  let modelSpec: StandbyModelSpec | undefined;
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
      (provider !== undefined &&
        (typeof provider !== 'string' ||
          provider.includes('\0') ||
          provider.length > 256)) ||
      (model !== undefined &&
        (typeof model !== 'string' ||
          model.includes('\0') ||
          model.length > 256)) ||
      (mode !== undefined &&
        (typeof mode !== 'string' || mode.includes('\0') || mode.length > 256))
    ) {
      throw new StandbyBindHttpError(
        400,
        'INVALID_REQUEST',
        'modelSpec fields provider, model, and mode must be strings.',
      );
    }
    const p = typeof provider === 'string' ? provider.trim() : '';
    const m = typeof model === 'string' ? model.trim() : '';
    const md = typeof mode === 'string' ? mode.trim() : '';
    if (p || m || md) {
      modelSpec = Object.freeze({
        ...(p ? { provider: p } : {}),
        ...(m ? { model: m } : {}),
        ...(md ? { mode: md } : {}),
      });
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
    ...(compiledIndexPath !== undefined ? { compiledIndexPath } : {}),
    ...(extensionPins !== undefined ? { extensionPins } : {}),
    ...(modelSpec !== undefined ? { modelSpec } : {}),
  };
}

function sendBindError(
  res: Response,
  error: unknown,
  onDiagnosticLine?: (line: string) => void,
): void {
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
  const detail = error instanceof Error ? error.message : String(error);
  try {
    (onDiagnosticLine ?? writeStderrLine)(
      `qwen serve: POST /qwen/control/standby/bind failed: ${detail}`,
    );
  } catch {
    // Best-effort diagnostics.
  }
  res.status(500).json({
    code: 'STANDBY_BIND_FAILED',
    error: 'Failed to bind standby ACP.',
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
  let boundRecoveryPromise: Promise<{ readonly acpPid: number }> | undefined;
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

  const resolveActiveBoundRuntime = (
    canonicalCwd: string,
  ): WorkspaceRuntime => {
    const entry =
      deps.workspaceRegistry.getManagedEntryByWorkspaceCwd(canonicalCwd);
    if (
      !entry ||
      entry.state !== 'active' ||
      !entry.current?.runtime ||
      entry.current.guard.closed ||
      entry.current.runtime.generationGuard?.closed === true
    ) {
      throw new StandbyBindHttpError(
        409,
        'WORKSPACE_UNAVAILABLE',
        'Target workspace runtime is no longer active.',
      );
    }
    if (!entry.current.runtime.trusted) {
      throw new StandbyBindHttpError(
        403,
        'untrusted_workspace',
        'Target workspace is not trusted.',
      );
    }
    return entry.current.runtime;
  };

  const preheatAndValidatePid = async (
    targetRuntime: WorkspaceRuntime,
    canonicalCwd: string,
    bindMetadata?: {
      readonly compiledIndexPath?: string;
      readonly extensionPins?: readonly StandbyExtensionPin[];
      readonly modelSpec?: StandbyModelSpec;
    },
  ): Promise<number> => {
    const preBindState = deps.getActiveCompiledIndexState?.();
    const preBindGeneration = preBindState?.generation ?? 0;
    const effectiveCompiledIndexPath =
      bindMetadata?.compiledIndexPath ?? preBindState?.path;
    const releasePending = deps.registerPendingDirectBind?.(canonicalCwd, {
      standbyOnlyLightweightBootstrap: true,
      ...(effectiveCompiledIndexPath
        ? { compiledIndexPath: effectiveCompiledIndexPath }
        : {}),
      ...(bindMetadata?.extensionPins && bindMetadata.extensionPins.length > 0
        ? { extensionPins: bindMetadata.extensionPins }
        : {}),
      ...(bindMetadata?.modelSpec ? { modelSpec: bindMetadata.modelSpec } : {}),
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
    let appliedGeneration = preBindGeneration;
    for (let pass = 0; pass < MAX_COMPILED_INDEX_RECONCILE_PASSES; pass++) {
      const latest = deps.getActiveCompiledIndexState?.();
      if (!latest || latest.generation === appliedGeneration) break;
      let ack: unknown;
      try {
        ack = await targetRuntime.bridge.invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.compiledIndexReload,
          { compiledIndexPath: latest.path },
        );
      } catch {
        throw new StandbyBindHttpError(
          503,
          'COMPILED_INDEX_SYNC_FAILED',
          'Failed to synchronize bound ACP child with active compiled extension index.',
        );
      }
      if (
        typeof ack !== 'object' ||
        ack === null ||
        (ack as { accepted?: unknown }).accepted !== true ||
        (latest.rev !== undefined &&
          (ack as { rev?: unknown }).rev !== latest.rev)
      ) {
        throw new StandbyBindHttpError(
          503,
          'COMPILED_INDEX_SYNC_FAILED',
          'Bound ACP child rejected the active compiled extension index.',
        );
      }
      appliedGeneration = latest.generation;
      if (isClosing()) {
        throw new StandbyBindHttpError(
          503,
          'daemon_shutting_down',
          'Daemon is shutting down.',
        );
      }
    }
    const finalActive = deps.getActiveCompiledIndexState?.();
    if (finalActive && finalActive.generation !== appliedGeneration) {
      throw new StandbyBindHttpError(
        503,
        'COMPILED_INDEX_SYNC_FAILED',
        'Bound ACP child could not converge to the active compiled extension index.',
      );
    }
    return rawPid;
  };

  const matchesCanonical = (targetCanonical: string, cwd: string): boolean =>
    targetCanonical === cwd ||
    targetCanonical === canonicalizeForComparison(cwd);

  const notifyPrimaryWorkspaceBound = (runtime: WorkspaceRuntime): void => {
    if (!runtime.primary || isClosing()) return;
    try {
      deps.onPrimaryWorkspaceBound?.(runtime);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      try {
        (deps.onDiagnosticLine ?? writeStderrLine)(
          `qwen serve: primary standby bind hook failed: ${detail}`,
        );
      } catch {
        // Best-effort diagnostics.
      }
    }
  };

  const reader: StandbyBindStateReader = {
    isBound: () => state.status === 'bound',
    isBinding: () => state.status === 'binding',
    isBindingFromReadyPool: () =>
      state.status === 'binding' && state.fromReadyPool,
    isBoundWorkspaceCwd: (cwd: string) =>
      state.status === 'bound' && matchesCanonical(state.canonicalCwd, cwd),
    isPinnedWorkspaceCwd: (cwd: string) =>
      (state.status === 'bound' || state.status === 'binding') &&
      matchesCanonical(state.canonicalCwd, cwd),
    beginPrimarySpawnLatch: (
      primaryCwd: string,
      getExpectedRuntime?: () => WorkspaceRuntime | undefined,
    ) => {
      if (state.status !== 'unbound' || isClosing()) return undefined;
      const canonicalPrimary = canonicalizeForComparison(primaryCwd);
      let settled = false;
      let resolveBind!: (result: { readonly acpPid: number }) => void;
      let rejectBind!: (error: Error) => void;
      const bindPromise = new Promise<{ readonly acpPid: number }>(
        (resolve, reject) => {
          resolveBind = resolve;
          rejectBind = reject;
        },
      );
      bindPromise.catch(() => undefined);

      const rollback = (error?: unknown) => {
        if (settled) return;
        settled = true;
        if (state.status === 'binding' && state.promise === bindPromise) {
          state = { status: 'unbound' };
        }
        rejectBind(
          isClosing()
            ? new StandbyBindHttpError(
                503,
                'daemon_shutting_down',
                'Daemon is shutting down.',
              )
            : error instanceof StandbyBindHttpError
              ? error
              : new StandbyBindHttpError(
                  500,
                  'STANDBY_BIND_FAILED',
                  'Failed to bind standby ACP.',
                ),
        );
      };

      const commit = (pid?: number) => {
        if (settled) return;
        if (isClosing()) {
          rollback(
            new StandbyBindHttpError(
              503,
              'daemon_shutting_down',
              'Daemon is shutting down.',
            ),
          );
          return;
        }
        if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
          rollback(
            new StandbyBindHttpError(
              503,
              'STANDBY_BIND_NO_PID',
              'Bound ACP child did not report a valid process id.',
            ),
          );
          return;
        }
        const currentEntry =
          deps.workspaceRegistry.getManagedEntryByWorkspaceCwd(
            canonicalPrimary,
          );
        const expectedRuntime = getExpectedRuntime?.();
        if (
          !currentEntry ||
          currentEntry.state !== 'active' ||
          !currentEntry.current?.runtime ||
          currentEntry.current.guard.closed ||
          currentEntry.current.runtime.generationGuard?.closed === true ||
          (expectedRuntime !== undefined &&
            currentEntry.current.runtime !== expectedRuntime)
        ) {
          rollback(
            new StandbyBindHttpError(
              409,
              'WORKSPACE_UNAVAILABLE',
              'Target workspace runtime is no longer active.',
            ),
          );
          return;
        }
        if (!currentEntry.current.runtime.trusted) {
          rollback(
            new StandbyBindHttpError(
              403,
              'untrusted_workspace',
              'Target workspace is not trusted.',
            ),
          );
          return;
        }
        settled = true;
        if (state.status === 'binding' && state.promise === bindPromise) {
          state = {
            status: 'bound',
            canonicalCwd: canonicalPrimary,
            acpPid: pid,
          };
          notifyPrimaryWorkspaceBound(currentEntry.current.runtime);
        }
        resolveBind({ acpPid: pid });
      };

      state = {
        status: 'binding',
        canonicalCwd: canonicalPrimary,
        fromReadyPool: deps.isStandbyPoolReady?.() === true,
        promise: bindPromise,
      };
      return { commit, rollback };
    },
    bindPrimaryWorkspaceLazily: async (runtime: WorkspaceRuntime) => {
      if (!runtime.primary) return false;
      const canonicalPrimary = canonicalizeForComparison(runtime.workspaceCwd);
      if (state.status === 'bound') {
        return state.canonicalCwd === canonicalPrimary;
      }
      if (state.status === 'binding') {
        if (state.canonicalCwd !== canonicalPrimary) return false;
        await state.promise;
        return true;
      }
      if (isClosing() || !runtime.trusted) return false;
      const primaryEntry = deps.workspaceRegistry.primaryEntry;
      if (
        primaryEntry.state !== 'active' ||
        primaryEntry.current?.runtime !== runtime ||
        primaryEntry.current.guard.closed ||
        runtime.generationGuard?.closed === true
      ) {
        return false;
      }
      const fromReadyPool = deps.isStandbyPoolReady?.() === true;
      const runPrimaryBind = async (): Promise<{ readonly acpPid: number }> => {
        const rawPid = await preheatAndValidatePid(runtime, canonicalPrimary);
        const currentPrimary = deps.workspaceRegistry.primaryEntry;
        if (
          currentPrimary.state !== 'active' ||
          currentPrimary.current?.runtime !== runtime ||
          currentPrimary.current.guard.closed ||
          runtime.generationGuard?.closed === true ||
          !runtime.trusted
        ) {
          throw new StandbyBindHttpError(
            409,
            'WORKSPACE_UNAVAILABLE',
            'Target workspace runtime is no longer active.',
          );
        }
        state = {
          status: 'bound',
          canonicalCwd: canonicalPrimary,
          acpPid: rawPid,
        };
        notifyPrimaryWorkspaceBound(runtime);
        return { acpPid: rawPid };
      };
      const bindPromise = runPrimaryBind().catch((error: unknown) => {
        if (state.status === 'binding' && state.promise === bindPromise) {
          state = { status: 'unbound' };
        }
        throw error;
      });
      state = {
        status: 'binding',
        canonicalCwd: canonicalPrimary,
        fromReadyPool,
        promise: bindPromise,
      };
      await bindPromise;
      return true;
    },
    waitForInFlightBind: async () => {
      if (state.status === 'bound') return true;
      if (state.status !== 'binding') return false;
      try {
        await state.promise;
        return reader.isBound();
      } catch {
        return false;
      }
    },
    sealAndWait: async () => {
      sealed = true;
      if (state.status === 'binding') {
        await state.promise.catch(() => undefined);
      }
      if (boundRecoveryPromise) {
        await boundRecoveryPromise.catch(() => undefined);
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
        sendBindError(res, error, deps.onDiagnosticLine);
        return;
      }

      const { requestedWorkspaceCwd, canonicalCwd } = parsed;
      const bindMetadata = {
        compiledIndexPath: parsed.compiledIndexPath,
        extensionPins: parsed.extensionPins,
        modelSpec: parsed.modelSpec,
      };

      if (state.status === 'bound') {
        if (state.canonicalCwd !== canonicalCwd) {
          res.status(409).json({
            code: 'STANDBY_ALREADY_BOUND',
            error: 'Standby ACP is already bound to another workspace.',
          });
          return;
        }
        if (isClosing()) {
          res.status(503).json({
            code: 'daemon_shutting_down',
            error: 'Daemon is shutting down.',
          });
          return;
        }
        let boundRuntime: WorkspaceRuntime;
        try {
          boundRuntime = resolveActiveBoundRuntime(canonicalCwd);
        } catch (error) {
          sendBindError(res, error, deps.onDiagnosticLine);
          return;
        }
        if (boundRecoveryPromise) {
          try {
            const result = await boundRecoveryPromise;
            res.status(200).json({
              bound: true,
              workspaceCwd: requestedWorkspaceCwd,
              acpPid: result.acpPid,
              bindMs: Math.max(0, Math.round(Date.now() - startedAt)),
            });
          } catch (error) {
            sendBindError(res, error, deps.onDiagnosticLine);
          }
          return;
        }
        const isLive =
          (boundRuntime.bridge.isWorkspaceControlLive?.() ??
            boundRuntime.bridge.isChannelLive?.()) === true;
        const livePid = isLive
          ? boundRuntime.bridge.getWorkspaceControlPid?.()
          : undefined;
        if (
          isLive &&
          typeof livePid === 'number' &&
          Number.isInteger(livePid) &&
          livePid > 0
        ) {
          if (state.acpPid !== livePid) {
            state = { ...state, acpPid: livePid };
          }
          res.status(200).json({
            bound: true,
            workspaceCwd: requestedWorkspaceCwd,
            acpPid: livePid,
            bindMs: 0,
          });
          return;
        }
        const runRecovery = async (): Promise<{ readonly acpPid: number }> => {
          const freshPid = await preheatAndValidatePid(
            boundRuntime,
            canonicalCwd,
            bindMetadata,
          );
          const currentRuntime = resolveActiveBoundRuntime(canonicalCwd);
          if (currentRuntime !== boundRuntime) {
            throw new StandbyBindHttpError(
              409,
              'WORKSPACE_UNAVAILABLE',
              'Target workspace runtime is no longer active.',
            );
          }
          if (state.status === 'bound' && state.canonicalCwd === canonicalCwd) {
            state = { ...state, acpPid: freshPid };
          }
          return { acpPid: freshPid };
        };
        const recoveryPromise = runRecovery();
        boundRecoveryPromise = recoveryPromise;
        const clearRecovery = () => {
          if (boundRecoveryPromise === recoveryPromise) {
            boundRecoveryPromise = undefined;
          }
        };
        void recoveryPromise.then(clearRecovery, clearRecovery);
        try {
          const result = await recoveryPromise;
          res.status(200).json({
            bound: true,
            workspaceCwd: requestedWorkspaceCwd,
            acpPid: result.acpPid,
            bindMs: Math.max(0, Math.round(Date.now() - startedAt)),
          });
        } catch (error) {
          sendBindError(res, error, deps.onDiagnosticLine);
        }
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
          sendBindError(res, error, deps.onDiagnosticLine);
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
          const rawPid = await preheatAndValidatePid(
            runtime,
            canonicalCwd,
            bindMetadata,
          );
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
          notifyPrimaryWorkspaceBound(runtime);
          return { acpPid: rawPid };
        }

        if (!deps.publishStandbyBoundRuntime) {
          throw new StandbyBindHttpError(
            503,
            'DYNAMIC_WORKSPACE_UNAVAILABLE',
            'Dynamic workspace registration is not available.',
          );
        }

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
              boundPid = await preheatAndValidatePid(
                created,
                canonicalCwd,
                bindMetadata,
              );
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
      };

      const fromReadyPool = deps.isStandbyPoolReady?.() === true;
      const bindPromise = runBind().catch((error: unknown) => {
        if (state.status === 'binding' && state.promise === bindPromise) {
          state = { status: 'unbound' };
        }
        throw error;
      });
      // Synchronous latch transition before any `await`.
      state = {
        status: 'binding',
        canonicalCwd,
        fromReadyPool,
        promise: bindPromise,
      };

      try {
        const result = await bindPromise;
        res.status(200).json({
          bound: true,
          workspaceCwd: requestedWorkspaceCwd,
          acpPid: result.acpPid,
          bindMs: Math.max(0, Math.round(Date.now() - startedAt)),
        });
      } catch (error) {
        sendBindError(res, error, deps.onDiagnosticLine);
      }
    },
  );

  return reader;
}
