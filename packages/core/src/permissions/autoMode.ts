/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * AUTO approval mode review filter for tool calls.
 *
 * Non-shell calls are auto-allowed unless they match an explicit `ask` rule,
 * target a protected configuration/hook path, or explicitly opt into review.
 * Shell-like calls (`run_shell_command`, `monitor`) need review unless an
 * existing read-only or explicit allow decision passes the shell guard.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Content } from '@google/genai';
import { formatAutoModeMessage } from './auto-mode-messages.js';
import type { TrustedUserAnswerSnapshot } from './trusted-user-answers.js';
import { ApprovalMode } from '../config/approval-mode.js';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { canUseAutoReads } from '../core/plan-execution-policy.js';
import {
  isStalePlanRead,
  type PermissionFlowResult,
} from '../core/permissionFlow.js';
import {
  getMemoryBaseDir,
  getUserAutoMemoryRoot,
  USER_AUTO_MEMORY_DIRNAME,
} from '../memory/paths.js';
import {
  getAllMemoryFilenames,
  LOCAL_CONTEXT_FILENAME,
} from '../utils/memory-constants.js';
import type { PermissionDeniedReason } from '../hooks/types.js';
export type { PermissionDeniedReason } from '../hooks/types.js';
import { ToolNames } from '../tools/tool-names.js';
import { inspectGlobPattern } from '../tools/glob-native.js';
import { getToolCallRepeatKey } from '../tools/tool-call-repeat-key.js';
import type {
  AnyToolInvocation,
  AutoModeFallbackConfirmation,
  ToolCallConfirmationDetails,
} from '../tools/tools.js';
import {
  hasShellSubstitution,
  normalizeMonitorCommand,
} from '../utils/shell-utils.js';
import { isSubpath, realpathNearestExisting } from '../utils/paths.js';
import { classifyShellCommandSafetyInDirectory } from '../utils/shellAstParser.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  classifyAction,
  sanitizeClassifierReason,
  type ClassifierResult,
} from './classifier.js';
import { MAX_TRANSCRIPT_MESSAGES } from './classifier-transcript.js';
import {
  consumePendingManualRetry,
  isDenialFallbackReason,
  recordAllow,
  recordBlock,
  recordUnavailable,
  shouldFallback,
  type AutoModeDenialState,
  type DenialFallbackReason,
} from './denialTracking.js';
import { extractLastUserPrompt } from './destructive-commands.js';
import {
  checkExecutableDestructiveCommand,
  collectShellCommandHeads,
  CREDENTIAL_DIRS,
  evaluateShellAutoReview,
  hasCredentialDirectory,
  hasExecutableGitAmend,
  hasProtectedShellWrite,
  hasUncertainShellGuardMatch,
  isNetworkPath,
  isRestrictedRead,
  isSensitiveCredentialOrSystemPath,
  QWEN_CREDENTIAL_FILES,
} from './auto-shell-review.js';
import type { PermissionCheckContext } from './types.js';
import { matchesRule } from './rule-parser.js';

const autoModeDebugLogger = createDebugLogger('AUTO_MODE');

const PROTECTED_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  ToolNames.EDIT,
  ToolNames.WRITE_FILE,
  ToolNames.NOTEBOOK_EDIT,
]);

const EXTERNAL_READ_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  ToolNames.READ_FILE,
  ToolNames.ZOOM_IMAGE,
  ToolNames.GREP,
  ToolNames.GLOB,
  ToolNames.LS,
]);

const SHELL_LIKE_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  ToolNames.SHELL,
  ToolNames.MONITOR,
]);

/** Built-in tools eligible to bypass classification while awaiting approval. */
export const SAFE_TOOL_ALLOWLIST: ReadonlySet<string> = new Set<string>([
  ToolNames.READ_FILE,
  ToolNames.ZOOM_IMAGE,
  ToolNames.GREP,
  ToolNames.GLOB,
  ToolNames.LS,
  ToolNames.LSP,
  ToolNames.TOOL_SEARCH,
  ToolNames.TODO_WRITE,
  ToolNames.STRUCTURED_OUTPUT,
  ToolNames.ASK_USER_QUESTION,
  ToolNames.EXIT_PLAN_MODE,
  ToolNames.ENTER_PLAN_MODE,
  ToolNames.CRON_LIST,
  ToolNames.TASK_STOP,
]);

export function isInSafeToolAllowlist(toolName: string): boolean {
  return SAFE_TOOL_ALLOWLIST.has(toolName);
}

/**
 * Predicate for whether the AUTO mode L5 branch should run for a given call.
 * Centralizes the rule "only when the session is in AUTO and the tool isn't
 * one that always needs direct user attention". Used by both the CLI
 * scheduler and the ACP Session path so they stay in sync.
 */
export function shouldRunAutoModeForCall(
  approvalMode: ApprovalMode,
  toolName: string,
): boolean {
  if (approvalMode !== ApprovalMode.AUTO) return false;
  if (toolName === ToolNames.ASK_USER_QUESTION) return false;
  if (toolName === ToolNames.EXIT_PLAN_MODE) return false;
  if (toolName === ToolNames.ENTER_PLAN_MODE) return false;
  return true;
}

/**
 * Leaf filenames protected from auto-approval because modifying them can
 * affect later execution. Includes Qwen Code Next's `DANGEROUS_FILES` and
 * Core's existing build and task configuration.
 */
const DANGEROUS_FILES: ReadonlySet<string> = new Set([
  '.gitconfig',
  '.gitmodules',
  '.bashrc',
  '.bash_profile',
  '.zshrc',
  '.zprofile',
  '.profile',
  '.ripgreprc',
  '.mcp.json',
  '.npmrc',
  'qwen.md',
  'agents.md',
  'qwen.local.md',
  'package.json',
  'makefile',
  'gnumakefile',
  '.justfile',
  'justfile',
  'taskfile.yaml',
  'taskfile.yml',
]);

/**
 * Directory segments protected from auto-approval. Aligned with Qwen Code
 * Next's `DANGEROUS_DIRECTORIES`.
 */
const DANGEROUS_DIRECTORIES: ReadonlySet<string> = new Set([
  '.git',
  '.vscode',
  '.idea',
  '.husky',
  '.qwen',
]);

/** Project runtime data directories that can use the ordinary write path. */
const SAFE_PROJECT_QWEN_SUBDIRS: ReadonlySet<string> = new Set([
  'worktrees',
  'memory',
  'agent-memory',
  'agent-memory-local',
  'plans',
]);

function normalizePathForAutoModePattern(filePath: string): string {
  return filePath.replace(/\\/g, '/').toLowerCase();
}

function trimPathSlashes(filePath: string): string {
  let start = 0;
  let end = filePath.length;
  while (start < end && filePath[start] === '/') start++;
  while (end > start && filePath[end - 1] === '/') end--;
  return filePath.slice(start, end);
}

function matchesConfiguredContextFile(normalizedPath: string): boolean {
  return [...getAllMemoryFilenames(), LOCAL_CONTEXT_FILENAME].some(
    (filename) => {
      const normalizedFilename = trimPathSlashes(
        normalizePathForAutoModePattern(filename),
      );
      if (!normalizedFilename) return false;
      return (
        normalizedPath === normalizedFilename ||
        normalizedPath.endsWith(`/${normalizedFilename}`)
      );
    },
  );
}

function isSafeProjectQwenSubpath(relativePath: string): boolean {
  if (!relativePath || relativePath === 'todo.md') return true;
  const segments = relativePath.split('/');
  if (segments.includes('..')) return false;
  const firstSegment = segments[0] ?? '';
  if (SAFE_PROJECT_QWEN_SUBDIRS.has(firstSegment)) return true;
  // Auto-memory files live under `.qwen/projects/<project-id>/memory/...`.
  if (/^projects\/[^/]+\/memory(?:\/|$)/.test(relativePath)) return true;
  return false;
}

/**
 * Normalized spellings of a root for prefix comparison, including the
 * single-leading-slash form `path.posix.normalize` produces from a UNC
 * candidate (`//server/share/...` -> `/server/share/...`).
 */
function normalizeRootVariants(candidates: Iterable<string>): string[] {
  const variants = new Set<string>();
  for (const candidate of candidates) {
    const normalized = normalizePathForAutoModePattern(candidate).replace(
      /\/+$/,
      '',
    );
    variants.add(normalized);
    variants.add(normalized.replace(/^\/{2,}/, '/'));
  }
  return [...variants];
}

let globalQwenPrefixesCacheKey: string | undefined;
let globalQwenPrefixesCache: string[] | undefined;

function getNormalizedGlobalQwenPrefixes(): string[] {
  const defaultGlobalQwen = path.resolve(os.homedir(), '.qwen');
  const globalQwen = Storage.getGlobalQwenDir();
  const cacheKey = `${defaultGlobalQwen}\0${globalQwen}`;
  if (
    globalQwenPrefixesCacheKey === cacheKey &&
    globalQwenPrefixesCache !== undefined
  ) {
    return globalQwenPrefixesCache;
  }

  const roots = new Set([defaultGlobalQwen, globalQwen]);
  const candidates = new Set(roots);
  for (const root of roots) {
    candidates.add(path.resolve(root));
    try {
      candidates.add(fs.realpathSync.native(root));
    } catch {
      // Configured global config dir may not exist yet; raw path still matters.
    }
  }

  const prefixes = normalizeRootVariants(candidates);
  globalQwenPrefixesCacheKey = cacheKey;
  globalQwenPrefixesCache = prefixes;
  return prefixes;
}

const QWEN_CREDENTIAL_FILE_PATTERN = new RegExp(
  `^(?:${[...QWEN_CREDENTIAL_FILES]
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')})(?:\\.[^/]*)?$`,
);

/**
 * Protected surfaces relative to a `.qwen` directory: configuration,
 * extensibility, credential, and team-memory paths that must never be
 * auto-approved, however the write was spelled.
 */
function isProtectedQwenSurface(relativePath: string): boolean {
  return (
    /^settings(?:\.[^/]*)?\.json(?:\.[^/]*)?$/.test(relativePath) ||
    /^qwen\.local\.md(?:\.[^/]*)?$/.test(relativePath) ||
    /^\.mcp\.json(?:\.[^/]*)?$/.test(relativePath) ||
    QWEN_CREDENTIAL_FILE_PATTERN.test(relativePath) ||
    /^mcp-oauth-tokens[^/]*\.json(?:\.[^/]*)?$/.test(relativePath) ||
    /^(rules|commands|agents|skills|hooks|fork-profiles|extensions|extension-versions|extension-store|workflows|team-memory|output-styles)(?:\/|$)/.test(
      relativePath,
    )
  );
}

function matchesGlobalQwenSurface(normalizedPath: string): boolean {
  for (const normalizedGlobalQwen of getNormalizedGlobalQwenPrefixes()) {
    const prefix = `${normalizedGlobalQwen}/`;
    if (normalizedPath === normalizedGlobalQwen) return true;
    if (!normalizedPath.startsWith(prefix)) continue;
    const relativePath = normalizedPath.slice(prefix.length);
    if (isProtectedQwenSurface(relativePath)) {
      return true;
    }
  }
  return false;
}

let userAutoMemoryRootsCacheKey: string | undefined;
let userAutoMemoryRootsCache: string[] | undefined;

/**
 * Normalized forms of the canonical user auto-memory root. The store lives
 * under the runtime memory base (`QWEN_CODE_MEMORY_BASE_DIR` when set, else
 * `QWEN_RUNTIME_DIR`, `advanced.runtimeOutputDir`, or the global Qwen dir
 * by default), so the exemption must follow `getUserAutoMemoryRoot()`
 * rather than assuming `~/.qwen/memories/`.
 */
function getNormalizedUserAutoMemoryRoots(): string[] {
  const memoryBaseDir = getMemoryBaseDir();
  const userAutoMemoryRoot = getUserAutoMemoryRoot();
  const cacheKey = `${memoryBaseDir}\0${userAutoMemoryRoot}`;
  if (
    userAutoMemoryRootsCacheKey === cacheKey &&
    userAutoMemoryRootsCache !== undefined
  ) {
    return userAutoMemoryRootsCache;
  }

  const roots = new Set([userAutoMemoryRoot]);
  // `path.join` collapses a UNC memory base's leading `//` on POSIX, so keep
  // a string-built root that preserves it for prefix comparison.
  const normalizedBase = normalizePathForAutoModePattern(memoryBaseDir);
  if (normalizedBase.startsWith('//')) {
    roots.add(
      `${normalizedBase.replace(/\/+$/, '')}/${USER_AUTO_MEMORY_DIRNAME}`,
    );
  }
  const candidates = new Set(roots);
  for (const root of roots) {
    candidates.add(path.resolve(root));
  }
  // Canonicalize the memory-base anchor, never the `memories` suffix
  // itself: realpath-ing the root would follow a `memories -> .qwen`
  // symlink and widen the exemption to the enclosing config directory.
  // Appending the dirname literally (mirroring getAutoMemoryTrustedAnchor)
  // keeps the root identical before and after the store is created, so
  // the cache cannot go stale when the first memory write creates it
  // behind a symlinked base.
  try {
    candidates.add(
      path.join(
        realpathNearestExisting(memoryBaseDir),
        USER_AUTO_MEMORY_DIRNAME,
      ),
    );
  } catch {
    // The raw/resolved roots above still cover direct spellings.
  }

  const normalizedRoots = normalizeRootVariants(candidates);
  userAutoMemoryRootsCacheKey = cacheKey;
  userAutoMemoryRootsCache = normalizedRoots;
  return normalizedRoots;
}

/**
 * A store root is exempt only while it still looks like the store: named
 * `memories` and not nested inside a protected `.qwen` surface, however
 * the root was spelled or resolved. `memories -> .qwen` resolves to the
 * config directory itself, `memories -> .qwen/skills/memories` (or
 * `.qwen/sub/skills/memories`, behind an intervening directory) would
 * exempt that protected subtree, and a runtime base spelled
 * `.qwen/skills` puts the store there directly; `other/.qwen/memories`
 * and `.qwen/runtime/memories` stay exempt.
 */
function isExemptResolvedStoreRoot(resolvedRoot: string): boolean {
  if (path.basename(resolvedRoot).toLowerCase() !== USER_AUTO_MEMORY_DIRNAME) {
    return false;
  }
  const segments = normalizePathForAutoModePattern(resolvedRoot).split('/');
  for (let i = 0; i < segments.length - 1; i++) {
    if (segments[i] !== '.qwen') continue;
    // Walk every suffix under the `.qwen` segment: an intervening
    // directory (`sub/skills/memories`) must not hide the protected
    // surface the root is nested in.
    for (let j = i + 1; j < segments.length - 1; j++) {
      if (isProtectedQwenSurface(`${segments.slice(j).join('/')}/`)) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Collapse `.` and empty segments (`./`, `//`) so those spellings of a
 * store path match the root like the plain spelling. `..` is left alone:
 * it can cross a symlink, so only kernel-order resolution may collapse it.
 */
function collapseDotAndEmptySegments(normalizedPath: string): string {
  const segments = normalizedPath
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.');
  const joined = segments.join('/');
  return normalizedPath.startsWith('/') ? `/${joined}` : joined;
}

/**
 * The user-level auto-memory store is an agent-writable runtime store, like
 * the project memory paths. Only the canonical runtime store is exempt: a
 * `.qwen/memories/` directory that is not the runtime store stays
 * protected, as do traversal out of the store and nested `.qwen` config
 * inside it.
 *
 * With `spelledThroughStore`, the write was spelled through the store but
 * resolving it landed outside the spelled root: the store root is a
 * symlink, or a link inside the store escapes it. Such targets are exempt
 * only while still inside a resolved root that still looks like the store
 * (see isExemptResolvedStoreRoot: `memories -> .qwen` resolves to the
 * config directory, so nothing through it is exempt) and avoiding every
 * protected config surface. Direct sibling writes never take that branch,
 * so a symlinked store cannot exempt paths beside it, and an escaping
 * inner link is classified by its target.
 */
function matchesUserAutoMemoryRoot(
  rawNormalizedPath: string,
  spelledThroughStore = false,
): boolean {
  const normalizedPath = collapseDotAndEmptySegments(rawNormalizedPath);
  const segments = normalizedPath.split('/');
  const hasTraversal = segments.includes('..');
  // The stricter relative check applies only where the plain spelled-root
  // judgement cannot already decide the resolved-root match: a target
  // reached through the store that carries no `.qwen` segment of its own
  // (the store symlinked outside any `.qwen` tree), or a candidate still
  // carrying `..`. Where both judgements apply, the plain one dominates.
  const strictRelativeCheck =
    spelledThroughStore && (hasTraversal || !segments.includes('.qwen'));
  const underRoot = (root: string, strict = false): boolean | undefined => {
    if (normalizedPath === root) return true;
    if (!normalizedPath.startsWith(`${root}/`)) return undefined;
    const relativePath = normalizedPath.slice(root.length + 1);
    if (relativePath.split('/').includes('.qwen')) return false;
    return !strict || !isProtectedQwenSurface(relativePath);
  };
  if (!hasTraversal) {
    for (const root of getNormalizedUserAutoMemoryRoots()) {
      // A spelled root can itself sit inside a protected surface (runtime
      // base `.qwen/skills`, or a base symlink resolving there); such a
      // root exempts nothing.
      if (!isExemptResolvedStoreRoot(root)) continue;
      const matched = underRoot(root);
      if (matched !== undefined) return matched;
    }
  }
  // A store symlinked into another `.qwen` tree (e.g.
  // `~/.qwen/memories -> ~/.dotfiles/.qwen/memories`) resolves beside the
  // spelled root, so its target is also a root — but only while the target
  // is still named like the store. `memories -> .qwen` must not turn the
  // enclosing config directory into an exempt root. Only paths carrying a
  // `.qwen` segment can need this, so ordinary writes skip the fs call;
  // writes spelled through the store always resolve it, exactly once.
  if (!spelledThroughStore && (hasTraversal || !segments.includes('.qwen'))) {
    return false;
  }
  const resolvedRoot = realpathNearestExisting(getUserAutoMemoryRoot());
  if (!isExemptResolvedStoreRoot(resolvedRoot)) return false;
  for (const root of normalizeRootVariants([resolvedRoot])) {
    const matched = underRoot(root, strictRelativeCheck);
    if (matched !== undefined) return matched;
  }
  return false;
}

function matchesDangerousPath(
  normalizedPath: string,
  spelledThroughStore: boolean,
): boolean {
  const segments = normalizedPath.split('/').filter(Boolean);
  if (segments.length === 0) return false;

  const leaf = segments[segments.length - 1]!;
  if (DANGEROUS_DIRECTORIES.has(leaf) || DANGEROUS_FILES.has(leaf)) {
    return true;
  }

  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i]!;
    if (segment === '.github' && segments[i + 1] === 'workflows') return true;
    if (!DANGEROUS_DIRECTORIES.has(segment)) continue;
    if (segment === '.qwen') {
      const relativePath = segments.slice(i + 1).join('/');
      if (isSafeProjectQwenSubpath(relativePath)) continue;
      if (matchesUserAutoMemoryRoot(normalizedPath, spelledThroughStore)) {
        continue;
      }
    }
    return true;
  }

  return false;
}

function getAutoModeWritePathCandidates(filePath: string): string[] {
  const normalizedPosix = path.posix.normalize(filePath.replace(/\\/g, '/'));
  const candidates = new Set<string>([filePath, normalizedPosix]);

  // Resolve dangling leaf symlinks and nearest existing ancestors too:
  // a broken link inside an exempt store pointing at a protected target
  // must be classified by its target, since the atomic writer follows
  // broken links. The raw candidates above stay, so `..` traversal in
  // the spelled path is still caught.
  candidates.add(realpathNearestExisting(filePath));

  // Keep an OS-semantics candidate too: realpath the file, or its
  // parent for a not-yet-created leaf, letting the kernel resolve `..`
  // after each symlink component (`alias/../settings.json` with
  // alias -> .qwen/sub lands in `.qwen`).
  try {
    candidates.add(fs.realpathSync.native(filePath));
  } catch {
    // Walk up to the nearest ancestor the kernel can resolve (keeping
    // any `..` in the spelled ancestor for it to resolve), then append
    // the not-yet-created remainder. The remainder leaf can itself be
    // a dangling symlink (`alias/../memories/x.md` where x.md points
    // out of the store), so follow it instead of appending literally.
    let dir = path.dirname(filePath);
    const remainder = [path.basename(filePath)];
    for (;;) {
      try {
        candidates.add(
          realpathNearestExisting(
            path.join(fs.realpathSync.native(dir), ...remainder),
          ),
        );
        break;
      } catch {
        const parent = path.dirname(dir);
        if (parent === dir) break;
        remainder.unshift(path.basename(dir));
        dir = parent;
      }
    }
  }

  return [...candidates];
}

/**
 * Whether the target a store-spelled write actually lands on is still
 * inside an exempt store root. The spelled candidate alone cannot
 * decide this: a link inside the store can point anywhere
 * (`memories/notes.md -> ~/.ssh/authorized_keys`), and no dangerous
 * directory/file list covers every sensitive target, so the exemption
 * follows the resolved bytes. A whole-store symlink stays exempt
 * because its resolved root is one of the roots checked here; a link
 * escaping the store, or landing in nested `.qwen` config, does not.
 */
function resolvedTargetStaysInExemptStore(filePath: string): boolean {
  const resolved = collapseDotAndEmptySegments(
    normalizePathForAutoModePattern(realpathNearestExisting(filePath)),
  );
  if (resolved.split('/').includes('..')) return false;
  const roots = new Set<string>();
  for (const root of getNormalizedUserAutoMemoryRoots()) {
    if (isExemptResolvedStoreRoot(root)) roots.add(root);
  }
  const resolvedRoot = realpathNearestExisting(getUserAutoMemoryRoot());
  if (isExemptResolvedStoreRoot(resolvedRoot)) {
    for (const root of normalizeRootVariants([resolvedRoot])) {
      roots.add(root);
    }
  }
  for (const root of roots) {
    if (resolved === root) return true;
    if (!resolved.startsWith(`${root}/`)) continue;
    const relativePath = resolved.slice(root.length + 1);
    if (!relativePath.split('/').includes('.qwen')) return true;
  }
  return false;
}

export function isAutoModeProtectedWritePath(filePath: string): boolean {
  // Whether the write as spelled traverses the user auto-memory store.
  // The raw spelling keeps any `..`, so traversal out of the store does
  // not count even though the posix-normalized candidate collapses it.
  const spelledThroughStore =
    !normalizePathForAutoModePattern(filePath).split('/').includes('..') &&
    matchesUserAutoMemoryRoot(
      normalizePathForAutoModePattern(
        path.posix.normalize(filePath.replace(/\\/g, '/')),
      ),
    );
  // Spelled through the store but landing outside it (an inner link
  // escaping to a target no dangerous-path list names): protected, so
  // review classifies the realized target instead of the spelling.
  if (spelledThroughStore && !resolvedTargetStaysInExemptStore(filePath)) {
    return true;
  }
  return getAutoModeWritePathCandidates(filePath).some((candidate) => {
    const normalized = normalizePathForAutoModePattern(candidate);
    return (
      matchesConfiguredContextFile(normalized) ||
      matchesGlobalQwenSurface(normalized) ||
      matchesDangerousPath(normalized, spelledThroughStore)
    );
  });
}

function isRestrictedWrite(target: string): boolean {
  return (
    isNetworkPath(target) ||
    hasCredentialDirectory(target) ||
    isSensitiveCredentialOrSystemPath(target)
  );
}

function readTargets(
  ctx: PermissionCheckContext,
  config: Config,
): { paths: string[]; sensitivePattern?: boolean } {
  const paths = ctx.filePath ? [ctx.filePath] : [];
  const glob = ctx.toolName === ToolNames.GLOB;
  if (!glob && ctx.toolName !== ToolNames.GREP) return { paths };
  const pattern = ctx.toolParams?.[glob ? 'pattern' : 'glob'];
  if (typeof pattern !== 'string') return { paths };
  if (isNetworkPath(pattern)) return { paths: [pattern] };
  const roots = ctx.filePath
    ? paths
    : config.getWorkspaceContext().getDirectories?.();
  const dirs = roots?.length ? roots : [config.getCwd()];
  const result = inspectGlobPattern(pattern, dirs, CREDENTIAL_DIRS);
  return {
    // Grep's glob filters entries within the search root, even for /-anchored filters.
    paths: glob ? [...new Set([...paths, ...result.paths])] : paths,
    sensitivePattern: result.sensitivePattern,
  };
}

function externalWritePermission(
  file: string,
  config: Config,
): 'allow' | 'ask' | 'review' {
  if (isRestrictedWrite(file)) return 'ask';
  const target = realpathNearestExisting(file);
  if (isRestrictedWrite(target)) return 'ask';

  // The project's scratch root can itself be below .qwen. Only exempt
  // that prefix, never a settings or hook path nested under it.
  const scratch = config.storage?.getProjectTempDir?.();
  if (scratch && isSubpath(scratch, file)) {
    const runtime = config.storage.getRuntimeBaseDir();
    const canonical = path.join(
      realpathNearestExisting(runtime),
      path.relative(runtime, scratch),
    );
    if (!isSubpath(canonical, target)) return 'ask';
    for (const relative of [
      path.relative(scratch, file),
      path.relative(canonical, target),
    ]) {
      const normalized = normalizePathForAutoModePattern(relative);
      if (
        matchesDangerousPath(normalized, false) ||
        matchesConfiguredContextFile(normalized)
      )
        return 'ask';
    }
    return 'allow';
  }
  if (
    isAutoModeProtectedWritePath(file) ||
    isAutoModeProtectedWritePath(target)
  )
    return 'ask';
  const roots =
    process.platform === 'win32' ? [os.tmpdir()] : [os.tmpdir(), '/tmp'];
  return roots.some((root) => {
    const directory = realpathNearestExisting(root);
    return (
      path.isAbsolute(root) &&
      directory !== path.parse(directory).root &&
      directory !== realpathNearestExisting(os.homedir()) &&
      isSubpath(directory, target)
    );
  })
    ? 'allow'
    : 'review';
}

/**
 * Returns true when `classifyAllShell` is enabled and the tool is a
 * shell-like tool (Bash/Monitor). Used to force all shell commands
 * through the classifier even when they would otherwise skip review.
 */
export function shouldClassifyAllShellForAutoMode(
  toolName: string,
  config: Config,
): boolean {
  if (!SHELL_LIKE_TOOL_NAMES.has(toolName)) return false;
  return config.getAutoModeSettings()?.classifyAllShell === true;
}

/**
 * Returns true when an L4 `allow` verdict must still pass through the AUTO
 * classifier because it targets a protected path.
 */
export function shouldForceAutoModeReviewForAllow(
  ctx: PermissionCheckContext,
  cwdFallback = process.cwd(),
): boolean {
  if (
    PROTECTED_WRITE_TOOL_NAMES.has(ctx.toolName) &&
    ctx.filePath &&
    isAutoModeProtectedWritePath(ctx.filePath)
  ) {
    return true;
  }

  if (!SHELL_LIKE_TOOL_NAMES.has(ctx.toolName) || !ctx.command) return false;

  const command =
    ctx.toolName === ToolNames.MONITOR
      ? normalizeMonitorCommand(ctx.command).safetyCommand
      : ctx.command;
  const cwd = ctx.cwd ?? cwdFallback;
  return hasProtectedShellWrite(command, cwd, isAutoModeProtectedWritePath);
}

// A generic allow or a query-looking argument does not name a trusted operation.
function hasAuthorizedQuery(config: Config, command: string): boolean {
  const rules = config.getPermissionManager?.()?.listRules?.() ?? [];
  return rules.some(({ type, rule }) => {
    const prefix = rule.specifier;
    if (
      type !== 'allow' ||
      rule.trustGated ||
      rule.toolParamMatchers?.length ||
      !prefix ||
      !/^[\w.-]+(?: +[\w-]+)+$/.test(prefix) ||
      !(command === prefix || command.startsWith(prefix + ' ')) ||
      !matchesRule(rule, ToolNames.SHELL, command)
    )
      return false;
    if (/ --(?:help|version|capabilities)$/.test(prefix))
      return command === prefix;
    if (
      !/ (?:--poll|--status|get|list|column-list|list-types|search|describe|show|status|poll|search (?:tables|entity))$/.test(
        prefix,
      )
    )
      return false;
    // One identifier and simple selector/value pairs, never another verb.
    return /^(?: +\w[\w.:-]*)?(?: +--(?:project|table|schema|database|catalog|column|name|id|limit|offset|page|region|format|query)(?:=| +)\w[\w.:-]*)*$/.test(
      command.slice(prefix.length),
    );
  });
}

function isSandboxedTask(
  config: Config,
  command: string,
  cwd: string,
): boolean {
  const sandbox = config.getShellExecutionSandbox?.();
  if (sandbox?.network !== 'closed' || sandbox.enforcement !== 'full')
    return false;
  return (
    /^(?:(?:npm|pnpm|yarn) (?:run )?(?:build|test)|cargo (?:test|build|check)|go (?:test|build)|pytest|(?:python3?|node) (?:\.\/)?[\w][\w./-]*\.(?:py|m?js))(?: +[\w./=-]+)*$/.test(
      command,
    ) &&
    !command.includes('..') &&
    isSubpath(sandbox.workspace, realpathNearestExisting(cwd))
  );
}

export async function shouldRequireAutoModeReviewForAllow(
  invocation: Pick<AnyToolInvocation, 'requiresAutoReviewOnAllow'>,
  ctx: PermissionCheckContext,
  toolName: string,
  config: Config,
  pmExplicitAllow = false,
): Promise<boolean> {
  if (invocation.requiresAutoReviewOnAllow?.() === true) {
    return true;
  }

  if (!SHELL_LIKE_TOOL_NAMES.has(toolName)) {
    return shouldForceAutoModeReviewForAllow(ctx);
  }
  return requiresShellReview(ctx, toolName, config, pmExplicitAllow);
}

async function requiresShellReview(
  ctx: PermissionCheckContext,
  toolName: string,
  config: Config,
  pmExplicitAllow: boolean,
): Promise<boolean> {
  if (!ctx.command) return true;
  const cwd = ctx.cwd ?? config.getCwd();
  if (
    ctx.cwd &&
    isRestrictedRead(cwd) &&
    !config.getWorkspaceContext().isPathWithinWorkspace(cwd)
  ) {
    return true;
  }
  const command =
    toolName === ToolNames.MONITOR
      ? normalizeMonitorCommand(ctx.command).safetyCommand
      : ctx.command;
  const safety = await classifyShellCommandSafetyInDirectory(command, cwd);
  const readOnly = safety === 'read-only';
  if (!readOnly) {
    const auto = config.getApprovalMode?.() === ApprovalMode.AUTO;
    if (
      toolName !== ToolNames.SHELL ||
      !canUseAutoReads(config, toolName) ||
      !config.isTrustedFolder?.() ||
      isNetworkPath(cwd) ||
      (!auto && safety === 'write')
    )
      return true;
    const task = auto && isSandboxedTask(config, command, cwd);
    if (!task && !(pmExplicitAllow && hasAuthorizedQuery(config, command)))
      return true;
  }
  const review = await evaluateShellAutoReview({
    toolName,
    command: ctx.command,
    cwd,
    risk: ctx.toolParams?.['risk'] === true,
    explicitAllow: readOnly && pmExplicitAllow,
    classifyAllShell: shouldClassifyAllShellForAutoMode(toolName, config),
    isProtectedWritePath: isAutoModeProtectedWritePath,
    isPathWithinWorkspace: (target) =>
      config.getWorkspaceContext().isPathWithinWorkspace(target),
  });
  return review.shouldReview;
}

export async function confirmAutomaticReviewOnAllow(
  config: Config,
  invocation: AnyToolInvocation,
  signal: AbortSignal,
  flow?: PermissionFlowResult,
): Promise<'confirmed' | 'cancelled' | 'mode-changed' | 'requires-human'> {
  if (flow && isStalePlanRead(config, flow)) return 'mode-changed';
  if (invocation.requiresAutoReviewOnAllow?.() !== true) return 'confirmed';
  const mode = flow?.planAutoReview
    ? ApprovalMode.AUTO
    : config.getApprovalMode();
  if (mode !== ApprovalMode.AUTO && mode !== ApprovalMode.YOLO) {
    return 'mode-changed';
  }
  const confirmation = await invocation.getConfirmationDetails(signal);
  if (signal.aborted) return 'cancelled';
  if (flow && isStalePlanRead(config, flow)) return 'mode-changed';
  const liveMode = flow?.planAutoReview
    ? ApprovalMode.AUTO
    : config.getApprovalMode();
  if (liveMode !== ApprovalMode.AUTO && liveMode !== ApprovalMode.YOLO) {
    return 'mode-changed';
  }
  if (invocation.requiresUserInteraction?.()) return 'requires-human';
  await confirmation.onAutoConfirm?.(liveMode);
  return signal.aborted ? 'cancelled' : 'confirmed';
}

// ─── Top-level orchestrator ───────────────────────────────────────────────

/**
 * Unified decision returned by {@link evaluateAutoMode}.
 *
 * `via` records which layer produced the verdict; for `'classifier'` calls
 * the additional `shouldBlock`, `reason`, and `unavailable` fields surface
 * the classifier's verdict to the scheduler / UI / denialTracking.
 */
export type AutoModeDecision =
  | { via: 'fast-path:non-shell' }
  | { via: 'fast-path:shell' }
  | { via: 'blocked:destructive-command'; reason: string }
  | {
      via: 'classifier';
      shouldBlock: boolean;
      reason: string;
      unavailable: boolean;
      stage: ClassifierResult['stage'];
      durationMs: number;
    }
  | {
      via: 'fallback';
      reason: FallbackToAskReason;
      /**
       * A deterministic floor only a human can confirm; a `PermissionRequest`
       * hook answering `allow` must not waive it.
       */
      requiresHumanDecision?: boolean;
      /**
       * The approval-dialog explanation. The scheduler records an
       * `autoModeFallback` (and hides "always allow") only when one is present.
       */
      message?: string;
    };

/**
 * Reasons AUTO mode itself is unavailable before a per-call decision can run.
 * Kept distinct from per-call fallback and classifier-denial reasons.
 */
export type AutoModeUnavailableReason =
  | 'circuit-breaker'
  | 'disabled'
  | 'policy';

/**
 * Reasons a call falls through to manual approval even though AUTO mode is on.
 * This is not a denial: the user may still approve the pending request.
 */
export type FallbackToAskReason =
  | 'safety_check'
  | 'ask_rule'
  | 'plan_mode_floor'
  | 'org_ask_ceiling'
  | 'classifier_unavailable'
  | 'external_write'
  | 'external_read'
  | 'external_directory'
  | DenialFallbackReason;

/** Outcome of {@link applyAutoModeDecision}. */
export type AutoModeOutcome =
  | { kind: 'approved' }
  | {
      kind: 'blocked';
      errorMessage: string;
      reason: PermissionDeniedReason;
    }
  | {
      kind: 'fallback';
      reason: FallbackToAskReason;
      message?: string;
      detail?: string;
      /**
       * Set when a deterministic security floor escalated rather than the
       * classifier. The confirmation must be given by a human, so a
       * `PermissionRequest` hook `allow` must not waive it — `hideAlwaysAllow`
       * is not enough, since that suppresses persisted allow rules rather than
       * programmatic approval.
       */
      requiresHumanDecision?: boolean;
    };

/** Stable identity for an AUTO-mode action within its filesystem context. */
export function getAutoModeActionFingerprint(
  toolName: string,
  toolParams: Record<string, unknown>,
  cwd: string,
): string {
  return getToolCallRepeatKey(toolName, { cwd, toolParams });
}

/** Resolve a fallback without consuming its one-shot retry yet. */
export function prepareAutoModeFallback(
  config: Config,
  actionFingerprint: string,
): {
  denialState: AutoModeDenialState;
  fallback: ReturnType<typeof shouldFallback>;
} {
  const denialState = config.getAutoModeDenialState();
  const fallback = shouldFallback(denialState, actionFingerprint);
  return { denialState, fallback };
}

/**
 * Apply an AUTO decision and denial-tracking update. Shared by the scheduler
 * and ACP paths; callers still handle their integration-specific responses.
 */
export function applyAutoModeDecision(
  decision: AutoModeDecision,
  config: Config,
  denialState: AutoModeDenialState,
  actionFingerprint?: string,
): AutoModeOutcome {
  switch (decision.via) {
    case 'fast-path:non-shell':
    case 'fast-path:shell':
      config.setAutoModeDenialState(
        recordAllow(denialState, actionFingerprint),
      );
      return { kind: 'approved' };
    case 'blocked:destructive-command': {
      const blockedState = recordBlock(denialState, actionFingerprint);
      const fallback = shouldFallback(blockedState);
      const sanitizedReason = sanitizeClassifierReason(decision.reason);
      if (fallback.fallback) {
        config.setAutoModeDenialState(consumePendingManualRetry(blockedState));
        autoModeDebugLogger.warn(
          `Auto mode: destructive-command guard escalated to manual approval (${fallback.reason}): ${sanitizedReason}`,
        );
        return {
          kind: 'fallback',
          reason: fallback.reason,
          detail: sanitizedReason,
          message: formatAutoModeMessage(fallback.reason, sanitizedReason),
          requiresHumanDecision: true,
        };
      }
      config.setAutoModeDenialState(blockedState);
      return {
        kind: 'blocked',
        errorMessage: `${sanitizedReason}\n${AUTO_MODE_DESTRUCTIVE_DENIAL_GUIDANCE}`,
        reason: 'classifier_blocked',
      };
    }
    case 'classifier':
      if (decision.shouldBlock) {
        if (decision.unavailable) {
          config.setAutoModeDenialState(recordUnavailable(denialState));
          return {
            kind: 'fallback',
            reason: 'classifier_unavailable',
            detail: decision.reason,
            message: formatClassifierUnavailableFallbackMessage(decision),
          };
        }
        const blockedState = recordBlock(denialState, actionFingerprint);
        const fallback = shouldFallback(blockedState);
        if (fallback.fallback) {
          config.setAutoModeDenialState(
            consumePendingManualRetry(blockedState),
          );
          return {
            kind: 'fallback',
            reason: fallback.reason,
            detail: decision.reason,
            message: formatAutoModeMessage(fallback.reason, decision.reason),
          };
        }
        config.setAutoModeDenialState(blockedState);
        return {
          kind: 'blocked',
          errorMessage: formatClassifierBlockMessage(decision),
          reason: 'classifier_blocked',
        };
      }
      config.setAutoModeDenialState(
        recordAllow(denialState, actionFingerprint),
      );
      return { kind: 'approved' };
    case 'fallback': {
      if (
        actionFingerprint !== undefined &&
        denialState.pendingManualRetryFingerprint === actionFingerprint
      ) {
        config.setAutoModeDenialState(consumePendingManualRetry(denialState));
      }
      if (
        decision.reason === 'external_write' ||
        decision.reason === 'external_read' ||
        decision.reason === 'external_directory'
      ) {
        return {
          kind: 'fallback',
          reason: decision.reason,
          message: formatAutoModeMessage(decision.reason),
        };
      }
      const message =
        decision.message ??
        (isDenialFallbackReason(decision.reason)
          ? formatAutoModeMessage(decision.reason)
          : undefined);
      return {
        kind: 'fallback',
        reason: decision.reason,
        ...(decision.requiresHumanDecision
          ? { requiresHumanDecision: true }
          : {}),
        ...(message ? { message } : {}),
      };
    }
    default: {
      const _exhaustive: never = decision;
      // Make unexpected JS/interop values visible at runtime.
      autoModeDebugLogger.error(
        `Auto mode: unrecognised decision.via "${(decision as { via: string }).via}" — falling through to manual approval`,
      );
      void _exhaustive;
      return { kind: 'fallback', reason: 'safety_check' };
    }
  }
}

export function shouldFirePermissionDeniedForAutoMode(
  decision: AutoModeDecision,
  outcome: AutoModeOutcome,
): decision is Extract<AutoModeDecision, { via: 'classifier' }> {
  return (
    decision.via === 'classifier' &&
    decision.shouldBlock &&
    !decision.unavailable &&
    (outcome.kind === 'blocked' ||
      (outcome.kind === 'fallback' &&
        (outcome.reason === 'consecutive_block' ||
          outcome.reason === 'total_denial')))
  );
}

export function getAutoModePermissionDeniedReason(
  decision: Extract<AutoModeDecision, { via: 'classifier' }>,
): PermissionDeniedReason {
  return decision.unavailable ? 'classifier_unavailable' : 'classifier_blocked';
}

/**
 * Trailing guidance appended to classifier policy-denial tool results.
 * Centralised so the policy boundary (no equivalent-path workarounds, with an
 * exact-action retry available for manual review) stays in sync with the main
 * system prompt's Denied Tool Calls rule.
 */
export const AUTO_MODE_DENIAL_GUIDANCE =
  'Do not try to complete the denied action through another tool, shell indirection, generated script, alias, symlink, config change, hook, command file, MCP configuration, encoded payload, or equivalent path. To request manual approval for this exact action, retry the same tool call without changing its arguments. You may continue with unrelated safe work or a genuinely safer alternative that does not accomplish the denied action.';

const AUTO_MODE_DESTRUCTIVE_DENIAL_GUIDANCE =
  'Do not try to complete the denied action through another tool, shell indirection, generated script, alias, symlink, config change, hook, command file, MCP configuration, encoded payload, or equivalent path. If this action is required, stop and ask the user for explicit approval. You may continue with unrelated safe work or a genuinely safer alternative that does not accomplish the denied action.';

export function formatClassifierUnavailableFallbackMessage(
  decision: Extract<AutoModeDecision, { via: 'classifier' }>,
): string {
  return formatAutoModeMessage('classifier_unavailable', decision.reason);
}

export function decorateAutoModeFallbackConfirmation(
  confirmation: ToolCallConfirmationDetails,
  reason: AutoModeFallbackConfirmation['reason'],
  message: string,
  detail?: string,
  sessionMode?: ApprovalMode,
): ToolCallConfirmationDetails {
  const inPlan = sessionMode === ApprovalMode.PLAN;
  return {
    ...confirmation,
    ...(confirmation.type === 'ask_user_question'
      ? {}
      : { hideAlwaysAllow: true }),
    autoModeFallback: {
      reason,
      message:
        inPlan && reason === 'classifier_unavailable'
          ? formatAutoModeMessage(reason, detail, inPlan)
          : message,
      ...(inPlan && { inPlan: true }),
      ...(detail && { detail }),
    },
  } as ToolCallConfirmationDetails;
}

export function decorateClassifierUnavailableConfirmation(
  confirmation: ToolCallConfirmationDetails,
  message: string,
): ToolCallConfirmationDetails {
  return decorateAutoModeFallbackConfirmation(
    confirmation,
    'classifier_unavailable',
    message,
  );
}

/**
 * Build the tool-error message the scheduler / ACP session returns when the
 * classifier supplies a policy block. Keeping it here gives both paths the
 * same denial guidance.
 *
 * Callers are responsible for only invoking this on classifier verdicts —
 * `decision.via === 'classifier'` with `decision.shouldBlock === true`.
 */
export function formatClassifierBlockMessage(
  decision: Extract<AutoModeDecision, { via: 'classifier' }>,
): string {
  return `Blocked by auto mode policy: ${decision.reason}\n${AUTO_MODE_DENIAL_GUIDANCE}`;
}

export interface EvaluateAutoModeInput {
  ctx: PermissionCheckContext;
  hasSessionAccess?: (target: string) => Promise<boolean>;
  /** True when a user-provided `permissions.ask` rule matched this call. */
  pmForcedAsk: boolean;
  /** True when the tool invocation explicitly requires AUTO classifier review. */
  forceReview?: boolean;
  /** Raw tool params (forwarded to the classifier). */
  toolParams: Record<string, unknown>;
  /** Main session message history. */
  messages: readonly Content[];
  /** Session-scoped host-confirmed answers aligned to the same history read. */
  trustedUserAnswers?: TrustedUserAnswerSnapshot;
  config: Config;
  signal: AbortSignal;
  /**
   * When present, the L5.3 classifier is skipped and a call that requires
   * review resolves to `{ via: 'fallback', reason: skipClassifierReason }`.
   */
  skipClassifierReason?: DenialFallbackReason;
}

function isMcpToolCall(ctx: PermissionCheckContext): boolean {
  return ctx.mcpIdentity !== undefined || ctx.toolName.startsWith('mcp__');
}

export function recordAutoModeAllow(
  config: Config,
  toolName: string,
  toolParams: Record<string, unknown>,
): void {
  const actionFingerprint = getAutoModeActionFingerprint(
    toolName,
    toolParams,
    config.getCwd(),
  );
  config.setAutoModeDenialState(
    recordAllow(config.getAutoModeDenialState(), actionFingerprint),
  );
}

export function prepareAutoModeEvaluation(
  config: Config,
  toolName: string,
  toolParams: Record<string, unknown>,
): {
  actionFingerprint: string;
  denialState: AutoModeDenialState;
  fallback: ReturnType<typeof shouldFallback>;
  messages: readonly Content[];
  trustedUserAnswers: TrustedUserAnswerSnapshot;
} {
  const actionFingerprint = getAutoModeActionFingerprint(
    toolName,
    toolParams,
    config.getCwd(),
  );
  const { denialState, fallback } = prepareAutoModeFallback(
    config,
    actionFingerprint,
  );
  const llmClient = config.getLlmClient?.();
  return {
    actionFingerprint,
    denialState,
    fallback,
    messages: llmClient?.getHistoryTail(MAX_TRANSCRIPT_MESSAGES, false) ?? [],
    trustedUserAnswers: llmClient?.getTrustedUserAnswers?.() ?? [],
  };
}

/**
 * Resolve a tool call still awaiting approval in AUTO mode.
 * - Allowlisted built-ins and routine local writes can skip review.
 *   Pending MCP calls and tools that opt into review use the classifier.
 * - Shell-like calls (`run_shell_command`, `monitor`) preserve deterministic
 *   destructive-command and `git commit --amend` guards on executable heads
 *   before the classifier evaluates the pending command.
 * - Explicit `permissions.ask` rules fall back to manual confirmation.
 * - Only calls requiring review consult the denial fallback / LLM classifier.
 */
export async function evaluateAutoMode(
  input: EvaluateAutoModeInput,
): Promise<AutoModeDecision> {
  if (!SHELL_LIKE_TOOL_NAMES.has(input.ctx.toolName)) {
    if (input.pmForcedAsk) {
      return { via: 'fallback', reason: 'ask_rule' };
    }
    const filePath = PROTECTED_WRITE_TOOL_NAMES.has(input.ctx.toolName)
      ? input.ctx.filePath
      : undefined;
    const auto = input.config.getApprovalMode?.() === ApprovalMode.AUTO;
    let allowWrite = false;
    if (filePath) {
      const granted =
        input.config.getWorkspaceContext().isPathWithinWorkspace(filePath) ||
        (await input.hasSessionAccess?.(filePath));
      if (granted) {
        allowWrite = !isAutoModeProtectedWritePath(filePath);
      } else {
        const permission = auto
          ? externalWritePermission(filePath, input.config)
          : 'ask';
        if (permission === 'ask') {
          return { via: 'fallback', reason: 'external_write' };
        }
        allowWrite = permission === 'allow';
      }
    }
    if (EXTERNAL_READ_TOOL_NAMES.has(input.ctx.toolName)) {
      const allowRead = canUseAutoReads(input.config, input.ctx.toolName);
      const { paths, sensitivePattern } = readTargets(input.ctx, input.config);
      for (const target of paths) {
        if (
          (!allowRead || sensitivePattern || isRestrictedRead(target)) &&
          !input.config.getWorkspaceContext().isPathWithinWorkspace(target) &&
          !(await input.hasSessionAccess?.(target))
        ) {
          return { via: 'fallback', reason: 'external_read' };
        }
      }
    }
    if (
      !input.forceReview &&
      !isMcpToolCall(input.ctx) &&
      (isInSafeToolAllowlist(input.ctx.toolName) || allowWrite)
    ) {
      return { via: 'fast-path:non-shell' };
    }
  } else if (input.ctx.command) {
    const command =
      input.ctx.toolName === ToolNames.MONITOR
        ? normalizeMonitorCommand(input.ctx.command).safetyCommand
        : input.ctx.command;
    const collected = await collectShellCommandHeads(command);
    const userPrompt = extractLastUserPrompt(input.messages) ?? '';
    const destructiveResult = checkExecutableDestructiveCommand(
      collected,
      userPrompt,
    );
    if (destructiveResult?.blocked) {
      return {
        via: 'blocked:destructive-command',
        reason: destructiveResult.reason,
      };
    }
    if (hasExecutableGitAmend(collected)) {
      return {
        via: 'fallback',
        reason: 'safety_check',
        requiresHumanDecision: true,
        message: formatAutoModeMessage('safety_check'),
      };
    }
    if (
      collected.uncertainGuardInputs.length > 0 &&
      hasUncertainShellGuardMatch(
        collected.uncertainGuardInputs,
        command,
        input.ctx.cwd ?? input.config.getCwd(),
        userPrompt,
      )
    ) {
      return {
        via: 'fallback',
        reason: 'safety_check',
        requiresHumanDecision: true,
        message:
          'AUTO could not verify which parts of this shell command execute.',
      };
    }
    if (input.pmForcedAsk) {
      return { via: 'fallback', reason: 'ask_rule' };
    }
    if (
      input.ctx.toolName === ToolNames.SHELL &&
      !input.forceReview &&
      !isMcpToolCall(input.ctx) &&
      canUseAutoReads(input.config, input.ctx.toolName) &&
      (input.ctx.cwd || input.config.getShellExecutionSandbox?.()) &&
      !isNetworkPath(input.ctx.cwd ?? input.config.getCwd()) &&
      !hasShellSubstitution(command) &&
      !(await requiresShellReview(
        { ...input.ctx, toolParams: input.toolParams },
        input.ctx.toolName,
        input.config,
        false,
      ))
    )
      return { via: 'fast-path:shell' };
    if (
      input.ctx.cwd &&
      !input.config
        .getWorkspaceContext()
        .isPathWithinWorkspace(input.ctx.cwd) &&
      !(await input.hasSessionAccess?.(input.ctx.cwd))
    ) {
      return { via: 'fallback', reason: 'external_directory' };
    }
  } else if (input.pmForcedAsk) {
    return { via: 'fallback', reason: 'ask_rule' };
  } else if (
    input.ctx.cwd &&
    !input.config.getWorkspaceContext().isPathWithinWorkspace(input.ctx.cwd) &&
    !(await input.hasSessionAccess?.(input.ctx.cwd))
  ) {
    return { via: 'fallback', reason: 'external_directory' };
  }

  // Caller (scheduler) has detected an armed fallback state; surface that
  // so the call drops to manual approval instead of burning a classifier
  // request that would deepen the denial streak.
  if (input.skipClassifierReason) {
    return { via: 'fallback', reason: input.skipClassifierReason };
  }

  input.signal.throwIfAborted();
  const classify = () =>
    classifyAction({
      toolName: input.ctx.toolName,
      toolParams: input.toolParams,
      messages: input.messages,
      trustedUserAnswers: input.trustedUserAnswers,
      config: input.config,
      signal: input.signal,
    });
  const health = input.config.getClassifierHealth?.();
  const result = await (health ? health.review(classify) : classify());
  input.signal.throwIfAborted();
  if (!result) {
    return {
      via: 'fallback',
      reason: 'classifier_unavailable',
      message: formatAutoModeMessage('classifier_unavailable'),
    };
  }

  return {
    via: 'classifier',
    shouldBlock: result.shouldBlock,
    reason: result.reason,
    unavailable: result.unavailable === true,
    stage: result.stage,
    durationMs: result.durationMs,
  };
}
