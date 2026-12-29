/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Shared post-compact finalizer.
 *
 * Builds all recovery attachments synchronously and returns them so the caller
 * can append them into `messages[]` and persist through the transcript writer handle. This
 * replaces the previous design
 * that queued candidates on `AttachmentToolUseContext` and drained them on
 * the next turn (which lost state across resume).
 *
 * Covers:
 *   - file restoration         (most recently modified session files)
 *   - approved plan path       (when missing from the new summary)
 *   - invoked skills           (createSkillAttachmentIfNeeded, MRU-sorted)
 *   - plan_mode instructions   (when currently in plan mode)
 *   - agent listing delta      (reset + re-announce full list as isInitial=true)
 *   - MCP instructions delta   (reset + re-announce all connected servers)
 *
 * Resets delta-tracking state whose state lived in the now-discarded history:
 *   - lastPlanModeState / isFirstTurnSeedDone /
 *     lastSubagentHash
 *     → undefined
 */

import {
  restoreToolFileReadState,
  readOutputReplacementPath,
} from '../attachments/transcript-state.js';
import * as fs from 'node:fs/promises';
import type { Config } from '../config/config.js';
import {
  type AttachmentMessage,
  type AttachmentToolUseContext,
  type AttachmentExternalContext,
  isToolDeclaredForAttachment,
  PostCompactRestoredFilesAttachment,
  PlanFileReferenceAttachment,
  PlanModeAttachment,
} from '../attachments/types.js';
import {
  createSkillAttachmentIfNeeded,
  getAvailableAgentTypeNames,
  getAgentListingDeltaAttachments,
  getMcpInstructionsDeltaAttachments,
  resetAgentListingDeltaState,
  resetMcpInstructionsDeltaState,
  resetLazyMcpReminderState,
  getLazyMcpReminderAttachments,
  getSkillListingAttachments,
  getSkillListingConfigFor,
  resetSkillListingState,
  createAttachmentMessage,
  type InvokedSkillRecord,
} from '../attachments/index.js';
import { extractTodosFromHistory } from '../attachments/generators/todo-generators.js';
import { getPostCompactLanguageAttachments } from '../attachments/generators/language-generators.js';
import { getBackgroundTaskStatusAttachments } from '../attachments/generators/task-generators.js';
import { seedStartupStaticMemoryFileReadState } from '../attachments/startup-memory-read-state.js';
import { getInboundUploadDir } from '../messaging/peer-files.js';
import { mapWithConcurrency } from '../utils/generators.js';
import {
  POST_COMPACT_MAX_FILES,
  selectFilesWithinBudget,
} from '../attachments/generators/restore-generators.js';
import { runLogger } from '../utils/runLogger.js';
import { READ_FILE_TOOL_NAME, SKILL_TOOL_NAME } from '../tools/tool-names.js';
import { getModelVisibleSkillsForTools } from '../workflows/workflow-skills.js';
import { isRecord } from '../utils/markdownUtils.js';
import type {
  Message,
  UserMessage,
  AssistantMessage,
  ContentBlockParam,
} from '../protocol/transcript/message.js';
import type { ContentBlock } from '../protocol/transcript/message.js';
import * as path from 'node:path';
import { getContentBlocks, isToolUseBlock } from './message-types.js';
import { pathPermissionContextOf } from '../attachments/path-permission.js';
import { restoreAttachment } from '../attachments/transcript-conversion.js';
import { isFileReadDenied } from '../tools/filesystem-permissions/filesystem.js';
import { ReadFileTool } from '../tools/read-file.js';
import { ToolErrorType } from '../tools/tool-error.js';
import { partListUnionToContent } from '../tools/tool-use-result-builder.js';
import { isFileReadResult } from '../tools/tools.js';
import {
  createToolFileStateCache,
  snapshotFileModificationTimes,
} from '../utils/fileStateCache.js';
import { TOOL_OUTPUTS_DIR } from '../utils/fileUtils.js';
import { isSubpath } from '../utils/paths.js';

// ============================================================================
// File restore utilities
// ============================================================================

const POST_COMPACT_MAX_TOKENS_PER_FILE = 5_000;

export { selectFilesWithinBudget };

export type FileRestoreCandidate =
  PostCompactRestoredFilesAttachment['files'][number];

type FileRestorePath = {
  filePath: string;
  mtime: number;
  referenceOnly: boolean;
};

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isMessage(value: unknown): value is Message {
  return isRecord(value) && isString((value as { type?: unknown }).type);
}

function userContentBlocks(msg: UserMessage): ContentBlockParam[] {
  const content = msg.message?.content;
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }];
  }
  if (Array.isArray(content)) {
    return content;
  }
  return [];
}

function assistantContentBlocks(msg: AssistantMessage): ContentBlock[] {
  const content = msg.message?.content;
  return Array.isArray(content) ? content : [];
}

function extractMessageText(msg: Message): string {
  if (msg.type === 'assistant') {
    return assistantContentBlocks(msg)
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
  }
  if (msg.type === 'user') {
    return userContentBlocks(msg)
      .map((b) => (b.type === 'text' ? b.text : ''))
      .filter((t) => t.length > 0)
      .join('\n');
  }
  return '';
}

function extractReadFilePath(input: unknown, targetDir: string): string | null {
  if (!isRecord(input)) {
    return null;
  }
  const rawPath =
    (isString(input['file_path']) && input['file_path']) ||
    (isString(input['path']) && input['path']);
  if (!rawPath) {
    return null;
  }
  return path.resolve(targetDir, rawPath);
}

function collectRestoredFilePaths(
  history: readonly Message[],
  targetDir: string,
): Set<string> {
  const restoredPaths = new Set<string>();
  const RESTORED_FILE_PATH_PREFIX = 'Path: ';
  const readPrefix = `Called the ${READ_FILE_TOOL_NAME} tool with the following input: `;
  for (const msg of history) {
    if (!isMessage(msg)) continue;
    const text = extractMessageText(msg);
    if (!text) continue;
    for (const line of text.split('\n')) {
      const match = line.startsWith(RESTORED_FILE_PATH_PREFIX)
        ? line.slice(RESTORED_FILE_PATH_PREFIX.length).trim()
        : null;
      if (match) {
        restoredPaths.add(match);
      } else if (line.startsWith(readPrefix)) {
        try {
          const filePath = extractReadFilePath(
            JSON.parse(line.slice(readPrefix.length)),
            msg.cwd ?? targetDir,
          );
          if (filePath) restoredPaths.add(filePath);
        } catch {
          // A malformed historical reminder cannot establish a preserved read.
        }
      }
    }
  }
  return restoredPaths;
}

/**
 * Visits paths from successful Read results and file contents delivered by
 * attachments. Pair legacy calls without IDs in transcript order.
 */
function walkPreservedReadPaths(
  history: readonly Message[],
  targetDir: string,
  onPath: (filePath: string) => void,
): void {
  type ReadCall = { filePath: string; cwd?: string };
  const calls = new Map<string, ReadCall>();
  const anonymousCalls: ReadCall[] = [];
  for (const msg of history) {
    if (!isMessage(msg)) continue;
    if (msg.type === 'attachment') {
      const attachment = restoreAttachment(msg.attachment);
      if (
        attachment?.type === 'file' &&
        isString(attachment.filename) &&
        attachment.filename &&
        isString(attachment.content)
      ) {
        onPath(path.resolve(msg.cwd ?? targetDir, attachment.filename));
      }
      if (
        attachment?.type === 'post_compact_restored_files' &&
        Array.isArray(attachment.files)
      ) {
        for (const file of attachment.files) {
          if (
            isRecord(file) &&
            isString(file.filePath) &&
            file.filePath &&
            isString(file.content) &&
            !file.referenceOnly
          ) {
            onPath(path.resolve(msg.cwd ?? targetDir, file.filePath));
          }
        }
      }
    } else if (msg.type === 'assistant') {
      for (const block of assistantContentBlocks(msg)) {
        if (block.type !== 'tool_use' || block.name !== READ_FILE_TOOL_NAME)
          continue;
        const filePath = extractReadFilePath(block.input, msg.cwd ?? targetDir);
        if (filePath) {
          const call = { filePath, cwd: msg.cwd };
          if (typeof block.id === 'string' && block.id)
            calls.set(block.id, call);
          else anonymousCalls.push(call);
        }
      }
    } else if (msg.type === 'user') {
      const results = userContentBlocks(msg).filter(
        (block) => block.type === 'tool_result',
      );
      for (const [index, block] of results.entries()) {
        const call = calls.get(block.tool_use_id) ?? anonymousCalls.shift();
        calls.delete(block.tool_use_id);
        if (!call || block.is_error) continue;
        const payload =
          results.length > 1 && Array.isArray(msg.toolUseResult)
            ? msg.toolUseResult[index]
            : msg.toolUseResult;
        const data = isRecord(payload) ? payload : undefined;
        if (data?.['type'] === 'file_unchanged') continue;
        const resultFile = data?.['file'];
        const resultPath = isRecord(resultFile)
          ? resultFile['filePath']
          : undefined;
        const replacementPath = readOutputReplacementPath(
          msg,
          index,
          results.length,
        );
        const actualPath = replacementPath ?? resultPath;
        onPath(
          isString(actualPath) && actualPath
            ? path.resolve(msg.cwd ?? call.cwd ?? targetDir, actualPath)
            : call.filePath,
        );
      }
    }
  }
}

function collectPreservedReadFilePaths(
  history: readonly Message[],
  targetDir: string,
): Set<string> {
  const restoredPaths = collectRestoredFilePaths(history, targetDir);
  walkPreservedReadPaths(history, targetDir, (filePath) => {
    restoredPaths.add(filePath);
  });
  return restoredPaths;
}

/**
 * Rank ordinary reads and saved result references separately by observed mtime.
 * Replayed tool results may only have message times, so check those paths on disk.
 */
async function collectRecentFilePaths(
  priorFileMtimes: ReadonlyMap<string, number | undefined>,
  skippedPaths: ReadonlySet<string>,
  ctx: AttachmentToolUseContext,
  config: Config,
): Promise<FileRestorePath[]> {
  const pathContext = pathPermissionContextOf(ctx);
  const projectTempDir = config.storage?.getProjectTempDir();
  const toolOutputsDir =
    projectTempDir && path.join(projectTempDir, TOOL_OUTPUTS_DIR);
  const toolResultsDir = config.getToolResultsDir?.();
  const sessionId = config.getSessionId?.();
  const uploadDirs = sessionId
    ? [getInboundUploadDir(sessionId)]
    : [];
  if (projectTempDir && sessionId) {
    uploadDirs.push(path.join(projectTempDir, 'images', sessionId));
  }
  const candidates = await mapWithConcurrency(
    [...priorFileMtimes].filter(([filePath]) => !skippedPaths.has(filePath)),
    8,
    async ([filePath, mtime]) => {
      if (uploadDirs.some((dir) => isSubpath(dir, filePath))) return undefined;
      const isToolOutput =
        !!toolOutputsDir && isSubpath(toolOutputsDir, filePath);
      if (pathContext && isFileReadDenied(filePath, pathContext, ctx.cwd))
        return undefined;
      const referenceOnly =
        isToolOutput || (!!toolResultsDir && isSubpath(toolResultsDir, filePath));
      if (mtime !== undefined && !referenceOnly)
        return { filePath, mtime, referenceOnly };
      try {
        const stats = await fs.stat(filePath);
        return stats.isFile()
          ? { filePath, mtime: mtime ?? Math.floor(stats.mtimeMs), referenceOnly }
          : undefined;
      } catch {
        return undefined;
      }
    },
  );
  const ranked = candidates
    .filter((candidate) => candidate !== undefined)
    .sort((a, b) => b.mtime - a.mtime);
  return [
    ...ranked
      .filter((file) => !file.referenceOnly)
      .slice(0, POST_COMPACT_MAX_FILES),
    ...ranked
      .filter((file) => file.referenceOnly)
      .slice(0, POST_COMPACT_MAX_FILES),
  ];
}

/**
 * Helper: collect preserved file paths from the new (compressed) history tail.
 * Exported for use in QueryEngine's post-compact wiring.
 */
export function collectPreservedReadFilePathsFromHistory(
  newHistory: readonly Message[],
  targetDir: string,
): Set<string> {
  return collectPreservedReadFilePaths(newHistory, targetDir);
}

export interface FinalizePostCompactArgs {
  /** The history before compression, used to recover discarded session state. */
  workingHistory: readonly Message[];
  /**
   * The history AFTER compression — summary (+ optional pending tool_use tail).
   * Used to detect which files are already preserved in the tail.
   */
  newHistory: readonly Message[];
  /** Working directory — for resolving relative Read paths. */
  targetDir: string;
  /** Runtime attachment context (mutated: delta-tracker resets). */
  ctx: AttachmentToolUseContext;
  /** Cached mtimes captured by the automatic compaction caller before reset. */
  priorFileMtimes?: ReadonlyMap<string, number | undefined>;
  /** External context snapshot (provides agentRegistry + mcpClientManager). */
  externalContext?: AttachmentExternalContext;
  /** Config — for plan path + skill manager + plan-mode state. */
  config: Config;
}

export interface FinalizePostCompactResult {
  /** AttachmentMessages the caller should append to messages[] + persist. */
  attachmentMessages: AttachmentMessage[];
  /**
   * True when the last message in newHistory is an assistant message that ends
   * with a tool_use block.  In that case attachment injection must be deferred
   * (via ctx drain queues) so it doesn't break strict tool_use/tool_result
   * pairing expected by the model.
   */
  hasPendingToolTail: boolean;
}

/**
 * Build the post-compact attachment messages and reset delta-tracking state.
 *
 * Call this once per successful compaction. The caller is responsible for:
 *   (a) pushing `attachmentMessages` onto runtime history
 *
 * This function intentionally does not mutate the message list — the caller
 * owns that, and it differs between auto-compact (adapter already swapped)
 * and manual /compress (slash-command layer).
 */
export async function finalizePostCompact(
  args: FinalizePostCompactArgs,
): Promise<FinalizePostCompactResult> {
  const {
    workingHistory,
    newHistory,
    targetDir,
    ctx,
    externalContext,
    config,
  } = args;
  const priorFileMtimes =
    args.priorFileMtimes ?? snapshotFileModificationTimes(ctx.fileReadState);

  // Detect whether the new history ends with an un-resolved tool_use tail.
  // When true, attachment injection must be deferred (can't insert messages
  // between tool_use and its pending tool_result).
  const lastMsg = newHistory[newHistory.length - 1];
  const hasPendingToolTail =
    lastMsg?.type === 'assistant' &&
    getContentBlocks(lastMsg).some(isToolUseBlock);

  // Clear the file-content LRU so that re-injected files aren't suppressed by
  // stale cache entries from the history we just discarded.
  ctx.readFileState?.clear();
  restoreToolFileReadState(ctx.fileReadState, newHistory, targetDir);

  // Post-compact attachments must describe the same tools/model the next request uses.
  const attachmentContext: AttachmentExternalContext = {
    ...externalContext,
    toolRegistry: externalContext?.toolRegistry ?? config.getToolRegistry?.(),
    effectiveModel: externalContext?.effectiveModel ?? config.getModel?.(),
  };

  const attachmentMessages: AttachmentMessage[] = [];
  try {
    for (const att of getBackgroundTaskStatusAttachments(
      config,
      ctx,
      attachmentContext.toolRegistry,
    )) {
      attachmentMessages.push(createAttachmentMessage(att));
    }
  } catch (err) {
    runLogger.log('[finalizePostCompact] background task status error:', err);
  }
  const preservesPrefix = newHistory.some(
    (m) => m.isCompactSummary && m.isCompactionPrefix,
  );
  // Memory delivery state must describe the retained history, not discarded
  // attachments. Restore surviving bodies and their change baselines in order.
  ctx.loadedNestedMemoryPaths.clear();
  ctx.pluginRuleReadStates?.clear();
  if (preservesPrefix) {
    // Rebuild only announcement baselines, preserving unrelated scopes/queues.
    resetSkillListingState(ctx);
    resetAgentListingDeltaState(ctx);
    resetMcpInstructionsDeltaState(ctx);
    resetLazyMcpReminderState(ctx);
  }
  for (const message of newHistory) {
    if (message.type !== 'attachment') continue;
    if (
      preservesPrefix ||
      message.attachment.type === 'relevant_memories' ||
      message.attachment.type === 'edited_text_file'
    ) {
      restoreAttachment(message.attachment)?.restoreAttachmentContext(
        ctx,
        message.cwd,
      );
    }
  }

  // The first request after compaction carries the refreshed memory prefix.
  // Track later edits against the same file versions used by that prefix.
  seedStartupStaticMemoryFileReadState(ctx, config.getMemoryContextManager?.());

  const planPath = config.getApprovedPlanPath?.() ?? null;

  // ── 1. File restoration ────────────────────────────────────────────────────
  try {
    const preservedPaths = collectPreservedReadFilePathsFromHistory(
      newHistory,
      targetDir,
    );
    // These files have dedicated startup/memory/plan recovery paths. Filter
    // before selecting the five candidates.
    const memory =
      externalContext?.memoryContextManager ??
      config.getMemoryContextManager?.();
    const excludedPaths = [
      ...ctx.loadedNestedMemoryPaths,
      ...(memory?.getLoadedPaths() ?? []),
      ...(memory?.getRuleFileStates?.().map((file) => file.rulePath) ?? []),
      ...(memory
        ?.getAutoMemoryIndexFileStates?.()
        .map((file) => file.indexPath) ?? []),
      ...((
        externalContext?.sdkMemoryFileStates ??
        config.getSdkMemoryFileStates?.()
      )?.map((file) => file.filePath) ?? []),
      ...(planPath ? [planPath] : []),
    ];
    for (const filePath of excludedPaths)
      preservedPaths.add(path.resolve(targetDir, filePath));
    const candidates = await collectRecentFilePaths(
      priorFileMtimes,
      preservedPaths,
      ctx,
      config,
    );
    const files = selectFilesWithinBudget(
      await readCurrentRestoreFiles(candidates, ctx, config),
    );
    if (files.length > 0) {
      const attachment: PostCompactRestoredFilesAttachment =
        new PostCompactRestoredFilesAttachment({
          type: 'post_compact_restored_files',
          files,
        });
      attachmentMessages.push(createAttachmentMessage(attachment));
    }
  } catch (err) {
    runLogger.log('[finalizePostCompact] file restore error:', err);
  }

  // ── 2. Approved plan path fallback ────────────────────────────────────────
  if (planPath && !summaryMentionsPlan(workingHistory, newHistory, planPath)) {
    attachmentMessages.push(
      createAttachmentMessage(
        new PlanFileReferenceAttachment({
          type: 'plan_file_reference',
          planFilePath: planPath,
        }),
      ),
    );
  }

  // ── 3. Invoked skills ─────────────────────────────────────────────────────
  try {
    const skillManager = config.getSkillManager?.();
    if (skillManager) {
      // Main-session attachment contexts carry a session ID, while main skill
      // invocations share the "main" cache key.
      const agentId = ctx.isMainAgent === false ? ctx.agentId : 'main';
      const activeSkills = skillManager.getActiveSkillsWithTimestamp(agentId);
      const invoked: InvokedSkillRecord[] = activeSkills.map(
        ({ skill, invokedAt }) => ({
          name: skill.name,
          path: skill.location,
          content:
            skillManager.getRenderedBody(skill.name, agentId) ??
            skill.body ??
            '',
          invokedAt,
        }),
      );
      const skillAttachment = createSkillAttachmentIfNeeded(
        invoked,
        newHistory,
        (name, content) => skillManager.setRenderedBody(name, content, agentId),
      );
      if (skillAttachment) {
        attachmentMessages.push(createAttachmentMessage(skillAttachment));
      }
    }
  } catch (err) {
    runLogger.log('[finalizePostCompact] skill attachment error:', err);
  }

  // ── 3b. Available skill listing ───────────────────────────────────────────
  // Separate failure domain from the invoked-skill body above: the listing is
  // what keeps the model aware of every skill, so it must survive an error
  // while collecting active skills.
  try {
    const skillManager = config.getSkillManager?.();
    if (skillManager) {
      // The listing lived in the discarded prefix. Reset the delta state and
      // re-run the generator as an initial turn so uninterrupted execution and
      // resume rebuild the same model-visible context after compaction —
      // symmetric with the agent-listing / MCP paths in step 5.
      if (!preservesPrefix) resetSkillListingState(ctx);
      const skills = getModelVisibleSkillsForTools(
        config,
        isToolDeclaredForAttachment(attachmentContext, SKILL_TOOL_NAME)
          ? [SKILL_TOOL_NAME]
          : [],
        { isMainSession: ctx.isMainAgent !== false },
      );
      if (skills !== null) {
        const skillListings = await getSkillListingAttachments(
          ctx,
          skills,
          true,
          await getSkillListingConfigFor(skills, config, {
            model: attachmentContext.effectiveModel,
          }),
        );
        for (const attachment of skillListings) {
          attachmentMessages.push(createAttachmentMessage(attachment));
        }
      }
    }
  } catch (err) {
    runLogger.log('[finalizePostCompact] skill listing error:', err);
  }

  // ── 4. Plan mode state ────────────────────────────────────────────────────
  // When the session is currently in plan mode, re-inject the instructions
  // so the model keeps operating in plan mode after the summary replaces
  // prior reminders.
  try {
    if (config.isPlanMode?.()) {
      const availableAgentTypes =
        getAvailableAgentTypeNames(attachmentContext);
      const planExists = planPath
        ? await fs.stat(planPath).then((stat) => stat.isFile(), () => false)
        : false;
      const planMode: PlanModeAttachment = new PlanModeAttachment({
        type: 'plan_mode',
        reminderType: 'full',
        isActive: true,
        planFilePath: planPath ?? '',
        planExists,
        ...(config.isAsyncUserInteractionEnabled()
          ? { asyncUserInteraction: true }
          : {}),
        ...(availableAgentTypes ? { availableAgentTypes } : {}),
      });
      attachmentMessages.push(createAttachmentMessage(planMode));
    }
  } catch (err) {
    runLogger.log('[finalizePostCompact] plan_mode attachment error:', err);
  }

  // ── 5. Reset + re-announce delta-tracked attachments ──────────────────────
  // The old history carried the previous agent-listing / MCP-instruction
  // announcements; after compaction those tokens are gone. Reset tracking
  // sets to empty, then call the generators — they diff against the (now
  // empty) sets and emit a full re-announcement.
  try {
    if (!preservesPrefix) resetAgentListingDeltaState(ctx);
    for (const att of getAgentListingDeltaAttachments(ctx, attachmentContext)) {
      attachmentMessages.push(createAttachmentMessage(att));
    }
  } catch (err) {
    runLogger.log('[finalizePostCompact] agent listing delta error:', err);
  }
  try {
    if (!preservesPrefix) resetMcpInstructionsDeltaState(ctx);
    for (const att of getMcpInstructionsDeltaAttachments(
      ctx,
      attachmentContext,
    )) {
      attachmentMessages.push(createAttachmentMessage(att));
    }
  } catch (err) {
    runLogger.log('[finalizePostCompact] mcp instructions delta error:', err);
  }
  // The lazy MCP catalog that was announced lived in discarded history.
  // Forget it and re-emit the full catalog in the recovery bundle so the
  // continuation right after compaction can still see every server/tool.
  try {
    if (!preservesPrefix) resetLazyMcpReminderState(ctx);
    for (const att of getLazyMcpReminderAttachments(ctx, attachmentContext)) {
      attachmentMessages.push(createAttachmentMessage(att));
    }
  } catch (err) {
    runLogger.log('[finalizePostCompact] lazy mcp reminder error:', err);
  }

  // ── 6. Reply language ────────────────────────────────────────────────────
  // Compaction can discard the last reply-language reminder. Replay it from
  // pre-compaction history so the model retains the established preference.
  // The pending turn comes later, so its language reminder takes precedence.
  try {
    for (const attachment of getPostCompactLanguageAttachments(workingHistory)) {
      attachmentMessages.push(createAttachmentMessage(attachment));
    }
  } catch (err) {
    runLogger.log('[finalizePostCompact] language attachment error:', err);
  }

  // ── 7. Reset discarded-history baselines for next-turn generators ─────────
  // These reminders and first-turn seeds lived in discarded history/state:
  // replay current baselines, including auto-memory MEMORY.md readFileState
  // seeds used for later edited_text_file detection.
  ctx.isFirstTurnSeedDone = false;
  ctx.lastSubagentHash = undefined;
  // workingHistory is about to be discarded; save the last write_todos state so
  // getTodoReminderAttachments() can fall back to it after compression.
  ctx.lastKnownTodos = extractTodosFromHistory(workingHistory);

  runLogger.log(
    `[finalizePostCompact] produced ${attachmentMessages.length} attachment(s); delta state reset.`,
  );

  return { attachmentMessages, hasPendingToolTail };
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/** Read current disk contents for the selected paths. */
async function readCurrentRestoreFiles(
  candidates: readonly FileRestorePath[],
  ctx: AttachmentToolUseContext,
  config: Config,
): Promise<FileRestoreCandidate[]> {
  const pathContext = pathPermissionContextOf(ctx);
  const files: FileRestoreCandidate[] = [];
  for (const { filePath, mtime, referenceOnly } of candidates) {
    if (pathContext && isFileReadDenied(filePath, pathContext, ctx.cwd))
      continue;
    if (referenceOnly) {
      files.push(fileReference(filePath, ctx.cwd, 'path_only', mtime));
      continue;
    }
    try {
      // Isolate tool baselines until the chosen attachments are actually
      // delivered. Rejected/over-budget reads must not grant Edit a baseline.
      const fileReadState = createToolFileStateCache();
      const invocation = new ReadFileTool(config).build({
        file_path: filePath,
      });
      const read = await invocation.executeWithContext!({
        signal: new AbortController().signal,
        fileReadState,
        agentId: ctx.agentId,
        invocationOrigin: 'internal',
        dedupUnchangedReads: false,
        fileReadingLimits: {
          maxTokens: POST_COMPACT_MAX_TOKENS_PER_FILE,
          wholeFile: true,
        },
      });
      const state = fileReadState.get(filePath);
      if (
        read.error?.type === ToolErrorType.FILE_TOO_LARGE ||
        state?.isPartialView
      ) {
        files.push(fileReference(filePath, ctx.cwd, 'too_large', mtime));
        continue;
      }
      if (
        read.error ||
        !isFileReadResult(read.toolUseResult) ||
        (read.toolUseResult.type !== 'text' &&
          read.toolUseResult.type !== 'notebook') ||
        !state
      )
        continue;
      const payload = read.toolUseResult;
      if (payload.type === 'notebook') {
        const content =
          payload.file.cells.length === 0
            ? []
            : partListUnionToContent(read.llmContent);
        files.push({
          filePath,
          displayPath: path.relative(ctx.cwd, filePath),
          content: JSON.stringify(payload.file.cells),
          formattedParts:
            typeof content === 'string'
              ? [{ type: 'text', text: content }]
              : [...content],
          readResult: payload,
          truncated: false,
          readState: {
            timestamp: state.timestamp,
            offset: state.offset,
            limit: state.limit,
            isPartialView: false,
            contentNotInModelContext: false,
          },
        });
        continue;
      }
      if (typeof read.llmContent !== 'string') continue;
      files.push({
        filePath,
        displayPath: path.relative(ctx.cwd, filePath),
        content: payload.file.content,
        formattedContent: read.llmContent,
        readResult: payload,
        truncated: false,
        readState: {
          timestamp: state.timestamp,
          offset: state.offset,
          limit: state.limit,
          isPartialView: payload.file.numLines < payload.file.totalLines,
          contentNotInModelContext: false,
        },
      });
    } catch (error) {
      runLogger.debug('[finalizePostCompact] skipped unreadable restore file', {
        filePath,
        error,
      });
    }
  }
  return files;
}

function fileReference(
  filePath: string,
  cwd: string,
  reason: 'path_only' | 'too_large',
  timestamp: number,
): FileRestoreCandidate {
  return {
    filePath,
    displayPath: path.relative(cwd, filePath),
    content: '',
    truncated: false,
    referenceOnly: true,
    referenceReason: reason,
    // The model never saw the body, so record a partial baseline instead of
    // leaving no record: Edit/Write then require a fresh Read rather than
    // taking the missing-record recovery branch.
    readState: {
      timestamp,
      offset: 1,
      limit: undefined,
      isPartialView: true,
    },
  };
}

function summaryMentionsPlan(
  workingHistory: readonly Message[],
  newHistory: readonly Message[],
  planPath: string,
): boolean {
  const previousIds = new Set(workingHistory.map((message) => message.uuid));
  const summary = newHistory.findLast(
    (message) =>
      message.type === 'user' &&
      message.isCompactSummary === true &&
      !previousIds.has(message.uuid),
  );
  if (!summary) return false;

  // Accept prose and Markdown delimiters without matching a different file
  // such as a backup whose path starts with the approved plan path.
  const escapedPath = planPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const reference = new RegExp(
    '(?:^|[\\s`"\'(\\[{<])' + escapedPath +
      '(?=$|[\\s`"\')\\]}>，。；：！？,;:!?]|\\.(?=\\s|$))',
  );
  return reference.test(extractMessageText(summary));
}
