/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  loadJitSubdirectoryMemory,
  concatenateInstructions,
  getGlobalMemoryPaths,
  getEnvironmentMemoryPaths,
  readMemoryMdFiles,
  categorizeAndConcatenate,
  filterExcludedMemoryPaths,
  isAgentsMdExcluded,
  isRuleMemoryPath,
  isRulePathInSources,
  loadRuleMetadata,
  type RuleFrontmatterMetadata,
  resolveExcludePatterns,
  extractFrontmatterGlobs,
  getEnvironmentModelDecisionRuleEntries,
  getUserModelDecisionRuleEntries,
  type MemoryFileContent,
  type FailedMemoryFileInfo,
  deduplicatePathsByFileIdentity,
  getLargeMemoryFiles,
  getFailedMemoryFiles,
  getProjectRuleBaseDirectory,
  loadRuleFileStates,
  loadStaticMemoryFileStates,
  renderModelDecisionRuleEntries,
  type RuleFileState,
  type StaticMemoryFileState,
} from '../utils/memoryDiscovery.js';
import type {
  BlockedExternalImport,
  FailedImport,
} from '../utils/memoryImportProcessor.js';
import type { Config } from '../config/config.js';
import type { ContextMemoryEntry } from '../context-usage/types.js';
import { resolveWorktreeResourcePath } from '../services/worktree/pathIdentity.js';
import { coreEvents, CoreEvent } from '../utils/events.js';
import { runLogger } from '../utils/runLogger.js';
import { renderUserMemory } from '../prompts/snippets.js';
import { HookEventName, type InstructionsLoadReason } from '../hooks/types.js';
import { OutputFormat } from '../output/types.js';
import {
  getAgentsMdSizePolicy,
  onAgentsMdSizePolicyChanged,
} from '../config-service/features/agentsMdSizePolicy.js';
import {
  measureAgentsMdSize,
  evaluateAgentsMdSize,
  type AgentsMdSizeSnapshot,
} from '../utils/agentsMdSize.js';
import {
  PROJECT_INSTRUCTION_LIMITS,
  PROJECT_INSTRUCTION_TOTAL_BYTES,
  formatInstructionReadHint,
  markProjectInstructionBytes,
  markProjectRuleRoots,
  truncateInstructionContent,
  type ProjectInstructionBytes,
  type ProjectInstructionKind,
} from '../utils/projectInstructionBudget.js';
import { getScopedAutoMemoryDirs } from '../memory/structured-memory-store.js';
import {
  loadScopedMemoryIndexFileStates,
  renderScopedMemoryIndexEntries,
  type ScopedMemoryIndexFileState,
} from '../memory/memory-index.js';
import * as path from 'node:path';
import type { Message } from '../protocol/transcript/message.js';
import { normalizePath } from '../utils/paths.js';
import { raceWithAbortSignal } from '../utils/abort-race.js';
import { inferEntrySurface } from '../config/entry-surface.js';

/**
 * Resolves the effective load reason and optional globs for a memory file.
 * Files with `paths:` frontmatter use 'path_glob_match'; others use the fallback.
 */
function resolveLoadReason(
  content: string | null | undefined,
  fallback: InstructionsLoadReason,
): { loadReason: InstructionsLoadReason; globs?: string[] } {
  const globs = content ? extractFrontmatterGlobs(content) : undefined;
  return globs
    ? { loadReason: 'path_glob_match', globs }
    : { loadReason: fallback };
}

/** Optional observation supplied by the caller; memory owns no startup/logging policy. */
type MemoryOperationObserver = <T>(
  name: string,
  action: () => Promise<T>,
) => Promise<T>;

const runMemoryOperation: MemoryOperationObserver = (_name, action) => action();

interface MemoryPathSet {
  global: string[];
  plugin: string[];
  project: string[];
  local: string[];
  projectRuleRoots?: readonly string[];
}

function appendOmittedInstructionHints(
  content: string,
  paths: readonly string[],
  omittedPaths: ReadonlySet<string>,
): string {
  const omitted = paths.filter((filePath) => omittedPaths.has(filePath));
  if (omitted.length === 0) return content;

  const pathsToShow: string[] = [];
  let pathBytesLeft = 1024;
  for (const filePath of omitted) {
    if (pathsToShow.length >= 5) break;
    const line = `- ${JSON.stringify(filePath)}`;
    const bytes = Buffer.byteLength(line) + 1;
    if (bytes > pathBytesLeft) continue;
    pathsToShow.push(line);
    pathBytesLeft -= bytes;
  }

  const hints = [
    'The automatic instruction limit omitted files. Use Read if you need their contents.',
    ...pathsToShow,
  ];
  const unlisted = omitted.length - pathsToShow.length;
  if (unlisted > 0) hints.push(`Additional omitted files: ${unlisted}.`);
  return [content, hints.join('\n')].filter(Boolean).join('\n\n');
}

interface MemoryRefreshSnapshot {
  jitPluginPaths: Array<[string, string]>;
  jitPluginContents: ReadonlyMap<string, MemoryFileContent>;
  pluginRuleSources: readonly string[];
  pluginRuleMetadata: ReadonlyMap<string, RuleFrontmatterMetadata>;
  loadedPaths: string[];
  loadedFileIdentities: string[];
  hookFiredPaths: string[];
  globalMemory: string;
  pluginMemory: string;
  projectMemory: string;
  projectInstructionBytes: ProjectInstructionBytes;
  localMemory: string;
  jitMemory: string;
  autoMemoryIndexContent: string;
  autoMemoryIndexFileStates: ScopedMemoryIndexFileState[];
  ruleFileStates: RuleFileState[];
  staticMemoryFileStates: StaticMemoryFileState[];
  modelDecisionRuleIndexContent: string;
  failedFiles: FailedMemoryFileInfo[];
  pendingExternalImports: BlockedExternalImport[];
  filesWithExternalImports: string[];
  lastPaths: MemoryPathSet | null;
  cachedUserContext: Record<string, string> | null;
  hierarchicalMemoryEntries: readonly ContextMemoryEntry[];
  autoMemoryEntries: readonly ContextMemoryEntry[];
}

export class MemoryContextManager {
  private readonly loadedPaths: Set<string> = new Set();
  private readonly loadedFileIdentities: Set<string> = new Set();
  /** Tracks paths for which InstructionsLoaded hook has already fired.
   *  Persists across ordinary refresh() calls to deduplicate hook triggers.
   *  Compact refreshes reset it inside their queued transaction. */
  private readonly hookFiredPaths: Set<string> = new Set();
  private readonly config: Config;
  private readonly isExternalImportApproved: () => boolean;
  private sessionExternalImportApproved = false;
  private globalMemory: string = '';
  private pluginMemory: string = '';
  private jitPluginPaths = new Map<string, string>();
  private jitPluginContents = new Map<string, MemoryFileContent>();
  private pluginRuleSources: readonly string[] = [];
  private pluginRuleMetadata: ReadonlyMap<string, RuleFrontmatterMetadata> =
    new Map();
  private projectMemory: string = '';
  private projectInstructionBytes: ProjectInstructionBytes = Object.freeze({
    agentsMd: 0,
    rules: 0,
  });
  private localMemory: string = '';
  private jitMemory: string = '';
  /** Rendered auto-memory MEMORY.md index block (all active scope roots,
   *  scope-labeled, each naming its absolute path), loaded once during
   *  refresh() and frozen until the next refresh — the startup baseline.
   *  In-session edits to MEMORY.md are surfaced through normal readFileState
   *  changed-file detection after the index files are seeded there. */
  private autoMemoryIndexContent: string = '';
  /** Raw startup file states for the same MEMORY.md files, used only to seed
   *  readFileState so mid-session index writes become edited_text_file. */
  private autoMemoryIndexFileStates: ScopedMemoryIndexFileState[] = [];
  /** Raw startup file states for project rule files (`.qwen/rules/*.md`).
   *  Like autoMemoryIndexFileStates, these are seeded into readFileState so
   *  mid-session rule edits surface as edited_text_file — rule content is
   *  otherwise frozen at startup via prependUserContext(). */
  private ruleFileStates: RuleFileState[] = [];
  /** Raw startup file states for static AGENTS-style memory files.
   *  Seeded into readFileState so external edits to startup-loaded AGENTS.md
   *  flow through the same edited_text_file path as JIT-loaded memory. */
  private staticMemoryFileStates: StaticMemoryFileState[] = [];
  private modelDecisionRuleIndexContent: string = '';
  private failedFiles: FailedMemoryFileInfo[] = [];
  private pendingExternalImports: BlockedExternalImport[] = [];
  private filesWithExternalImports: string[] = [];
  private lastPaths: MemoryPathSet | null = null;
  /** JIT-discovered nested memory paths tracked separately from lastPaths so
   *  that tier-only callers (e.g. nested/relevant memory generator seeding)
   *  remain unaffected while the Memory management UI can still surface them. */
  private jitDiscoveredPaths: { project: string[]; local: string[] } = {
    project: [],
    local: [],
  };
  /** Memoized user context for prependUserContext injection. Cleared on refresh(). */
  private cachedUserContext: Record<string, string> | null = null;
  private hierarchicalMemoryEntries: readonly ContextMemoryEntry[] = [];
  private refreshReadView?: {
    context: Record<string, string>;
    entries: readonly ContextMemoryEntry[];
  };
  private autoMemoryEntries: readonly ContextMemoryEntry[] = [];
  /** Serializes async state mutations so a failed rollback cannot clobber newer state. */
  private stateMutationTail: Promise<void> = Promise.resolve();
  private agentsMdSizeSnapshot: AgentsMdSizeSnapshot | undefined;
  private unsubscribeAgentsMdSizePolicy?: () => void;
  private disposed = false;

  constructor(
    config: Config,
    isExternalImportApproved?: () => boolean,
    private readonly loadRulesFromIncludeDirectories = false,
  ) {
    this.config = config;
    this.isExternalImportApproved = isExternalImportApproved ?? (() => false);
    if (this.isAgentsMdSizeEnabled()) {
      this.unsubscribeAgentsMdSizePolicy = onAgentsMdSizePolicyChanged(
        (policy) => {
          void this.enqueueStateMutation(async () => {
            if (!this.disposed && this.agentsMdSizeSnapshot) {
              this.publishAgentsMdSize(
                evaluateAgentsMdSize(
                  this.agentsMdSizeSnapshot,
                  policy,
                  'qcs_update',
                ),
                this.agentsMdSizeSnapshot.thresholdBytes !==
                  policy.projectDocMaxBytes,
              );
            }
          }).catch((error) =>
            runLogger.warn('[AGENTS.md size] Policy evaluation failed', error),
          );
        },
      );
    }
  }

  private isAgentsMdSizeEnabled(): boolean {
    const surface = inferEntrySurface(this.config);
    return (
      surface !== 'acp' &&
      surface !== 'remote_worker' &&
      (this.config.isInteractive?.() === true ||
        this.config.getOutputFormat?.() === OutputFormat.STREAM_JSON)
    );
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribeAgentsMdSizePolicy?.();
    this.unsubscribeAgentsMdSizePolicy = undefined;
  }

  getAgentsMdSizeSnapshot(): AgentsMdSizeSnapshot | undefined {
    return this.agentsMdSizeSnapshot;
  }

  private publishAgentsMdSize(
    snapshot: AgentsMdSizeSnapshot,
    notifyWarning = true,
  ): void {
    if (this.disposed) return;
    this.agentsMdSizeSnapshot = snapshot;
    coreEvents.emit(CoreEvent.AgentsMdSizeEvaluated, {
      sessionId: this.config.getSessionId(),
      snapshot,
      notifyWarning,
    });
  }

  private async refreshAgentsMdSize(notifyWarning: boolean): Promise<void> {
    if (!this.isAgentsMdSizeEnabled()) return;
    const sources = this.config.getAllowedAgentSources();
    const excludes = resolveExcludePatterns([
      ...this.config.getAgentsMdExcludes(),
    ]);
    const measurement = await measureAgentsMdSize({
      cwd: this.resolveMemoryPath(this.config.getTargetDir()),
      boundaryMarkers: this.config.getMemoryBoundaryMarkers(),
      fallbackFilenames: this.config.getAllContextFileNames(),
      allowed:
        this.config.isTrustedFolder() &&
        (!sources || sources.includes('project')),
      isExcluded: (file) => isAgentsMdExcluded(file, excludes),
    });
    this.publishAgentsMdSize(
      evaluateAgentsMdSize(
        measurement,
        getAgentsMdSizePolicy(),
        this.agentsMdSizeSnapshot ? 'refresh' : 'startup',
      ),
      // An internal refresh may win the startup race: the first measurement
      // must still notify, regardless of which refresh entry reached it first.
      !this.agentsMdSizeSnapshot || notifyWarning,
    );
  }

  /**
   * Refreshes the memory by reloading global, extension, and project memory.
   * Internal context updates may suppress only the new size notification;
   * measurement and existing memory warnings are unchanged.
   */
  refresh(
    loadReason: InstructionsLoadReason = 'session_start',
    options: {
      notifyAgentsMdSizeWarning?: boolean;
      observeOperation?: MemoryOperationObserver;
    } = {},
  ): Promise<void> {
    return this.enqueueStateMutation(() =>
      this.refreshTransaction(
        loadReason,
        options.notifyAgentsMdSizeWarning !== false,
        options.observeOperation,
      ),
    );
  }

  private enqueueStateMutation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.stateMutationTail.then(operation);
    this.stateMutationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async refreshTransaction(
    loadReason: InstructionsLoadReason,
    notifyAgentsMdSizeWarning = true,
    observe: MemoryOperationObserver = runMemoryOperation,
  ): Promise<void> {
    const snapshot = this.captureRefreshSnapshot();
    this.refreshReadView = {
      context: this.getUserContext(),
      entries: this.getContextUsageMemoryEntries(),
    };
    if (loadReason === 'compact') {
      this.hookFiredPaths.clear();
    }
    try {
      await this.refreshUnchecked(loadReason, observe);
      this.clearUserContextCache();
    } catch (error) {
      this.restoreRefreshSnapshot(snapshot);
      throw error;
    } finally {
      this.refreshReadView = undefined;
    }
    // Diagnostic-only: never roll back successfully loaded instructions because size reporting failed.
    try {
      await observe('memory.measure_agents_md', () =>
        this.refreshAgentsMdSize(notifyAgentsMdSizeWarning),
      );
    } catch (error) {
      runLogger.warn('[AGENTS.md size] Measurement failed', error);
    }
  }

  private captureRefreshSnapshot(): MemoryRefreshSnapshot {
    return {
      jitPluginPaths: [...this.jitPluginPaths],
      jitPluginContents: new Map(this.jitPluginContents),
      pluginRuleSources: this.pluginRuleSources,
      pluginRuleMetadata: this.pluginRuleMetadata,
      loadedPaths: [...this.loadedPaths],
      loadedFileIdentities: [...this.loadedFileIdentities],
      hookFiredPaths: [...this.hookFiredPaths],
      globalMemory: this.globalMemory,
      pluginMemory: this.pluginMemory,
      projectMemory: this.projectMemory,
      projectInstructionBytes: this.projectInstructionBytes,
      localMemory: this.localMemory,
      jitMemory: this.jitMemory,
      autoMemoryIndexContent: this.autoMemoryIndexContent,
      autoMemoryIndexFileStates: [...this.autoMemoryIndexFileStates],
      ruleFileStates: [...this.ruleFileStates],
      staticMemoryFileStates: [...this.staticMemoryFileStates],
      modelDecisionRuleIndexContent: this.modelDecisionRuleIndexContent,
      failedFiles: [...this.failedFiles],
      pendingExternalImports: [...this.pendingExternalImports],
      filesWithExternalImports: [...this.filesWithExternalImports],
      lastPaths: this.lastPaths,
      cachedUserContext: this.cachedUserContext,
      hierarchicalMemoryEntries: this.hierarchicalMemoryEntries,
      autoMemoryEntries: this.autoMemoryEntries,
    };
  }

  private restoreRefreshSnapshot(snapshot: MemoryRefreshSnapshot): void {
    this.jitPluginPaths = new Map(snapshot.jitPluginPaths);
    this.jitPluginContents = new Map(snapshot.jitPluginContents);
    this.pluginRuleSources = snapshot.pluginRuleSources;
    this.pluginRuleMetadata = snapshot.pluginRuleMetadata;
    this.loadedPaths.clear();
    snapshot.loadedPaths.forEach((filePath) => this.loadedPaths.add(filePath));
    this.loadedFileIdentities.clear();
    snapshot.loadedFileIdentities.forEach((identity) =>
      this.loadedFileIdentities.add(identity),
    );
    this.hookFiredPaths.clear();
    snapshot.hookFiredPaths.forEach((filePath) =>
      this.hookFiredPaths.add(filePath),
    );
    this.globalMemory = snapshot.globalMemory;
    this.pluginMemory = snapshot.pluginMemory;
    this.projectMemory = snapshot.projectMemory;
    this.projectInstructionBytes = snapshot.projectInstructionBytes;
    this.localMemory = snapshot.localMemory;
    this.jitMemory = snapshot.jitMemory;
    this.autoMemoryIndexContent = snapshot.autoMemoryIndexContent;
    this.autoMemoryIndexFileStates = snapshot.autoMemoryIndexFileStates;
    this.ruleFileStates = snapshot.ruleFileStates;
    this.staticMemoryFileStates = snapshot.staticMemoryFileStates;
    this.modelDecisionRuleIndexContent = snapshot.modelDecisionRuleIndexContent;
    this.failedFiles = snapshot.failedFiles;
    this.pendingExternalImports = snapshot.pendingExternalImports;
    this.filesWithExternalImports = snapshot.filesWithExternalImports;
    this.lastPaths = snapshot.lastPaths;
    this.cachedUserContext = snapshot.cachedUserContext;
    this.hierarchicalMemoryEntries = snapshot.hierarchicalMemoryEntries;
    this.autoMemoryEntries = snapshot.autoMemoryEntries;
  }

  private async refreshUnchecked(
    loadReason: InstructionsLoadReason,
    observe: MemoryOperationObserver,
  ): Promise<void> {
    // Invalidate the memoized user context so the next getUserContext() call
    // rebuilds it from the freshly loaded memory tiers.
    this.clearUserContextCache();

    // Preserve JIT-discovered nested memory state across refresh() so that
    // trust-change / MCP-context refreshes don't drop nested AGENTS.md files
    // from the Memory UI.
    // Those files have already been disclosed in the transcript via
    // relevant_memories attachments; the model still "knows" about them.
    // We re-mark them as loaded after tier discovery so the delta tracker in
    // getRelevantMemoriesAttachments continues to treat them as seen.
    const preservedJitPaths = [
      ...this.jitDiscoveredPaths.project,
      ...this.jitDiscoveredPaths.local,
    ];

    this.loadedPaths.clear();
    this.loadedFileIdentities.clear();
    this.pendingExternalImports = [];
    this.filesWithExternalImports = [];
    this.jitMemory = '';
    this.staticMemoryFileStates = [];

    const previousRuleMetadata = this.pluginRuleMetadata;
    const rawPaths = await observe('memory.discover_paths', () =>
      this.discoverMemoryPaths(),
    );
    this.jitPluginPaths = new Map(
      [...this.jitPluginPaths].filter(
        ([p]) =>
          this.isPluginRulePath(p) &&
          this.getPluginRuleMetadata(p)?.trigger === 'glob' &&
          JSON.stringify(previousRuleMetadata.get(p)?.globs) ===
            JSON.stringify(this.getPluginRuleMetadata(p)?.globs),
      ),
    );
    preservedJitPaths.push(...this.jitPluginPaths.keys());
    // A refresh is also the boundary for redisclosing surviving JIT bodies
    // after compaction. Keep their expanded body and raw baseline together.
    this.jitPluginContents = new Map(
      (await this.readPluginRuleContents([...this.jitPluginPaths.keys()]))
        .filter((file) => file.content !== null)
        .map((file) => [file.filePath, file]),
    );
    const paths = filterExcludedMemoryPaths(rawPaths, [
      ...this.config.getAgentsMdExcludes(),
    ]);
    this.lastPaths = paths;
    const { contentsMap, allContents, importParentMap } = await observe(
      'memory.read_contents',
      () => this.loadMemoryContents(paths),
    );

    await this.applyStartupMemoryContents(paths, contentsMap, observe);

    this.modelDecisionRuleIndexContent = await observe(
      'memory.load_rule_index',
      () => this.loadModelDecisionRuleIndex(),
    );

    await observe('memory.load_auto_memory_index', () =>
      this.loadAutoMemoryIndex(),
    );

    // Re-add preserved JIT paths to loadedPaths. jitDiscoveredPaths itself
    // was kept untouched above — Memory UI will continue to surface them.
    for (const p of preservedJitPaths) {
      this.loadedPaths.add(p);
    }

    const largeFiles = getLargeMemoryFiles(allContents);
    this.failedFiles = getFailedMemoryFiles(allContents);
    this.emitMemoryChanged(largeFiles, this.failedFiles);

    // Emit warnings for blocked external imports.
    // Note: failed @import warnings (e.g. ENOENT) are intentionally NOT surfaced
    // to the TUI on load/refresh — npm scoped-package mentions like
    // `@scope/pkg/file.js` get misread as file imports and produce noisy false
    // positives. They are still recorded in debug logs.
    this.emitBlockedExternalImportWarning(this.pendingExternalImports);

    // Fire InstructionsLoaded hook for each loaded file (fire-and-forget, observability only)
    this.fireInstructionsLoadedHooks(
      paths,
      contentsMap,
      loadReason,
      importParentMap,
    );
  }

  private resolveMemoryPath(filePath: string): string {
    return resolveWorktreeResourcePath(
      filePath,
      this.config.getWorktreeSettings(),
    );
  }

  private async discoverMemoryPaths() {
    const pluginRuleSources = this.getPluginRuleSources();
    const allowedSources = this.config.getAllowedAgentSources();
    const isAllowed = (source: 'user' | 'project' | 'plugin'): boolean =>
      !allowedSources || allowedSources.includes(source);

    const [global, envResult, pluginEntries] = await Promise.all([
      isAllowed('user')
        ? getGlobalMemoryPaths(this.config.getAllContextFileNames())
        : Promise.resolve([]),
      isAllowed('project') && this.config.isTrustedFolder()
        ? getEnvironmentMemoryPaths(
            this.config
              .getWorkspaceContext()
              .getDirectories()
              .map((directory) => this.resolveMemoryPath(directory)),
            this.config.getAllContextFileNames(),
            this.config.getMemoryBoundaryMarkers(),
            this.loadRulesFromIncludeDirectories
              ? undefined
              : this.resolveMemoryPath(this.config.getTargetDir()),
          )
        : Promise.resolve({
            project: [] as string[],
            local: [] as string[],
            projectRuleRoots: [] as string[],
          }),
      Promise.all(pluginRuleSources.map(loadRuleMetadata)).then((entries) =>
        entries.flat(),
      ),
    ]);
    // Plugin rule state is keyed by normalized path; discovery preserves casing.
    this.pluginRuleMetadata = new Map(
      pluginEntries.map(({ filePath, metadata }) => [
        normalizePath(filePath),
        metadata,
      ]),
    );
    this.pluginRuleSources = pluginRuleSources;
    const plugin = [...this.pluginRuleMetadata]
      .filter(([, metadata]) => metadata.trigger === 'always_on')
      .map(([filePath]) => filePath);

    if (allowedSources) {
      runLogger.debug(
        '[DEBUG] [MemoryDiscovery] Filtering sources by allowedAgentSources:',
        allowedSources.join(', '),
        `(global: ${global.length}, project: ${envResult.project.length})`,
      );
    }

    return {
      global,
      plugin,
      project: envResult.project,
      local: envResult.local,
      projectRuleRoots: envResult.projectRuleRoots,
    };
  }

  private async loadMemoryContents(paths: MemoryPathSet) {
    // Split paths into two groups:
    // 1. Global/plugin: always allow external imports
    // 2. Project/local: gate external imports behind approval
    const alwaysExternalPaths = Array.from(
      new Set([...paths.global, ...paths.plugin]),
    );
    const gatedPaths = Array.from(new Set([...paths.project, ...paths.local]));

    // Remove any overlap (global/plugin paths that also appear in project/local)
    const alwaysExternalSet = new Set(alwaysExternalPaths);
    const dedupedGatedPaths = gatedPaths.filter(
      (p) => !alwaysExternalSet.has(p),
    );

    const allPathsStringDeduped = [
      ...alwaysExternalPaths,
      ...dedupedGatedPaths,
    ];

    // deduplicate by file identity to handle case-insensitive filesystems
    const { paths: allPaths, identityMap: pathIdentityMap } =
      await deduplicatePathsByFileIdentity(allPathsStringDeduped);

    // Partition the identity-deduped paths back into the two groups
    const alwaysExternalDeduped = allPaths.filter((p) =>
      alwaysExternalSet.has(p),
    );
    const gatedDeduped = allPaths.filter((p) => !alwaysExternalSet.has(p));

    const importFormat = this.config.getImportFormat();
    const boundaryMarkers = this.config.getMemoryBoundaryMarkers();
    const contextFileNames = this.config.getAllContextFileNames();
    const externalApproved =
      this.isExternalImportApproved() || this.sessionExternalImportApproved;

    // Read both batches in parallel
    const [alwaysExternalContents, gatedContents] = await Promise.all([
      alwaysExternalDeduped.length > 0
        ? readMemoryMdFiles(
            alwaysExternalDeduped,
            importFormat,
            boundaryMarkers,
            true, // always allow external imports for global/extension/userProject
            contextFileNames,
            this.pluginRuleSources,
          )
        : Promise.resolve([]),
      gatedDeduped.length > 0
        ? readMemoryMdFiles(
            gatedDeduped,
            importFormat,
            boundaryMarkers,
            externalApproved, // gate by approval status
            contextFileNames,
          )
        : Promise.resolve([]),
    ]);

    const allContents = [...alwaysExternalContents, ...gatedContents];

    // Collect blocked external imports from gated paths
    for (const content of gatedContents) {
      if (
        content.blockedExternalImports &&
        content.blockedExternalImports.length > 0
      ) {
        this.pendingExternalImports.push(...content.blockedExternalImports);
        this.filesWithExternalImports.push(content.filePath);
      }
    }

    const loadedFilePaths = allContents
      .filter((c) => c.content !== null)
      .map((c) => c.filePath);
    this.markAsLoaded(loadedFilePaths);

    // Cache file identities for performance optimization
    for (const filePath of loadedFilePaths) {
      const identity = pathIdentityMap.get(filePath);
      if (identity) {
        this.loadedFileIdentities.add(identity);
      }
    }

    // Track resolved @import paths so JIT discovery skips files already inlined
    // Also aggregate importParentMap for InstructionsLoaded 'include' hooks
    const resolvedImportPaths: string[] = [];
    const aggregatedImportParentMap = new Map<string, string>();
    for (const content of allContents) {
      if (
        content.resolvedImportPaths &&
        content.resolvedImportPaths.length > 0
      ) {
        resolvedImportPaths.push(...content.resolvedImportPaths);
      }
      if (content.importParentMap) {
        for (const [child, parent] of content.importParentMap) {
          aggregatedImportParentMap.set(child, parent);
        }
      }
    }
    if (resolvedImportPaths.length > 0) {
      this.markAsLoaded(resolvedImportPaths);
      const { identityMap: importIdentityMap } =
        await deduplicatePathsByFileIdentity(resolvedImportPaths);
      for (const identity of importIdentityMap.values()) {
        this.loadedFileIdentities.add(identity);
      }
    }

    return {
      contentsMap: new Map(allContents.map((c) => [c.filePath, c])),
      allContents,
      importParentMap: aggregatedImportParentMap,
    };
  }

  private async applyStartupMemoryContents(
    paths: MemoryPathSet,
    contentsMap: Map<string, MemoryFileContent>,
    observe: MemoryOperationObserver,
  ): Promise<void> {
    const trustedProject = this.config.isTrustedFolder();
    const {
      boundedContents,
      renderedContents,
      omittedPaths,
      projectInstructionBytes,
    } = this.limitProjectInstructionContents(
      paths.global,
      trustedProject ? paths.project : [],
      contentsMap,
      paths.plugin,
    );
    const hierarchicalMemory = categorizeAndConcatenate(
      paths,
      renderedContents,
    );
    const ruleFileStates = await observe('memory.load_rules', () =>
      loadRuleFileStates(
        [...paths.global, ...paths.plugin, ...paths.project],
        boundedContents,
        this.pluginRuleSources,
      ),
    );
    const staticMemoryFileStates = await observe(
      'memory.load_static_state',
      () =>
        loadStaticMemoryFileStates(
          [...this.loadedPaths],
          boundedContents,
          this.pluginRuleSources,
        ),
    );

    this.projectInstructionBytes = projectInstructionBytes;
    this.ruleFileStates = ruleFileStates;
    this.staticMemoryFileStates = staticMemoryFileStates;
    this.globalMemory = appendOmittedInstructionHints(
      hierarchicalMemory.global || '',
      paths.global,
      omittedPaths,
    );
    this.pluginMemory = appendOmittedInstructionHints(
      hierarchicalMemory.plugin || '',
      paths.plugin,
      omittedPaths,
    );
    this.localMemory = hierarchicalMemory.local || '';

    // MCP instructions are now injected via delta attachments
    // (mcp_instructions_delta) instead of being baked into project memory.
    // See packages/core/src/attachments/generators/mcp-generators.ts
    this.projectMemory = trustedProject
      ? appendOmittedInstructionHints(
          hierarchicalMemory.project || '',
          paths.project,
          omittedPaths,
        )
      : '';
    this.hierarchicalMemoryEntries = (
      ['global', 'plugin', 'project', 'local'] as const
    ).flatMap((tier): ContextMemoryEntry[] => {
      if (tier === 'project' && !trustedProject) return [];
      return paths[tier].flatMap((filePath): ContextMemoryEntry[] => {
        const content = renderedContents.get(filePath);
        const renderedText = content
          ? concatenateInstructions([content], tier)
          : '';
        if (!renderedText) return [];
        return [
          {
            label: path.basename(filePath),
            path: filePath,
            fileType: 'instruction',
            scope: tier === 'global' ? 'user' : tier,
            renderedText,
          },
        ];
      });
    });
    this.clearUserContextCache();
  }

  private limitProjectInstructionContents(
    globalPaths: readonly string[],
    projectPaths: readonly string[],
    contentsMap: Map<string, MemoryFileContent>,
    pluginPaths: readonly string[] = [],
  ): {
    boundedContents: Map<string, MemoryFileContent>;
    renderedContents: Map<string, MemoryFileContent>;
    omittedPaths: Set<string>;
    projectInstructionBytes: ProjectInstructionBytes;
  } {
    const depth = (filePath: string) => filePath.split(/[/\\]/).length;
    const projectDocs = projectPaths
      .filter((filePath) => !isRuleMemoryPath(filePath))
      .sort((left, right) => depth(left) - depth(right));
    const rules = [...globalPaths, ...projectPaths]
      .filter(isRuleMemoryPath)
      .concat(pluginPaths);
    const rulePaths = new Set(rules);
    // The same rule path can be rendered in both scopes.
    const copiesByPath = new Map<string, number>();
    for (const filePath of [...projectDocs, ...rules]) {
      copiesByPath.set(filePath, (copiesByPath.get(filePath) ?? 0) + 1);
    }

    const remainingBytes = { ...PROJECT_INSTRUCTION_TOTAL_BYTES };
    let boundedContents = contentsMap;
    let renderedContents = contentsMap;
    const omittedPaths = new Set<string>();
    for (const [filePath, copies] of copiesByPath) {
      const file = contentsMap.get(filePath);
      if (!file || file.content === null) continue;
      const kind: ProjectInstructionKind = rulePaths.has(filePath)
        ? 'rules'
        : 'agentsMd';
      const limit = Math.min(
        PROJECT_INSTRUCTION_LIMITS[kind].fileBytes,
        Math.floor(remainingBytes[kind] / copies),
      );
      const body = file.content.trim();
      const bodyBytes = Buffer.byteLength(body);
      if (bodyBytes <= limit) {
        remainingBytes[kind] -= bodyBytes * copies;
        continue;
      }
      const boundedBody = truncateInstructionContent(body, limit).trimEnd();
      remainingBytes[kind] -= Buffer.byteLength(boundedBody) * copies;
      if (boundedContents === contentsMap) {
        boundedContents = new Map(contentsMap);
        renderedContents = new Map(contentsMap);
      }
      const boundedFile = { ...file, content: boundedBody };
      boundedContents.set(filePath, boundedFile);
      if (boundedBody.length > 0) {
        const hint = formatInstructionReadHint(filePath, true);
        renderedContents.set(filePath, {
          ...boundedFile,
          content: `${boundedBody}\n\n${hint}`,
        });
      } else {
        omittedPaths.add(filePath);
        renderedContents.set(filePath, boundedFile);
      }
    }
    return {
      boundedContents,
      renderedContents,
      omittedPaths,
      projectInstructionBytes: Object.freeze({
        agentsMd:
          PROJECT_INSTRUCTION_TOTAL_BYTES.agentsMd - remainingBytes.agentsMd,
        rules: PROJECT_INSTRUCTION_TOTAL_BYTES.rules - remainingBytes.rules,
      }),
    };
  }

  /**
   * Read the auto-memory MEMORY.md of every active scope root once and freeze
   * the rendered block for prependUserContext() injection. No-op when
   * auto-memory is disabled or all indexes are missing/empty.
   */
  private async loadAutoMemoryIndex(): Promise<void> {
    this.autoMemoryIndexContent = '';
    this.autoMemoryIndexFileStates = [];
    this.autoMemoryEntries = [];
    if (!this.config.isAutoMemoryConsumptionEnabled?.()) return;
    if (!this.config.storage) return;

    this.autoMemoryIndexFileStates = await loadScopedMemoryIndexFileStates(
      getScopedAutoMemoryDirs(this.config, { includeLegacyIndex: true }),
    );
    this.autoMemoryEntries = renderScopedMemoryIndexEntries(
      this.autoMemoryIndexFileStates,
    );
    this.autoMemoryIndexContent = this.autoMemoryEntries
      .map((entry) => entry.renderedText)
      .join('\n\n');
  }

  private async loadModelDecisionRuleIndex(): Promise<string> {
    const allowedSources = this.config.getAllowedAgentSources();
    const isAllowed = (source: 'user' | 'project'): boolean =>
      !allowedSources || allowedSources.includes(source);

    const [userRules, rawProjectRules] = await Promise.all([
      isAllowed('user')
        ? getUserModelDecisionRuleEntries()
        : Promise.resolve([]),
      isAllowed('project') && this.config.isTrustedFolder()
        ? getEnvironmentModelDecisionRuleEntries(
            this.loadRulesFromIncludeDirectories
              ? this.config
                  .getWorkspaceContext()
                  .getDirectories()
                  .map((directory) => this.resolveMemoryPath(directory))
              : [this.resolveMemoryPath(this.config.getTargetDir())],
            this.config.getMemoryBoundaryMarkers(),
          )
        : Promise.resolve([]),
    ]);
    const pluginRules = [...this.pluginRuleMetadata].flatMap(
      ([filePath, metadata]) =>
        metadata.trigger === 'model_decision' && metadata.description
          ? [{ filePath, description: metadata.description }]
          : [],
    );

    const excludePatterns = [...this.config.getAgentsMdExcludes()];
    const expandedExcludes =
      excludePatterns.length > 0 ? resolveExcludePatterns(excludePatterns) : [];
    const projectRules =
      expandedExcludes.length > 0
        ? rawProjectRules.filter(
            (entry) => !isAgentsMdExcluded(entry.filePath, expandedExcludes),
          )
        : rawProjectRules;

    const entries = [...userRules, ...pluginRules, ...projectRules];
    return renderModelDecisionRuleEntries([
      ...new Map(entries.map((entry) => [entry.filePath, entry])).values(),
    ]);
  }

  /**
   * Fire InstructionsLoaded hook for each loaded memory file (fire-and-forget, observability only).
   * Deduplicates by filePath until an explicit reset or a compact refresh.
   */
  private fireInstructionsLoadedHooks(
    paths: MemoryPathSet,
    contentsMap: Map<string, MemoryFileContent>,
    loadReason: InstructionsLoadReason = 'session_start',
    importParentMap?: Map<string, string>,
  ): void {
    const hookSystem = this.config.getHookSystem();
    if (!hookSystem) {
      return;
    }

    // Fast-path: skip entirely when no InstructionsLoaded hooks are configured
    const registry = hookSystem.getRegistry();
    if (
      registry.getHooksForEvent(HookEventName.InstructionsLoaded).length === 0
    ) {
      return;
    }

    const memoryTypeMap = new Map<string, string>();
    for (const p of paths.global) memoryTypeMap.set(p, 'User');
    for (const p of paths.plugin) memoryTypeMap.set(p, 'Managed');
    for (const p of paths.project) memoryTypeMap.set(p, 'Project');
    for (const p of paths.local) memoryTypeMap.set(p, 'Local');

    for (const [filePath, content] of contentsMap) {
      if (content.content === null) continue;
      // Dedup: skip paths that have already fired since the last reset.
      if (this.hookFiredPaths.has(filePath)) continue;
      this.hookFiredPaths.add(filePath);

      const memoryType = memoryTypeMap.get(filePath) ?? 'Project';

      const { loadReason: effectiveLoadReason, globs } = resolveLoadReason(
        content.content,
        loadReason,
      );

      const hookCall = globs
        ? hookSystem.fireInstructionsLoadedEvent(
            filePath,
            memoryType,
            effectiveLoadReason,
            { globs },
          )
        : hookSystem.fireInstructionsLoadedEvent(
            filePath,
            memoryType,
            effectiveLoadReason,
          );
      void hookCall.catch((err) =>
        runLogger.debug(
          `InstructionsLoaded hook error for ${filePath}: ${err}`,
        ),
      );
    }

    // Fire hooks for @imported child files with loadReason 'include'
    if (importParentMap && importParentMap.size > 0) {
      for (const [childPath, parentPath] of importParentMap) {
        if (this.hookFiredPaths.has(childPath)) continue;
        this.hookFiredPaths.add(childPath);

        // Imported files inherit the memoryType of their parent
        const memoryType = memoryTypeMap.get(parentPath) ?? 'Project';
        void hookSystem
          .fireInstructionsLoadedEvent(childPath, memoryType, 'include', {
            parentFilePath: parentPath,
          })
          .catch((err) =>
            runLogger.debug(
              `InstructionsLoaded hook error for imported ${childPath}: ${err}`,
            ),
          );
      }
    }
  }

  /**
   * Discovers and loads context for a specific accessed path (Tier 3 - JIT).
   * Traverses upwards from the accessed path to the project root.
   */
  discoverContext(
    accessedPath: string,
    trustedRoots: string[],
    signal?: AbortSignal,
  ): Promise<string> {
    return this.enqueueStateMutation(() =>
      raceWithAbortSignal(
        this.discoverContextUnchecked(accessedPath, trustedRoots, signal),
        signal,
      ),
    );
  }

  private async discoverContextUnchecked(
    accessedPath: string,
    trustedRoots: string[],
    signal?: AbortSignal,
  ): Promise<string> {
    signal?.throwIfAborted();
    if (!this.config.isTrustedFolder()) {
      return '';
    }
    const result = await loadJitSubdirectoryMemory(
      this.resolveMemoryPath(accessedPath),
      trustedRoots.map((directory) => this.resolveMemoryPath(directory)),
      new Set(this.loadedPaths),
      this.config.getAllContextFileNames(),
      new Set(this.loadedFileIdentities),
      this.config.getMemoryBoundaryMarkers(),
      this.isExternalImportApproved() || this.sessionExternalImportApproved,
      { sources: this.pluginRuleSources, metadata: this.pluginRuleMetadata },
    );

    signal?.throwIfAborted();
    if (result.files.length === 0) {
      this.emitBlockedExternalImportWarning(result.blockedExternalImports);
      return '';
    }

    const excludePatterns = [...this.config.getAgentsMdExcludes()];
    if (excludePatterns.length > 0) {
      const expanded = resolveExcludePatterns(excludePatterns);
      result.files = result.files.filter(
        (f) => !isAgentsMdExcluded(f.path, expanded),
      );
      if (result.files.length === 0) {
        return '';
      }
    }

    // 所有异步准备完成并确认调用仍有效后，才提交 JIT 状态和触发 Hook。
    const importIdentities = result.resolvedImportPaths?.length
      ? await deduplicatePathsByFileIdentity(result.resolvedImportPaths)
      : undefined;
    signal?.throwIfAborted();
    const newFilePaths = result.files.map((f) => f.path);
    this.markAsLoaded(newFilePaths);
    this.trackJitDiscoveredPaths(newFilePaths, result.pluginRuleGlobBaseDir);
    for (const file of result.files) {
      if (this.isPluginRulePath(file.path)) {
        const filePath = normalizePath(file.path);
        this.jitPluginContents.set(filePath, { ...file, filePath });
      }
    }

    // Fire InstructionsLoaded hook for JIT-discovered files (fire-and-forget)
    const jitHookSystem = this.config.getHookSystem();
    if (jitHookSystem) {
      const fileContentMap = new Map<string, string>();
      for (const f of result.files) {
        fileContentMap.set(f.path, f.content);
      }

      for (const filePath of newFilePaths) {
        if (this.hookFiredPaths.has(filePath)) continue;
        this.hookFiredPaths.add(filePath);

        const content = fileContentMap.get(filePath);
        const { loadReason: effectiveLoadReason, globs } = resolveLoadReason(
          content,
          'nested_traversal',
        );

        const hookCall = globs
          ? jitHookSystem.fireInstructionsLoadedEvent(
              filePath,
              this.isPluginRulePath(filePath) ? 'Managed' : 'Project',
              effectiveLoadReason,
              {
                triggerFilePath: accessedPath,
                globs,
              },
            )
          : jitHookSystem.fireInstructionsLoadedEvent(
              filePath,
              this.isPluginRulePath(filePath) ? 'Managed' : 'Project',
              effectiveLoadReason,
              {
                triggerFilePath: accessedPath,
              },
            );
        void hookCall.catch((err) =>
          runLogger.debug(
            `InstructionsLoaded hook error for ${filePath}: ${err}`,
          ),
        );
      }
    }

    // Fire hooks for @imported files discovered via JIT with loadReason 'include'
    if (result.importParentMap && result.importParentMap.size > 0) {
      for (const [childPath, parentPath] of result.importParentMap) {
        if (this.hookFiredPaths.has(childPath)) continue;
        this.hookFiredPaths.add(childPath);

        void this.config
          .getHookSystem()
          ?.fireInstructionsLoadedEvent(childPath, 'Project', 'include', {
            parentFilePath: parentPath,
            triggerFilePath: accessedPath,
          })
          .catch((err) =>
            runLogger.debug(
              `InstructionsLoaded hook error for imported ${childPath}: ${err}`,
            ),
          );
      }
    }

    // Cache identities for newly loaded files
    if (result.fileIdentities) {
      for (const identity of result.fileIdentities) {
        this.loadedFileIdentities.add(identity);
      }
    }

    // Track resolved @import paths from JIT-loaded files
    if (result.resolvedImportPaths && result.resolvedImportPaths.length > 0) {
      this.markAsLoaded(result.resolvedImportPaths);
      for (const identity of importIdentities?.identityMap.values() ?? []) {
        this.loadedFileIdentities.add(identity);
      }
    }

    this.emitBlockedExternalImportWarning(result.blockedExternalImports);
    this.emitFailedImportWarningFromJit(result.failedImports);
    const jitContent = result.files
      .map((f) =>
        concatenateInstructions(
          [{ filePath: f.path, content: f.content }],
          this.isPluginRulePath(f.path) ? 'plugin' : 'project',
        ),
      )
      .filter(Boolean)
      .join('\n\n');

    // Accumulate JIT content for /memory show visibility
    if (jitContent) {
      this.jitMemory = this.jitMemory
        ? `${this.jitMemory}\n${jitContent}`
        : jitContent;
    }

    // Notify UI of updated file count
    this.emitMemoryChanged();

    return jitContent;
  }

  private emitMemoryChanged(
    largeFiles?: Array<{ path: string; characterCount: number }>,
    failedFiles?: FailedMemoryFileInfo[],
  ): void {
    coreEvents.emit(CoreEvent.MemoryChanged, {
      sessionId: this.config.getSessionId(),
      fileCount: this.loadedPaths.size,
      largeFiles: largeFiles && largeFiles.length > 0 ? largeFiles : undefined,
      failedFiles:
        failedFiles && failedFiles.length > 0 ? failedFiles : undefined,
    });
  }

  private emitBlockedExternalImportWarning(
    blocked?: BlockedExternalImport[],
  ): void {
    if (!blocked || blocked.length === 0) return;
    const paths = blocked.map((b) => b.resolvedPath).join(', ');
    coreEvents.emitFeedback(
      'warning',
      `${blocked.length} external @import(s) blocked in AGENTS.md: ${paths}. ` +
        'Run with approved external imports or update settings to allow them.',
    );
  }

  private emitFailedImportWarningFromJit(failed?: FailedImport[]): void {
    if (!failed || failed.length === 0) return;
    const details = failed
      .map((f) => `${f.importPath} (from ${f.sourceFile}): ${f.error}`)
      .join('; ');
    coreEvents.emitFeedback(
      'warning',
      `${failed.length} @import(s) failed in AGENTS.md: ${details}`,
    );
  }

  getGlobalMemory(): string {
    return this.globalMemory;
  }

  getPluginMemory(): string {
    return this.pluginMemory;
  }

  /** @deprecated Alias for getPluginMemory(). */
  getExtensionMemory(): string {
    return this.pluginMemory;
  }

  getEnvironmentMemory(): string {
    return this.projectMemory;
  }

  getProjectInstructionBytes(): ProjectInstructionBytes {
    return this.projectInstructionBytes;
  }

  getProjectRuleRoots(): readonly string[] | undefined {
    return this.lastPaths?.projectRuleRoots;
  }

  getLocalMemory(): string {
    return this.localMemory;
  }

  getContextUsageMemoryEntries(): readonly ContextMemoryEntry[] {
    if (this.refreshReadView) return this.refreshReadView.entries;
    return [...this.hierarchicalMemoryEntries, ...this.autoMemoryEntries];
  }

  getAutoMemoryIndexFileStates(): readonly ScopedMemoryIndexFileState[] {
    return this.autoMemoryIndexFileStates;
  }

  clearAutoMemoryIndex(): void {
    this.autoMemoryIndexContent = '';
    this.autoMemoryIndexFileStates = [];
    this.autoMemoryEntries = [];
    this.clearUserContextCache();
  }

  getRuleFileStates(): readonly RuleFileState[] {
    return this.ruleFileStates;
  }

  getStaticMemoryFileStates(): readonly StaticMemoryFileState[] {
    return this.staticMemoryFileStates;
  }

  /**
   * Returns a memoized user context record for prependUserContext() injection.
   * The result is cached and reused across turns within a session.
   * Cleared on refresh() (e.g. trust change, MCP context refresh).
   */
  getUserContext(): Record<string, string> {
    if (this.refreshReadView) return this.refreshReadView.context;
    if (this.cachedUserContext) return this.cachedUserContext;

    const rendered = renderUserMemory({
      global: this.globalMemory,
      plugin: this.pluginMemory,
      project: this.projectMemory,
      local: this.localMemory,
    });

    const context: Record<string, string> = {};
    if (rendered.trim().length > 0) {
      context['agentsMd'] = rendered;
      markProjectInstructionBytes(context, this.projectInstructionBytes);
    }
    if (this.autoMemoryIndexContent.trim()) {
      // Already rendered with per-scope "Contents of <path> ..." headers.
      context['autoMemory'] = this.autoMemoryIndexContent.trim();
    }
    if (this.modelDecisionRuleIndexContent.trim()) {
      context['modelDecisionRules'] = this.modelDecisionRuleIndexContent.trim();
    }

    this.cachedUserContext = markProjectRuleRoots(
      context,
      this.lastPaths?.projectRuleRoots,
    );
    return context;
  }

  clearUserContextCache(): void {
    this.cachedUserContext = null;
  }

  getJitMemory(): string {
    return this.jitMemory;
  }

  getJitDiscoveredPaths(): {
    project: readonly string[];
    local: readonly string[];
    plugin?: readonly string[];
  } {
    return {
      ...this.jitDiscoveredPaths,
      ...(this.jitPluginPaths.size > 0
        ? { plugin: [...this.jitPluginPaths.keys()] }
        : {}),
    };
  }

  private getPluginRuleSources(): string[] {
    // Plugin enablement already reflects the selected settings layers. Do not
    // apply user/project resource filtering again to plugin-owned rules.
    return [
      ...new Set(
        (this.config.getEnabledPlugins?.() ?? []).flatMap((plugin) => [
          ...(plugin.rulesPath ? [plugin.rulesPath] : []),
          ...(plugin.rulesPaths ?? []),
        ]),
      ),
    ];
  }

  isPluginRulePath(filePath: string): boolean {
    return isRulePathInSources(filePath, this.pluginRuleSources);
  }

  getPluginRuleMetadata(filePath: string): RuleFrontmatterMetadata | undefined {
    return this.pluginRuleMetadata.get(normalizePath(filePath));
  }

  private readPluginRuleContents(
    paths: string[],
  ): Promise<MemoryFileContent[]> {
    if (paths.length === 0) return Promise.resolve([]);
    return readMemoryMdFiles(
      paths,
      'tree',
      this.config.getMemoryBoundaryMarkers(),
      true,
      this.config.getAllContextFileNames(),
      this.pluginRuleSources,
    );
  }

  getJitPluginRuleContent(filePath: string): MemoryFileContent | undefined {
    return this.jitPluginContents.get(normalizePath(filePath));
  }

  refreshJitPluginRuleContent(
    filePath: string,
  ): Promise<MemoryFileContent | undefined> {
    return this.enqueueStateMutation(async () => {
      const key = normalizePath(filePath);
      if (
        !this.jitPluginPaths.has(key) ||
        this.getPluginRuleMetadata(key)?.trigger !== 'glob'
      )
        return undefined;
      const [file] = await this.readPluginRuleContents([key]);
      if (!file || file.content === null) return undefined;
      this.jitPluginContents.set(key, file);
      return file;
    });
  }

  getPluginRuleGlobBaseDir(filePath: string): string | undefined {
    return this.jitPluginPaths.get(normalizePath(filePath));
  }

  getFailedFiles(): readonly FailedMemoryFileInfo[] {
    return this.failedFiles;
  }

  /**
   * Returns external imports that were blocked because they reference paths
   * outside the project root. These are only from project/local memory files.
   */
  getPendingExternalImports(): readonly BlockedExternalImport[] {
    return this.pendingExternalImports;
  }

  /**
   * Re-reads the memory files that had blocked external imports, this time
   * with includeExternal=true, and updates the memory contents accordingly.
   * Should be called after the user approves external imports.
   */
  resolveExternalImports(): Promise<void> {
    return this.enqueueStateMutation(async () => {
      const snapshot = this.captureRefreshSnapshot();
      try {
        await this.resolveExternalImportsUnchecked();
      } catch (error) {
        this.restoreRefreshSnapshot(snapshot);
        throw error;
      }
    });
  }

  private async resolveExternalImportsUnchecked(): Promise<void> {
    if (this.filesWithExternalImports.length === 0 || !this.lastPaths) {
      return;
    }

    runLogger.debug(
      '[DEBUG] [MemoryContextManager] Resolving external imports for:',
      this.filesWithExternalImports.join(', '),
    );

    // Re-read only the affected files with includeExternal=true
    const affectedContents = await readMemoryMdFiles(
      this.filesWithExternalImports,
      this.config.getImportFormat(),
      this.config.getMemoryBoundaryMarkers(),
      true, // includeExternal
      this.config.getAllContextFileNames(),
    );

    // Build a new contentsMap by re-reading all paths (to ensure consistency)
    // but reuse cached contents for non-affected files
    const paths = this.lastPaths;
    this.loadedPaths.clear();
    this.loadedFileIdentities.clear();
    this.pendingExternalImports = [];
    this.filesWithExternalImports = [];

    const { contentsMap, allContents } =
      await this.loadMemoryContentsWithOverrides(paths, affectedContents);

    await this.applyStartupMemoryContents(
      paths,
      contentsMap,
      runMemoryOperation,
    );

    const largeFiles = getLargeMemoryFiles(allContents);
    this.failedFiles = getFailedMemoryFiles(allContents);
    this.emitMemoryChanged(largeFiles, this.failedFiles);
    this.sessionExternalImportApproved = true;
  }

  /**
   * Loads memory contents, but overrides specific file contents with
   * pre-loaded results (used during external import resolution).
   */
  private async loadMemoryContentsWithOverrides(
    paths: MemoryPathSet,
    overrides: MemoryFileContent[],
  ) {
    const overrideMap = new Map(overrides.map((c) => [c.filePath, c]));

    const alwaysExternalPaths = Array.from(
      new Set([...paths.global, ...paths.plugin]),
    );
    const gatedPaths = Array.from(new Set([...paths.project, ...paths.local]));
    const alwaysExternalSet = new Set(alwaysExternalPaths);
    const dedupedGatedPaths = gatedPaths.filter(
      (p) => !alwaysExternalSet.has(p),
    );
    const allPathsStringDeduped = [
      ...alwaysExternalPaths,
      ...dedupedGatedPaths,
    ];

    const { paths: allPaths, identityMap: pathIdentityMap } =
      await deduplicatePathsByFileIdentity(allPathsStringDeduped);

    // Split into overridden vs non-overridden
    const pathsToRead = allPaths.filter((p) => !overrideMap.has(p));
    const overriddenPaths = allPaths.filter((p) => overrideMap.has(p));

    // Read non-overridden paths (all with includeExternal=true since user approved)
    const freshContents =
      pathsToRead.length > 0
        ? await readMemoryMdFiles(
            pathsToRead,
            this.config.getImportFormat(),
            this.config.getMemoryBoundaryMarkers(),
            true, // includeExternal since user approved
            this.config.getAllContextFileNames(),
            this.pluginRuleSources,
          )
        : [];

    // Combine overrides with fresh reads
    const allContents = [
      ...overriddenPaths.map((p) => overrideMap.get(p)!),
      ...freshContents,
    ];

    const loadedFilePaths = allContents
      .filter((c) => c.content !== null)
      .map((c) => c.filePath);
    this.markAsLoaded(loadedFilePaths);

    for (const filePath of loadedFilePaths) {
      const identity = pathIdentityMap.get(filePath);
      if (identity) {
        this.loadedFileIdentities.add(identity);
      }
    }

    // Track resolved @import paths so JIT discovery skips files already inlined
    const resolvedImportPaths: string[] = [];
    for (const content of allContents) {
      if (
        content.resolvedImportPaths &&
        content.resolvedImportPaths.length > 0
      ) {
        resolvedImportPaths.push(...content.resolvedImportPaths);
      }
    }
    if (resolvedImportPaths.length > 0) {
      this.markAsLoaded(resolvedImportPaths);
      const { identityMap: importIdentityMap } =
        await deduplicatePathsByFileIdentity(resolvedImportPaths);
      for (const identity of importIdentityMap.values()) {
        this.loadedFileIdentities.add(identity);
      }
    }

    return {
      contentsMap: new Map(allContents.map((c) => [c.filePath, c])),
      allContents,
    };
  }

  private markAsLoaded(paths: string[]): void {
    paths.forEach((p) => this.loadedPaths.add(p));
  }

  /**
   * Track JIT-discovered nested memory paths separately from tier-loaded
   * paths. Exposed to the Memory management UI via getCategorizedPathsWithJit()
   * so nested AGENTS.md files that were JIT-injected still appear in the list.
   * Classifies by filename: *.local.md -> local, otherwise -> project.
   */
  private trackJitDiscoveredPaths(
    newPaths: string[],
    pluginRuleGlobBaseDir?: string,
  ): void {
    if (newPaths.length === 0) return;
    const localFilenames = new Set(
      this.config
        .getAllLocalContextFileNames()
        .map((name) => path.basename(normalizePath(name))),
    );
    const existingProject = new Set(this.jitDiscoveredPaths.project);
    const existingLocal = new Set(this.jitDiscoveredPaths.local);
    const pluginBaseDir =
      pluginRuleGlobBaseDir && normalizePath(pluginRuleGlobBaseDir);
    let changed = false;
    for (const p of newPaths) {
      if (this.isPluginRulePath(p)) {
        const key = normalizePath(p);
        this.jitPluginPaths.set(
          key,
          pluginBaseDir ??
            this.jitPluginPaths.get(key) ??
            this.resolveMemoryPath(this.config.getTargetDir()),
        );
      } else if (
        !isRuleMemoryPath(p) &&
        localFilenames.has(path.basename(normalizePath(p)))
      ) {
        if (!existingLocal.has(p)) {
          this.jitDiscoveredPaths.local.push(p);
          existingLocal.add(p);
          changed = true;
        }
      } else {
        if (!existingProject.has(p)) {
          this.jitDiscoveredPaths.project.push(p);
          existingProject.add(p);
          changed = true;
        }
      }
    }
    // Silence lint: `changed` kept for future debugging / event emission.
    void changed;
  }

  /**
   * Manually resets hook dedup state. Compact refreshes reset it atomically
   * inside refreshTransaction(), so their callers do not need this method.
   */
  resetHookDedup(): void {
    this.hookFiredPaths.clear();
  }

  getLoadedPaths(): ReadonlySet<string> {
    return this.loadedPaths;
  }

  /**
   * Re-hydrate JIT-discovered nested memory paths from a resumed transcript's
   * relevant_memories (or legacy relevant_memories) attachments. Called after
   * session resume so that:
   *   - getRelevantMemoriesAttachments() does not re-emit previously-disclosed
   *     JIT files on the first post-resume turn (they'll land in the first-turn
   *     seed via getLoadedPaths()).
   *   - The Memory management UI surfaces nested AGENTS.md files that were
   *     JIT-injected in the prior session.
   */
  restoreJitPathsFromMessages(messages: readonly Message[]): void {
    const restored: string[] = [];
    const restoredPluginBases = new Map<string, string>();
    const ruleRoots = this.getProjectRuleRoots();
    for (const m of messages) {
      if (m.type !== 'attachment') continue;
      const attachment = m.attachment as
        | {
            type?: string;
            files?: Array<{
              filePath?: unknown;
              rule?: unknown;
              ruleGlobBaseDir?: unknown;
              ruleGlobs?: unknown;
            }>;
          }
        | undefined;
      if (!attachment || attachment.type !== 'relevant_memories') continue;
      if (!Array.isArray(attachment.files)) continue;
      for (const f of attachment.files) {
        if (typeof f?.filePath === 'string' && f.filePath.length > 0) {
          const filePath =
            f.rule === true ? normalizePath(f.filePath) : f.filePath;
          if (
            f.rule === true &&
            (!this.isPluginRulePath(filePath) ||
              this.getPluginRuleMetadata(filePath)?.trigger !== 'glob' ||
              (Array.isArray(f.ruleGlobs) &&
                JSON.stringify(f.ruleGlobs) !==
                  JSON.stringify(this.getPluginRuleMetadata(filePath)?.globs)))
          ) {
            continue;
          }
          const ruleRoot =
            f.rule !== true && getProjectRuleBaseDirectory(filePath);
          if (ruleRoot && ruleRoots && !ruleRoots.includes(ruleRoot)) continue;
          restored.push(filePath);
          if (
            f.rule === true &&
            typeof f.ruleGlobBaseDir === 'string' &&
            path.isAbsolute(f.ruleGlobBaseDir)
          ) {
            restoredPluginBases.set(filePath, normalizePath(f.ruleGlobBaseDir));
          }
        }
      }
    }
    if (restored.length === 0) return;
    this.markAsLoaded(restored);
    this.trackJitDiscoveredPaths(restored);
    for (const [filePath, baseDir] of restoredPluginBases) {
      this.jitPluginPaths.set(filePath, baseDir);
    }
    this.emitMemoryChanged();
  }

  /**
   * Returns the categorized memory paths from the last refresh.
   * Used by the TUI to display memory files with proper type labels.
   */
  getCategorizedPaths(): {
    global: readonly string[];
    plugin: readonly string[];
    project: readonly string[];
    local: readonly string[];
  } | null {
    if (!this.lastPaths) return null;
    return {
      global: this.lastPaths.global,
      plugin: this.lastPaths.plugin,
      project: this.lastPaths.project,
      local: this.lastPaths.local,
    };
  }

  /**
   * Like getCategorizedPaths() but also includes JIT-discovered nested memory
   * paths merged into project/local. Used by the Memory management UI so that
   * nested AGENTS.md files injected via JIT are visible to the user.
   * Tier-oriented callers (memory attachment generators) must
   * keep using getCategorizedPaths() — mixing JIT paths in there would cause
   * getRelevantMemoriesAttachments to suppress legitimate JIT emissions.
   */
  getCategorizedPathsWithJit(): {
    global: readonly string[];
    plugin: readonly string[];
    project: readonly string[];
    local: readonly string[];
  } | null {
    if (!this.lastPaths) return null;
    const existingProject = new Set(this.lastPaths.project);
    const existingLocal = new Set(this.lastPaths.local);
    const projectExtra = this.jitDiscoveredPaths.project.filter(
      (p) => !existingProject.has(p),
    );
    const localExtra = this.jitDiscoveredPaths.local.filter(
      (p) => !existingLocal.has(p),
    );
    return {
      global: this.lastPaths.global,
      plugin: [
        ...new Set([...this.lastPaths.plugin, ...this.jitPluginPaths.keys()]),
      ],
      project:
        projectExtra.length > 0
          ? [...this.lastPaths.project, ...projectExtra]
          : this.lastPaths.project,
      local:
        localExtra.length > 0
          ? [...this.lastPaths.local, ...localExtra]
          : this.lastPaths.local,
    };
  }
}
