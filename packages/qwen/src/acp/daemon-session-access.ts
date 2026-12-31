/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type {
  AgentSideConnection,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import type { AppPlugin } from '@qwen-code/cli';
import {
  DELETE_TOOL_NAME,
  EDIT_TOOL_NAME,
  getCwd,
  getOriginalCwd,
  getSessionTranscriptPath,
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  isFsTouchUnsafePath,
  NOTEBOOK_EDIT_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  SHELL_TOOL_NAME,
  ToolConfirmationOutcome,
  WRITE_FILE_TOOL_NAME,
  type Config,
} from '@qwen-code/core';
import { getGlobalQwenDirLite } from '@qwen-code/settings/config/storage-paths-lite.js';
import { asWireRecord, requestDaemon } from './child-protocol.js';
import { normalizeSessionId } from './session-id.js';

type AccessHook = Extract<
  ReturnType<NonNullable<AppPlugin['getHooks']>>[number],
  { type: 'runtime' }
>;
type AccessHookInput = Parameters<AccessHook['action']>[0];

const ACCESS_CHECKED_TOOLS = [
  READ_FILE_TOOL_NAME,
  EDIT_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
  NOTEBOOK_EDIT_TOOL_NAME,
  DELETE_TOOL_NAME,
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  SHELL_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
] as const;

const WRITE_TOOLS = new Set<string>([
  EDIT_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
  NOTEBOOK_EDIT_TOOL_NAME,
]);
const READ_OR_SEARCH_TOOLS = new Set<string>([
  READ_FILE_TOOL_NAME,
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  DELETE_TOOL_NAME,
]);
const SHELL_TOOLS = new Set<string>([SHELL_TOOL_NAME, POWERSHELL_TOOL_NAME]);

const OPTION_ALLOW_SESSION_WORKSPACE = 'allow_session_workspace';
const OPTION_ALLOW_SESSION_DIRECTORY = 'allow_session_directory';
const MAX_PENDING_CALLS = 256;
const RESOLVE_ACCESS_TIMEOUT_MS = 10_000;

function displayPath(raw: string): string {
  return stripVTControlCharacters(raw)
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ')
    .trim();
}

export interface AccessScope {
  readonly target: string;
  readonly root: string;
  readonly generation?: string;
}

export interface DaemonSessionAccessHost {
  isTrustedParent(): boolean;
  getSessionConfig(sessionId: string): Config | undefined;
}

interface PendingAccessPrompt {
  readonly target: string;
  readonly allowMissingFile: boolean;
  readonly scope: AccessScope | undefined;
}

const CASE_INSENSITIVE_FS =
  process.platform === 'win32' || process.platform === 'darwin';

function normalizeForCompare(target: string): string {
  const normalized = path.resolve(target);
  return CASE_INSENSITIVE_FS ? normalized.toLowerCase() : normalized;
}

export function isPathWithinRoot(candidate: string, root: string): boolean {
  const rel = path.relative(
    normalizeForCompare(root),
    normalizeForCompare(candidate),
  );
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

/**
 * Resolves symlinks on the target or its nearest existing ancestor so writes
 * into not-yet-created subdirectories canonicalize consistently.
 */
export function resolveCanonicalPath(target: string): string {
  if (isFsTouchUnsafePath(target)) return target;
  const absolute = path.resolve(target);
  if (isFsTouchUnsafePath(absolute)) return absolute;
  try {
    return realpathSync.native(absolute);
  } catch {
    const tail: string[] = [];
    let current = absolute;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      tail.unshift(path.basename(current));
      current = parent;
      try {
        return path.join(realpathSync.native(current), ...tail);
      } catch {
        // Keep walking up until an existing ancestor is found.
      }
    }
  }
}

export async function resolveAccessScope(
  connection: Pick<AgentSideConnection, 'extMethod'>,
  sessionId: string,
  target: string,
  allowMissingFile: boolean,
): Promise<AccessScope | undefined> {
  if (!path.isAbsolute(target) || isFsTouchUnsafePath(target)) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const canonical = resolveCanonicalPath(target);
    if (isFsTouchUnsafePath(canonical)) return undefined;
    const stats = statSync(canonical, { throwIfNoEntry: false });
    if (!stats && !allowMissingFile) return undefined;
    const directory = stats?.isDirectory()
      ? canonical
      : path.dirname(canonical);
    const response = asWireRecord(
      await Promise.race([
        requestDaemon(
          connection,
          SERVE_CONTROL_EXT_METHODS.resolveSessionAccess,
          {
            callerSessionId: sessionId,
            directory,
          },
        ),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error('resolve-session-access timed out')),
            RESOLVE_ACCESS_TIMEOUT_MS,
          );
        }),
      ]),
    );
    const root = response['root'];
    const generation = response['generation'];
    if (
      generation !== undefined &&
      (typeof generation !== 'string' || !generation)
    ) {
      return undefined;
    }
    if (
      typeof root !== 'string' ||
      !path.isAbsolute(root) ||
      root === path.parse(root).root ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(root) ||
      (generation === undefined && root !== directory) ||
      !isPathWithinRoot(directory, root) ||
      resolveCanonicalPath(target) !== canonical ||
      resolveCanonicalPath(root) !== root
    ) {
      return undefined;
    }
    const creatingParent = !stats && generation === undefined;
    const isDirectory = statSync(root, {
      throwIfNoEntry: false,
    })?.isDirectory();
    if (!(isDirectory ?? creatingParent)) return undefined;
    return { target, root, generation };
  } catch {
    // Unresolvable paths, stalled resolvers, and older daemons keep the
    // one-time prompt.
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function hasSessionAccess(
  grants: ReadonlyMap<string, string | undefined>,
  scope: AccessScope,
): boolean {
  if (scope.generation) return grants.get(scope.root) === scope.generation;
  for (const [root, generation] of grants) {
    if (!generation && isPathWithinRoot(scope.root, root)) return true;
  }
  return false;
}

function resolveInputPath(rawPath: string, sessionCwd: string): string {
  const trimmed = rawPath.trim();
  if (isFsTouchUnsafePath(trimmed)) return trimmed;
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(sessionCwd, trimmed);
}

/**
 * Mirrors Harness `resolveAbsoluteGlobPattern` / `extractGlobBaseDirectory`
 * so `Glob({ pattern: '/external/**' })` resolves to `/external` even when
 * `path` is omitted or points inside the workspace.
 */
function resolveAbsoluteGlobBaseDir(
  pattern: string,
  sessionCwd: string,
): string | undefined {
  const trimmed = pattern.trim();
  if (!path.isAbsolute(trimmed)) return undefined;
  const match = /[*?[{]/.exec(trimmed);
  let baseDir: string;
  if (!match || match.index === undefined) {
    baseDir = path.dirname(trimmed);
  } else {
    const staticPrefix = trimmed.slice(0, match.index);
    const lastSepIndex = Math.max(
      staticPrefix.lastIndexOf('/'),
      staticPrefix.lastIndexOf(path.sep),
    );
    if (lastSepIndex === -1) return undefined;
    baseDir = staticPrefix.slice(0, lastSepIndex);
    if (baseDir === '' && lastSepIndex === 0) {
      baseDir = '/';
    }
    if (process.platform === 'win32' && /^[A-Za-z]:$/.test(baseDir)) {
      baseDir += path.sep;
    }
  }
  return baseDir ? resolveInputPath(baseDir, sessionCwd) : undefined;
}

function extractToolTarget(
  toolName: string,
  toolInput: Record<string, unknown> | undefined,
  sessionCwd: string,
): { target: string; allowMissingFile: boolean } | undefined {
  if (WRITE_TOOLS.has(toolName)) {
    const raw =
      toolName === NOTEBOOK_EDIT_TOOL_NAME
        ? toolInput?.['notebook_path']
        : toolInput?.['file_path'];
    if (typeof raw !== 'string' || !raw.trim()) return undefined;
    return {
      target: resolveInputPath(raw, sessionCwd),
      allowMissingFile: true,
    };
  }
  if (toolName === GLOB_TOOL_NAME) {
    const rawPattern = toolInput?.['pattern'];
    if (typeof rawPattern === 'string' && rawPattern.trim()) {
      const fromPattern = resolveAbsoluteGlobBaseDir(rawPattern, sessionCwd);
      if (fromPattern) {
        return { target: fromPattern, allowMissingFile: false };
      }
    }
    const rawPath = toolInput?.['path'];
    if (typeof rawPath !== 'string' || !rawPath.trim()) return undefined;
    return {
      target: resolveInputPath(rawPath, sessionCwd),
      allowMissingFile: false,
    };
  }
  if (READ_OR_SEARCH_TOOLS.has(toolName)) {
    const raw =
      toolName === READ_FILE_TOOL_NAME || toolName === DELETE_TOOL_NAME
        ? toolInput?.['file_path']
        : toolInput?.['path'];
    if (typeof raw !== 'string' || !raw.trim()) return undefined;
    return {
      target: resolveInputPath(raw, sessionCwd),
      allowMissingFile: false,
    };
  }
  if (SHELL_TOOLS.has(toolName)) {
    const rawDir = toolInput?.['directory'];
    if (typeof rawDir === 'string' && rawDir.trim()) {
      return {
        target: resolveInputPath(rawDir, sessionCwd),
        allowMissingFile: false,
      };
    }
    // Harness Bash tracks an earlier `cd` via the shell cwd (`getCwd()`); when
    // the shell moved away from `getOriginalCwd()`, check that directory.
    const shellCwd = getCwd();
    const target =
      shellCwd && shellCwd !== getOriginalCwd()
        ? shellCwd
        : sessionCwd || shellCwd;
    return { target, allowMissingFile: false };
  }
  return undefined;
}

function collectAllowedRoots(
  config: Config,
  input: AccessHookInput,
): readonly string[] {
  const roots = new Set<string>();
  const add = (dir: string | undefined): void => {
    if (!dir) return;
    roots.add(path.resolve(dir));
    try {
      roots.add(realpathSync.native(dir));
    } catch {
      // Unresolved root still keeps its lexical path.
    }
  };
  add(config.getWorkingDir?.());
  add(config.getTargetDir?.());
  add(input.cwd);
  for (const dir of config.permission?.getAdditionalDirectories?.() ?? []) {
    add(dir);
  }
  for (const dir of input.workspace_dirs ?? []) {
    add(dir);
  }
  const qwenDir = getGlobalQwenDirLite();
  for (const sub of ['plans', 'memory', 'agent-memory']) {
    add(path.join(qwenDir, sub));
  }
  add(config.storage?.getPlansDir?.());
  add(config.storage?.getProjectTempDir?.());
  const projectRoot =
    config.getSessionArtifactProjectRoot?.() ??
    config.getWorkingDir?.() ??
    config.getTargetDir?.() ??
    input.cwd;
  if (projectRoot) {
    add(path.dirname(getSessionTranscriptPath(projectRoot, input.session_id)));
  }
  return [...roots];
}

function isWithinAnyRoot(target: string, roots: readonly string[]): boolean {
  return roots.some((root) => isPathWithinRoot(target, root));
}

function pendingKey(sessionId: string, toolCallId: string): string {
  return `${normalizeSessionId(sessionId)}\0${toolCallId}`;
}

/**
 * Wires outbound `qwen/control/resolve-session-access` for AUTO mode sessions
 * running under a trusted `qwen serve` parent, offering per-session workspace
 * or directory grants on external file/search/shell targets.
 */
export class DaemonSessionAccessPlugin implements AppPlugin {
  readonly apiVersion = 1 as const;
  readonly id = 'qwen-daemon-session-access';

  private connection?: Pick<AgentSideConnection, 'extMethod'>;
  private host?: DaemonSessionAccessHost;
  private readonly grantsBySession = new Map<
    string,
    Map<string, string | undefined>
  >();
  private readonly pendingByCall = new Map<string, PendingAccessPrompt>();

  connect(
    connection: Pick<AgentSideConnection, 'extMethod'>,
    host: DaemonSessionAccessHost,
  ): void {
    this.connection = connection;
    this.host = host;
  }

  async initialize(): Promise<void> {}

  async dispose(): Promise<void> {
    this.grantsBySession.clear();
    this.pendingByCall.clear();
  }

  clearSession(sessionId: string): void {
    const normalized = normalizeSessionId(sessionId);
    this.grantsBySession.delete(normalized);
    const prefix = `${normalized}\0`;
    for (const key of this.pendingByCall.keys()) {
      if (key.startsWith(prefix)) {
        this.pendingByCall.delete(key);
      }
    }
  }

  getHooks(): readonly AccessHook[] {
    return [
      {
        event: 'PreToolUse',
        matcher: `^(${ACCESS_CHECKED_TOOLS.join('|')})$`,
        type: 'runtime',
        name: this.id,
        internal: true,
        sequential: true,
        timeout: 30,
        action: (input) => this.checkPreToolUse(input),
      },
    ];
  }

  private async checkPreToolUse(input: AccessHookInput) {
    if (!this.connection || !this.host?.isTrustedParent()) return undefined;
    const toolName = input.tool_name;
    const toolUseId = input.tool_use_id;
    if (!toolName || !toolUseId) return undefined;

    const config = this.host.getSessionConfig(input.session_id);
    if (!config || config.getPermissionMode?.() !== 'auto') return undefined;

    const sessionCwd =
      config.getWorkingDir?.() ?? config.getTargetDir?.() ?? input.cwd;
    const extracted = extractToolTarget(toolName, input.tool_input, sessionCwd);
    if (!extracted) return undefined;

    const allowedRoots = collectAllowedRoots(config, input);
    const canonical = resolveCanonicalPath(extracted.target);
    const lexicalInWorkspace = isWithinAnyRoot(extracted.target, allowedRoots);
    const canonicalInWorkspace = isWithinAnyRoot(canonical, allowedRoots);
    if (lexicalInWorkspace && canonicalInWorkspace) {
      return undefined;
    }

    // Symlink escapes from inside the workspace never inherit or offer grants.
    if (lexicalInWorkspace && !canonicalInWorkspace) {
      this.rememberPending(input.session_id, toolUseId, {
        target: extracted.target,
        allowMissingFile: extracted.allowMissingFile,
        scope: undefined,
      });
      return {
        decision: 'ask' as const,
        reason: `Symlink resolves outside allowed workspace: ${displayPath(extracted.target)}`,
      };
    }

    const scope = await resolveAccessScope(
      this.connection,
      input.session_id,
      extracted.target,
      extracted.allowMissingFile,
    );
    const grants = this.grantsBySession.get(
      normalizeSessionId(input.session_id),
    );
    if (scope && grants && hasSessionAccess(grants, scope)) {
      return undefined;
    }

    this.rememberPending(input.session_id, toolUseId, {
      target: extracted.target,
      allowMissingFile: extracted.allowMissingFile,
      scope,
    });
    return {
      decision: 'ask' as const,
      reason: scope
        ? `External access requires confirmation: ${scope.root}`
        : `External access requires confirmation: ${displayPath(extracted.target)}`,
    };
  }

  async interceptPermission(
    params: RequestPermissionRequest,
    send: (
      request: RequestPermissionRequest,
    ) => Promise<RequestPermissionResponse>,
  ): Promise<RequestPermissionResponse | undefined> {
    const toolCallId = params.toolCall?.toolCallId;
    if (!toolCallId) return undefined;
    const key = pendingKey(params.sessionId, toolCallId);
    const pending = this.pendingByCall.get(key);
    if (!pending) return undefined;
    this.pendingByCall.delete(key);

    // Strip broad session-wide and persistent allow options so external access
    // offers only one-time approval, reject, and (when resolved) the exact
    // session-scoped grant.
    const filteredOptions = params.options.filter(
      (option) =>
        option.optionId !== ToolConfirmationOutcome.ProceedSession &&
        option.optionId !== ToolConfirmationOutcome.ProceedPersist &&
        option.kind !== 'allow_always',
    );
    const options = [...filteredOptions];
    const content = [...(params.toolCall.content ?? [])];

    const scope = pending.scope;
    if (scope) {
      options.push({
        optionId: scope.generation
          ? OPTION_ALLOW_SESSION_WORKSPACE
          : OPTION_ALLOW_SESSION_DIRECTORY,
        kind: 'allow_always',
        name: scope.generation
          ? `Allow access to this workspace for this session\n${scope.root}`
          : `Allow access to this directory for this session\n${scope.root}`,
      });
      content.push({
        type: 'content',
        content: {
          type: 'text',
          text: `Session access (read, write, command working directory): ${scope.root}`,
        },
      });
    }

    const response = await send({
      ...params,
      options,
      toolCall: {
        ...params.toolCall,
        content,
      },
    });

    if (response.outcome.outcome !== 'selected') {
      return response;
    }
    const chosen = response.outcome.optionId;
    if (
      chosen !== OPTION_ALLOW_SESSION_WORKSPACE &&
      chosen !== OPTION_ALLOW_SESSION_DIRECTORY
    ) {
      return response;
    }

    if (!scope || !this.connection) {
      return { outcome: { outcome: 'cancelled' } };
    }
    const fresh = await resolveAccessScope(
      this.connection,
      params.sessionId,
      pending.target,
      pending.allowMissingFile,
    );
    if (
      !fresh ||
      fresh.root !== scope.root ||
      fresh.generation !== scope.generation
    ) {
      return { outcome: { outcome: 'cancelled' } };
    }

    this.sessionGrantsFor(params.sessionId).set(fresh.root, fresh.generation);
    return {
      outcome: {
        outcome: 'selected',
        optionId: ToolConfirmationOutcome.ProceedOnce,
      },
    };
  }

  private rememberPending(
    sessionId: string,
    toolCallId: string,
    entry: PendingAccessPrompt,
  ): void {
    const key = pendingKey(sessionId, toolCallId);
    if (
      !this.pendingByCall.has(key) &&
      this.pendingByCall.size >= MAX_PENDING_CALLS
    ) {
      const oldest = this.pendingByCall.keys().next().value;
      if (oldest !== undefined) this.pendingByCall.delete(oldest);
    }
    this.pendingByCall.set(key, entry);
  }

  private sessionGrantsFor(sessionId: string): Map<string, string | undefined> {
    const key = normalizeSessionId(sessionId);
    let grants = this.grantsBySession.get(key);
    if (!grants) {
      grants = new Map();
      this.grantsBySession.set(key, grants);
    }
    return grants;
  }
}
