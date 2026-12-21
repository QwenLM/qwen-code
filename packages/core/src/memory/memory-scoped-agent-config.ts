/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { deriveConfig, type Config } from '../config/config.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  PermissionManager,
  ToolRegistrationStatus,
} from '../permissions/permission-manager.js';
import type {
  PermissionCheckContext,
  PermissionDecision,
} from '../permissions/types.js';
import { ToolNames } from '../tools/tool-names.js';
import { isShellCommandReadOnlyASTInDirectory } from '../utils/shellAstParser.js';
import { stripShellWrapper } from '../utils/shell-utils.js';
import {
  AUTO_MEMORY_ARCHIVE_DIRNAME,
  AUTO_MEMORY_INDEX_FILENAME,
  AUTO_MEMORY_PINNED_DIRNAME,
  getAutoMemoryRoot,
  getAutoMemoryTrustedAnchor,
  getUserAutoMemoryRoot,
  type ProjectMemoryOwner,
} from './paths.js';

type MemoryScopedPermissionManager = Pick<
  PermissionManager,
  | 'evaluate'
  | 'findMatchingDenyRule'
  | 'getToolRegistrationStatus'
  | 'hasMatchingAskRule'
  | 'hasRelevantRules'
  | 'isToolDisabledByCoreToolsAllowList'
  | 'isToolEnabled'
  | 'listMatchingDenyRules'
>;

export interface MemoryScopedAgentConfigOptions {
  allowShell?: boolean;
  bypassBaseAskForScopedPaths?: boolean;
  includeProjectMemory?: boolean;
  includeUserMemory?: boolean;
  protectMemoryIndexes?: boolean;
  protectPinnedMemory?: boolean;
  restrictReadsToMemoryPaths?: boolean;
}

interface ReservedMemoryRoot {
  literalPath: string;
  resolvedPath: string | undefined;
}

function isScopedTool(
  toolName: string,
  opts: Required<MemoryScopedAgentConfigOptions>,
): boolean {
  return (
    (opts.restrictReadsToMemoryPaths &&
      (toolName === ToolNames.READ_FILE ||
        toolName === ToolNames.GREP ||
        toolName === ToolNames.LS)) ||
    toolName === ToolNames.EDIT ||
    toolName === ToolNames.WRITE_FILE ||
    toolName === ToolNames.SHELL
  );
}

/**
 * Whether every deny rule the base manager holds for this call is one the
 * host added on its own. A rule the user configured counts against it in
 * any spelling, under any scope, and whenever it was added.
 */
function deniedByHostRulesOnly(
  basePm: PermissionManager,
  ctx: PermissionCheckContext,
): boolean {
  const matching = basePm.listMatchingDenyRules(ctx);
  return matching.length > 0 && matching.every(({ hostAdded }) => hostAdded);
}

function mergePermissionDecision(
  scopedDecision: PermissionDecision,
  baseDecision: PermissionDecision,
  opts: Required<MemoryScopedAgentConfigOptions>,
): PermissionDecision {
  if (
    opts.bypassBaseAskForScopedPaths &&
    scopedDecision === 'allow' &&
    baseDecision === 'ask'
  ) {
    return 'allow';
  }
  const priority: Record<PermissionDecision, number> = {
    deny: 4,
    ask: 3,
    allow: 2,
    default: 1,
  };
  return priority[baseDecision] > priority[scopedDecision]
    ? baseDecision
    : scopedDecision;
}

export function isAllowedMemoryPath(
  filePath: string | undefined,
  projectRoot: string,
  options: Pick<
    MemoryScopedAgentConfigOptions,
    'includeProjectMemory' | 'includeUserMemory'
  > = {},
  owner?: ProjectMemoryOwner,
): boolean {
  if (!filePath) return false;
  return isAllowedResolvedMemoryPath(
    realpathExistingOrNew(filePath),
    projectRoot,
    options,
    owner,
  );
}

function isAllowedResolvedMemoryPath(
  resolvedPath: string | undefined,
  projectRoot: string,
  options: Pick<
    MemoryScopedAgentConfigOptions,
    'includeProjectMemory' | 'includeUserMemory'
  > = {},
  owner?: ProjectMemoryOwner,
): boolean {
  if (!resolvedPath) return false;
  const includeProjectMemory = options.includeProjectMemory ?? true;
  const includeUserMemory = options.includeUserMemory ?? true;
  const projectMemoryRoot = resolveTrustedMemoryRoot(
    getAutoMemoryRoot(projectRoot, owner),
    getAutoMemoryTrustedAnchor(projectRoot, owner),
  );
  const userMemoryRoot = realpathOrResolved(getUserAutoMemoryRoot());
  const isAllowed = (candidate: string): boolean =>
    (includeProjectMemory && isWithinRoot(candidate, projectMemoryRoot)) ||
    (includeUserMemory && isWithinRoot(candidate, userMemoryRoot));
  return isAllowed(resolvedPath);
}

function createReservedMemoryRoots(
  projectRoot: string,
  dirname: string,
  includeProjectMemory: boolean,
  includeUserMemory: boolean,
  owner?: ProjectMemoryOwner,
): ReservedMemoryRoot[] {
  const memoryRoots = includeProjectMemory
    ? [getAutoMemoryRoot(projectRoot, owner)]
    : [];
  if (includeUserMemory) {
    memoryRoots.push(getUserAutoMemoryRoot());
  }
  return memoryRoots.map((memoryRoot) => {
    const literalPath = path.resolve(memoryRoot, dirname);
    // Snapshot the resolved root for this agent run. Literal containment still
    // protects the reserved path if it is created later; retargeting symlinks
    // during a run is outside the automatic worker's capabilities.
    return {
      literalPath,
      resolvedPath: realpathExistingOrNew(literalPath),
    };
  });
}

function isProtectedReservedMemoryPath(
  filePath: string | undefined,
  reservedRoots: readonly ReservedMemoryRoot[],
  resolvedCandidate: string | undefined,
): boolean {
  if (!filePath) return false;
  const literalCandidate = path.resolve(filePath);
  return reservedRoots.some((reservedRoot) => {
    if (
      isWithinRootCaseInsensitive(literalCandidate, reservedRoot.literalPath)
    ) {
      return true;
    }
    return (
      !!resolvedCandidate &&
      !!reservedRoot.resolvedPath &&
      isWithinRootCaseInsensitive(resolvedCandidate, reservedRoot.resolvedPath)
    );
  });
}

export function isManagedMemoryIndexPath(
  filePath: string | undefined,
  projectRoot: string,
  options: Pick<
    MemoryScopedAgentConfigOptions,
    'includeProjectMemory' | 'includeUserMemory'
  > = {},
  owner?: ProjectMemoryOwner,
): boolean {
  if (!filePath) return false;
  const includedRoots = [
    ...((options.includeProjectMemory ?? true)
      ? [getAutoMemoryRoot(projectRoot, owner)]
      : []),
    ...((options.includeUserMemory ?? true) ? [getUserAutoMemoryRoot()] : []),
  ];
  const indexes = includedRoots.map((root) =>
    path.resolve(root, AUTO_MEMORY_INDEX_FILENAME),
  );
  const literal = path.resolve(filePath);
  if (indexes.includes(literal)) return true;

  let resolved: string;
  try {
    // Native realpath returns the on-disk casing on case-insensitive volumes.
    resolved = fs.realpathSync.native(literal);
  } catch {
    return false;
  }
  return indexes.some((index) => {
    try {
      return fs.realpathSync.native(index) === resolved;
    } catch {
      return false;
    }
  });
}

function realpathExistingOrNew(filePath: string): string | undefined {
  try {
    return fs.realpathSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
    try {
      if (fs.lstatSync(filePath).isSymbolicLink()) return undefined;
    } catch {
      // The leaf is truly absent; resolve the closest existing parent.
    }
    return realpathNewPath(filePath);
  }
}

function realpathNewPath(filePath: string): string | undefined {
  let current = path.dirname(path.resolve(filePath));
  let remainder = path.basename(filePath);
  while (true) {
    try {
      return path.join(fs.realpathSync(current), remainder);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      remainder = path.join(path.basename(current), remainder);
      current = parent;
    }
  }
}

function realpathOrResolved(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    // The root may not exist yet (e.g. before the first managed-memory write).
    // Resolve the nearest existing ancestor's real path — the same way the
    // candidate is resolved via realpathExistingOrNew — so a symlinked
    // component in the path (e.g. a linked worktree, or macOS `/var` ->
    // `/private/var`) stays symmetric on both sides. Otherwise a symlinked
    // root compared against a realpath'd candidate makes isWithinRoot false
    // and misclassifies allowed writes as outside managed memory.
    return realpathNewPath(filePath) ?? path.resolve(filePath);
  }
}

/**
 * Resolve a managed-memory root for the write-boundary comparison.
 *
 * The candidate path is always realpath-resolved, so the root must resolve the
 * same symlinks in its trusted prefix (macOS `/var` -> `/private/var`, a
 * symlinked project dir or linked worktree) to avoid false denials. But it must
 * NOT follow a symlink that lives inside the managed suffix — e.g. a repo-
 * tracked `.qwen -> /outside` under `QWEN_CODE_MEMORY_LOCAL` — which would
 * relocate the "allowed" root out of the project and let the first managed
 * write land outside it. So we canonicalize the trusted anchor and append the
 * managed suffix literally, with one narrow exception.
 *
 * The exception is the shared-project alias: a `projects/<alias>` link created
 * so two checkouts of the same repository share one memory store.
 * `resolveSharedProjectAliasRoot` follows it, but only when it resolves to a
 * direct child of the SAME canonical `projects/` directory — so the resolved
 * root is a sibling that was already inside managed memory, and following it
 * cannot move the boundary anywhere the literal suffix could not already
 * reach. Any other link shape (a different parent, a non-link, a suffix that
 * is not exactly `projects/<alias>/<leaf>`) falls back to the literal join.
 */
function resolveTrustedMemoryRoot(literalRoot: string, anchor: string): string {
  const suffix = path.relative(anchor, literalRoot);
  if (
    suffix === '' ||
    suffix === '..' ||
    suffix.startsWith(`..${path.sep}`) ||
    path.isAbsolute(suffix)
  ) {
    // The root is not under its expected anchor (unexpected layout); resolve
    // the whole path, matching the behavior before this anchor guard existed.
    return realpathOrResolved(literalRoot);
  }
  const resolvedAnchor = realpathOrResolved(anchor);
  const resolvedAliasRoot = resolveSharedProjectAliasRoot(
    resolvedAnchor,
    suffix,
  );
  return resolvedAliasRoot ?? path.join(resolvedAnchor, suffix);
}

function resolveSharedProjectAliasRoot(
  resolvedAnchor: string,
  suffix: string,
): string | undefined {
  const parts = suffix.split(path.sep);
  if (parts.length !== 3 || parts[0] !== 'projects') return undefined;

  const projectsRoot = realpathOrResolved(
    path.join(resolvedAnchor, 'projects'),
  );
  const projectAlias = path.join(resolvedAnchor, parts[0], parts[1]);
  try {
    if (!fs.lstatSync(projectAlias).isSymbolicLink()) return undefined;
    const resolvedProject = fs.realpathSync(projectAlias);
    if (path.dirname(resolvedProject) !== projectsRoot) return undefined;
    return path.join(resolvedProject, parts[2]);
  } catch {
    return undefined;
  }
}

function isWithinRoot(filePath: string, root: string): boolean {
  const rel = path.relative(root, filePath);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

function isWithinRootCaseInsensitive(filePath: string, root: string): boolean {
  // Lowercase the complete paths so case variants cannot fail open on a
  // case-insensitive filesystem. This is deliberately fail-closed, and
  // String.prototype.toLowerCase is locale-independent.
  return isWithinRoot(filePath.toLowerCase(), root.toLowerCase());
}

async function evaluateScopedDecision(
  ctx: PermissionCheckContext,
  projectRoot: string,
  opts: Required<MemoryScopedAgentConfigOptions>,
  pinnedRoots: readonly ReservedMemoryRoot[],
  archiveRoots: readonly ReservedMemoryRoot[],
  owner?: ProjectMemoryOwner,
): Promise<PermissionDecision> {
  switch (ctx.toolName) {
    case ToolNames.SHELL: {
      if (!opts.allowShell || !ctx.command) {
        return 'deny';
      }
      const isReadOnly = await isShellCommandReadOnlyASTInDirectory(
        stripShellWrapper(ctx.command),
        ctx.cwd ?? projectRoot,
      );
      return isReadOnly ? 'allow' : 'deny';
    }
    case ToolNames.READ_FILE:
    case ToolNames.GREP:
    case ToolNames.LS:
      if (!opts.restrictReadsToMemoryPaths) return 'default';
      return isAllowedMemoryPath(ctx.filePath, projectRoot, opts, owner)
        ? 'allow'
        : 'deny';
    case ToolNames.EDIT:
    case ToolNames.WRITE_FILE: {
      const resolvedCandidate = ctx.filePath
        ? realpathExistingOrNew(ctx.filePath)
        : undefined;
      const isPinned =
        opts.protectPinnedMemory &&
        isProtectedReservedMemoryPath(
          ctx.filePath,
          pinnedRoots,
          resolvedCandidate,
        );
      const isArchived = isProtectedReservedMemoryPath(
        ctx.filePath,
        archiveRoots,
        resolvedCandidate,
      );
      if (
        isPinned ||
        isArchived ||
        (opts.protectMemoryIndexes &&
          isManagedMemoryIndexPath(ctx.filePath, projectRoot, opts, owner))
      ) {
        return 'deny';
      }
      return isAllowedResolvedMemoryPath(
        resolvedCandidate,
        projectRoot,
        opts,
        owner,
      )
        ? 'allow'
        : 'deny';
    }
    default:
      return 'default';
  }
}

function getScopedDenyRule(
  ctx: PermissionCheckContext,
  projectRoot: string,
  opts: Required<MemoryScopedAgentConfigOptions>,
  pinnedRoots: readonly ReservedMemoryRoot[],
  archiveRoots: readonly ReservedMemoryRoot[],
  owner?: ProjectMemoryOwner,
): string | undefined {
  const allowedRoots = [
    ...(opts.includeUserMemory ? [getUserAutoMemoryRoot()] : []),
    ...(opts.includeProjectMemory
      ? [getAutoMemoryRoot(projectRoot, owner)]
      : []),
  ].join(' or ');
  switch (ctx.toolName) {
    case ToolNames.SHELL:
      return opts.allowShell
        ? 'ManagedAutoMemory(run_shell_command: read-only only)'
        : 'ManagedAutoMemory(run_shell_command: disabled)';
    case ToolNames.READ_FILE:
      if (!opts.restrictReadsToMemoryPaths) return undefined;
      return `ManagedAutoMemory(read_file: only within ` + `${allowedRoots})`;
    case ToolNames.GREP:
      if (!opts.restrictReadsToMemoryPaths) return undefined;
      return `ManagedAutoMemory(grep_search: only within ` + `${allowedRoots})`;
    case ToolNames.LS:
      if (!opts.restrictReadsToMemoryPaths) return undefined;
      return (
        `ManagedAutoMemory(list_directory: only within ` + `${allowedRoots})`
      );
    case ToolNames.EDIT:
    case ToolNames.WRITE_FILE: {
      const resolvedCandidate = ctx.filePath
        ? realpathExistingOrNew(ctx.filePath)
        : undefined;
      const isAllowed = isAllowedResolvedMemoryPath(
        resolvedCandidate,
        projectRoot,
        opts,
        owner,
      );
      if (
        isAllowed &&
        opts.protectPinnedMemory &&
        isProtectedReservedMemoryPath(
          ctx.filePath,
          pinnedRoots,
          resolvedCandidate,
        )
      ) {
        return `ManagedAutoMemory(${ctx.toolName}: pinned memory is read-only)`;
      }
      if (
        isAllowed &&
        isProtectedReservedMemoryPath(
          ctx.filePath,
          archiveRoots,
          resolvedCandidate,
        )
      ) {
        return `ManagedAutoMemory(${ctx.toolName}: archived memory is read-only)`;
      }
      if (
        isAllowed &&
        opts.protectMemoryIndexes &&
        isManagedMemoryIndexPath(ctx.filePath, projectRoot, opts, owner)
      ) {
        return `ManagedAutoMemory(${ctx.toolName}: memory indexes are read-only)`;
      }
      return `ManagedAutoMemory(${ctx.toolName}: only within ${allowedRoots})`;
    }
    default:
      return undefined;
  }
}

export function createMemoryScopedAgentConfig(
  config: Config,
  projectRoot: string,
  options: MemoryScopedAgentConfigOptions = {},
  owner = config.getProjectMemoryOwner?.(),
): Config {
  const opts: Required<MemoryScopedAgentConfigOptions> = {
    allowShell: options.allowShell ?? false,
    bypassBaseAskForScopedPaths: options.bypassBaseAskForScopedPaths ?? false,
    includeProjectMemory: options.includeProjectMemory ?? true,
    includeUserMemory: options.includeUserMemory ?? true,
    protectMemoryIndexes: options.protectMemoryIndexes ?? false,
    protectPinnedMemory: options.protectPinnedMemory ?? false,
    restrictReadsToMemoryPaths: options.restrictReadsToMemoryPaths ?? false,
  };
  const pinnedRoots = opts.protectPinnedMemory
    ? createReservedMemoryRoots(
        projectRoot,
        AUTO_MEMORY_PINNED_DIRNAME,
        opts.includeProjectMemory,
        opts.includeUserMemory,
        owner,
      )
    : [];
  const archiveRoots = createReservedMemoryRoots(
    projectRoot,
    AUTO_MEMORY_ARCHIVE_DIRNAME,
    opts.includeProjectMemory,
    opts.includeUserMemory,
    owner,
  );
  const basePm = config.getPermissionManager?.();
  const disabledByCoreToolsAllowList = (toolName: string): boolean =>
    typeof basePm?.isToolDisabledByCoreToolsAllowList === 'function' &&
    basePm.isToolDisabledByCoreToolsAllowList(toolName);
  // Whether the one-shot deny this change lifts covers `toolName`: the
  // host's is the only deny that matches a call. Only such a write is
  // enabled here, so only there does the core tool allowlist apply to a
  // scoped tool; everywhere else the scope keeps its tools as before.
  const underHostDenyOnly = (toolName: string): boolean =>
    basePm != null &&
    (toolName === ToolNames.EDIT || toolName === ToolNames.WRITE_FILE) &&
    deniedByHostRulesOnly(basePm, { toolName });
  const scopedPm: MemoryScopedPermissionManager = {
    hasRelevantRules(ctx: PermissionCheckContext): boolean {
      return (
        isScopedTool(ctx.toolName, opts) || !!basePm?.hasRelevantRules(ctx)
      );
    },
    hasMatchingAskRule(ctx: PermissionCheckContext): boolean {
      return basePm?.hasMatchingAskRule(ctx) ?? false;
    },
    findMatchingDenyRule(ctx: PermissionCheckContext): string | undefined {
      const scoped = getScopedDenyRule(
        ctx,
        projectRoot,
        opts,
        pinnedRoots,
        archiveRoots,
        owner,
      );
      if (scoped) {
        return scoped;
      }
      return basePm?.findMatchingDenyRule(ctx);
    },
    listMatchingDenyRules(ctx: PermissionCheckContext) {
      const scoped = getScopedDenyRule(
        ctx,
        projectRoot,
        opts,
        pinnedRoots,
        archiveRoots,
        owner,
      );
      if (scoped) {
        return [
          {
            rule: { raw: scoped, toolName: ctx.toolName },
            scope: 'session' as const,
            hostAdded: false,
          },
        ];
      }
      return basePm?.listMatchingDenyRules(ctx) ?? [];
    },
    async evaluate(ctx: PermissionCheckContext): Promise<PermissionDecision> {
      const scopedDecision = await evaluateScopedDecision(
        ctx,
        projectRoot,
        opts,
        pinnedRoots,
        archiveRoots,
        owner,
      );
      if (!basePm) {
        return scopedDecision;
      }
      const baseDecision = basePm.hasRelevantRules(ctx)
        ? await basePm.evaluate(ctx)
        : 'default';
      // A one-shot run denies the write tools because it cannot prompt. That
      // deny stands in for a prompt a write inside the memory roots never
      // raises, so for such a write it is as good as absent — as long as it
      // is the only deny that matches.
      const overHostDeny =
        baseDecision === 'deny' &&
        (ctx.toolName === ToolNames.EDIT ||
          ctx.toolName === ToolNames.WRITE_FILE) &&
        deniedByHostRulesOnly(basePm, ctx);
      if (!overHostDeny) {
        return mergePermissionDecision(scopedDecision, baseDecision, opts);
      }
      // What still stops the write: the core tool allowlist, and a rule the
      // user configured that asks. The worker runs without prompts, so that
      // rule cannot be answered here; `main` blocks the same write.
      if (
        disabledByCoreToolsAllowList(ctx.toolName) ||
        basePm.hasMatchingAskRule(ctx)
      ) {
        return 'deny';
      }
      return scopedDecision;
    },
    async isToolEnabled(
      toolName: string,
      toolAliases?: readonly string[],
      mcpIdentity?: { serverName: string; serverToolName: string },
    ): Promise<boolean> {
      if (toolName === ToolNames.SHELL) {
        return opts.allowShell;
      }
      if (isScopedTool(toolName, opts)) {
        return !(
          underHostDenyOnly(toolName) && disabledByCoreToolsAllowList(toolName)
        );
      }
      if (basePm) {
        return basePm.isToolEnabled(toolName, toolAliases, mcpIdentity);
      }
      return true;
    },
    async getToolRegistrationStatus(
      toolName: string,
      toolAliases?: readonly string[],
      mcpIdentity?: { serverName: string; serverToolName: string },
    ): Promise<ToolRegistrationStatus> {
      if (toolName === ToolNames.SHELL) {
        return opts.allowShell ? 'registered' : 'disabled';
      }
      if (isScopedTool(toolName, opts)) {
        return underHostDenyOnly(toolName) &&
          disabledByCoreToolsAllowList(toolName)
          ? 'disabled'
          : 'registered';
      }
      if (basePm) {
        return typeof basePm.getToolRegistrationStatus === 'function'
          ? basePm.getToolRegistrationStatus(toolName, toolAliases, mcpIdentity)
          : Promise.resolve('registered' as ToolRegistrationStatus);
      }
      return 'registered';
    },
    isToolDisabledByCoreToolsAllowList(toolName: string): boolean {
      return disabledByCoreToolsAllowList(toolName);
    },
  };

  return deriveConfig(config, {
    getPermissionManager: () => scopedPm as unknown as PermissionManager,
    ...(owner && {
      getProjectRoot: () => projectRoot,
      getProjectMemoryOwner: () => owner,
    }),
    // Maintenance agents already carry the writer protocol; session routing
    // instructions must not replace access through their scoped file tools.
    getAutoMemoryPrompt: () => '',
  });
}
