/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Request, Response } from 'express';
import { WORKTREE_SESSION_FILE } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import {
  hasDeferredLazyPath,
  isLazyWorktree,
  materializeLazyWorktree,
} from '@qwen-code/qwen-code-core/services/lazy-worktree.js';
import {
  canonicalizeLazyWorktreePath,
  findLazyWorktreeRoot,
} from '@qwen-code/qwen-code-core/services/lazy-worktree-paths.js';
import { gitEnv } from '@qwen-code/qwen-code-core/utils/git-branches.js';
import { NO_EXEC_CONFIG } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import {
  assertWorktreeRootContainment,
  parseWorktreeRoot,
} from '@qwen-code/qwen-code-core/utils/worktree-root.js';
import { isWithinRoot } from '@qwen-code/settings/config/path-comparison.js';
import {
  canonicalizeWorkspace,
  canonicalizeWorkspaceAsync,
} from './acp-session-bridge.js';
import { parseCallerSuppliedSessionId } from './support/config/session-id.js';
import type { SendBridgeError } from './server/error-response.js';
import {
  readRuntimeWorktreeRootForRoute,
  tryReadRuntimeWorktreeRoot,
} from './server/worktree-root.js';
import { createWorkspaceRuntimeSessionService } from './workspace-runtime-storage.js';
import type {
  WorkspaceEntry,
  WorkspaceRegistry,
  WorkspaceRuntime,
  WorkspaceRuntimeGeneration,
} from './workspace-registry.js';
import { isInternalWorkspaceRuntime } from './workspace-runtime-visibility.js';

const execFileAsync = promisify(execFile);

function isGitProbeInfrastructureError(error: unknown): boolean {
  const failure = error as { code?: unknown; killed?: unknown };
  return (
    failure.killed === true ||
    (typeof failure.code === 'string' &&
      ['ENOENT', 'EACCES', 'EAGAIN', 'ENOMEM', 'ETIMEDOUT'].includes(
        failure.code,
      ))
  );
}

/**
 * A spawn ENOENT/EACCES can mean "the daemon cannot run git" (missing or
 * unexecutable binary — an infrastructure fault) or "git cannot start in
 * this cwd" (an unsearchable client-supplied directory — a validation
 * failure). Only the former is rethrown; when the probe cwd itself fails an
 * access check the probe reports its ordinary negative result so the route
 * answers 400 instead of 500.
 */
async function isGitInfrastructureFault(
  error: unknown,
  cwd: string,
): Promise<boolean> {
  if (!isGitProbeInfrastructureError(error)) return false;
  const code = (error as { code?: unknown }).code;
  if (code !== 'ENOENT' && code !== 'EACCES') return true;
  try {
    await fsPromises.access(cwd, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export interface WorkspaceRouteContext {
  readonly runtime: WorkspaceRuntime;
  readonly routePrefix: string;
  readonly fileScope?: {
    cwd: string;
    factory: WorkspaceRuntime['routeFileSystemFactory'];
    assertCurrent: (resolved?: string) => void;
  };
}

export function resolveWorkspaceEntryFromParam(
  registry: WorkspaceRegistry,
  req: Request,
  res: Response,
  paramName = 'workspace',
): WorkspaceEntry | null {
  const selector = req.params[paramName] ?? '';
  const entry = resolveWorkspaceEntryBySelector(registry, selector);
  if (entry) return entry;

  if (!isPortableAbsolutePath(selector)) {
    res.status(400).json({
      error: `\`:${paramName}\` must decode to a workspace id or absolute path`,
      code: 'workspace_mismatch',
    });
    return null;
  }
  sendWorkspaceMismatch(res, registry);
  return null;
}

export function resolveWorkspaceEntryBySelector(
  registry: WorkspaceRegistry,
  selector: string,
): WorkspaceEntry | undefined {
  const byId = registry.getEntryByWorkspaceId(selector);
  if (byId) return byId;
  if (!isPortableAbsolutePath(selector)) return undefined;

  const exact = registry.getEntryByWorkspaceCwd(selector);
  if (exact) return exact;
  const entries = registry.listEntries();
  if (path.isAbsolute(selector) && !isUncPath(selector)) {
    try {
      const canonicalSelector = canonicalizeWorkspace(selector);
      const canonicalMatch = registry.getEntryByWorkspaceCwd(canonicalSelector);
      if (canonicalMatch) return canonicalMatch;
      const normalizedCanonical =
        normalizePortableAbsolutePath(canonicalSelector);
      const normalizedCanonicalMatch = entries.find(
        (candidate) =>
          normalizePortableAbsolutePath(candidate.workspaceCwd) ===
          normalizedCanonical,
      );
      if (normalizedCanonicalMatch) return normalizedCanonicalMatch;
      for (const candidate of entries) {
        let canonical: string;
        try {
          canonical = canonicalizeWorkspace(candidate.workspaceCwd);
        } catch {
          continue;
        }
        if (canonical === canonicalSelector) {
          return candidate;
        }
      }
    } catch {
      // Fall through to lexical matching for unavailable paths.
    }
  }
  const normalizedSelector = normalizePortableAbsolutePath(selector);
  return entries.find(
    (candidate) =>
      normalizePortableAbsolutePath(candidate.workspaceCwd) ===
      normalizedSelector,
  );
}

export function isPortableAbsolutePath(value: string): boolean {
  return (
    path.isAbsolute(value) ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    /^\\\\[^\\]+\\[^\\]+/.test(value)
  );
}

function isUncPath(value: string): boolean {
  return /^\\\\[^\\]+\\[^\\]+/.test(value);
}

function normalizePortableAbsolutePath(value: string): string {
  if (/^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value)) {
    return path.win32.normalize(value).toLowerCase();
  }
  return path.resolve(value);
}

export function resolveRegisteredWorkspaceRuntimeByPathSelector(
  registry: WorkspaceRegistry,
  selector: string,
): WorkspaceRuntime | undefined {
  const exact = registry.getByWorkspaceCwd(selector);
  if (exact) return exact;

  if (path.isAbsolute(selector) && !isUncPath(selector)) {
    try {
      const canonicalSelector = canonicalizeWorkspace(selector);
      const canonicalMatch = registry.getByWorkspaceCwd(canonicalSelector);
      if (canonicalMatch) return canonicalMatch;
      for (const runtime of registry.list()) {
        if (canonicalizeWorkspace(runtime.workspaceCwd) === canonicalSelector) {
          return runtime;
        }
      }
    } catch {
      // Fall through to lexical matching; unresolved selectors still return
      // workspace_mismatch without probing UNC/network paths.
    }
  }

  const normalizedSelector = normalizePortableAbsolutePath(selector);
  return registry
    .list()
    .find(
      (runtime) =>
        normalizePortableAbsolutePath(runtime.workspaceCwd) ===
        normalizedSelector,
    );
}

export function resolveManagedWorkspaceRuntimeByPathSelector(
  registry: WorkspaceRegistry,
  selector: string,
): WorkspaceRuntime | undefined {
  const exact = registry.getManagedByWorkspaceCwd(selector);
  if (exact && !isInternalWorkspaceRuntime(exact)) return exact;

  if (path.isAbsolute(selector) && !isUncPath(selector)) {
    try {
      const canonicalSelector = canonicalizeWorkspace(selector);
      const canonicalMatch =
        registry.getManagedByWorkspaceCwd(canonicalSelector);
      if (canonicalMatch && !isInternalWorkspaceRuntime(canonicalMatch)) {
        return canonicalMatch;
      }
      for (const runtime of registry.listManaged()) {
        if (isInternalWorkspaceRuntime(runtime)) continue;
        if (canonicalizeWorkspace(runtime.workspaceCwd) === canonicalSelector) {
          return runtime;
        }
      }
    } catch {
      // Fall through to lexical matching for unavailable paths.
    }
  }

  const normalizedSelector = normalizePortableAbsolutePath(selector);
  return registry
    .listManaged()
    .find(
      (runtime) =>
        !isInternalWorkspaceRuntime(runtime) &&
        normalizePortableAbsolutePath(runtime.workspaceCwd) ===
          normalizedSelector,
    );
}

export async function resolveWorkspaceEntryBySelectorAsync(
  registry: WorkspaceRegistry,
  selector: string,
): Promise<WorkspaceEntry | undefined> {
  const byId = registry.getEntryByWorkspaceId(selector);
  if (byId) return byId;
  if (!isPortableAbsolutePath(selector)) return undefined;

  const exact = registry.getEntryByWorkspaceCwd(selector);
  if (exact) return exact;
  const entries = registry.listEntries();
  if (path.isAbsolute(selector) && !isUncPath(selector)) {
    try {
      const canonicalSelector = await canonicalizeWorkspaceAsync(selector);
      const canonicalMatch = registry.getEntryByWorkspaceCwd(canonicalSelector);
      if (canonicalMatch) return canonicalMatch;
      const normalizedCanonical =
        normalizePortableAbsolutePath(canonicalSelector);
      const normalizedCanonicalMatch = entries.find(
        (candidate) =>
          normalizePortableAbsolutePath(candidate.workspaceCwd) ===
          normalizedCanonical,
      );
      if (normalizedCanonicalMatch) return normalizedCanonicalMatch;
      // Fallback only for registries holding uncanonicalized candidate paths;
      // canonicalize in parallel to avoid N serial realpath round-trips,
      // isolating per-candidate errors so one unreadable entry cannot hide a
      // healthy match.
      const canonicals = await Promise.all(
        entries.map((candidate) =>
          canonicalizeWorkspaceAsync(candidate.workspaceCwd).catch(
            () => undefined,
          ),
        ),
      );
      const matchIndex = canonicals.indexOf(canonicalSelector);
      if (matchIndex !== -1) return entries[matchIndex];
    } catch {
      // Fall through to lexical matching for unavailable paths.
    }
  }
  const normalizedSelector = normalizePortableAbsolutePath(selector);
  return entries.find(
    (candidate) =>
      normalizePortableAbsolutePath(candidate.workspaceCwd) ===
      normalizedSelector,
  );
}

export async function resolveWorkspaceEntryFromParamAsync(
  registry: WorkspaceRegistry,
  req: Request,
  res: Response,
  paramName = 'workspace',
): Promise<WorkspaceEntry | null> {
  const selector = req.params[paramName] ?? '';
  const entry = await resolveWorkspaceEntryBySelectorAsync(registry, selector);
  if (entry) return entry;
  if (!isPortableAbsolutePath(selector)) {
    res.status(400).json({
      error: `\`:${paramName}\` must decode to a workspace id or absolute path`,
      code: 'workspace_mismatch',
    });
    return null;
  }
  sendWorkspaceMismatch(res, registry);
  return null;
}

export async function resolveWorkspaceRuntimeFromParamAsync(
  registry: WorkspaceRegistry,
  req: Request,
  res: Response,
  paramName = 'workspace',
): Promise<WorkspaceRuntime | null> {
  const entry = await resolveWorkspaceEntryFromParamAsync(
    registry,
    req,
    res,
    paramName,
  );
  if (!entry) return null;
  const runtime = entry.state === 'active' ? entry.current?.runtime : undefined;
  if (!runtime) {
    sendWorkspaceRuntimeUnavailable(res, entry);
    return null;
  }
  return runtime;
}

export function resolveWorkspaceRuntimeFromParam(
  registry: WorkspaceRegistry,
  req: Request,
  res: Response,
  paramName = 'workspace',
): WorkspaceRuntime | null {
  const entry = resolveWorkspaceEntryFromParam(registry, req, res, paramName);
  if (!entry) return null;
  const runtime = entry.state === 'active' ? entry.current?.runtime : undefined;
  if (!runtime) {
    sendWorkspaceRuntimeUnavailable(res, entry);
    return null;
  }
  return runtime;
}

export function resolveTrustedRuntime(
  registry: WorkspaceRegistry,
  req: Request,
  res: Response,
  paramName = 'workspace',
): WorkspaceRuntime | null {
  const runtime = resolveWorkspaceRuntimeFromParam(
    registry,
    req,
    res,
    paramName,
  );
  if (!runtime) return null;
  return requireTrustedWorkspaceRuntime(runtime, res) ? runtime : null;
}

export function resolveWorkspaceRuntimeWithLiveCompatibilityFromParam(
  registry: WorkspaceRegistry,
  req: Request,
  res: Response,
  paramName = 'workspace',
): WorkspaceRuntime | null {
  if (
    typeof registry.getManagedEntryByWorkspaceId !== 'function' ||
    typeof registry.getManagedEntryByWorkspaceCwd !== 'function'
  ) {
    return resolveWorkspaceRuntimeFromParam(registry, req, res, paramName);
  }
  const selector = req.params[paramName] ?? '';
  let entry = registry.getManagedEntryByWorkspaceId(selector);
  if (!entry && isPortableAbsolutePath(selector)) {
    entry = registry.getManagedEntryByWorkspaceCwd(selector);
  }
  if (!entry?.internal) {
    return resolveWorkspaceRuntimeFromParam(registry, req, res, paramName);
  }
  const runtime = entry.state === 'active' ? entry.current?.runtime : undefined;
  if (!runtime) {
    sendConversationRuntimeUnavailable(res);
    return null;
  }
  return runtime;
}

export function sendConversationRuntimeUnavailable(res: Response): void {
  res.set('Retry-After', '1');
  res.status(503).json({
    error: 'The Conversations runtime is temporarily unavailable.',
    code: 'conversation_runtime_unavailable',
    retryable: true,
  });
}

/** Maps a ConversationRuntimeActivityGate rejection to the declared 503.
 * Shared by every surface that runs work inside the gate so the draining
 * response stays byte-identical across them. Returns false for any other
 * error, leaving the caller's own handling in charge. */
export function sendDaemonDrainingError(
  res: Response,
  error: unknown,
): boolean {
  if (
    !error ||
    typeof error !== 'object' ||
    (error as { code?: unknown }).code !== 'daemon_draining'
  ) {
    return false;
  }
  res.status(503).json({
    error: 'The daemon is draining and no longer accepts work.',
    code: 'daemon_draining',
  });
  return true;
}

export type WorkspaceDiagnosticsResolution =
  | { ok: true; entry: WorkspaceEntry; runtime: WorkspaceRuntime }
  | {
      ok: false;
      reason: 'not_found' | 'internal' | 'not_active' | 'untrusted';
      entry?: WorkspaceEntry;
    };

function classifyDiagnosticsEntry(
  entry: WorkspaceEntry,
): WorkspaceDiagnosticsResolution {
  if (entry.internal) return { ok: false, reason: 'internal', entry };
  const runtime =
    entry.state === 'active' && entry.current?.guard?.closed !== true
      ? entry.current?.runtime
      : undefined;
  if (!runtime) return { ok: false, reason: 'not_active', entry };
  if (!runtime.trusted) return { ok: false, reason: 'untrusted', entry };
  return { ok: true, entry, runtime };
}

/**
 * Resolve a `?workspace=` selector for read-only diagnostics. Fail-closed:
 * internal, non-active, untrusted, and unknown selectors are reported instead
 * of falling back to the primary runtime.
 */
export function resolveWorkspaceEntryForDiagnostics(
  registry: WorkspaceRegistry,
  selector: string,
): WorkspaceDiagnosticsResolution {
  const managedById = registry.getManagedEntryByWorkspaceId?.(selector);
  if (managedById) return classifyDiagnosticsEntry(managedById);

  const publicEntry = resolveWorkspaceEntryBySelector(registry, selector);
  if (publicEntry) return classifyDiagnosticsEntry(publicEntry);

  if (isPortableAbsolutePath(selector)) {
    const managedExact = registry.getManagedEntryByWorkspaceCwd?.(selector);
    if (managedExact) return classifyDiagnosticsEntry(managedExact);
    if (path.isAbsolute(selector) && !isUncPath(selector)) {
      const entries = registry.listAllEntries?.() ?? [];
      try {
        const canonicalSelector = canonicalizeWorkspace(selector);
        for (const candidate of entries) {
          if (candidate.internal !== true) continue;
          if (candidate.workspaceCwd === selector) {
            return classifyDiagnosticsEntry(candidate);
          }
          try {
            if (
              canonicalizeWorkspace(candidate.workspaceCwd) ===
              canonicalSelector
            ) {
              return classifyDiagnosticsEntry(candidate);
            }
          } catch {
            // Unreadable candidates cannot match a canonical path.
          }
        }
      } catch {
        // Fall through to not_found for unresolvable paths.
      }
    }
  }
  return { ok: false, reason: 'not_found' };
}

export function sendWorkspaceRuntimeUnavailable(
  res: Response,
  entry?: Pick<WorkspaceEntry, 'workspaceCwd' | 'workspaceId'>,
): void {
  res.set('Retry-After', '1');
  res.status(503).json({
    error: 'Workspace runtime is not active.',
    code: 'workspace_runtime_unavailable',
    ...(entry
      ? { workspaceCwd: entry.workspaceCwd, workspaceId: entry.workspaceId }
      : {}),
  });
}

// Shared bounds of the disk-scanning plural batch routes, with a higher bound
// for `POST /sessions/catalog`.
export const MAX_BATCH_WORKSPACES = 20;
export const MAX_CATALOG_BATCH_WORKSPACES = 64;

/**
 * Maximum workspace selectors accepted by `POST /sessions/live-state`.
 * Unlike disk-scanning batch routes (`POST /sessions/catalog`,
 * `POST /sessions/restart-recovery`), `POST /sessions/live-state` reads only
 * in-memory bridge state, so matching `MAX_AUTOFIX_PR_WATCHES_BATCH_WORKSPACES`
 * eliminates split-chunk duplicate POSTs on multi-workspace (>20) daemons.
 */
export const MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES = 100;
export const MAX_SELECTOR_CHARS = 4096;
export const MAX_MEMBER_BYTES = 512 * 1024;

export interface BatchMemberFailure {
  workspace: string;
  workspaceId?: string;
  cwd?: string;
  error: { code: string; message: string; status: number };
}

export function failedBatchMember(
  workspace: string,
  entry: WorkspaceEntry | undefined,
  status: number,
  code: string,
  message: string,
): BatchMemberFailure {
  return {
    workspace,
    ...(entry
      ? { workspaceId: entry.workspaceId, cwd: entry.workspaceCwd }
      : {}),
    error: { code, message, status },
  };
}

/**
 * Capture the entry's current generation so a batch member read can fail
 * closed when the registry no longer holds this exact entry, the entry left
 * the active state, or the generation was replaced or closed — each unknown,
 * draining, removed, or replaced state must follow the member error semantics
 * rather than serve a snapshot from a stale runtime.
 */
export function captureWorkspaceEntryCurrency(
  registry: WorkspaceRegistry,
  entry: WorkspaceEntry,
): {
  generation: WorkspaceRuntimeGeneration | undefined;
  isCurrent: () => boolean;
} {
  const generation = entry.current;
  const isRegistered = () =>
    registry.getEntryByWorkspaceId(entry.workspaceId) ??
    registry.getManagedEntryByWorkspaceId?.(entry.workspaceId);
  return {
    generation,
    isCurrent: () =>
      isRegistered() === entry &&
      entry.state === 'active' &&
      entry.current?.generationId === generation?.generationId &&
      generation !== undefined &&
      !generation.guard.closed,
  };
}

export function isGenerationClosedError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'workspace_generation_closed',
  );
}

export function sendGenerationClosedError(
  res: Response,
  error: unknown,
): boolean {
  if (!isGenerationClosedError(error)) return false;
  sendWorkspaceRuntimeUnavailable(res);
  return true;
}

export function resolveManagedWorkspaceRuntimeFromParam(
  registry: WorkspaceRegistry,
  req: Request,
  res: Response,
  paramName = 'workspace',
): WorkspaceRuntime | null {
  const selector = req.params[paramName] ?? '';
  const byId = registry.getManagedByWorkspaceId(selector);
  if (byId && !isInternalWorkspaceRuntime(byId)) return byId;

  if (!isPortableAbsolutePath(selector)) {
    res.status(400).json({
      error: `\`:${paramName}\` must decode to a workspace id or absolute path`,
      code: 'workspace_mismatch',
    });
    return null;
  }

  const runtime = resolveManagedWorkspaceRuntimeByPathSelector(
    registry,
    selector,
  );
  if (!runtime) {
    res.status(400).json({
      error:
        'Workspace mismatch: the requested workspace is not registered with this daemon.',
      code: 'workspace_mismatch',
    });
    return null;
  }
  return runtime;
}

export function requireTrustedWorkspaceRuntime(
  runtime: WorkspaceRuntime,
  res: Response,
): boolean {
  if (runtime.trusted) return true;
  sendUntrustedWorkspaceResponse(res);
  return false;
}

export function sendUntrustedWorkspaceResponse(
  res: Response,
  extra?: { sessionId?: string; workspaceCwd?: string; workspaceId?: string },
): void {
  res.status(403).json({
    error: 'Workspace is not trusted.',
    code: 'untrusted_workspace',
    ...extra,
  });
}

export function getWorkspaceRouteContext(
  req: Request,
): WorkspaceRouteContext | undefined {
  return (req as { workspaceRouteContext?: WorkspaceRouteContext })
    .workspaceRouteContext;
}

export function setWorkspaceRouteContext(
  req: Request,
  context: WorkspaceRouteContext,
): void {
  (
    req as { workspaceRouteContext?: WorkspaceRouteContext }
  ).workspaceRouteContext = context;
}

export function sendWorkspaceMismatch(
  res: Response,
  registry: WorkspaceRegistry,
): void {
  res.status(400).json({
    error:
      'Workspace mismatch: the requested workspace is not registered with this daemon.',
    code: 'workspace_mismatch',
    workspaceCount: registry.listEntries().length,
  });
}

/**
 * Resolve an optional `?cwd=` query parameter to a path contained within the
 * workspace root. Returns the workspace root itself when the parameter is
 * absent, unresolvable, or escapes the workspace boundary.
 */
export function resolveContainedCwd(
  req: Request,
  workspaceCwd: string,
): string {
  const rawCwd = req.query['cwd'];
  if (typeof rawCwd !== 'string' || rawCwd.length === 0) {
    return workspaceCwd;
  }
  try {
    const resolved = fs.realpathSync(path.resolve(rawCwd));
    const root = fs.realpathSync(workspaceCwd);
    if (isWithinRoot(resolved, root)) {
      return resolved;
    }
  } catch {
    // Path doesn't exist or can't be resolved — fall back to workspace root.
  }
  return workspaceCwd;
}

/**
 * Strict variant of {@link resolveContainedCwd} for mutation routes. Returns
 * `null` when a supplied `?cwd=` is invalid, inaccessible, or escapes the
 * workspace boundary, so the caller can reject the request instead of
 * silently operating on the workspace root.
 */
export function resolveContainedCwdOrFail(
  req: Request,
  workspaceCwd: string,
): string | null {
  const rawCwd = req.query['cwd'];
  // Default to the workspace root only when the parameter is genuinely
  // absent. A supplied-but-malformed value — an array (a duplicated
  // ?cwd= param), an object, or an empty string — must fail closed so a
  // mutation never silently runs in the registered root.
  if (rawCwd === undefined) {
    return workspaceCwd;
  }
  if (typeof rawCwd !== 'string' || rawCwd.length === 0) {
    return null;
  }
  try {
    const resolved = fs.realpathSync(path.resolve(rawCwd));
    const root = fs.realpathSync(workspaceCwd);
    if (isWithinRoot(resolved, root)) {
      return resolved;
    }
  } catch {
    // Path doesn't exist or can't be resolved.
  }
  return null;
}

async function resolveGitCommonDir(
  cwd: string,
  runtimeEnv?: Readonly<NodeJS.ProcessEnv>,
): Promise<string | null> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      'git',
      [
        '--no-optional-locks',
        ...NO_EXEC_CONFIG,
        'rev-parse',
        '--git-common-dir',
      ],
      {
        cwd,
        encoding: 'utf8',
        timeout: 30_000,
        env: gitEnv(runtimeEnv),
        windowsHide: true,
      },
    ));
  } catch (error) {
    if (await isGitInfrastructureFault(error, cwd)) throw error;
    return null;
  }
  return fsPromises
    .realpath(path.resolve(cwd, stdout.trim()))
    .catch(() => null);
}

async function resolveAbsoluteGitDir(cwd: string): Promise<string | null> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      'git',
      ['rev-parse', '--absolute-git-dir'],
      {
        cwd,
        encoding: 'utf8',
        timeout: 30_000,
        env: gitEnv(),
        windowsHide: true,
      },
    ));
  } catch (error) {
    if (await isGitInfrastructureFault(error, cwd)) throw error;
    return null;
  }
  return fsPromises.realpath(stdout.trim()).catch(() => null);
}

async function readBoundedRegularFile(
  filePath: string,
  maxBytes: number,
  options?: { allowHardLinks?: boolean },
): Promise<string | null> {
  // `allowHardLinks` covers hard-link publication windows: both the session
  // sidecar and the worktree session marker are published by linking a
  // complete, fsync'd staged file into place and unlinking the sibling, so a
  // crash can leave a valid file at nlink 2. The gitdir backpointer keeps the
  // nlink === 1 gate.
  const pathStat = await fsPromises.lstat(filePath);
  if (
    !pathStat.isFile() ||
    (!options?.allowHardLinks && pathStat.nlink !== 1) ||
    pathStat.size > maxBytes
  ) {
    return null;
  }
  const handle = await fsPromises.open(
    filePath,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
  );
  try {
    const openedStat = await handle.stat();
    if (
      !openedStat.isFile() ||
      (!options?.allowHardLinks && openedStat.nlink !== 1) ||
      openedStat.dev !== pathStat.dev ||
      openedStat.ino !== pathStat.ino ||
      openedStat.size > maxBytes
    ) {
      return null;
    }
    // Looped bounded read: POSIX permits short reads on regular files
    // (FUSE/NFS), and a truncated document must not be misread as complete.
    const buffer = Buffer.alloc(maxBytes + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const chunk = await handle.read(
        buffer,
        bytesRead,
        buffer.length - bytesRead,
        bytesRead,
      );
      if (chunk.bytesRead === 0) break;
      bytesRead += chunk.bytesRead;
    }
    if (bytesRead > maxBytes) return null;
    const finalStat = await fsPromises.lstat(filePath);
    if (
      !finalStat.isFile() ||
      (!options?.allowHardLinks && finalStat.nlink !== 1) ||
      finalStat.dev !== openedStat.dev ||
      finalStat.ino !== openedStat.ino
    ) {
      return null;
    }
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

async function resolveGitOwnershipPath(
  runtime: WorkspaceRuntime,
  cwd: string,
  flag: '--show-toplevel' | '--git-common-dir' | '--absolute-git-dir',
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['--no-optional-locks', ...NO_EXEC_CONFIG, 'rev-parse', flag],
      {
        cwd,
        encoding: 'utf8',
        timeout: 15_000,
        env: gitEnv(runtime.env?.effectiveEnv),
        windowsHide: true,
      },
    );
    const trimmed = stdout.trim();
    if (!trimmed) return null;
    const resolved =
      flag === '--absolute-git-dir' ? trimmed : path.resolve(cwd, trimmed);
    return await fsPromises.realpath(resolved).catch(() => null);
  } catch {
    return null;
  }
}

export async function verifyOwnedManagedWorktree(
  runtime: WorkspaceRuntime,
  canonicalWorkspace: string,
  sessionId: string,
  candidateWorktreeReal: string,
  precomputed?: {
    readonly repoTop?: string | null;
    readonly workspaceCommonDir?: string | null;
    readonly candidateCommonDir?: string | null;
  },
): Promise<boolean> {
  let parsedWorktreeRoot;
  try {
    parsedWorktreeRoot = readRuntimeWorktreeRootForRoute(runtime);
  } catch {
    return false;
  }
  const repoTop =
    precomputed?.repoTop !== undefined
      ? precomputed.repoTop
      : await resolveGitOwnershipPath(
          runtime,
          canonicalWorkspace,
          '--show-toplevel',
        );
  if (repoTop === null) return false;

  const allowedManagedRoots: string[] = [];
  const candidateRoots = [
    {
      root: repoTop,
      managed: path.join(repoTop, ...parsedWorktreeRoot.segments),
    },
    ...(canonicalWorkspace !== repoTop
      ? [
          {
            root: canonicalWorkspace,
            managed: path.join(
              canonicalWorkspace,
              ...parsedWorktreeRoot.segments,
            ),
          },
        ]
      : []),
  ];
  for (const { root, managed } of candidateRoots) {
    const contained = await assertWorktreeRootContainment(
      root,
      managed,
      parsedWorktreeRoot,
      path.join(root, '.git'),
    ).then(
      () => true,
      () => false,
    );
    if (contained) {
      const canonicalManaged = await fsPromises
        .realpath(managed)
        .catch(() => path.resolve(managed));
      allowedManagedRoots.push(canonicalManaged);
    }
  }
  if (!allowedManagedRoots.includes(path.dirname(candidateWorktreeReal))) {
    return false;
  }

  const markerOwner = await readBoundedRegularFile(
    path.join(candidateWorktreeReal, WORKTREE_SESSION_FILE),
    256,
    { allowHardLinks: true },
  );
  if (markerOwner?.trim() !== sessionId) {
    return false;
  }
  return (
    (await verifiedWorktreeGitDir(
      runtime,
      canonicalWorkspace,
      candidateWorktreeReal,
      precomputed,
    )) !== null
  );
}

export async function verifiedWorktreeGitDir(
  runtime: WorkspaceRuntime,
  canonicalWorkspace: string,
  candidateWorktreeReal: string,
  precomputed?: {
    readonly workspaceCommonDir?: string | null;
    readonly candidateCommonDir?: string | null;
  },
): Promise<string | null> {
  const [workspaceCommonDir, candidateCommonDir, candidateGitDir] =
    await Promise.all([
      precomputed?.workspaceCommonDir !== undefined
        ? precomputed.workspaceCommonDir
        : resolveGitOwnershipPath(
            runtime,
            canonicalWorkspace,
            '--git-common-dir',
          ),
      precomputed?.candidateCommonDir !== undefined
        ? precomputed.candidateCommonDir
        : resolveGitOwnershipPath(
            runtime,
            candidateWorktreeReal,
            '--git-common-dir',
          ),
      resolveGitOwnershipPath(
        runtime,
        candidateWorktreeReal,
        '--absolute-git-dir',
      ),
    ]);
  if (
    workspaceCommonDir === null ||
    candidateCommonDir === null ||
    candidateGitDir === null ||
    candidateCommonDir !== workspaceCommonDir
  ) {
    return null;
  }

  const metadataRoot = await fsPromises
    .realpath(path.join(workspaceCommonDir, 'worktrees'))
    .catch(() => null);
  if (metadataRoot === null || path.dirname(candidateGitDir) !== metadataRoot) {
    return null;
  }
  const backpointer = await readBoundedRegularFile(
    path.join(candidateGitDir, 'gitdir'),
    4096,
  );
  if (!backpointer?.trim()) return null;
  const [actualGitFile, expectedGitFile] = await Promise.all([
    fsPromises
      .realpath(path.resolve(candidateGitDir, backpointer.trim()))
      .catch(() => null),
    fsPromises
      .realpath(path.join(candidateWorktreeReal, '.git'))
      .catch(() => null),
  ]);
  return actualGitFile !== null && actualGitFile === expectedGitFile
    ? candidateGitDir
    : null;
}

async function isLinkedWorktreeOrUnknown(cwd: string): Promise<boolean> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      'git',
      ['rev-parse', '--git-common-dir', '--absolute-git-dir'],
      {
        cwd,
        encoding: 'utf8',
        timeout: 30_000,
        env: gitEnv(),
        windowsHide: true,
      },
    ));
  } catch (error) {
    if (await isGitInfrastructureFault(error, cwd)) throw error;
    const stderr = (error as { stderr?: unknown }).stderr;
    return !(
      typeof stderr === 'string' && /not a git repository/i.test(stderr)
    );
  }
  const [common, absolute] = stdout.trim().split('\n');
  if (!common || !absolute) return true;
  try {
    const [commonDir, gitDir] = await Promise.all([
      fsPromises.realpath(path.resolve(cwd, common)),
      fsPromises.realpath(absolute),
    ]);
    return commonDir !== gitDir;
  } catch {
    return true;
  }
}

export interface ResolveSessionManagedGitCwdOptions {
  materialize?: boolean;
  requireWorktreeRoot?: boolean;
  onDeferredSubdirectory?: (relativePath: string) => void;
}

export async function resolveSessionManagedGitCwd(
  req: Request,
  runtime: WorkspaceRuntime,
  optionsOrRequireWorktreeRoot:
    | boolean
    | ResolveSessionManagedGitCwdOptions = false,
): Promise<string | null> {
  const {
    materialize,
    requireWorktreeRoot = false,
    onDeferredSubdirectory,
  } = typeof optionsOrRequireWorktreeRoot === 'boolean'
    ? { requireWorktreeRoot: optionsOrRequireWorktreeRoot }
    : optionsOrRequireWorktreeRoot;
  const rawCwd = req.query['cwd'];
  if (requireWorktreeRoot && !rawCwd) return null;
  if (rawCwd === undefined) return runtime.workspaceCwd;
  if (typeof rawCwd !== 'string' || rawCwd.length === 0) return null;

  let requested: string;
  let workspace: string;
  let missing = false;
  try {
    workspace = await fsPromises.realpath(runtime.workspaceCwd);
  } catch {
    return null;
  }
  try {
    requested = await fsPromises.realpath(path.resolve(rawCwd));
  } catch (error) {
    if (
      requireWorktreeRoot ||
      !runtime.trusted ||
      (error as NodeJS.ErrnoException).code !== 'ENOENT'
    ) {
      return null;
    }
    const candidate = await canonicalizeLazyWorktreePath(path.resolve(rawCwd));
    if (!candidate || !findLazyWorktreeRoot(candidate)) return null;
    requested = candidate;
    missing = true;
  }

  // The Git UI accepts plain subdirectories too; a Files root must instead
  // pass every ownership check below, never the ordinary-directory branches.
  const allowPlainDirectory = !requireWorktreeRoot && !missing;
  if (
    requireWorktreeRoot &&
    (requested === workspace || requested !== rawCwd || !req.query['sessionId'])
  )
    return null;
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      'git',
      [
        '--no-optional-locks',
        ...NO_EXEC_CONFIG,
        'rev-parse',
        '--show-toplevel',
      ],
      {
        cwd: workspace,
        encoding: 'utf8',
        timeout: 30_000,
        env: gitEnv(runtime.env?.effectiveEnv),
        windowsHide: true,
      },
    ));
  } catch (error) {
    if (isGitProbeInfrastructureError(error)) throw error;
    const stderr = (error as { stderr?: unknown }).stderr;
    if (
      typeof stderr === 'string' &&
      /not a git repository/i.test(stderr) &&
      allowPlainDirectory &&
      isWithinRoot(requested, workspace) &&
      !(await isLinkedWorktreeOrUnknown(requested))
    ) {
      return requested;
    }
    return null;
  }
  const repoTop = await fsPromises.realpath(stdout.trim()).catch(() => null);
  if (repoTop === null) return null;
  if (requested === workspace) return allowPlainDirectory ? requested : null;
  const configuredRoot = tryReadRuntimeWorktreeRoot(runtime);
  if (requireWorktreeRoot && !configuredRoot) return null;
  const parsedWorktreeRoot = configuredRoot ?? parseWorktreeRoot(undefined);
  const candidateManagedRoot = path.join(
    repoTop,
    ...parsedWorktreeRoot.segments,
  );
  const contained = await assertWorktreeRootContainment(
    repoTop,
    candidateManagedRoot,
    parsedWorktreeRoot,
    path.join(repoTop, '.git'),
  ).then(
    () => true,
    () => false,
  );
  const managedRoot: string | null = contained ? candidateManagedRoot : null;
  if (
    allowPlainDirectory &&
    isWithinRoot(requested, workspace) &&
    (managedRoot === null || !isWithinRoot(requested, managedRoot))
  ) {
    if (!(await isLinkedWorktreeOrUnknown(requested))) {
      return requested;
    }
    // A workspace that is itself a linked worktree reports every contained
    // path as one; a path resolving to the workspace's own git dir is the
    // same checkout and keeps the plain-subdirectory allowance. A nested
    // worktree of another repo resolves elsewhere and stays rejected.
    const [workspaceGitDir, requestedGitDir] = await Promise.all([
      resolveAbsoluteGitDir(workspace),
      resolveAbsoluteGitDir(requested),
    ]);
    if (workspaceGitDir !== null && requestedGitDir === workspaceGitDir) {
      return requested;
    }
  }
  if (managedRoot === null || !isWithinRoot(requested, managedRoot)) {
    return null;
  }

  try {
    let rawSessionId: unknown = req.query['sessionId'];
    if (rawSessionId === undefined) {
      const [slug] = path.relative(managedRoot, requested).split(path.sep);
      if (!slug) return null;
      rawSessionId = (
        await readBoundedRegularFile(
          path.join(managedRoot, slug, WORKTREE_SESSION_FILE),
          256,
          { allowHardLinks: true },
        )
      )?.trim();
    }
    const parsedSessionId = parseCallerSuppliedSessionId(rawSessionId);
    if (parsedSessionId.kind !== 'valid') return null;
    const sessionId = parsedSessionId.sessionId;
    let snapshot: ReturnType<typeof runtime.bridge.getSessionExecutionSnapshot>;
    try {
      snapshot = runtime.bridge.getSessionExecutionSnapshot(sessionId);
    } catch {
      return null;
    }
    if (
      (await fsPromises.realpath(snapshot.workspaceCwd)) !== workspace ||
      !snapshot.worktree
    ) {
      return null;
    }
    const worktreeRoot = await fsPromises.realpath(snapshot.worktree.path);
    if (
      (requireWorktreeRoot &&
        (worktreeRoot !== requested || snapshot.effectiveCwd !== requested)) ||
      path.dirname(worktreeRoot) !== managedRoot ||
      !isWithinRoot(requested, worktreeRoot)
    ) {
      return null;
    }
    const [workspaceCommonDir, worktreeCommonDir, requestedCommonDir] =
      await Promise.all([
        resolveGitCommonDir(workspace, runtime.env?.effectiveEnv),
        resolveGitCommonDir(worktreeRoot, runtime.env?.effectiveEnv),
        missing
          ? undefined
          : resolveGitCommonDir(requested, runtime.env?.effectiveEnv),
      ]);
    if (
      workspaceCommonDir === null ||
      worktreeCommonDir === null ||
      worktreeCommonDir !== workspaceCommonDir ||
      (!missing && requestedCommonDir !== workspaceCommonDir)
    ) {
      return null;
    }
    const sidecarPath =
      createWorkspaceRuntimeSessionService(runtime).getWorktreeSessionPath(
        sessionId,
      );
    const sidecarRaw = await readBoundedRegularFile(sidecarPath, 64 * 1024, {
      allowHardLinks: true,
    });
    if (sidecarRaw === null) return null;
    let sidecar: unknown;
    try {
      sidecar = JSON.parse(sidecarRaw);
    } catch {
      return null;
    }
    if (
      !sidecar ||
      typeof sidecar !== 'object' ||
      Array.isArray(sidecar) ||
      (requireWorktreeRoot &&
        ('worktreeRemoved' in sidecar ||
          'supersededBy' in sidecar ||
          ('workspaceCwd' in sidecar
            ? sidecar.workspaceCwd
            : (sidecar as Record<string, unknown>)['originalCwd']) !==
            runtime.workspaceCwd ||
          !('slug' in sidecar) ||
          sidecar.slug !== snapshot.worktree.slug ||
          sidecar.slug !== path.basename(worktreeRoot) ||
          !(
            await fsPromises.lstat(path.join(worktreeRoot, '.git'))
          ).isFile())) ||
      typeof (sidecar as Record<string, unknown>)['worktreePath'] !==
        'string' ||
      (await fsPromises.realpath(
        (sidecar as { worktreePath: string }).worktreePath,
      )) !== worktreeRoot
    ) {
      return null;
    }
    if (
      !(await verifyOwnedManagedWorktree(
        runtime,
        workspace,
        sessionId,
        worktreeRoot,
        {
          repoTop,
          workspaceCommonDir,
          candidateCommonDir: worktreeCommonDir,
        },
      ))
    ) {
      return null;
    }
    const shouldMaterialize =
      runtime.trusted &&
      (materialize === true ||
        (materialize !== false &&
          req.method !== undefined &&
          !['GET', 'HEAD'].includes(req.method)));
    if (missing) {
      // Only inspect the index after checking the live session and ownership.
      const deferred =
        (await isLazyWorktree(worktreeRoot)) &&
        (await hasDeferredLazyPath(worktreeRoot, requested, {
          directoryOnly: true,
        }));
      if (deferred && !shouldMaterialize) {
        onDeferredSubdirectory?.(path.relative(worktreeRoot, requested));
        return worktreeRoot;
      }
      // A concurrent checkout can clear the index flags before releasing
      // its lock. Only accept an unflagged directory that now exists.
      if (
        !deferred &&
        (await fsPromises.realpath(path.resolve(rawCwd))) !== requested
      ) {
        return null;
      }
    }
    if (shouldMaterialize) {
      await materializeLazyWorktree(worktreeRoot);
    }
    if (
      missing &&
      ((await fsPromises.realpath(path.resolve(rawCwd))) !== requested ||
        (await resolveGitCommonDir(requested, runtime.env?.effectiveEnv)) !==
          workspaceCommonDir)
    ) {
      return null;
    }
    return requested;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      code === 'ENOENT' ||
      code === 'EACCES' ||
      code === 'EPERM' ||
      code === 'ELOOP' ||
      code === 'ENOTDIR'
    ) {
      return null;
    }
    throw error;
  }
}

export async function resolveSessionManagedGitCwdForRoute(
  req: Request,
  res: Response,
  runtime: WorkspaceRuntime,
  route: string,
  sendBridgeError: SendBridgeError,
  options?: boolean | ResolveSessionManagedGitCwdOptions,
): Promise<string | undefined> {
  let cwd: string | null;
  try {
    cwd = await resolveSessionManagedGitCwd(req, runtime, options);
    runtime.generationGuard?.assertOpen();
  } catch (error) {
    sendBridgeError(res, error, { route });
    return undefined;
  }
  if (cwd === null) {
    res.status(400).json({
      error: 'invalid_cwd',
      message: 'The supplied cwd is invalid or outside the workspace',
    });
    return undefined;
  }
  return cwd;
}

export function realpathAsync(target: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    fs.realpath(target, (err, resolved) => {
      if (err) reject(err);
      else resolve(resolved);
    });
  });
}

export async function canonicalizeExistingAncestorAsync(
  candidate: string,
): Promise<string> {
  let ancestor = path.resolve(candidate);
  const missingTail: string[] = [];
  while (true) {
    try {
      return path.join(await fs.promises.realpath(ancestor), ...missingTail);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw error;
      missingTail.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

export function createDaemonTelemetryWorkspaceResolver(
  workspaceRegistry: WorkspaceRegistry,
  primaryBoundWorkspace: string,
): (req: Request) => string | undefined {
  return (req) => {
    const pluralMatch = req.path.match(/^\/workspaces\/([^/]+)/i);
    const singularCatalogMatch = req.path.match(
      /^\/workspace\/([^/]+)\/(?:sessions|session-info)(?:\/|$)/i,
    );
    const rawSelector = pluralMatch?.[1] ?? singularCatalogMatch?.[1];
    if (rawSelector) {
      try {
        const selector = decodeURIComponent(rawSelector);
        const byId = workspaceRegistry.getByWorkspaceId(selector);
        if (byId) return byId.workspaceCwd;
        if (isPortableAbsolutePath(selector)) {
          const runtime = resolveRegisteredWorkspaceRuntimeByPathSelector(
            workspaceRegistry,
            selector,
          );
          if (runtime) return runtime.workspaceCwd;
        }
      } catch {
        return undefined;
      }
      return undefined;
    }
    return primaryBoundWorkspace;
  };
}
