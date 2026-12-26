/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Memory attachment generators.
 *
 * Generators covering the memory system:
 *
 *   seedStaticMemoryPaths()              — seed loadedNestedMemoryPaths for JIT dedup (no attachment)
 *   getRelevantMemoriesAttachments()        — newly discovered memory files (JIT / delta by path)
 *
 * Startup memory (global/plugin/project/local tiers + the auto-memory MEMORY.md
 * baseline) is injected ephemerally via prependUserContext() in
 * buildRequestMessages() and frozen for the session (see
 * MemoryContextManager.getUserContext()). seedStaticMemoryPaths() also seeds
 * auto-memory MEMORY.md files into readFileState, so mid-session edits flow
 * through the same edited_text_file path as other tracked text files.
 */

import * as fs from 'node:fs/promises';
import { pathInAllowedWorkingPath } from '../../tools/filesystem-permissions/filesystem.js';
import { isFileReadDenied } from '../../tools/filesystem-permissions/filesystem.js';
import { pathPermissionContextOf } from '../path-permission.js';
import {
  extractRuleFrontmatterMetadata,
  isRuleMemoryPath,
  stripFrontmatter,
} from '../../utils/memoryDiscovery.js';
import type { FileState } from '../../utils/fileStateCache.js';
import {
  type AttachmentToolUseContext,
  type AttachmentExternalContext,
  RelevantMemoriesAttachment,
} from '../types.js';

// ── seedStaticMemoryPaths ────────────────────────────────────────────────────

/**
 * Seed ctx.loadedNestedMemoryPaths from the static memory tiers so that
 * getRelevantMemoriesAttachments() does not re-emit @import-resolved children
 * that are already inlined into the startup memory content.
 *
 * Must be called once per session (first turn) and again after compaction.
 * Controlled by ctx.isFirstTurnSeedDone.
 *
 * Does NOT emit any attachments — startup memory is injected ephemerally
 * via prependUserContext() in buildRequestMessages().
 */
export function seedStaticMemoryPaths(
  ctx: AttachmentToolUseContext,
  externalCtx: AttachmentExternalContext | undefined,
): void {
  const mgr = externalCtx?.memoryContextManager;
  const sdkMemoryFileStates = externalCtx?.sdkMemoryFileStates ?? [];
  if (!mgr && sdkMemoryFileStates.length === 0) return;

  if (!ctx.isFirstTurnSeedDone) {
    // First call: seed paths loaded at startup (tier roots + @import children)
    // into the dedup set so getRelevantMemoriesAttachments does not re-emit them.
    // Exclude JIT-discovered paths — those must remain detectable as a delta.
    const jitPaths = mgr?.getJitDiscoveredPaths?.();
    const jitSet = jitPaths
      ? new Set<string>([
          ...jitPaths.project,
          ...jitPaths.local,
          ...(jitPaths.plugin ?? []),
        ])
      : null;

    for (const p of mgr?.getLoadedPaths() ?? []) {
      if (!jitSet || !jitSet.has(p)) {
        ctx.loadedNestedMemoryPaths.add(p);
      }
    }
    seedAutoMemoryIndexReadState(ctx, externalCtx);
    seedRuleFileReadState(ctx, externalCtx);
    seedSdkMemoryFileReadState(ctx, externalCtx);
    ctx.isFirstTurnSeedDone = true;
  } else {
    // Post-compact / tier-change path: re-absorb categorized tier paths
    // so their @import children don't leak into relevant_memories. JIT
    // paths added between turns stay out of this set.
    const categorized = mgr?.getCategorizedPaths?.();
    if (categorized) {
      for (const p of categorized.global) ctx.loadedNestedMemoryPaths.add(p);
      for (const p of categorized.plugin) ctx.loadedNestedMemoryPaths.add(p);
      for (const p of categorized.project) ctx.loadedNestedMemoryPaths.add(p);
      for (const p of categorized.local) ctx.loadedNestedMemoryPaths.add(p);
    }
    seedRuleFileReadState(ctx, externalCtx, true);
  }
}

function seedSdkMemoryFileReadState(
  ctx: AttachmentToolUseContext,
  externalCtx: AttachmentExternalContext | undefined,
): void {
  for (const state of externalCtx?.sdkMemoryFileStates ?? []) {
    const fileState: FileState = {
      content: state.content,
      timestamp: state.timestamp,
      offset: undefined,
      limit: undefined,
      ...(state.isPartialView ? { isPartialView: true } : {}),
      ...(state.retainIfMissing ? { retainIfMissing: true } : {}),
    };
    ctx.readFileState.set(state.filePath, fileState);
    ctx.fileReadState.set(state.filePath, fileState);
  }
}

function seedAutoMemoryIndexReadState(
  ctx: AttachmentToolUseContext,
  externalCtx: AttachmentExternalContext | undefined,
): void {
  // Auto-memory MEMORY.md reaches the model via prependUserContext, not a Read
  // tool result. Seed the same raw file bytes here so later writes surface as
  // ordinary edited_text_file attachments.
  const states =
    externalCtx?.memoryContextManager?.getAutoMemoryIndexFileStates?.();
  if (!states || states.length === 0) return;

  for (const state of states) {
    const fileState: FileState = {
      content: state.content,
      timestamp: state.timestamp,
      offset: undefined,
      limit: undefined,
      ...(state.isPartialView ? { isPartialView: true } : {}),
      ...(state.retainIfMissing ? { retainIfMissing: true } : {}),
    };
    ctx.readFileState.set(state.indexPath, fileState);
    ctx.fileReadState.set(state.indexPath, fileState);
  }
}

function seedRuleFileReadState(
  ctx: AttachmentToolUseContext,
  externalCtx: AttachmentExternalContext | undefined,
  onlyNew = false,
): void {
  // Startup rule bodies reach the model via prependUserContext and stay frozen
  // until refresh. Seed the raw disk bytes here so later edits surface as
  // ordinary edited_text_file attachments — the same change-detection path used
  // for auto-memory MEMORY.md.
  const states = externalCtx?.memoryContextManager?.getRuleFileStates?.();
  if (!states || states.length === 0) return;

  for (const state of states) {
    const pluginRule = externalCtx?.memoryContextManager?.isPluginRulePath?.(
      state.rulePath,
    );
    const previous = ctx.readFileState.get(state.rulePath);
    if (
      previous &&
      (onlyNew || (pluginRule && !previous.autoInjectedPluginRule))
    )
      continue;
    const fileState: FileState = {
      content: state.content,
      timestamp: state.timestamp,
      offset: undefined,
      limit: undefined,
      ...(pluginRule ? { autoInjectedPluginRule: true as const } : {}),
      ...(state.isPartialView ? { isPartialView: true } : {}),
    };
    ctx.readFileState.set(state.rulePath, fileState);
    ctx.fileReadState.set(state.rulePath, fileState);
  }
}

// ── getRelevantMemoriesAttachments ──────────────────────────────────────────────

/**
 * Emit a RelevantMemoriesAttachment for newly discovered memory files.
 *
 * Uses ctx.loadedNestedMemoryPaths as the "already seen" set and compares
 * against mgr.getLoadedPaths() to find new files. Plugin rules reuse the
 * discovered body and raw baseline; other nested files are read from disk.
 *
 * This covers JIT / subdirectory memory discovery triggered by file access.
 */
export async function getRelevantMemoriesAttachments(
  ctx: AttachmentToolUseContext,
  externalCtx: AttachmentExternalContext | undefined,
): Promise<RelevantMemoriesAttachment[]> {
  const mgr = externalCtx?.memoryContextManager;
  if (!mgr) return [];

  const currentPaths = mgr.getLoadedPaths();
  const pathCtx = pathPermissionContextOf(ctx);
  const changedRules = new Set<string>();
  for (const [rulePath, baseline] of ctx.pluginRuleReadStates ?? []) {
    if (
      !currentPaths.has(rulePath) ||
      mgr.getPluginRuleMetadata?.(rulePath)?.trigger !== 'glob'
    ) {
      ctx.pluginRuleReadStates?.delete(rulePath);
      if (!currentPaths.has(rulePath))
        ctx.loadedNestedMemoryPaths.delete(rulePath);
      continue;
    }
    const imports = baseline.imports ?? [];
    // A denied dependency must not be read by change detection either.
    if (
      pathCtx &&
      [rulePath, ...imports.map((file) => file.filePath)].some((p) =>
        isFileReadDenied(p, pathCtx, ctx.cwd),
      )
    )
      continue;
    // A fresh hit after reload can precede this generator. The old delivery
    // must not suppress the newly active matching scope.
    if (
      JSON.stringify(baseline.ruleGlobs) !==
      JSON.stringify(mgr.getPluginRuleMetadata?.(rulePath)?.globs)
    ) {
      if (await mgr.refreshJitPluginRuleContent?.(rulePath))
        changedRules.add(rulePath);
      continue;
    }
    const changes = await Promise.all(
      imports.map(async (file) => {
        try {
          const stats = await fs.stat(file.filePath);
          return (
            Math.floor(stats.mtimeMs) > file.timestamp &&
            (await fs.readFile(file.filePath, 'utf8')) !== file.content
          );
        } catch {
          return true;
        }
      }),
    );
    if (
      changes.some(Boolean) &&
      (await mgr.refreshJitPluginRuleContent?.(rulePath))
    )
      changedRules.add(rulePath);
  }
  const newPaths: string[] = [];
  for (const p of currentPaths) {
    if (!ctx.loadedNestedMemoryPaths.has(p) || changedRules.has(p)) {
      // Guard: only inject memory files that reside within the working
      // directory. Prevents a rogue AGENTS.md outside the workspace from
      // being auto-injected into context without user consent.
      if (
        pathCtx &&
        ((!mgr.isPluginRulePath?.(p) &&
          !pathInAllowedWorkingPath(p, pathCtx, ctx.cwd)) ||
          isFileReadDenied(p, pathCtx, ctx.cwd))
      ) {
        continue;
      }
      newPaths.push(p);
    }
  }

  if (newPaths.length === 0) return [];
  const localPaths = new Set(mgr.getJitDiscoveredPaths?.().local);
  const pluginContents = new Map(
    newPaths
      .filter((p) => mgr.isPluginRulePath?.(p))
      .map((p) => [p, mgr.getJitPluginRuleContent?.(p)] as const),
  );
  // Imported bodies are already included in the owning rule. Do not emit
  // them a second time, or bypass an explicit deny by forwarding expansion.
  const importedPaths = new Set<string>();
  for (const [filePath, file] of pluginContents) {
    if (
      file?.resolvedImportPaths?.some(
        (p) => pathCtx && isFileReadDenied(p, pathCtx, ctx.cwd),
      )
    ) {
      pluginContents.set(filePath, undefined);
      continue;
    }
    if (file?.content?.trim() && file.readState) {
      for (const p of file.resolvedImportPaths ?? []) importedPaths.add(p);
    }
  }

  const files = await Promise.all(
    newPaths
      // Independently matched roots remain roots, including in import cycles.
      .filter((p) => pluginContents.has(p) || !importedPaths.has(p))
      .map(async (filePath) => {
        // JIT-discovered files are always the 'jit' tier
        const memoryType = 'jit';
        let raw = '';
        let mtimeMs = 0;
        const pluginRule = mgr.isPluginRulePath?.(filePath) === true;
        const discovered = pluginContents.get(filePath);
        if (
          pluginRule &&
          (!discovered?.readState || discovered.content === null)
        ) {
          return { filePath, content: '', memoryType };
        }
        try {
          if (discovered?.readState) {
            raw = discovered.readState.content;
            mtimeMs = discovered.readState.timestamp;
          } else {
            const [stats, fileContent] = await Promise.all([
              fs.stat(filePath),
              fs.readFile(filePath, 'utf8'),
            ]);
            raw = fileContent;
            mtimeMs = stats.mtimeMs;
          }
        } catch {
          // File may have been deleted or access denied — skip silently
          return { filePath, content: '', memoryType };
        }

        // Strip the leading frontmatter block from rule files so internal
        // `paths:`/glob routing metadata is not injected (matches the startup
        // path and cc's parseFrontmatter). Non-rule nested memory is injected
        // verbatim.
        const isRule = isRuleMemoryPath(filePath) || pluginRule;
        const injected =
          discovered?.content ?? (isRule ? stripFrontmatter(raw) : raw);
        const ruleGlobs = pluginRule
          ? mgr.getPluginRuleMetadata?.(filePath)?.globs
          : isRule
            ? extractRuleFrontmatterMetadata(raw).globs
            : undefined;

        // Seed readFileState with the RAW disk bytes so mid-session edits to this
        // JIT-loaded file surface as edited_text_file via getChangedFiles —
        // mirroring cc's memoryFilesToAttachments seeding. isPartialView is set
        // when the injected view differs from disk so Edit/Write still require a
        // real Read first.
        const previous = ctx.readFileState.get(filePath);
        if (
          !previous ||
          (changedRules.has(filePath) && previous.autoInjectedPluginRule)
        ) {
          const fileState: FileState = {
            content: raw,
            timestamp: Math.floor(mtimeMs),
            offset: undefined,
            limit: undefined,
            autoInjectedMemory: true,
            ...(pluginRule ? { autoInjectedPluginRule: true as const } : {}),
            ...(injected !== raw ? { isPartialView: true } : {}),
          };
          ctx.readFileState.set(filePath, fileState);
          ctx.fileReadState.set(filePath, fileState);
        }

        return {
          filePath,
          content: injected,
          memoryType,
          ...(pluginRule ? { rule: true as const } : {}),
          ...(pluginRule ? { readState: discovered?.readState } : {}),
          ...(ruleGlobs?.length ? { ruleGlobs } : {}),
          ...(pluginRule
            ? { ruleGlobBaseDir: mgr.getPluginRuleGlobBaseDir?.(filePath) }
            : {}),
          ...(!isRule && localPaths.has(filePath)
            ? { unbudgeted: true as const }
            : {}),
        };
      }),
  );

  // Preserve ordinary nested-memory dedup. A blocked plugin expansion must
  // remain pending so that a later permission change can allow delivery.
  for (const file of files) {
    if (
      file.content.trim().length > 0 ||
      !mgr.isPluginRulePath?.(file.filePath)
    )
      ctx.loadedNestedMemoryPaths.add(file.filePath);
    if (file.content.trim() && file.readState) {
      (ctx.pluginRuleReadStates ??= new Map()).set(file.filePath, {
        ...file.readState,
        ruleGlobs: file.ruleGlobs,
      });
      for (const p of pluginContents.get(file.filePath)?.resolvedImportPaths ??
        [])
        ctx.loadedNestedMemoryPaths.add(p);
    }
  }

  const nonEmpty = files.filter((f) => f.content.trim().length > 0);
  if (nonEmpty.length === 0) return [];

  return [
    new RelevantMemoriesAttachment({
      type: 'relevant_memories' as const,
      files: nonEmpty,
    }),
  ];
}
