/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  assertLocalProjectDirectory,
  readLocalProjectDirectory,
} from '../../runtime/local-project-target.js';
import {
  readWorkspaceActivity,
  type WorkspaceRemovalActivity,
} from '../workspace-activity.js';
import { prepareSshWorkspace } from '@qwen-code/serve/support/serve/ssh-workspace-store.js';
import { readdir, stat } from 'node:fs/promises';
import type {
  ProjectInfo,
  ProjectOperation,
  ProjectOperationResult,
} from '@qwen-code/acp-bridge/bridgeOptions';
import {
  translateAndCheckAbsoluteWorkspacePath,
  MAX_WORKSPACE_PATH_LENGTH,
} from '@qwen-code/acp-bridge/workspacePaths';
import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { Application, Request, Response } from 'express';
import { isWithinRoot } from '@qwen-code/qwen-code-core/utils/fileUtils.js';
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import { MAX_REGISTERED_WORKSPACES } from '../workspace-inputs.js';
import {
  WorkspaceMemoryPathCollisionError,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { getWorkspaceRuntimeCoordinatorIfSupported } from '../workspace-runtime-coordinator.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import type { AcpHttpHandle } from '../acp-http/index.js';
import {
  clearRemovedWorkspaceRetentionClaimsForWorkspace,
  persistRemovedWorkspaceRetentionClaims,
  type RemovedWorkspaceRetentionDrain,
} from '../server/worktree-retention-claims.js';
import {
  isPortableAbsolutePath,
  resolveManagedWorkspaceRuntimeByPathSelector,
} from '../workspace-route-runtime.js';
import {
  normalizeWorkspaceDisplayName,
  normalizeWorkspaceOrder,
  workspaceRegistrationId,
  WorkspaceDisplayNameValidationError,
  WorkspaceOrderValidationError,
  WorkspaceRegistrationStoreCommittedError,
  WorkspaceRegistrationStoreLimitError,
  WorkspaceRegistrationStoreTooLargeError,
  type WorkspaceRegistrationStore,
} from '../workspace-registration-store.js';
import {
  createManagedScratchDirectory,
  isScratchRootCompatible,
  type ManagedScratchRoot,
  type WorkspaceRuntimeProvenance,
} from '../managed-scratch-workspace.js';
import {
  acquireWorkspaceSnapshotConsumerIntent,
  retainWorkspaceSnapshotConsumerIntent,
  withWorkspaceSnapshotConsumerMutation,
  type WorkspaceSnapshotConsumerIntent,
} from '../workspace-runtime-storage.js';
import {
  NativeDirectoryPickerUnavailableError,
  pickNativeDirectory,
} from '../native-directory-picker.js';
import {
  claimCloneTarget,
  hasGitUrlCredentials,
  GitCloneRequestError,
  type TargetRejection,
  type WorkspaceGitCloner,
} from '../workspace-git-clone.js';

// Upper bound on total registered workspaces (startup + dynamic). Each
// registration allocates a full runtime (bridge, channel factory, sub-session
// launcher), so an unbounded POST /workspaces would let an authenticated
// client exhaust memory / file descriptors. Forgetting persistence does not
// unload an active runtime, so this remains the runtime backpressure.

// Cap on directory suggestions returned by GET /workspace-path-suggestions.
// Autocomplete only needs the first screenful; anything more is wasted
// readdir/stat work on huge directories.
const MAX_PATH_SUGGESTIONS = 50;

// Budgets for the remote-daemon proxy routes below. Those routes dial an
// origin the *caller* names, so a peer that accepts the connection and then
// goes quiet, or one that answers with an endless body, must not be able to
// pin a daemon request (and its socket) or grow this process without bound.
// Legitimate answers are tiny: a suggestion list is already capped at
// MAX_PATH_SUGGESTIONS entries and a registration returns one object.
const REMOTE_DAEMON_PROXY_TIMEOUT_MS = 30_000;
const REMOTE_DAEMON_PROXY_MAX_BYTES = 1024 * 1024;

/**
 * Whether forgetting a registration leaves a runtime that only a restart
 * retires. A startup runtime is replayed by `qwen daemon restart`, so it
 * survives: scheduling retention claims for it would strand bookkeeping that
 * no restart ever clears. The forget response's `restartRequired` and both
 * retention-bookkeeping gates must agree on this one predicate.
 */
function retiresAtRestart(
  runtime: WorkspaceRuntime | undefined,
): runtime is WorkspaceRuntime {
  return runtime?.removable === true && runtime.startup !== true;
}

/**
 * Dials a caller-named remote daemon on behalf of a proxy route.
 *
 * Two deliberate departures from a bare `fetch`:
 * - a full-transfer timeout, so a silent peer cannot hold the request open
 *   forever (the same signal also bounds the body read below);
 * - `redirect: 'error'`. Following a redirect would replay the forwarded
 *   `Authorization` bearer against whatever origin the peer names, and a qwen
 *   daemon never redirects these routes — a 3xx means a misconfigured or
 *   hostile target, not a success.
 *
 * `clientSignal` carries the caller's own cancellation (both proxy routes wire
 * `res.on('close')` to one, matching `/workspace-directory-picker` below):
 * browse fires a suggestion request per debounced keystroke, and a request the
 * browser already discarded must not keep an outbound socket alive until the
 * timeout expires. It is combined with, not substituted for, the timeout.
 *
 * The private/metadata SSRF guard is intentionally NOT applied: the legitimate
 * targets of these routes are other daemons on localhost and the LAN, which is
 * exactly the address space that guard rejects. Restricting which origins an
 * operator may proxy to is a separate policy decision.
 */
function fetchRemoteDaemon(
  url: string,
  init: RequestInit,
  clientSignal?: AbortSignal,
): Promise<globalThis.Response> {
  const timeout = AbortSignal.timeout(REMOTE_DAEMON_PROXY_TIMEOUT_MS);
  return fetch(url, {
    ...init,
    redirect: 'error',
    signal: clientSignal ? AbortSignal.any([timeout, clientSignal]) : timeout,
  });
}

/**
 * Reads a remote daemon's JSON answer under a byte cap enforced while
 * streaming, with a `content-length` precheck — the same shape as `fetchBytes`
 * in workspace-skill-management.ts, so an oversized answer is rejected before
 * it is buffered rather than after.
 *
 * `globalThis.Response`, not the bare name: this module imports express's
 * `Response` type, which shadows the fetch one.
 */
async function readRemoteDaemonJson(
  response: globalThis.Response,
): Promise<unknown> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > REMOTE_DAEMON_PROXY_MAX_BYTES) {
    throw new Error(
      `Remote daemon response exceeded the ${REMOTE_DAEMON_PROXY_MAX_BYTES}-byte limit`,
    );
  }
  if (!response.body) {
    return JSON.parse(await response.text()) as unknown;
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > REMOTE_DAEMON_PROXY_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error(
          `Remote daemon response exceeded the ${REMOTE_DAEMON_PROXY_MAX_BYTES}-byte limit`,
        );
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown;
}

/**
 * Maps a non-2xx upstream answer onto this daemon's error envelope.
 *
 * A JSON answer keeps its own `error`/`code`, so a target's `400
 * invalid_prefix` and a wrong-token `401` stay distinguishable from each other
 * and from a dead network. Anything else — an HTML gateway 502, a bodyless 401
 * — degrades to the status alone rather than surfacing a JSON parse failure as
 * the explanation, which is what an unconditional `upstream.json()` did.
 */
async function remoteErrorEnvelope(upstream: globalThis.Response): Promise<{
  status: number;
  body: { error: string; code: string };
}> {
  const fallback = {
    status: upstream.status,
    body: {
      error: `Remote daemon returned ${upstream.status}`,
      code: 'remote_error',
    },
  };
  const contentType = upstream.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) return fallback;
  try {
    const data = (await readRemoteDaemonJson(upstream)) as {
      error?: unknown;
      code?: unknown;
    } | null;
    if (!data || typeof data !== 'object') return fallback;
    const error = typeof data.error === 'string' ? data.error.trim() : '';
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!error && !code) return fallback;
    return {
      status: upstream.status,
      body: {
        error: error || fallback.body.error,
        code: code || fallback.body.code,
      },
    };
  } catch {
    // An unreadable or malformed JSON error body says nothing worth forwarding.
    return fallback;
  }
}

export interface WorkspaceManagementRouteDeps {
  maxRegisteredWorkspaces?: number;
  workspaceRegistry: WorkspaceRegistry;
  mutate: (opts?: { strict?: boolean }) => import('express').RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  createWorkspaceRuntime?: (
    cwd: string,
    options: { provenance: WorkspaceRuntimeProvenance },
  ) => Promise<WorkspaceRuntime>;
  managedScratchRoot?: ManagedScratchRoot;
  validateWorkspaceRuntimeForPublication?: (
    runtime: WorkspaceRuntime,
  ) => Promise<WorkspaceRuntime>;
  runWorkspaceTrustOperation?: <T>(operation: () => Promise<T>) => Promise<T>;
  workspaceRegistrationStore?: WorkspaceRegistrationStore;
  getAcpHandle?: () => AcpHttpHandle | undefined;
  runtimeRemoval?: WorkspaceRuntimeRemovalController;
  onWorkspaceRemoved?: (workspaceCwd: string) => void;
  pickWorkspaceDirectory?: (
    signal?: AbortSignal,
  ) => Promise<string | undefined>;
  reservedWorkspaceRoots?: readonly string[];
  workspaceGitCloner?: WorkspaceGitCloner;
}

export type { WorkspaceRemovalActivity } from '../workspace-activity.js';
import {
  isWorktreeRetentionFlushError,
  WorktreeRetentionFlushError,
  WorktreeRetentionUncertainTeardownError,
} from '../server/workspace-shutdown.js';
import { withWorkspaceRegistrationContainment } from '../server/worktree-registration-containment.js';

export interface WorkspaceRuntimeRemovalController {
  runtimeAdded?(runtime: WorkspaceRuntime): Promise<void>;
  beginDrain(runtime: WorkspaceRuntime): void;
  cancelDrain(runtime: WorkspaceRuntime): void;
  completeDrain(
    runtime: WorkspaceRuntime,
  ): void | { discoveryRecordUpdated?: boolean };
  getActivity(runtime: WorkspaceRuntime): {
    pendingSessionStarts: number;
    channelWorkers: number;
    voiceSessions: number;
  };
  disposeRuntime(
    runtime: WorkspaceRuntime,
    reason?: 'daemon_shutdown' | 'workspace_removed' | 'trust_reconfigured',
  ): Promise<void>;
}

export interface WorkspaceRetentionDrainOptions {
  bridgeShutdownErrors: readonly unknown[];
}

interface ProjectTargetReservation {
  path: string;
  release(): void;
}

type WorkspaceRegistrationReply =
  | (ReturnType<typeof registrationError> & { rollbackFailed?: boolean })
  | ReturnType<typeof registrationSuccess>;

function registrationError(status: number, error: string, code: string) {
  return { status, body: { error, code } };
}

function registrationSuccess(
  status: number,
  runtime: WorkspaceRuntime,
  persisted?: boolean,
) {
  return {
    status,
    runtime,
    body: {
      id: runtime.workspaceId,
      cwd: runtime.workspaceCwd,
      primary: runtime.primary,
      trusted: runtime.trusted,
      ...(runtime.displayName !== undefined
        ? { displayName: runtime.displayName }
        : {}),
      ...(persisted !== undefined ? { persisted } : {}),
    },
  };
}

export interface WorkspaceManagementHandle {
  projectOperation(
    request: ProjectOperation,
    assertCurrent: () => void,
    signal?: AbortSignal,
  ): Promise<ProjectOperationResult>;
  sealAndWait(): Promise<void>;
  hasPendingForgetClaims?(): boolean;
  finishDrain?(options?: WorkspaceRetentionDrainOptions): Promise<unknown[]>;
  flushPersistedForgetClaims?(): Promise<void>;
  publishOwnedRuntime(
    canonicalCwd: string,
    provenance: Exclude<WorkspaceRuntimeProvenance, 'existing'>,
    validateBeforePublication: (
      runtime: WorkspaceRuntime,
    ) => void | Promise<void>,
  ): Promise<WorkspaceRuntime>;
  quarantineOwnedRuntime(runtime: WorkspaceRuntime): Promise<void>;
}

export function registerWorkspaceManagementRoutes(
  app: Application,
  deps: WorkspaceManagementRouteDeps,
): WorkspaceManagementHandle {
  // Committed forgets stay usable until restart. Their final claims are
  // written after bridge shutdown, and must stay isolated to this app.
  const persistedForgetAwaitingRestart = new Set<WorkspaceRuntime>();

  const cancelPendingForgetForWorkspace = (workspaceCwd: string): void => {
    for (const pending of [...persistedForgetAwaitingRestart]) {
      if (pending.workspaceCwd === workspaceCwd) {
        persistedForgetAwaitingRestart.delete(pending);
      }
    }
  };

  const retireForgottenWorkspaceClaims = async (
    runtime: WorkspaceRuntime,
  ): Promise<void> => {
    cancelPendingForgetForWorkspace(runtime.workspaceCwd);
    try {
      await clearRemovedWorkspaceRetentionClaimsForWorkspace(runtime);
    } catch (err) {
      try {
        writeStderrLine(
          `qwen serve: failed to retire re-registered workspace retention claims: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      } catch {
        // The runtime is registered; diagnostics are best-effort.
      }
    }
  };

  const {
    maxRegisteredWorkspaces = MAX_REGISTERED_WORKSPACES,
    workspaceRegistry,
    mutate,
    safeBody,
    createWorkspaceRuntime,
    managedScratchRoot,
    validateWorkspaceRuntimeForPublication,
    runWorkspaceTrustOperation,
    workspaceRegistrationStore,
    getAcpHandle,
    runtimeRemoval,
    pickWorkspaceDirectory: pickWorkspaceDirectoryOverride,
    reservedWorkspaceRoots = [],
    workspaceGitCloner,
  } = deps;
  const pickWorkspaceDirectory =
    pickWorkspaceDirectoryOverride ?? pickNativeDirectory;
  const canonicalizeIfPresent = (
    candidate: string,
    seen: ReadonlySet<string> = new Set(),
  ): string => {
    const resolved = resolve(candidate);
    let current = resolved;
    const missing: string[] = [];
    for (;;) {
      try {
        const canonical = realpathSync.native(current);
        return missing.length === 0
          ? canonical
          : join(canonical, ...missing.reverse());
      } catch {
        try {
          if (!seen.has(current) && lstatSync(current).isSymbolicLink()) {
            const link = readlinkSync(current);
            const parent = dirname(current);
            const destination = isAbsolute(link)
              ? link
              : join(canonicalizeIfPresent(parent, seen), link);
            return canonicalizeIfPresent(
              join(destination, ...missing.reverse()),
              new Set([...seen, current]),
            );
          }
        } catch {
          // Not a symlink (or unreadable); walk to the parent below.
        }
        const parent = dirname(current);
        if (parent === current) return resolved;
        missing.push(basename(current));
        current = parent;
      }
    }
  };
  // Case-folded containment is deliberately conservative: on a
  // case-insensitive filesystem `Documents/qwen code` is the physical
  // ancestor of `Documents/Qwen Code/Conversations`, and a clone target there
  // must not own the reserved root's cleanup scope.
  const isWithinOrEqual = (child: string, parent: string): boolean =>
    child === parent ||
    isWithinRoot(child, parent) ||
    child.toLowerCase() === parent.toLowerCase() ||
    isWithinRoot(child.toLowerCase(), parent.toLowerCase());
  const isReservedWorkspacePath = (candidate: string): boolean => {
    const resolvedCandidate = resolve(candidate);
    const canonicalCandidate = canonicalizeIfPresent(candidate);
    return reservedWorkspaceRoots.some((configuredRoot) => {
      const resolvedRoot = resolve(configuredRoot);
      const canonicalRoot = canonicalizeIfPresent(configuredRoot);
      return (
        resolvedCandidate === resolvedRoot ||
        isWithinRoot(resolvedCandidate, resolvedRoot) ||
        canonicalCandidate === canonicalRoot ||
        isWithinRoot(canonicalCandidate, canonicalRoot)
      );
    });
  };
  // A clone target that contains a reserved root is just as unsafe: the
  // clone's cancel/failure cleanup deletes the target recursively, and a
  // reserved root created inside it while the job runs would go with it.
  const containsReservedWorkspaceRoot = (candidate: string): boolean => {
    const resolvedCandidate = resolve(candidate);
    const canonicalCandidate = canonicalizeIfPresent(candidate);
    return reservedWorkspaceRoots.some((configuredRoot) => {
      const resolvedRoot = resolve(configuredRoot);
      const canonicalRoot = canonicalizeIfPresent(configuredRoot);
      return (
        isWithinOrEqual(resolvedRoot, resolvedCandidate) ||
        isWithinOrEqual(canonicalRoot, canonicalCandidate)
      );
    });
  };
  // Serialize runtime addition, persistence promotion/forget, updates, and
  // removal by canonical cwd so conflicting management mutations cannot cross
  // their validation and persistence commit points concurrently.
  const inFlight = new Map<
    string,
    'addition' | 'promotion' | 'removal' | 'forget' | 'update'
  >();
  const committedRemovals = new WeakMap<
    WorkspaceRuntime,
    {
      forced: boolean;
      persistedRegistrationRemoved: boolean;
      activity: WorkspaceRemovalActivity;
    }
  >();
  const completedCommittedRemovals = new WeakSet<object>();
  // A committed removal whose discovery-record write failed still owes its
  // callers `discoveryRecordWarning`; remember it so a retried convergence
  // that skips the completed drain mutation reports the same warning.
  const discoveryRecordWarningRemovals = new WeakSet<object>();
  const committedRemovalRuntimes = new Map<string, WorkspaceRuntime>();
  // Owned Conversations publications ride the same in-flight serialization
  // map (they must keep colliding on cwd and nesting), but they are daemon
  // infrastructure: the capacity projection skips them just like it skips
  // the published internal runtime.
  const internalAdditionsInFlight = new Set<string>();
  // Canonical targets of running clone jobs, held until the job and its
  // failure/cancel cleanup settle. A clone's cleanup removes its directory
  // recursively, so an overlapping clone or registration must not start
  // underneath an active target.
  const activeCloneTargets = new Set<string>();
  let sealed = false;
  let activeOperations = 0;
  let pendingScratchCreations = 0;
  const idleWaiters = new Set<() => void>();
  const operationStarted = (): void => {
    activeOperations++;
  };
  const operationFinished = (): void => {
    activeOperations--;
    if (activeOperations !== 0) return;
    for (const resolveIdle of idleWaiters) resolveIdle();
    idleWaiters.clear();
  };
  const sealedRegistration = registrationError(
    503,
    'Daemon is shutting down',
    'daemon_shutting_down',
  );
  const sendSealed = (res: Response): void => {
    res.status(sealedRegistration.status).json(sealedRegistration.body);
  };
  const storeCapacityError = (error: unknown) => {
    if (error instanceof WorkspaceRegistrationStoreLimitError) {
      return registrationError(
        409,
        'Workspace registration limit reached',
        'workspace_limit_reached',
      );
    }
    if (error instanceof WorkspaceRegistrationStoreTooLargeError) {
      return registrationError(
        409,
        'Workspace registration store is too large',
        'workspace_registration_store_too_large',
      );
    }
    return undefined;
  };
  const attachRegistrationIds = (
    runtime: WorkspaceRuntime,
    registrationIds: readonly string[],
  ): void => {
    runtime.registrationIds ??= [];
    for (const registrationId of registrationIds) {
      if (!runtime.registrationIds.includes(registrationId)) {
        runtime.registrationIds.push(registrationId);
      }
    }
  };
  const restorePersistedDisplayName = async (
    runtime: WorkspaceRuntime,
    canonical: string,
  ): Promise<void> => {
    const snapshot = await workspaceRegistrationStore!.read();
    const storedWorkspace = snapshot.workspaces.find((stored) =>
      process.platform === 'win32'
        ? stored.toLowerCase() === canonical.toLowerCase()
        : stored === canonical,
    );
    const storedDisplayName = storedWorkspace
      ? snapshot.displayNames?.[workspaceRegistrationId(storedWorkspace)]
      : undefined;
    if (storedWorkspace) {
      attachRegistrationIds(runtime, [
        workspaceRegistrationId(storedWorkspace),
      ]);
    }
    if (storedDisplayName === undefined) {
      delete runtime.displayName;
    } else {
      runtime.displayName = storedDisplayName;
    }
  };
  const projectedWorkspaceCount = (): number => {
    // The daemon-owned Conversations runtime is daemon infrastructure, not a
    // user workspace: it must not consume user registration capacity.
    // A scratch request reserves capacity before its cwd exists, while normal
    // additions reserve by canonical cwd. Count both forms exactly once.
    const cwdSet = new Set(
      workspaceRegistry
        .listManaged()
        .filter((runtime) => !isInternalWorkspaceRuntime(runtime))
        .map((runtime) => runtime.workspaceCwd),
    );
    for (const [cwd, operation] of inFlight) {
      if (operation === 'addition' && !internalAdditionsInFlight.has(cwd)) {
        cwdSet.add(cwd);
      }
    }
    return cwdSet.size + pendingScratchCreations;
  };

  const conflictsWithRegisteredWorkspace = (canonical: string): boolean =>
    workspaceRegistry.listManaged().some((runtime) => {
      if (runtime.workspaceCwd === canonical) return false;
      if (isWithinRoot(canonical, runtime.workspaceCwd)) return true;
      return (
        runtime.provenance !== 'live-conversation' &&
        isWithinRoot(runtime.workspaceCwd, canonical)
      );
    });

  const conflictsWithActiveClone = (
    canonical: string,
    reservation?: ProjectTargetReservation,
  ): boolean =>
    [...activeCloneTargets].some(
      (target) =>
        !(canonical === target && target === reservation?.path) &&
        (canonical === target ||
          isWithinRoot(canonical, target) ||
          isWithinRoot(target, canonical)),
    );

  const assertOwnedRuntimeAdmission = (
    canonical: string,
    provenance: Exclude<WorkspaceRuntimeProvenance, 'existing'>,
  ): void => {
    if (sealed) throw new Error('Daemon is shutting down');
    if (inFlight.has(canonical)) {
      throw new Error('Workspace registration is already in progress');
    }
    if (workspaceRegistry.getManagedByWorkspaceCwd(canonical)) {
      throw new Error('Workspace is already registered');
    }
    if (activeCloneTargets.has(canonical)) {
      throw new Error('Workspace path is being cloned');
    }
    const nestingWithRegistered = [
      ...workspaceRegistry.listManaged().map((runtime) => runtime.workspaceCwd),
      ...[...inFlight].flatMap(([cwd, operation]) =>
        operation === 'addition' ? [cwd] : [],
      ),
    ].some((cwd) => {
      if (cwd === canonical) return false;
      if (isWithinRoot(cwd, canonical)) return true;
      return provenance !== 'live-conversation' && isWithinRoot(canonical, cwd);
    });
    // A clone's cancel/failure cleanup deletes its target recursively, so
    // even the Live runtime must stay outside an active clone target in both
    // directions. The Live exemption only covers one fixed, daemon-owned root
    // relative to user workspaces, never a target that may disappear.
    const nestingWithActiveClone = [...activeCloneTargets].some(
      (target) =>
        target === canonical ||
        isWithinRoot(target, canonical) ||
        isWithinRoot(canonical, target),
    );
    // Live uses one fixed, daemon-owned root and every request resolves its
    // runtime exactly; user-selected and scratch runtimes keep the strict
    // no-nesting boundary.
    if (nestingWithRegistered || nestingWithActiveClone) {
      throw new Error('Workspace path nests with an existing workspace');
    }
    // The owned Conversations runtime is daemon infrastructure: user
    // workspaces filling the limit must not block its publication.
    if (
      provenance !== 'live-conversation' &&
      projectedWorkspaceCount() >= maxRegisteredWorkspaces
    ) {
      throw new Error('Workspace registration limit reached');
    }
  };

  const publishOwnedRuntime = async (
    canonicalCwd: string,
    provenance: Exclude<WorkspaceRuntimeProvenance, 'existing'>,
    validateBeforePublication: (
      runtime: WorkspaceRuntime,
    ) => void | Promise<void>,
  ): Promise<WorkspaceRuntime> => {
    if (!createWorkspaceRuntime || !runtimeRemoval) {
      throw new Error('Managed workspace runtime publication is unavailable');
    }
    assertOwnedRuntimeAdmission(canonicalCwd, provenance);
    inFlight.set(canonicalCwd, 'addition');
    if (provenance === 'live-conversation') {
      internalAdditionsInFlight.add(canonicalCwd);
    }
    operationStarted();
    let runtime: WorkspaceRuntime | undefined;
    let registered = false;
    try {
      runtime = await createWorkspaceRuntime(canonicalCwd, { provenance });
      if (runtime.primary) {
        throw new Error('Daemon-owned workspace runtime must not be primary');
      }
      await validateBeforePublication(runtime);
      const publish = async () => {
        if (sealed) throw new Error('Daemon is shutting down');
        if (workspaceRegistry.getManagedByWorkspaceCwd(canonicalCwd)) {
          throw new Error('Workspace is already registered');
        }
        const nestingConflict = workspaceRegistry
          .listManaged()
          .some((entry) => {
            if (entry.workspaceCwd === canonicalCwd) return false;
            if (isWithinRoot(entry.workspaceCwd, canonicalCwd)) return true;
            return (
              provenance !== 'live-conversation' &&
              isWithinRoot(canonicalCwd, entry.workspaceCwd)
            );
          });
        if (nestingConflict) {
          throw new Error('Workspace path nests with an existing workspace');
        }
        if (
          provenance !== 'live-conversation' &&
          projectedWorkspaceCount() >= maxRegisteredWorkspaces
        ) {
          throw new Error('Workspace registration limit reached');
        }
        const register = () => workspaceRegistry.add(runtime!);
        const publishRegistration = () =>
          withWorkspaceSnapshotConsumerMutation(
            workspaceRegistry,
            runtime!,
            undefined,
            register,
          );
        if (provenance === 'live-conversation') {
          // The Conversations root is a daemon-owned virtual workspace, not a
          // worktree checkout: no cleanup op ever owns it, and its integrity is
          // already pinned by revalidate()'s device+inode identity. Worktree
          // containment would couple Conversations boot to checkout removal.
          await publishRegistration();
        } else {
          await withWorkspaceRegistrationContainment(
            runtime!.workspaceCwd,
            publishRegistration,
          );
        }
        registered = true;
        await retireForgottenWorkspaceClaims(runtime!);
        try {
          await runtimeRemoval.runtimeAdded?.(runtime!);
        } catch (error) {
          try {
            writeStderrLine(
              `qwen serve: workspace runtime adapter notification failed after registry add: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          } catch {
            // The runtime is registered; diagnostics are best-effort.
          }
        }
      };
      if (runWorkspaceTrustOperation) {
        await runWorkspaceTrustOperation(publish);
      } else {
        await publish();
      }
      return runtime;
    } finally {
      if (runtime && !registered) {
        await runtimeRemoval
          .disposeRuntime(runtime, 'workspace_removed')
          .catch(() => {
            try {
              runtime?.bridge.killAllSync();
            } catch {
              // Preserve the publication failure.
            }
          });
      }
      inFlight.delete(canonicalCwd);
      internalAdditionsInFlight.delete(canonicalCwd);
      operationFinished();
    }
  };

  const disposedQuarantines = new WeakSet<WorkspaceRuntime>();

  const quarantineOwnedRuntime = async (
    runtime: WorkspaceRuntime,
  ): Promise<void> => {
    if (
      runtime.primary ||
      runtime.provenance !== 'live-conversation' ||
      !runtime.trusted ||
      runtime.removable !== false
    ) {
      throw new Error(
        'Only the owned Conversations runtime may be quarantined',
      );
    }
    if (!runtimeRemoval) {
      throw new Error('Managed workspace runtime removal is unavailable');
    }
    if (sealed) throw new Error('Daemon is shutting down');
    if (inFlight.has(runtime.workspaceCwd)) {
      throw new Error('Workspace runtime transition is already in progress');
    }
    inFlight.set(runtime.workspaceCwd, 'removal');
    operationStarted();
    let disposed = disposedQuarantines.has(runtime);
    const resumeFinalization = disposed;
    let drainFinalizationRequired = disposed;
    let registryDraining = false;
    const failures: unknown[] = [];
    let removedWorkspaceClaims: RemovedWorkspaceRetentionDrain | undefined;
    let claimsCommitted = false;
    try {
      if (!workspaceRegistry.beginDrain(runtime)) {
        if (
          !resumeFinalization ||
          workspaceRegistry.getManagedByWorkspaceId(runtime.workspaceId) !==
            runtime
        ) {
          throw new Error('Workspace runtime is no longer active');
        }
      } else {
        registryDraining = true;
      }
      removedWorkspaceClaims ??=
        await persistRemovedWorkspaceRetentionClaims(runtime);
      try {
        runtimeRemoval.beginDrain(runtime);
      } catch (error) {
        failures.push(error);
      }
      if (!disposed) {
        // A commit may close the generation guard even if a later step fails.
        drainFinalizationRequired = true;
        try {
          workspaceRegistry.commitDrain(runtime);
        } catch (error) {
          failures.push(error);
        }
        try {
          await runtimeRemoval.disposeRuntime(runtime, 'workspace_removed');
          disposed = true;
          disposedQuarantines.add(runtime);
        } catch (error) {
          failures.push(error);
        }
      }
      if (disposed) {
        try {
          await withWorkspaceSnapshotConsumerMutation(
            workspaceRegistry,
            runtime,
            undefined,
            () => {
              try {
                runtimeRemoval.completeDrain(runtime);
              } catch (error) {
                failures.push(error);
              }
              workspaceRegistry.completeDrain(runtime);
              claimsCommitted = true;
              disposedQuarantines.delete(runtime);
              deps.onWorkspaceRemoved?.(runtime.workspaceCwd);
            },
            { throwAfterMutation: true },
          );
        } catch (error) {
          failures.push(error);
        }
      }
    } finally {
      if (!claimsCommitted && registryDraining && !drainFinalizationRequired) {
        try {
          workspaceRegistry.cancelDrain(runtime);
        } catch (error) {
          failures.push(error);
        }
      }
      if (
        !claimsCommitted &&
        !drainFinalizationRequired &&
        removedWorkspaceClaims
      ) {
        try {
          await removedWorkspaceClaims.rollback();
        } catch (error) {
          failures.push(error);
        }
      }
      inFlight.delete(runtime.workspaceCwd);
      operationFinished();
    }
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        'Failed to quarantine the Conversations runtime',
      );
    }
  };

  /** Creates and registers one trusted, process-local daemon-owned workspace. */
  const createScratchWorkspace = async (res: Response): Promise<void> => {
    if (!createWorkspaceRuntime || !managedScratchRoot || !runtimeRemoval) {
      res.status(501).json({
        error: 'Scratch workspace registration is not available',
        code: 'scratch_not_available',
      });
      return;
    }
    if (sealed) {
      sendSealed(res);
      return;
    }
    if (
      workspaceRegistry
        .listManaged()
        .some(
          (runtime) =>
            !isInternalWorkspaceRuntime(runtime) &&
            !isScratchRootCompatible(
              runtime.workspaceCwd,
              managedScratchRoot.canonicalRoot,
            ),
        ) ||
      [...inFlight].some(
        ([cwd, operation]) =>
          operation === 'addition' &&
          !isScratchRootCompatible(cwd, managedScratchRoot.canonicalRoot),
      )
    ) {
      res.status(409).json({
        error: 'Managed scratch root conflicts with a registered workspace',
        code: 'scratch_root_conflict',
      });
      return;
    }
    if (projectedWorkspaceCount() >= maxRegisteredWorkspaces) {
      res.status(409).json({
        error: 'Workspace registration limit reached',
        code: 'workspace_limit_reached',
      });
      return;
    }

    pendingScratchCreations++;
    operationStarted();
    let reservationHeld = true;
    let canonical: string | undefined;
    let runtime: WorkspaceRuntime | undefined;
    let registered = false;
    try {
      canonical = await createManagedScratchDirectory(managedScratchRoot);
      if (sealed) {
        sendSealed(res);
        return;
      }

      // Convert the anonymous capacity reservation into the same cwd-keyed
      // addition lane used by normal registrations without yielding between.
      pendingScratchCreations--;
      reservationHeld = false;
      inFlight.set(canonical, 'addition');

      const boundCwds = workspaceRegistry
        .listManaged()
        .filter((entry) => !isInternalWorkspaceRuntime(entry))
        .map((entry) => entry.workspaceCwd);
      for (const [cwd, operation] of inFlight) {
        if (operation === 'addition' && cwd !== canonical) boundCwds.push(cwd);
      }
      if (
        boundCwds.some(
          (cwd) =>
            !isScratchRootCompatible(cwd, managedScratchRoot.canonicalRoot) ||
            isWithinRoot(canonical!, cwd) ||
            isWithinRoot(cwd, canonical!),
        )
      ) {
        res.status(409).json({
          error: 'Workspace path nests with an existing workspace',
          code: 'workspace_nested',
        });
        return;
      }
      if (sealed) {
        sendSealed(res);
        return;
      }

      runtime = await createWorkspaceRuntime(canonical, {
        provenance: 'managed-scratch',
      });
      // Trust is granted only through managed provenance. Enforce the factory
      // contract before the runtime becomes observable through the registry.
      if (
        runtime.workspaceCwd !== canonical ||
        runtime.primary ||
        !runtime.trusted
      ) {
        throw new Error(
          'Scratch runtime violated the managed runtime contract',
        );
      }
      if (sealed) {
        sendSealed(res);
        return;
      }
      await withWorkspaceRegistrationContainment(runtime!.workspaceCwd, () =>
        withWorkspaceSnapshotConsumerMutation(
          workspaceRegistry,
          runtime!,
          undefined,
          () => workspaceRegistry.add(runtime!),
        ),
      );
      registered = true;
      await retireForgottenWorkspaceClaims(runtime!);
      try {
        await runtimeRemoval.runtimeAdded?.(runtime);
      } catch (err) {
        try {
          writeStderrLine(
            `qwen serve: workspace runtime adapter notification failed after registry add: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        } catch {
          // The runtime is registered; diagnostics are best-effort.
        }
      }
      res.status(201).json({
        id: runtime.workspaceId,
        cwd: runtime.workspaceCwd,
        primary: false,
        trusted: true,
        persisted: false,
      });
    } catch (err) {
      writeStderrLine(
        `qwen serve: scratch workspace registration failed: ${
          err instanceof Error ? err.message : String(err)
        }${canonical ? `; retained directory: ${canonical}` : ''}`,
      );
      if (
        !res.headersSent &&
        err instanceof WorkspaceMemoryPathCollisionError
      ) {
        res.status(409).json({
          error: err.message,
          code: 'workspace_memory_path_collision',
        });
      } else if (!res.headersSent) {
        res.status(500).json({
          error: 'Failed to register scratch workspace',
          code: 'runtime_creation_failed',
        });
      }
    } finally {
      // A constructed but unregistered runtime belongs to this operation and
      // must be fully disposed. The directory is intentionally retained.
      if (runtime && !registered) {
        await runtimeRemoval
          .disposeRuntime(runtime, 'workspace_removed')
          .catch(() => {
            try {
              runtime?.bridge.killAllSync();
            } catch {
              // Preserve the registration failure.
            }
          });
      }
      if (reservationHeld) pendingScratchCreations--;
      if (canonical) inFlight.delete(canonical);
      operationFinished();
    }
  };

  // Read-only directory suggestions for the "Add workspace" flow. The
  // existing `GET /list` route resolves paths through a registered
  // workspace's filesystem boundary, so it cannot browse a path that is
  // not yet a workspace. This route fills that gap with a deliberately
  // narrow surface: it reveals only the *names* of subdirectories (no
  // files, no contents, no stat details) at an absolute prefix, capped at
  // MAX_PATH_SUGGESTIONS entries. That is the same trust surface as
  // `POST /workspaces`, which already lets an authenticated client stat
  // and register any absolute directory path.
  app.get(
    '/workspace-path-suggestions',
    async (req: Request, res: Response) => {
      const prefixRaw = req.query['prefix'];
      if (typeof prefixRaw !== 'string' || prefixRaw.trim().length === 0) {
        res.status(400).json({
          error: '`prefix` must be a non-empty string',
          code: 'invalid_prefix',
        });
        return;
      }
      const prefix = prefixRaw;
      if (prefix.length > MAX_WORKSPACE_PATH_LENGTH) {
        res.status(400).json({
          error: `\`prefix\` exceeds the ${MAX_WORKSPACE_PATH_LENGTH}-character limit`,
          code: 'invalid_prefix',
        });
        return;
      }
      if (!isAbsolute(prefix)) {
        res.status(400).json({
          error: '`prefix` must be an absolute path',
          code: 'invalid_prefix',
        });
        return;
      }
      // A prefix ending in a separator means "list inside this directory";
      // otherwise the final segment is an in-progress name used as a filter.
      const endsWithSep =
        prefix.endsWith('/') ||
        (process.platform === 'win32' && prefix.endsWith('\\'));
      // join(x, '.') normalizes away the trailing separator while leaving a
      // bare root ('/', 'C:\') intact.
      const dir = endsWithSep ? join(prefix, '.') : dirname(prefix);
      const filter = endsWithSep ? '' : basename(prefix);
      const filterLower = filter.toLowerCase();
      const suggestions: Array<{ name: string; path: string }> = [];
      let truncated = false;
      try {
        const entries = await readdir(dir, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          // Hidden directories only surface once the user explicitly starts
          // typing a dot — mirrors shell completion behavior.
          if (entry.name.startsWith('.') && !filter.startsWith('.')) continue;
          if (filter && !entry.name.toLowerCase().startsWith(filterLower)) {
            continue;
          }
          let isDir = entry.isDirectory();
          if (!isDir && entry.isSymbolicLink()) {
            try {
              isDir = (await stat(join(dir, entry.name))).isDirectory();
            } catch {
              continue; // broken symlink — not a navigable directory
            }
          }
          if (!isDir) continue;
          if (suggestions.length >= MAX_PATH_SUGGESTIONS) {
            truncated = true;
            break;
          }
          suggestions.push({ name: entry.name, path: join(dir, entry.name) });
        }
      } catch {
        // Nonexistent / unreadable directory: an empty suggestion list is the
        // correct autocomplete answer, not an error dialog.
      }
      res.status(200).json({
        kind: 'workspace-path-suggestions',
        dir,
        sep,
        suggestions,
        truncated,
      });
    },
  );

  // Proxies directory suggestions from a remote daemon, so the Web Shell can
  // browse a remote daemon's folders without navigating the page. The target
  // daemon must be reachable from this daemon's host.
  app.get(
    '/remote-workspace-path-suggestions',
    async (req: Request, res: Response) => {
      const daemonRaw = req.query['daemon'];
      const prefixRaw = req.query['prefix'];
      if (typeof daemonRaw !== 'string' || daemonRaw.trim().length === 0) {
        res.status(400).json({
          error: '`daemon` must be a non-empty string',
          code: 'invalid_daemon',
        });
        return;
      }
      if (typeof prefixRaw !== 'string' || prefixRaw.trim().length === 0) {
        res.status(400).json({
          error: '`prefix` must be a non-empty string',
          code: 'invalid_prefix',
        });
        return;
      }
      let daemonOrigin: string;
      try {
        const parsed = new URL(daemonRaw);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error('unsupported protocol');
        }
        daemonOrigin = parsed.origin;
      } catch {
        res.status(400).json({
          error: '`daemon` must be a valid HTTP(S) origin',
          code: 'invalid_daemon',
        });
        return;
      }
      const token = req.headers['x-daemon-token'];
      const headers: Record<string, string> = {};
      if (typeof token === 'string' && token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
      // Browse mode fires one of these per debounced keystroke and drops stale
      // answers client-side only, so a hung-up caller must also release the
      // outbound socket — the pattern `/workspace-directory-picker` uses.
      const clientAbort = new AbortController();
      res.on('close', () => clientAbort.abort());
      try {
        const query = new URLSearchParams({ prefix: prefixRaw });
        const upstream = await fetchRemoteDaemon(
          `${daemonOrigin}/workspace-path-suggestions?${query.toString()}`,
          { headers },
          clientAbort.signal,
        );
        if (!upstream.ok) {
          const envelope = await remoteErrorEnvelope(upstream);
          res.status(envelope.status).json(envelope.body);
          return;
        }
        const data = await readRemoteDaemonJson(upstream);
        res.status(200).json(data);
      } catch (error) {
        // The caller hung up: the response is gone, so there is nothing to
        // answer and writing a 502 to it would only throw.
        if (clientAbort.signal.aborted) return;
        res.status(502).json({
          error: `Failed to reach remote daemon: ${error instanceof Error ? error.message : String(error)}`,
          code: 'remote_unreachable',
        });
      }
    },
  );

  // Proxies workspace registration to a remote daemon, so the Web Shell can
  // register a workspace on a remote daemon without navigating the page first.
  app.post(
    '/remote-workspaces',
    mutate(),
    async (req: Request, res: Response) => {
      const body = safeBody(req);
      const daemonRaw = body['daemon'];
      const cwd = body['cwd'];
      if (typeof daemonRaw !== 'string' || daemonRaw.trim().length === 0) {
        res.status(400).json({
          error: '`daemon` must be a non-empty string',
          code: 'invalid_daemon',
        });
        return;
      }
      if (typeof cwd !== 'string' || cwd.trim().length === 0) {
        res.status(400).json({
          error: '`cwd` must be a non-empty string',
          code: 'invalid_cwd',
        });
        return;
      }
      let daemonOrigin: string;
      try {
        const parsed = new URL(daemonRaw);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error('unsupported protocol');
        }
        daemonOrigin = parsed.origin;
      } catch {
        res.status(400).json({
          error: '`daemon` must be a valid HTTP(S) origin',
          code: 'invalid_daemon',
        });
        return;
      }
      const token = req.headers['x-daemon-token'];
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (typeof token === 'string' && token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
      const clientAbort = new AbortController();
      res.on('close', () => clientAbort.abort());
      try {
        const upstream = await fetchRemoteDaemon(
          `${daemonOrigin}/workspaces`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({
              cwd,
              ...(body['persist'] === true ? { persist: true } : {}),
              ...(typeof body['displayName'] === 'string'
                ? { displayName: body['displayName'] }
                : {}),
            }),
          },
          clientAbort.signal,
        );
        // A failure the target explained is not "unreachable": parsing its
        // body unconditionally turned a bodyless 401 and an HTML gateway 502
        // into `remote_unreachable` with a JSON parse message as the reason.
        if (!upstream.ok) {
          const envelope = await remoteErrorEnvelope(upstream);
          res.status(envelope.status).json(envelope.body);
          return;
        }
        const data = await readRemoteDaemonJson(upstream);
        res.status(upstream.status).json(data);
      } catch (error) {
        // The caller hung up: the response is gone, so there is nothing to
        // answer and writing a 502 to it would only throw.
        if (clientAbort.signal.aborted) return;
        res.status(502).json({
          error: `Failed to reach remote daemon: ${error instanceof Error ? error.message : String(error)}`,
          code: 'remote_unreachable',
        });
      }
    },
  );

  app.post(
    '/workspace-directory-picker',
    mutate(),
    async (req: Request, res: Response) => {
      const controller = new AbortController();
      res.on('close', () => controller.abort());
      try {
        const path = await pickWorkspaceDirectory(controller.signal);
        res.status(200).json({
          kind: 'workspace-directory-picker',
          selected: path !== undefined,
          ...(path === undefined ? {} : { path }),
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (error instanceof NativeDirectoryPickerUnavailableError) {
          writeStderrLine(
            `qwen serve: native directory picker unavailable: ${detail}`,
          );
          res.status(501).json({
            error: 'Native directory picker is unavailable',
            code: 'directory_picker_unavailable',
          });
          return;
        }
        writeStderrLine(
          `qwen serve: native directory picker failed: ${detail}`,
        );
        res.status(500).json({
          error: 'Failed to open native directory picker',
          code: 'directory_picker_failed',
        });
      }
    },
  );

  const protectExistingWorkspaceRegistration = mutate({ strict: true });

  const validateGitCloneTarget = (
    candidate: string,
  ): TargetRejection | undefined => {
    if (
      isReservedWorkspacePath(candidate) ||
      containsReservedWorkspaceRoot(candidate)
    ) {
      return {
        status: 409,
        code: 'target_reserved',
        message: 'Workspace path overlaps a reserved Conversations root.',
      };
    }
    if (managedScratchRoot) {
      const scratchRoot = managedScratchRoot.canonicalRoot;
      if (
        isWithinRoot(candidate, scratchRoot) ||
        isWithinRoot(scratchRoot, candidate)
      ) {
        return {
          status: 409,
          code: 'scratch_root_conflict',
          message: 'Workspace path conflicts with the managed scratch root',
        };
      }
    }
    if (
      workspaceRegistry.getManagedByWorkspaceCwd(candidate) ||
      inFlight.has(candidate)
    ) {
      return {
        status: 409,
        code: 'target_nested',
        message: 'Workspace path is already registered',
      };
    }
    if (conflictsWithRegisteredWorkspace(candidate)) {
      return {
        status: 409,
        code: 'target_nested',
        message: 'Workspace path nests with an existing workspace',
      };
    }
    if (conflictsWithActiveClone(candidate)) {
      return {
        status: 409,
        code: 'target_nested',
        message: 'Workspace path overlaps an active clone',
      };
    }
    for (const cwd of inFlight.keys()) {
      if (
        cwd !== candidate &&
        (isWithinRoot(candidate, cwd) || isWithinRoot(cwd, candidate))
      ) {
        return {
          status: 409,
          code: 'target_nested',
          message: 'Workspace path nests with an existing workspace',
        };
      }
    }
    return undefined;
  };

  const startGitCloneWorkspace = async (
    res: Response,
    body: Record<string, unknown>,
  ): Promise<void> => {
    if (!workspaceGitCloner) {
      res.status(501).json({
        error: 'Git workspace cloning is not available',
        code: 'git_clone_not_available',
      });
      return;
    }
    if (
      typeof body['url'] !== 'string' ||
      typeof body['target'] !== 'string' ||
      Object.keys(body).some(
        (key) => key !== 'kind' && key !== 'url' && key !== 'target',
      )
    ) {
      res.status(400).json({
        error: 'Git clone requests must be { kind: "git", url, target }',
        code: 'invalid_workspace_request',
      });
      return;
    }
    if (sealed) {
      sendSealed(res);
      return;
    }
    operationStarted();
    try {
      const { jobId } = await workspaceGitCloner.start({
        url: body['url'],
        target: body['target'],
        validateTarget: validateGitCloneTarget,
        reserveTarget: (target) => activeCloneTargets.add(target),
        releaseTarget: (target) => activeCloneTargets.delete(target),
      });
      res.status(202).json({ kind: 'git-workspace-clone', jobId });
    } catch (error) {
      if (error instanceof GitCloneRequestError) {
        res.status(error.status).json({
          error: error.message,
          code: error.code,
        });
        return;
      }
      writeStderrLine(
        `qwen serve: git workspace clone failed to start: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      res.status(500).json({
        error: 'Failed to start workspace clone',
        code: 'git_clone_failed',
      });
    } finally {
      operationFinished();
    }
  };

  app.get('/workspace-git-clone-jobs/:jobId', (req: Request, res: Response) => {
    const snapshot = workspaceGitCloner?.get(String(req.params['jobId']));
    if (!snapshot) {
      res.status(404).json({
        error: 'Workspace clone job not found',
        code: 'clone_job_not_found',
      });
      return;
    }
    res.status(200).json(snapshot);
  });

  app.delete(
    '/workspace-git-clone-jobs/:jobId',
    mutate({ strict: true }),
    async (req: Request, res: Response) => {
      if (!workspaceGitCloner) {
        res.status(501).json({
          error: 'Git workspace cloning is not available',
          code: 'git_clone_not_available',
        });
        return;
      }
      const snapshot = await workspaceGitCloner.cancel(
        String(req.params['jobId']),
      );
      if (!snapshot) {
        res.status(404).json({
          error: 'Workspace clone job not found',
          code: 'clone_job_not_found',
        });
        return;
      }
      res.status(200).json(snapshot);
    },
  );

  const registerExistingWorkspace = async (
    body: Record<string, unknown>,
    checkModelCaller?: () => void,
    reservation?: ProjectTargetReservation,
  ): Promise<WorkspaceRegistrationReply> => {
    const requestedCwd = body['cwd'];
    const persist = body['persist'] ?? false;
    const hasDisplayName = Object.hasOwn(body, 'displayName');
    let displayName: string | undefined;
    if (hasDisplayName) {
      try {
        displayName = normalizeWorkspaceDisplayName(body['displayName']);
      } catch (err) {
        if (!(err instanceof WorkspaceDisplayNameValidationError)) throw err;
        return registrationError(400, err.message, 'invalid_display_name');
      }
    }
    if (typeof requestedCwd !== 'string' || requestedCwd.trim().length === 0) {
      return registrationError(
        400,
        '`cwd` must be a non-empty string',
        'invalid_path',
      );
    }
    let cwd: string = requestedCwd;
    if (typeof persist !== 'boolean') {
      return registrationError(
        400,
        '`persist` must be a boolean',
        'invalid_persist_flag',
      );
    }
    if (persist && !workspaceRegistrationStore) {
      return registrationError(
        501,
        'Persistent workspace registration is not available',
        'persistence_not_available',
      );
    }
    if (!createWorkspaceRuntime && !persist) {
      return registrationError(
        501,
        'Dynamic workspace registration is not available',
        'not_implemented',
      );
    }

    // Bound the input before any filesystem work, matching the limit other
    // workspace routes enforce (memory-amplification guard). Must run
    // before the sandbox translation below — its existence probe is a
    // filesystem call.
    if (cwd.length > MAX_WORKSPACE_PATH_LENGTH) {
      return registrationError(
        400,
        `\`cwd\` exceeds the ${MAX_WORKSPACE_PATH_LENGTH}-character limit`,
        'invalid_path',
      );
    }

    if (!checkModelCaller && cwd.startsWith('ssh://')) {
      if (sealed) {
        return sealedRegistration;
      }
      operationStarted();
      try {
        const prepared = await prepareSshWorkspace(
          cwd,
          AbortSignal.timeout(30_000),
        );
        cwd = prepared.cwd;
      } catch (error) {
        return registrationError(
          400,
          error instanceof Error ? error.message : String(error),
          'ssh_workspace_connection_failed',
        );
      } finally {
        operationFinished();
      }
    }

    // #7139: the shared helper maps a Windows-shaped cwd to its container
    // bind mount before the absolute-path check.
    const sandboxCwd = checkModelCaller
      ? isAbsolute(cwd) && !/^[\\/]{2}/.test(cwd)
        ? cwd
        : null
      : translateAndCheckAbsoluteWorkspacePath(cwd);
    if (sandboxCwd === null) {
      return registrationError(
        400,
        '`cwd` must be an absolute path',
        'invalid_path',
      );
    }

    if (isReservedWorkspacePath(sandboxCwd)) {
      return registrationError(
        409,
        'Workspace path is reserved for Conversations.',
        'conversation_workspace_reserved',
      );
    }

    // Canonicalize with the OS-native syscall, the same call startup
    // registration uses (canonicalizeWorkspace -> realpathSync.native). The
    // POSIX JS realpath() can differ on case-insensitive filesystems
    // (APFS/NTFS), which would let the same physical directory register under
    // two distinct canonical strings and defeat the duplicate check.
    let canonical: string;
    try {
      canonical = realpathSync.native(resolve(sandboxCwd));
    } catch {
      return registrationError(
        400,
        'Path does not exist or is not accessible',
        'invalid_path',
      );
    }

    if (checkModelCaller && canonical !== sandboxCwd) {
      return {
        status: 400,
        body: {
          error: '`cwd` must be a canonical local path',
          code: 'invalid_path',
        },
      };
    }

    if (
      isReservedWorkspacePath(canonical) ||
      (checkModelCaller && containsReservedWorkspaceRoot(canonical))
    ) {
      return registrationError(
        409,
        'Workspace path is reserved for Conversations.',
        'conversation_workspace_reserved',
      );
    }

    if (
      managedScratchRoot &&
      !isScratchRootCompatible(canonical, managedScratchRoot.canonicalRoot)
    ) {
      return registrationError(
        409,
        'Workspace path conflicts with the managed scratch root',
        'scratch_root_conflict',
      );
    }

    if (sealed) {
      return sealedRegistration;
    }

    let directoryIdentity:
      | ReturnType<typeof readLocalProjectDirectory>
      | undefined;
    try {
      const directory = await stat(canonical);
      if (!directory.isDirectory()) {
        return registrationError(
          400,
          'Path is not a directory',
          'invalid_path',
        );
      }
      if (checkModelCaller)
        directoryIdentity = readLocalProjectDirectory(canonical);
    } catch {
      return registrationError(
        400,
        'Path does not exist or is not accessible',
        'invalid_path',
      );
    }

    // `stat` yields. Shutdown may seal management after the earlier fast
    // check, so re-check immediately before claiming the cwd operation.
    if (sealed) {
      return sealedRegistration;
    }

    const approvedDirectory = directoryIdentity;
    const assertCanCommit =
      checkModelCaller && approvedDirectory
        ? () => {
            checkModelCaller();
            assertLocalProjectDirectory(canonical, approvedDirectory);
          }
        : undefined;

    // The duplicate / in-flight / nesting checks and `inFlight.add` below run
    // synchronously (no `await` between them), so concurrent POSTs for the
    // same canonical cwd can't race past registration. Error messages stay
    // generic and never echo a resolved path (which could reveal symlink
    // targets or another workspace's location).
    const activeOperation = inFlight.get(canonical);
    if (activeOperation === 'removal') {
      return registrationError(
        409,
        'Workspace removal is in progress',
        'workspace_removal_in_progress',
      );
    }
    const existingRuntime =
      workspaceRegistry.getManagedByWorkspaceCwd(canonical);
    if (existingRuntime?.primary && persist) {
      return registrationError(
        400,
        'Primary workspace cannot be persisted',
        'invalid_persist_target',
      );
    }
    if (
      persist &&
      [...committedRemovalRuntimes.values()].some(
        (candidate) =>
          canonicalizeIfPresent(candidate.workspaceCwd) === canonical,
      )
    ) {
      return registrationError(
        409,
        'Workspace removal is in progress',
        'workspace_removal_in_progress',
      );
    }
    if (existingRuntime && persist && !existingRuntime.primary) {
      if (committedRemovals.has(existingRuntime)) {
        return registrationError(
          409,
          'Workspace removal is in progress',
          'workspace_removal_in_progress',
        );
      }
      if (activeOperation) {
        return registrationError(
          409,
          'Workspace registration is in progress',
          'workspace_registration_in_progress',
        );
      }
      const nested =
        conflictsWithRegisteredWorkspace(canonical) ||
        conflictsWithActiveClone(canonical, reservation) ||
        [...inFlight].some(
          ([cwd, operation]) =>
            cwd !== canonical &&
            (operation === 'addition' || operation === 'promotion') &&
            (isWithinRoot(canonical, cwd) || isWithinRoot(cwd, canonical)),
        );
      if (nested) {
        return registrationError(
          409,
          'Workspace path nests with an existing workspace',
          'workspace_nested',
        );
      }
      inFlight.set(canonical, 'promotion');
      reservation?.release();
      operationStarted();
      try {
        const snapshot = await workspaceRegistrationStore!.read();
        assertCanCommit?.();
        const persistedWorkspaces = snapshot.workspaces.filter(
          (stored) =>
            existingRuntime.registrationIds?.includes(
              workspaceRegistrationId(stored),
            ) === true ||
            (process.platform === 'win32'
              ? stored.toLowerCase() === canonical.toLowerCase()
              : stored === canonical),
        );
        const alreadyPersisted = persistedWorkspaces.length > 0;
        if (
          !alreadyPersisted &&
          snapshot.workspaces.length >= maxRegisteredWorkspaces - 1
        ) {
          return registrationError(
            409,
            'Workspace registration limit reached',
            'workspace_limit_reached',
          );
        }
        if (alreadyPersisted) {
          attachRegistrationIds(
            existingRuntime,
            persistedWorkspaces.map(workspaceRegistrationId),
          );
          const storedDisplayName = persistedWorkspaces
            .map(
              (stored) =>
                snapshot.displayNames?.[workspaceRegistrationId(stored)],
            )
            .find((name) => name !== undefined);
          if (storedDisplayName === undefined) {
            delete existingRuntime.displayName;
          } else {
            existingRuntime.displayName = storedDisplayName;
          }
        } else {
          let added = false;
          try {
            const persistedDisplayName = hasDisplayName
              ? displayName
              : existingRuntime.displayName;
            added = await workspaceRegistrationStore!.add(
              canonical,
              persistedDisplayName,
              maxRegisteredWorkspaces,
              ...(assertCanCommit ? [assertCanCommit] : []),
            );
          } catch (err) {
            if (!(err instanceof WorkspaceRegistrationStoreCommittedError)) {
              throw err;
            }
            added = true;
            try {
              writeStderrLine(`qwen serve: ${err.message}`);
            } catch {
              // The registration is committed; diagnostics are best-effort.
            }
          }
          if (added) {
            attachRegistrationIds(existingRuntime, [
              workspaceRegistrationId(canonical),
            ]);
          }
          if (added && hasDisplayName) {
            if (displayName === undefined) {
              delete existingRuntime.displayName;
            } else {
              existingRuntime.displayName = displayName;
            }
          } else if (!added) {
            await restorePersistedDisplayName(existingRuntime, canonical);
          }
        }
        workspaceRegistry.syncRuntimeMetadata(existingRuntime);
        await retireForgottenWorkspaceClaims(existingRuntime);
        return registrationSuccess(200, existingRuntime, true);
      } catch (err) {
        writeStderrLine(
          `qwen serve: failed to persist existing workspace registration: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        const capacityError = storeCapacityError(err);
        if (capacityError) return capacityError;
        return registrationError(
          500,
          'Failed to persist workspace registration',
          'workspace_registration_store_error',
        );
      } finally {
        inFlight.delete(canonical);
        operationFinished();
      }
    }
    if (existingRuntime || activeOperation) {
      return registrationError(
        409,
        'Workspace already registered',
        'workspace_exists',
      );
    }
    if (!createWorkspaceRuntime) {
      return registrationError(
        501,
        'Dynamic workspace registration is not available',
        'not_implemented',
      );
    }

    // Nesting guard checks registered workspaces AND in-flight registrations,
    // so two concurrent POSTs for parent/child paths (e.g. /project and
    // /project/sub) can't both pass while neither is in the registry yet.
    const nested =
      conflictsWithRegisteredWorkspace(canonical) ||
      conflictsWithActiveClone(canonical, reservation) ||
      [...inFlight].some(
        ([cwd, operation]) =>
          cwd !== canonical &&
          operation === 'addition' &&
          (isWithinRoot(canonical, cwd) || isWithinRoot(cwd, canonical)),
      );
    if (nested) {
      return registrationError(
        409,
        'Workspace path nests with an existing workspace',
        'workspace_nested',
      );
    }

    if (projectedWorkspaceCount() >= maxRegisteredWorkspaces) {
      return registrationError(
        409,
        'Workspace registration limit reached',
        'workspace_limit_reached',
      );
    }

    inFlight.set(canonical, 'addition');
    reservation?.release();
    operationStarted();
    let releaseConsumerIntent: WorkspaceSnapshotConsumerIntent | undefined;
    let persistenceFailed = false;
    let rollbackFailed = false;
    try {
      releaseConsumerIntent = await acquireWorkspaceSnapshotConsumerIntent(
        workspaceRegistry,
        canonical,
      );
      assertCanCommit?.();
      let runtime = await createWorkspaceRuntime(canonical, {
        provenance: 'existing',
      });
      if (!persist && displayName !== undefined) {
        runtime.displayName = displayName;
      }
      let persistedRecordAdded = false;
      try {
        if (checkModelCaller && runtime.workspaceCwd !== canonical) {
          throw new Error('Workspace runtime changed the approved path');
        }
        if (persist) {
          try {
            try {
              persistedRecordAdded = await workspaceRegistrationStore!.add(
                canonical,
                displayName,
                maxRegisteredWorkspaces,
                ...(assertCanCommit ? [assertCanCommit] : []),
              );
            } catch (err) {
              if (!(err instanceof WorkspaceRegistrationStoreCommittedError)) {
                // This failure precedes directory recording. Retain the
                // candidate's repository-scoped intent instead of letting it
                // disappear, without invalidating other repositories' history.
                if (
                  retainWorkspaceSnapshotConsumerIntent(
                    workspaceRegistry,
                    canonical,
                    releaseConsumerIntent!,
                  )
                ) {
                  releaseConsumerIntent = undefined;
                }
                throw err;
              }
              persistedRecordAdded = true;
              try {
                writeStderrLine(`qwen serve: ${err.message}`);
              } catch {
                // The registration is committed; diagnostics are best-effort.
              }
            }
            if (persistedRecordAdded) {
              attachRegistrationIds(runtime, [
                workspaceRegistrationId(canonical),
              ]);
              if (displayName !== undefined) {
                runtime.displayName = displayName;
              }
            } else {
              await restorePersistedDisplayName(runtime, canonical);
            }
          } catch (err) {
            persistenceFailed = true;
            throw err;
          }
        }
        const publishRuntime = async () => {
          if (validateWorkspaceRuntimeForPublication) {
            runtime = await validateWorkspaceRuntimeForPublication(runtime);
          }
          if (checkModelCaller && runtime.workspaceCwd !== canonical) {
            throw new Error('Workspace runtime changed the approved path');
          }
          await withWorkspaceRegistrationContainment(runtime.workspaceCwd, () =>
            withWorkspaceSnapshotConsumerMutation(
              workspaceRegistry,
              runtime,
              undefined,
              () => {
                assertCanCommit?.();
                workspaceRegistry.add(runtime);
              },
              { registration: true },
            ),
          );
          await retireForgottenWorkspaceClaims(runtime);
          try {
            await runtimeRemoval?.runtimeAdded?.(runtime);
          } catch (err) {
            try {
              writeStderrLine(
                `qwen serve: workspace runtime adapter notification failed after registry add: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            } catch {
              // The runtime is registered; diagnostics are best-effort.
            }
          }
        };
        if (runWorkspaceTrustOperation) {
          await runWorkspaceTrustOperation(publishRuntime);
        } else {
          await publishRuntime();
        }
        const requestTrustReconcile = (
          app.locals as {
            requestTrustReconcile?: () => Promise<void>;
          }
        ).requestTrustReconcile;
        if (requestTrustReconcile) {
          void requestTrustReconcile().catch(() => {
            // The policy monitor reports reconciliation failures separately.
          });
        }
      } catch (err) {
        if (persistedRecordAdded) {
          try {
            await workspaceRegistrationStore!.removeById(
              workspaceRegistrationId(canonical),
            );
          } catch (rollbackErr) {
            rollbackFailed = !(
              rollbackErr instanceof WorkspaceRegistrationStoreCommittedError
            );
            writeStderrLine(
              `qwen serve: failed to roll back workspace persistence after runtime registration failure: ${
                rollbackErr instanceof Error
                  ? rollbackErr.message
                  : String(rollbackErr)
              }`,
            );
          }
        }
        if (runtimeRemoval) {
          await runtimeRemoval
            .disposeRuntime(runtime, 'workspace_removed')
            .catch(() => {
              try {
                runtime.bridge.killAllSync();
              } catch {
                // Preserve the original registration failure.
              }
            });
        } else {
          await runtime.bridge.shutdown().catch(() => undefined);
        }
        throw err;
      }
      return registrationSuccess(201, runtime, persist ? true : undefined);
    } catch (err) {
      // Log the full error server-side but return a generic message so the
      // response can't leak internal filesystem paths / implementation detail.
      writeStderrLine(
        `qwen serve: POST /workspaces failed for ${canonical}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      if (err instanceof WorkspaceMemoryPathCollisionError) {
        return registrationError(
          409,
          err.message,
          'workspace_memory_path_collision',
        );
      } else if (persistenceFailed) {
        const capacityError = storeCapacityError(err);
        if (capacityError) return capacityError;
        return registrationError(
          500,
          'Failed to persist workspace registration',
          'workspace_registration_store_error',
        );
      } else {
        return {
          ...registrationError(
            500,
            'Failed to register workspace',
            'runtime_creation_failed',
          ),
          rollbackFailed,
        };
      }
    } finally {
      inFlight.delete(canonical);
      operationFinished();
      releaseConsumerIntent?.();
    }
  };

  app.post(
    '/workspaces',
    mutate(),
    (req, res, next) => {
      const body = safeBody(req);
      if (body['kind'] === 'scratch') {
        next();
        return;
      }
      protectExistingWorkspaceRegistration(req, res, next);
    },
    async (req: Request, res: Response) => {
      const body = safeBody(req);
      if ('kind' in body) {
        if (body['kind'] === 'git') {
          await startGitCloneWorkspace(res, body);
          return;
        }
        if (
          body['kind'] !== 'scratch' ||
          'cwd' in body ||
          'persist' in body ||
          Object.keys(body).some((key) => key !== 'kind')
        ) {
          res.status(400).json({
            error:
              'Scratch workspace requests must be exactly { kind: "scratch" }',
            code: 'invalid_workspace_request',
          });
          return;
        }
        await createScratchWorkspace(res);
        return;
      }
      const result = await registerExistingWorkspace(body);
      res.status(result.status).json(result.body);
    },
  );

  const workspaceActivity = (
    runtime: WorkspaceRuntime,
  ): WorkspaceRemovalActivity =>
    readWorkspaceActivity(
      runtime,
      runtimeRemoval?.getActivity(runtime),
      getAcpHandle?.()?.getWorkspaceActivity(runtime.workspaceId),
    );
  const isBusy = (activity: WorkspaceRemovalActivity): boolean =>
    Object.values(activity).some((count) => count > 0);
  const resolveManagedRuntime = (
    req: Request,
    res: Response,
    allowCommittedRemoval = false,
  ): WorkspaceRuntime | undefined => {
    const selector = String(req.params['workspace'] ?? '');
    const byId = workspaceRegistry.getManagedByWorkspaceId(selector);
    if (byId && !isInternalWorkspaceRuntime(byId)) return byId;
    if (!isPortableAbsolutePath(selector)) {
      const committedRemoval = allowCommittedRemoval
        ? committedRemovalRuntimes.get(selector)
        : undefined;
      if (committedRemoval) return committedRemoval;
      res.status(400).json({
        error: '`workspace` must decode to a workspace id or absolute path',
        code: 'workspace_mismatch',
      });
      return undefined;
    }
    const runtime = resolveManagedWorkspaceRuntimeByPathSelector(
      workspaceRegistry,
      selector,
    );
    if (runtime) return runtime;
    if (allowCommittedRemoval) {
      const canonicalSelector = canonicalizeIfPresent(selector);
      const committedRemoval =
        committedRemovalRuntimes.get(selector) ??
        [...committedRemovalRuntimes.values()].find(
          (candidate) =>
            canonicalizeIfPresent(candidate.workspaceCwd) === canonicalSelector,
        );
      if (committedRemoval) return committedRemoval;
    }
    res.status(400).json({
      error:
        'Workspace mismatch: the requested workspace is not registered with this daemon.',
      code: 'workspace_mismatch',
    });
    return undefined;
  };

  const renameWorkspace = async (
    runtime: WorkspaceRuntime,
    displayName: string | undefined,
    assertCanCommit?: () => void,
  ) => {
    if (sealed) return sealedRegistration;
    if (committedRemovals.has(runtime)) {
      return {
        status: 409,
        body: {
          error: 'Workspace removal is in progress',
          code: 'workspace_removal_in_progress',
        },
      };
    }
    if (inFlight.has(runtime.workspaceCwd)) {
      return {
        status: 409,
        body: {
          error: 'Workspace registration is in progress',
          code: 'workspace_registration_in_progress',
        },
      };
    }

    inFlight.set(runtime.workspaceCwd, 'update');
    operationStarted();
    try {
      assertCanCommit?.();
      let persisted = false;
      if (
        workspaceRegistrationStore &&
        runtime.registrationIds !== undefined &&
        runtime.registrationIds.length > 0
      ) {
        try {
          persisted =
            (await workspaceRegistrationStore.setDisplayNameByIds(
              runtime.registrationIds,
              displayName,
              ...(assertCanCommit ? [assertCanCommit] : []),
            )) > 0;
        } catch (err) {
          if (!(err instanceof WorkspaceRegistrationStoreCommittedError)) {
            throw err;
          }
          persisted = true;
          try {
            writeStderrLine(`qwen serve: ${err.message}`);
          } catch {
            // The update is committed; diagnostics are best-effort.
          }
        }
      }
      if (displayName === undefined) {
        delete runtime.displayName;
      } else {
        runtime.displayName = displayName;
      }
      workspaceRegistry.syncRuntimeMetadata(runtime);
      return {
        status: 200,
        persisted,
        body: {
          id: runtime.workspaceId,
          cwd: runtime.workspaceCwd,
          ...(runtime.displayName !== undefined
            ? { displayName: runtime.displayName }
            : {}),
          primary: runtime.primary,
          trusted: runtime.trusted,
          ...(runtimeRemoval ? { removable: runtime.removable === true } : {}),
        },
      };
    } catch (err) {
      writeStderrLine(
        `qwen serve: failed to persist workspace display name: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return {
        status: 500,
        body: {
          error: 'Failed to persist workspace display name',
          code: 'workspace_registration_store_error',
        },
      };
    } finally {
      inFlight.delete(runtime.workspaceCwd);
      operationFinished();
    }
  };

  app.patch(
    '/workspaces/:workspace',
    mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const body = safeBody(req);
      const unsupportedField = Object.keys(body).find(
        (field) => field !== 'displayName',
      );
      if (unsupportedField) {
        res.status(400).json({
          error: `\`${unsupportedField}\` is not an updatable workspace field`,
          code: 'unsupported_field',
        });
        return;
      }
      if (!Object.hasOwn(body, 'displayName')) {
        res.status(400).json({
          error: 'No updatable fields provided',
          code: 'empty_patch',
        });
        return;
      }
      let displayName: string | undefined;
      try {
        displayName =
          body['displayName'] === null
            ? undefined
            : normalizeWorkspaceDisplayName(body['displayName']);
      } catch (err) {
        if (!(err instanceof WorkspaceDisplayNameValidationError)) throw err;
        res.status(400).json({
          error: err.message,
          code: 'invalid_display_name',
        });
        return;
      }
      if (sealed) {
        sendSealed(res);
        return;
      }
      const runtime = resolveManagedRuntime(req, res);
      if (!runtime) return;
      const result = await renameWorkspace(runtime, displayName);
      res.status(result.status).json(result.body);
    },
  );

  const removeWorkspace = async (
    runtime: WorkspaceRuntime,
    force: boolean | undefined,
    assertCanCommit?: () => void,
  ) => {
    if (sealed) return sealedRegistration;
    if (runtime.primary) {
      return {
        status: 409,
        body: {
          error: 'The primary workspace cannot be removed at runtime',
          code: 'primary_workspace_removal_forbidden',
        },
      };
    }
    if (runtime.removable !== true) {
      return {
        status: 409,
        body: {
          error:
            'This workspace runtime is pinned and cannot be removed at runtime',
          code: 'static_workspace_removal_forbidden',
        },
      };
    }
    if (!runtimeRemoval) {
      return {
        status: 501,
        body: {
          error: 'Workspace runtime removal is not available',
          code: 'workspace_runtime_removal_unsupported',
        },
      };
    }

    const operation = inFlight.get(runtime.workspaceCwd);
    if (operation) {
      return {
        status: 409,
        body: {
          error:
            operation === 'removal'
              ? 'Workspace removal is in progress'
              : 'Workspace registration is in progress',
          code:
            operation === 'removal'
              ? 'workspace_removal_in_progress'
              : 'workspace_registration_in_progress',
        },
      };
    }

    let committedRemoval = committedRemovals.get(runtime);
    if (!committedRemoval && force !== true) {
      const initialActivity = workspaceActivity(runtime);
      if (isBusy(initialActivity)) {
        return {
          status: 409,
          body: {
            error: 'Workspace has active runtime resources',
            code: 'workspace_busy',
            activity: initialActivity,
          },
        };
      }
    }

    inFlight.set(runtime.workspaceCwd, 'removal');
    operationStarted();
    let registryDraining = false;
    let controllerDraining = false;
    let acpDraining = false;
    let runtimeCoordinatorDraining = false;
    let continuePersistedDrain = false;
    let removedWorkspaceClaims: RemovedWorkspaceRetentionDrain | undefined;
    const runtimeCoordinator =
      getWorkspaceRuntimeCoordinatorIfSupported(runtime);
    const rollbackDrain = async (): Promise<void> => {
      if (committedRemoval) return;
      if (removedWorkspaceClaims) {
        await removedWorkspaceClaims.rollback().catch((err: unknown) => {
          writeStderrLine(
            `qwen serve: failed to roll back workspace retention claims: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
        removedWorkspaceClaims = undefined;
      }
      if (acpDraining) {
        try {
          getAcpHandle?.()?.cancelWorkspaceDrain(runtime.workspaceId);
        } catch {
          // Continue rolling back the remaining gates.
        }
        acpDraining = false;
      }
      if (controllerDraining) {
        try {
          runtimeRemoval.cancelDrain(runtime);
        } catch {
          // Continue rolling back the remaining gates.
        }
        controllerDraining = false;
      }
      if (runtimeCoordinatorDraining) {
        try {
          runtimeCoordinator?.cancelDrain();
        } catch {
          // Continue rolling back the remaining gates.
        }
        runtimeCoordinatorDraining = false;
      }
      if (registryDraining) {
        try {
          workspaceRegistry.cancelDrain(runtime);
        } catch {
          // Every rollback gate has now been attempted.
        }
        registryDraining = false;
      }
      const requestTrustReconcile = (
        app.locals as {
          requestTrustReconcile?: () => Promise<void>;
        }
      ).requestTrustReconcile;
      if (requestTrustReconcile) {
        void requestTrustReconcile().catch(() => {
          // The policy monitor reports reconciliation failures separately.
        });
      }
    };
    const logCleanupFailure = (message: string): void => {
      try {
        writeStderrLine(message);
      } catch {
        // Cleanup must continue after the persistence commit point.
      }
    };
    // Set when the discovery record could not be rewritten after the commit
    // point: the removal succeeded, but `qwen daemon restart` may still replay
    // the removed --workspace flag, so the caller must be told.
    let discoveryRecordWarning = false;
    const convergeCommittedRemoval = async (
      removal: NonNullable<typeof committedRemoval>,
    ) => {
      try {
        getAcpHandle?.()?.commitWorkspaceRemoval(runtime.workspaceId);
      } catch (err) {
        logCleanupFailure(
          `qwen serve: failed to commit workspace ACP removal: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      try {
        await runtimeRemoval.disposeRuntime(runtime, 'workspace_removed');
      } finally {
        try {
          getAcpHandle?.()?.disposeWorkspace(runtime.workspaceId);
        } catch (err) {
          logCleanupFailure(
            `qwen serve: failed to dispose workspace ACP mount: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
      try {
        await withWorkspaceSnapshotConsumerMutation(
          workspaceRegistry,
          runtime,
          undefined,
          () => {
            if (completedCommittedRemovals.has(removal)) {
              if (discoveryRecordWarningRemovals.has(removal)) {
                discoveryRecordWarning = true;
              }
              return;
            }
            try {
              if (
                runtimeRemoval.completeDrain(runtime)
                  ?.discoveryRecordUpdated === false
              ) {
                discoveryRecordWarning = true;
                discoveryRecordWarningRemovals.add(removal);
              }
            } catch (err) {
              logCleanupFailure(
                `qwen serve: failed to complete workspace admission drain: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            }
            workspaceRegistry.completeDrain(runtime);
            persistedForgetAwaitingRestart.delete(runtime);
            deps.onWorkspaceRemoved?.(runtime.workspaceCwd);
            completedCommittedRemovals.add(removal);
          },
          { throwAfterMutation: true },
        );
      } catch (err) {
        logCleanupFailure(
          `qwen serve: failed to complete workspace registry drain: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        throw err;
      }
      registryDraining = false;
      controllerDraining = false;
      acpDraining = false;
      runtimeCoordinatorDraining = false;
      committedRemovals.delete(runtime);
      committedRemovalRuntimes.delete(runtime.workspaceId);
      return {
        status: 200,
        body: {
          removed: true,
          workspaceId: runtime.workspaceId,
          workspaceCwd: runtime.workspaceCwd,
          ...(runtime.startup ? { startup: true } : {}),
          ...(discoveryRecordWarning ? { discoveryRecordWarning: true } : {}),
          ...removal,
        },
      };
    };

    try {
      assertCanCommit?.();
      if (committedRemoval) {
        return await convergeCommittedRemoval(committedRemoval);
      }
      continuePersistedDrain = persistedForgetAwaitingRestart.has(runtime);
      const pendingDraining =
        continuePersistedDrain &&
        workspaceRegistry.getManagedEntryByWorkspaceCwd(runtime.workspaceCwd)
          ?.state === 'draining';
      registryDraining =
        pendingDraining || workspaceRegistry.beginDrain(runtime);
      if (!registryDraining) {
        return {
          status: 409,
          body: {
            error: 'Workspace removal is in progress',
            code: 'workspace_removal_in_progress',
          },
        };
      }
      runtimeCoordinator?.beginDrain();
      runtimeCoordinatorDraining = runtimeCoordinator !== undefined;
      runtimeRemoval.beginDrain(runtime);
      controllerDraining = true;
      getAcpHandle?.()?.beginWorkspaceDrain(runtime.workspaceId);
      acpDraining = true;

      const activity = workspaceActivity(runtime);
      if (force !== true && isBusy(activity)) {
        await rollbackDrain();
        return {
          status: 409,
          body: {
            error: 'Workspace has active runtime resources',
            code: 'workspace_busy',
            activity,
          },
        };
      }

      removedWorkspaceClaims =
        await persistRemovedWorkspaceRetentionClaims(runtime);
      assertCanCommit?.();

      let persistedRegistrationRemoved = false;
      if (workspaceRegistrationStore) {
        try {
          const registrationIds = new Set([
            ...(runtime.registrationIds ?? []),
            workspaceRegistrationId(runtime.workspaceCwd),
          ]);
          try {
            persistedRegistrationRemoved =
              (await workspaceRegistrationStore.removeByIds(
                [...registrationIds],
                ...(assertCanCommit ? [assertCanCommit] : []),
              )) > 0 || continuePersistedDrain;
          } catch (err) {
            if (!(err instanceof WorkspaceRegistrationStoreCommittedError)) {
              throw err;
            }
            persistedRegistrationRemoved = true;
            try {
              writeStderrLine(`qwen serve: ${err.message}`);
            } catch {
              // Persistence committed; diagnostics are best-effort.
            }
          }
        } catch (err) {
          await rollbackDrain();
          writeStderrLine(
            `qwen serve: failed to remove workspace persistence: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          return {
            status: 500,
            body: {
              error: 'Failed to persist workspace removal',
              code: 'workspace_persist_failed',
            },
          };
        }
      }

      // Persistence is the commit point: failures must not reactivate the
      // runtime, and its owner stays unavailable until shutdown is confirmed.
      committedRemoval = {
        forced: force === true,
        persistedRegistrationRemoved,
        activity,
      };
      committedRemovals.set(runtime, committedRemoval);
      committedRemovalRuntimes.set(runtime.workspaceId, runtime);
      try {
        workspaceRegistry.commitDrain(runtime);
      } catch (err) {
        logCleanupFailure(
          `qwen serve: failed to commit workspace registry drain: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      return await convergeCommittedRemoval(committedRemoval);
    } catch (err) {
      await rollbackDrain();
      writeStderrLine(
        `qwen serve: DELETE /workspaces/:workspace failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return {
        ...registrationError(
          500,
          'Failed to remove workspace runtime',
          'workspace_runtime_removal_failed',
        ),
        changed: committedRemoval !== undefined,
      };
    } finally {
      inFlight.delete(runtime.workspaceCwd);
      operationFinished();
    }
  };

  app.delete(
    '/workspaces/:workspace',
    mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const body = safeBody(req);
      const force = body['force'];
      if (force !== undefined && typeof force !== 'boolean') {
        res.status(400).json({
          error: '`force` must be a boolean when provided',
          code: 'invalid_force_flag',
        });
        return;
      }
      if (sealed) {
        sendSealed(res);
        return;
      }
      const runtime = resolveManagedRuntime(req, res, true);
      if (!runtime) return;
      const result = await removeWorkspace(runtime, force);
      res.status(result.status).json(result.body);
    },
  );

  const managedWorkspaceCwdSet = (): Set<string> =>
    new Set(
      workspaceRegistry
        .listManaged()
        .filter((runtime) => !isInternalWorkspaceRuntime(runtime))
        .map((runtime) => runtime.workspaceCwd),
    );

  app.get('/workspace-order', async (_req, res) => {
    if (!workspaceRegistrationStore) {
      res.status(501).json({
        error: 'Persistent workspace storage is not available',
        code: 'persistence_not_available',
      });
      return;
    }
    try {
      const snapshot = await workspaceRegistrationStore.read();
      const known = managedWorkspaceCwdSet();
      res.json({
        cwds: (snapshot.workspaceOrder ?? []).filter((cwd) => known.has(cwd)),
      });
    } catch (err) {
      writeStderrLine(
        `qwen serve: failed to read workspace order: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      res.status(500).json({
        error: 'Failed to read workspace order',
        code: 'workspace_registration_store_error',
      });
    }
  });

  app.post('/workspace-order', mutate({ strict: true }), async (req, res) => {
    if (sealed) {
      sendSealed(res);
      return;
    }
    if (!workspaceRegistrationStore) {
      res.status(501).json({
        error: 'Persistent workspace storage is not available',
        code: 'persistence_not_available',
      });
      return;
    }
    let cwds: string[];
    try {
      cwds = normalizeWorkspaceOrder(safeBody(req)['cwds']);
    } catch (err) {
      if (!(err instanceof WorkspaceOrderValidationError)) throw err;
      res
        .status(400)
        .json({ error: err.message, code: 'invalid_workspace_order' });
      return;
    }
    const known = managedWorkspaceCwdSet();
    if (cwds.some((cwd) => !known.has(cwd))) {
      res.status(400).json({
        error: 'Workspace order contains an unregistered workspace',
        code: 'workspace_mismatch',
      });
      return;
    }
    operationStarted();
    try {
      try {
        await workspaceRegistrationStore.setWorkspaceOrder(cwds);
      } catch (err) {
        if (!(err instanceof WorkspaceRegistrationStoreCommittedError))
          throw err;
        try {
          writeStderrLine(`qwen serve: ${err.message}`);
        } catch {
          // The order is committed; diagnostics are best-effort.
        }
      }
      res.json({ cwds });
    } catch (err) {
      const capacityError = storeCapacityError(err);
      if (capacityError) {
        res.status(capacityError.status).json(capacityError.body);
      } else {
        writeStderrLine(
          `qwen serve: failed to persist workspace order: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        res.status(500).json({
          error: 'Failed to persist workspace order',
          code: 'workspace_registration_store_error',
        });
      }
    } finally {
      operationFinished();
    }
  });

  const registrationIsActive = (registrationId: string): boolean =>
    workspaceRegistry.listManaged().some((runtime) => {
      if (workspaceRegistrationId(runtime.workspaceCwd) === registrationId) {
        return true;
      }
      return runtime.registrationIds?.includes(registrationId) === true;
    });

  app.get('/workspace-registrations', async (_req, res) => {
    if (!workspaceRegistrationStore) {
      res.status(501).json({
        error: 'Persistent workspace registration is not available',
        code: 'persistence_not_available',
      });
      return;
    }
    try {
      const snapshot = await workspaceRegistrationStore.read();
      res.json({
        schemaVersion: snapshot.schemaVersion,
        primaryWorkspace: snapshot.primaryWorkspace,
        entries: snapshot.workspaces.map((cwd) => {
          const registrationId = workspaceRegistrationId(cwd);
          const reserved = isReservedWorkspacePath(cwd);
          const runtime = reserved
            ? undefined
            : workspaceRegistry.getByWorkspaceCwd(cwd);
          return {
            id: registrationId,
            cwd,
            ...(snapshot.displayNames?.[registrationId] !== undefined
              ? { displayName: snapshot.displayNames[registrationId] }
              : {}),
            active:
              !reserved &&
              (runtime !== undefined || registrationIsActive(registrationId)),
            persisted: true,
          };
        }),
      });
    } catch (err) {
      writeStderrLine(
        `qwen serve: failed to read workspace registrations: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      res.status(500).json({
        error: 'Failed to read workspace registrations',
        code: 'workspace_registration_store_error',
      });
    }
  });

  app.delete(
    '/workspace-registrations/:id',
    mutate({ strict: true }),
    async (req, res) => {
      if (!workspaceRegistrationStore) {
        res.status(501).json({
          error: 'Persistent workspace registration is not available',
          code: 'persistence_not_available',
        });
        return;
      }
      if (sealed) {
        sendSealed(res);
        return;
      }
      operationStarted();
      let operationCwd: string | undefined;
      let ownsInFlight = false;
      let claimsCommitted = false;
      let claims: RemovedWorkspaceRetentionDrain | undefined;
      try {
        const registrationId = String(req.params['id']);
        let runtime = workspaceRegistry
          .listManaged()
          .find(
            (candidate) =>
              workspaceRegistrationId(candidate.workspaceCwd) ===
                registrationId ||
              candidate.registrationIds?.includes(registrationId) === true,
          );
        if (runtime && isInternalWorkspaceRuntime(runtime)) {
          runtime = undefined;
        }
        operationCwd = runtime?.workspaceCwd;
        let reservedRegistration = false;
        if (!operationCwd) {
          let storedCwd: string | undefined;
          try {
            const snapshot = await workspaceRegistrationStore.read();
            storedCwd = snapshot.workspaces.find(
              (workspace) =>
                workspaceRegistrationId(workspace) === registrationId,
            );
          } catch (err) {
            writeStderrLine(
              `qwen serve: failed to read workspace registration before forget: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
            res.status(500).json({
              error: 'Failed to read workspace registration',
              code: 'workspace_registration_store_error',
            });
            return;
          }
          if (storedCwd) {
            reservedRegistration = isReservedWorkspacePath(storedCwd);
            try {
              operationCwd = realpathSync.native(resolve(storedCwd));
            } catch {
              operationCwd = resolve(storedCwd);
            }
          }
        }
        const operation = operationCwd ? inFlight.get(operationCwd) : undefined;
        if (operation) {
          res.status(409).json({
            error:
              operation === 'removal'
                ? 'Workspace removal is in progress'
                : 'Workspace registration is in progress',
            code:
              operation === 'removal'
                ? 'workspace_removal_in_progress'
                : 'workspace_registration_in_progress',
          });
          return;
        }
        if (operationCwd) {
          inFlight.set(operationCwd, 'forget');
          ownsInFlight = true;
        }
        runtime =
          (!reservedRegistration && operationCwd
            ? workspaceRegistry.getManagedByWorkspaceCwd(operationCwd)
            : undefined) ?? runtime;
        if (runtime && isInternalWorkspaceRuntime(runtime)) {
          runtime = undefined;
        }
        const active =
          !reservedRegistration && registrationIsActive(registrationId);
        const anotherActiveRegistration = runtime?.registrationIds?.some(
          (id) => id !== registrationId && registrationIsActive(id),
        );
        if (active && retiresAtRestart(runtime) && !anotherActiveRegistration) {
          // Forget does not stop the active runtime. After bridge shutdown, a
          // final snapshot also covers work recorded after this attempt.
          claims = await persistRemovedWorkspaceRetentionClaims(runtime);
        }
        let removed: boolean;
        try {
          removed = await workspaceRegistrationStore.removeById(registrationId);
        } catch (err) {
          if (!(err instanceof WorkspaceRegistrationStoreCommittedError)) {
            throw err;
          }
          removed = true;
          try {
            writeStderrLine(`qwen serve: ${err.message}`);
          } catch {
            // The forget committed; diagnostics are best-effort.
          }
        }
        claimsCommitted = removed;
        if (!removed) {
          await claims?.rollback().catch(() => undefined);
          res.status(404).json({
            error: 'Workspace registration not found',
            code: 'workspace_registration_not_found',
          });
          return;
        }
        if (
          claimsCommitted &&
          active &&
          retiresAtRestart(runtime) &&
          !anotherActiveRegistration
        ) {
          persistedForgetAwaitingRestart.add(runtime);
        }
        if (runtime?.registrationIds) {
          runtime.registrationIds = runtime.registrationIds.filter(
            (id) => id !== registrationId,
          );
          workspaceRegistry.syncRuntimeMetadata(runtime);
        }
        res.json({
          removed: true,
          active,
          restartRequired: active && retiresAtRestart(runtime),
        });
      } catch (err) {
        if (!claimsCommitted) {
          await claims?.rollback().catch(() => undefined);
        }
        writeStderrLine(
          `qwen serve: failed to forget workspace registration: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        res.status(500).json({
          error: 'Failed to forget workspace registration',
          code: 'workspace_registration_store_error',
        });
      } finally {
        if (ownsInFlight && operationCwd) inFlight.delete(operationCwd);
        operationFinished();
      }
    },
  );

  const projectInfo = (runtime: WorkspaceRuntime): ProjectInfo => ({
    id: runtime.workspaceId,
    path: runtime.workspaceCwd,
    name:
      runtime.displayName ??
      (basename(runtime.workspaceCwd) || runtime.workspaceCwd),
    trusted: runtime.trusted,
    removable: runtime.removable === true,
  });

  const projectOperation = async (
    request: ProjectOperation,
    assertCurrent: () => void,
    signal?: AbortSignal,
  ): Promise<ProjectOperationResult> => {
    const checkCaller = () => {
      signal?.throwIfAborted();
      if (sealed) throw new Error(sealedRegistration.body.error);
      assertCurrent();
    };
    checkCaller();
    if (request.action === 'list') {
      return {
        projects: workspaceRegistry
          .listAllEntries()
          .filter((entry) => !entry.internal)
          .map((entry) => ({
            id: entry.workspaceId,
            path: entry.workspaceCwd,
            name:
              entry.displayName ??
              (basename(entry.workspaceCwd) || entry.workspaceCwd),
            trusted:
              entry.state === 'active' &&
              entry.current?.runtime.trusted === true,
            removable:
              entry.state === 'active' && entry.removable && !entry.primary,
          })),
      };
    }
    if (request.action === 'rename' || request.action === 'remove') {
      const runtime = workspaceRegistry.getByWorkspaceId(request.id);
      if (!runtime || isInternalWorkspaceRuntime(runtime)) {
        return {
          code: 'workspace_mismatch',
          message: 'Project is not registered',
        };
      }
      if (request.action === 'rename') {
        const displayName = normalizeWorkspaceDisplayName(request.name);
        const result = await renameWorkspace(runtime, displayName, checkCaller);
        if ('error' in result.body) {
          return { code: result.body.code, message: result.body.error };
        }
        const persisted = 'persisted' in result && result.persisted === true;
        return {
          changed: true,
          project: projectInfo(runtime),
          persisted,
          ...(!persisted && {
            message: 'The display name applies until the daemon restarts.',
          }),
        };
      }
      const result = await removeWorkspace(runtime, false, checkCaller);
      if ('error' in result.body) {
        return {
          code: result.body.code,
          message: result.body.error,
          changed: 'changed' in result && result.changed === true,
        };
      }
      return {
        changed: true,
        path: runtime.workspaceCwd,
        ...(result.body.discoveryRecordWarning && {
          message: 'The daemon could not update its restart record.',
        }),
      };
    }

    const { path, kind, url, expectedDirectory } = request;
    const displayName =
      request.name === undefined
        ? undefined
        : normalizeWorkspaceDisplayName(request.name);
    let jobId: string | undefined;
    let created = false;
    let checkTarget = () => {
      checkCaller();
      if (expectedDirectory) {
        assertLocalProjectDirectory(
          kind === 'existing' ? path : dirname(path),
          expectedDirectory,
        );
      }
    };
    let reservation: ProjectTargetReservation | undefined;
    try {
      if (kind !== 'existing') {
        if (!workspaceRegistrationStore) {
          return {
            code: 'persistence_not_available',
            message: 'Persistent workspace registration is not available',
          };
        }
        if (
          !isAbsolute(path) ||
          /^[\\/]{2}/.test(path) ||
          path.length > MAX_WORKSPACE_PATH_LENGTH ||
          resolve(path) !== path ||
          dirname(path) === path
        ) {
          return {
            code: 'invalid_target',
            message: 'Project target must be a canonical local path',
          };
        }
        const parent = dirname(path);
        try {
          const parentIdentity =
            expectedDirectory ?? readLocalProjectDirectory(parent);
          const checkParent = () => {
            checkCaller();
            assertLocalProjectDirectory(parent, parentIdentity);
          };
          checkTarget = checkParent;
          checkTarget();
          if (
            projectedWorkspaceCount() >= maxRegisteredWorkspaces ||
            (await workspaceRegistrationStore.read()).workspaces.length >=
              maxRegisteredWorkspaces - 1
          ) {
            return {
              code: 'workspace_limit_reached',
              message: 'Workspace registration limit reached',
            };
          }
          const validateTarget = (
            candidate: string,
          ): TargetRejection | undefined => {
            if (candidate !== path) {
              return {
                status: 400,
                code: 'invalid_target',
                message: 'Project target must be a canonical local path',
              };
            }
            return validateGitCloneTarget(candidate);
          };
          // Retain the same path claim through the transition from creation to
          // registration. The registration releases it after claiming inFlight.
          const reserveTarget = (target: string) => {
            activeCloneTargets.add(target);
            reservation = {
              path: target,
              release() {
                activeCloneTargets.delete(target);
                reservation = undefined;
              },
            };
          };
          if (kind === 'git') {
            if (!workspaceGitCloner || !url) {
              return {
                code: 'git_clone_not_available',
                message:
                  'Git cloning requires a repository URL and clone support',
              };
            }
            if (hasGitUrlCredentials(url)) {
              return {
                code: 'invalid_url',
                message:
                  'Git URLs with embedded credentials are unavailable for project registration',
              };
            }
            operationStarted();
            let outcome;
            try {
              const job = await workspaceGitCloner.start({
                url,
                target: path,
                validateTarget,
                reserveTarget,
                assertCanClaim: checkTarget,
              });
              jobId = job.jobId;
              outcome = await workspaceGitCloner.wait(jobId, signal);
            } finally {
              operationFinished();
            }
            if (outcome?.status !== 'succeeded') {
              return {
                jobId,
                path,
                code:
                  outcome?.error?.code ??
                  (outcome?.status === 'cancelled'
                    ? 'clone_cancelled'
                    : 'clone_outcome_unknown'),
                message:
                  outcome?.status === 'cancelled'
                    ? 'Git cloning was cancelled'
                    : 'The clone did not complete successfully. Check the project path before retrying.',
              };
            }
            created = true;
            if (outcome.cwd !== path) {
              return {
                jobId,
                path: outcome.cwd ?? path,
                code: 'project_registration_incomplete',
                message:
                  'The clone finished with a different path. Review the cloned folder before registering it.',
              };
            }
          } else {
            operationStarted();
            try {
              await claimCloneTarget(
                path,
                validateTarget,
                reserveTarget,
                undefined,
                async () => path,
                checkTarget,
              );
              created = true;
            } finally {
              operationFinished();
            }
          }
          const directory = readLocalProjectDirectory(path);
          checkTarget = () => {
            checkParent();
            assertLocalProjectDirectory(path, directory);
          };
        } catch (error) {
          return {
            path,
            ...(jobId && { jobId }),
            code:
              error instanceof GitCloneRequestError
                ? error.code
                : 'project_creation_failed',
            message:
              error instanceof GitCloneRequestError
                ? error.message
                : 'Project creation did not complete. Check the project path before retrying.',
          };
        }
      }

      const result = await registerExistingWorkspace(
        {
          cwd: path,
          persist: true,
          ...(displayName !== undefined && { displayName }),
        },
        checkTarget,
        reservation,
      );
      if (!('runtime' in result)) {
        if (result.rollbackFailed) {
          return {
            changed: true,
            path,
            ...(jobId && { jobId }),
            code: 'workspace_registration_outcome_unknown',
            message:
              'The runtime could not be published and the daemon could not confirm that its stored registration was removed. Check your project list and path before retrying.',
          };
        }
        return {
          path,
          ...(jobId && { jobId }),
          code: result.body.code,
          message: created
            ? `${result.body.error}. The folder exists and can be registered using this same path.`
            : result.body.error,
          ...(created && { persisted: false }),
        };
      }
      return {
        changed: true,
        project: projectInfo(result.runtime),
        persisted: true,
        ...(jobId && { jobId }),
      };
    } finally {
      reservation?.release();
    }
  };

  return {
    projectOperation,
    publishOwnedRuntime,
    quarantineOwnedRuntime,
    async finishDrain(options?: WorkspaceRetentionDrainOptions) {
      let errors: unknown[];
      if (options) {
        errors = [...options.bridgeShutdownErrors];
      } else {
        const shutdownResults: Array<PromiseSettledResult<void>> =
          await Promise.allSettled(
            workspaceRegistry
              .listManaged()
              .map((runtime) => runtime.bridge.shutdown()),
          );
        errors = shutdownResults
          .filter(
            (result): result is PromiseRejectedResult =>
              result.status === 'rejected',
          )
          .map((result) => result.reason);
      }
      try {
        await this.flushPersistedForgetClaims?.();
      } catch (error) {
        errors.push(error);
      }
      if (
        errors.length > 0 &&
        persistedForgetAwaitingRestart.size > 0 &&
        !errors.some(isWorktreeRetentionFlushError)
      ) {
        // A rejected shutdown leaves later record writes unknown. Do not let
        // an update restart discard that uncertainty through its fallback.
        // The subclass marks it as teardown-derived: the rejected input is
        // cached, so a signal-driven retry must escalate rather than loop.
        errors.push(new WorktreeRetentionUncertainTeardownError(errors));
      }
      return errors;
    },
    hasPendingForgetClaims() {
      return persistedForgetAwaitingRestart.size > 0;
    },
    async flushPersistedForgetClaims() {
      const errors: unknown[] = [];
      for (const runtime of persistedForgetAwaitingRestart) {
        try {
          await persistRemovedWorkspaceRetentionClaims(runtime);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length > 0) {
        throw new WorktreeRetentionFlushError(errors);
      }
    },
    async sealAndWait() {
      sealed = true;
      await workspaceGitCloner?.sealAndWait();
      if (activeOperations === 0) return;
      await new Promise<void>((resolveIdle) => idleWaiters.add(resolveIdle));
    },
  };
}
