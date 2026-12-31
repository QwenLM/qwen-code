/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  readOmittedArtifacts,
  readReportedArtifacts,
} from './reported-artifacts.js';
import {
  splitInsightSegments,
  type ParsedInsight,
} from '@qwen-code/qwen-code-core/utils/insight-segments.js';
import {
  isAskUserQuestionToolName,
  isSkillQuery,
  isSkillToolName,
  PROJECTED_SKILL_QUERY,
} from '../constants/toolNames.js';
import {
  isTaskExecutionMode,
  parseDaemonBackgroundTurn,
  parseQwenAgentMessageMeta,
  QWEN_AGENT_MESSAGE_META_KEY,
} from '@qwen-code/sdk-protocol';
import type {
  DaemonBackgroundTurn,
  DaemonLoopStop,
  QwenAgentMessageMeta,
  DaemonTranscriptBlock,
  DaemonTextTranscriptBlock,
  DaemonToolTranscriptBlock,
  DaemonShellTranscriptBlock,
  DaemonStatusTranscriptBlock,
  DaemonUserShellTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonMessage,
  DaemonMessageToolCall,
  DaemonMessageToolCallContent,
  DaemonMessageToolCallStatus,
  DaemonMessageToolKind,
  DaemonMessageTodoItem,
  DaemonUserMessage,
} from './messageTypes.js';
import {
  backgroundShellTaskId,
  isActiveToolStatus,
  isSubAgentToolCall,
  projectTerminalBackgroundAgentTool,
  resolveToolCallName,
} from './toolClassification.js';
import {
  isTodoWriteToolName,
  parseTodoItemsFromEntries,
} from '../utils/todos.js';
import { parseAsyncUserReply } from '@qwen-code/qwen-code-core/utils/async-user-reply.js';
import {
  parseContextCompressionMeta,
  type ContextCompressionMeta,
} from '../utils/contextCompression.js';
import {
  parseModelChangeDividerData,
  parseReasoningEffortChangeDividerData,
  type ModelChangeDividerData,
  type ReasoningEffortChangeDividerData,
} from '../utils/timeline-dividers.js';

interface PermissionToolInfo {
  title?: string;
  args?: Record<string, unknown>;
}

type DaemonPermissionTranscriptBlock = Extract<
  DaemonTranscriptBlock,
  { kind: 'permission' }
>;

type ExtendedDaemonTextTranscriptBlock = DaemonTextTranscriptBlock & {
  meta?: {
    source?: unknown;
  };
};

interface TranscriptMessageLabels {
  promptCancelled?: string;
  branchSuccess?: (name: string) => string;
  modelStreamInterrupted?: string;
  loopDetected?: string;
  /** Text for a loop stop whose cause is known; undefined falls back. */
  loopDetectedFor?: (loop: DaemonLoopStop) => string | undefined;
}

interface TranscriptMessageOptions {
  labels?: TranscriptMessageLabels;
  includeSourceIdentity?: boolean;
  safeToolProjection?: boolean;
  assumePriorConversation?: boolean;
}

interface BackgroundAgentTaskUpdate {
  status: string;
  awaitingProcessing: boolean;
  endTime: number;
}

/**
 * The session agent behind a user or assistant block: its live / replayed
 * `_meta.qwenAgentMessage`, or, in an exported transcript (which carries no
 * `meta`), the block's `author`. The exported form keeps only the name, which
 * is enough to render the reply as the agent's own message.
 */
function agentMessageOfBlock(
  block: DaemonTextTranscriptBlock,
  meta: Record<string, unknown> | undefined,
): QwenAgentMessageMeta | undefined {
  const live = parseQwenAgentMessageMeta(meta?.[QWEN_AGENT_MESSAGE_META_KEY]);
  if (live) return live;
  if (block.kind !== 'user' && block.kind !== 'assistant') return undefined;
  const author = getRecord((block as { author?: unknown }).author);
  const name = getString(author, 'name')?.trim();
  if (!name) return undefined;
  return {
    kind: block.kind === 'assistant' ? 'agent_message' : 'agent_mention',
    author: { agentId: '', name },
  };
}

function collectBackgroundTaskUpdates(
  blocks: readonly DaemonTranscriptBlock[],
) {
  const agentUpdates = new Map<string, BackgroundAgentTaskUpdate>();
  const latestTasks = new Map<string, Record<string, unknown>>();
  const tasksByExecution = new Map<
    string,
    Record<string, unknown> | undefined
  >();
  const lastConsumedTaskIndex = new Map<string, number>();
  const automaticTaskIds = new Set<string>();
  for (const [index, block] of blocks.entries()) {
    const meta = getRecord((block as ExtendedDaemonTextTranscriptBlock).meta);
    const source = block.kind === 'status' ? block.source : meta?.['source'];
    const completed = source === 'background_task_completed';
    const task = getRecord(
      block.kind === 'status' ? block.data : meta?.['backgroundTask'],
    );
    const taskId = getString(task, 'taskId');
    if (task && taskId && (completed || source === 'background_notification')) {
      latestTasks.set(taskId, task);
      if (!completed) lastConsumedTaskIndex.set(taskId, index);
      const toolUseId = getString(task, 'toolUseId');
      const status = getString(task, 'status');
      if (
        task['kind'] === 'agent' &&
        toolUseId &&
        status &&
        (block.kind === 'status' || meta?.['qwenDiscreteMessage'] === true)
      ) {
        agentUpdates.set(toolUseId, {
          status,
          awaitingProcessing: completed && task['displayOnly'] !== true,
          endTime:
            (!completed ? agentUpdates.get(toolUseId)?.endTime : undefined) ??
            block.serverTimestamp ??
            block.clientReceivedAt,
        });
      }
    }
    const turn = parseDaemonBackgroundTurn(
      block.backgroundTurn ?? meta?.['backgroundTurn'],
    );
    if (
      !turn ||
      completed ||
      ('parentToolCallId' in block && block.parentToolCallId)
    )
      continue;
    if (tasksByExecution.has(turn.turnId)) {
      // A paginated transcript can keep the turn and its notification after
      // the earlier completion block has scrolled out of the window.
      if (
        source === 'background_notification' &&
        taskId === turn.taskId &&
        task?.['fromSession']
      ) {
        tasksByExecution.set(turn.turnId, task);
      }
      continue;
    }
    lastConsumedTaskIndex.set(turn.taskId, index);
    automaticTaskIds.add(turn.taskId);
    const result = latestTasks.get(turn.taskId);
    tasksByExecution.set(turn.turnId, result);
    const agentUpdate = agentUpdates.get(
      turn.toolUseId ?? getString(result, 'toolUseId') ?? '',
    );
    if (agentUpdate) agentUpdate.awaitingProcessing = false;
  }
  return {
    agentUpdates,
    tasksByExecution,
    lastConsumedTaskIndex,
    automaticTaskIds,
  };
}

function isIgnoredWebShellStatus(text: string): boolean {
  // `model.changed` projects to a `status` block, not a `debug` one, so this
  // stays text-keyed. Web Shell suppresses SDK `model.changed` status noise
  // because the active model is reflected in the composer picker.
  return text.startsWith('Model switched: ');
}

/**
 * Whole shape of the legacy top-level projection — `<event-type>
 * (unrecognized daemon event): <payload>` — anchored at the start. Matching
 * the marker anywhere in the text would hide any block that merely quotes it,
 * such as a malformed payload carrying an upstream peer's message.
 *
 * The payload is deliberately unconstrained. `DaemonEvent.data` is `unknown`
 * and `stringifyJson` returns strings verbatim, serializes primitives as
 * `42` / `true` / `null`, and yields `''` for `undefined` — so keying on a
 * leading `{` would let every non-object payload slip through. The event-type
 * prefix plus the fixed phrase is specific enough on its own.
 */
const LEGACY_UNRECOGNIZED_EVENT_PATTERN =
  /^[A-Za-z0-9_.-]+ \(unrecognized daemon event\): /;

/**
 * The legacy `session_update` projection is `<kind>: <json>` — no marker to
 * key on, so those blocks can only be matched by kind name. Deliberately
 * scoped to the kinds known to have leaked into transcripts before the
 * normalizer suppressed them at the source: `usage_update` (#8790, the
 * original spam report) and `a2ui`, whose command JSON the bridge splits out
 * of the tool frame precisely to keep it out of transcripts. Anchored, and
 * requiring the `: {` shape, so prose starting with the word still renders.
 */
const LEGACY_SUPPRESSED_SESSION_UPDATE_PREFIXES = [
  'usage_update: {',
  'a2ui: {',
];

/**
 * Daemon frames the normalizer had no case for are developer diagnostics —
 * a raw JSON dump of an event this client does not understand. They routinely
 * appear whenever the daemon ships a new event kind ahead of the UI, and
 * rendering them drops unreadable JSON into the middle of the conversation.
 *
 * Keyed on the normalizer's `debugReason` rather than the block text. The
 * SDK names reasons by category: `unrecognized_*` is forward-compat noise,
 * hidden here by prefix so a reason a newer SDK adds is covered without a
 * Web Shell change. Everything else deliberately stays visible — `malformed_*`
 * means a frame this client *does* know arrived broken and is worth
 * surfacing, and client-dispatched debug blocks (e.g. the model-switch
 * summary) carry no `debugReason` at all.
 *
 * `WebShellTranscript` is a public entry point that takes already-projected
 * blocks from its caller, so blocks projected — or persisted — by an SDK older
 * than `debugReason` still arrive here with no reason at all. Those are
 * matched by shape instead, and only ever by shape: text matching is a
 * compatibility shim, so it is scoped to `debug` blocks (this helper is also
 * called for `status`, which never carried these projections) and anchored to
 * the whole projection, never a substring. A block that merely quotes a
 * marker — a malformed payload relaying an upstream message, a
 * client-dispatched summary, an ordinary status line — keeps rendering.
 *
 * Legacy `session_update` blocks have no marker, so they are matched by kind
 * name instead — see the prefix list above. That list is closed on purpose: a
 * generic `<word>: {` rule would swallow legitimate diagnostics. An old block
 * for some other unrecognized session-update kind therefore still renders;
 * new projections carry the reason and are covered.
 */
function isUnrecognizedDaemonDebug(
  block: DaemonStatusTranscriptBlock,
): boolean {
  if (block.debugReason !== undefined) {
    return block.debugReason.startsWith('unrecognized_');
  }
  // Only `debug` blocks ever carried an unrecognized projection; a `status`
  // block matching one of these shapes is real content.
  if (block.kind !== 'debug') return false;
  return (
    LEGACY_UNRECOGNIZED_EVENT_PATTERN.test(block.text) ||
    LEGACY_SUPPRESSED_SESSION_UPDATE_PREFIXES.some((prefix) =>
      block.text.startsWith(prefix),
    )
  );
}

// Resubmitting a prompt the daemon stopped for loop protection tends to
// re-loop, so no retry affordance is offered for these turn errors.
// A Goal quota failure is reported to the host, but has no user prompt to replay.
export function isRetryableTurnErrorKind(
  errorKind: string | undefined,
  code?: string,
): boolean {
  return errorKind !== 'loop_detected' && code !== 'goal_subscription_quota';
}

function getErrorDisplayText(
  block: DaemonStatusTranscriptBlock,
  labels?: TranscriptMessageLabels,
): string {
  if (block.errorKind === 'loop_detected') {
    return (
      (block.loop ? labels?.loopDetectedFor?.(block.loop) : undefined) ??
      labels?.loopDetected ??
      block.text
    );
  }
  if (
    block.errorKind === 'model_stream_interrupted' ||
    // Older daemons emit this turn_error before they know about errorKind.
    (block.source === 'turn_error' &&
      block.text.trim().toLowerCase() === 'terminated')
  ) {
    return labels?.modelStreamInterrupted ?? block.text;
  }
  return block.text;
}

function getErrorMessageData(
  data: unknown,
  errorKind: DaemonStatusTranscriptBlock['errorKind'],
): { data?: unknown } {
  if (data === undefined) return {};
  if (!errorKind) return { data };
  return {
    data: {
      ...(getRecord(data) ?? { value: data }),
      errorKind,
    },
  };
}

function getSessionBranchDisplayName(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const branchData = data as {
    displayName?: unknown;
    newSessionId?: unknown;
  };
  if (typeof branchData.displayName === 'string' && branchData.displayName) {
    return branchData.displayName;
  }
  return typeof branchData.newSessionId === 'string'
    ? branchData.newSessionId.slice(0, 8)
    : null;
}

/**
 * Extract image content blocks from mid-turn injected message items.
 * Returns an array of {data, mimeType} objects for rendering in the transcript.
 */
function getMidTurnInjectedImages(
  data: unknown,
):
  | Array<{ data: string; mimeType: string; attachmentId?: string }>
  | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const items = (data as { items?: unknown }).items;
  if (!Array.isArray(items) || items.length === 0) return undefined;

  const images: Array<{
    data: string;
    mimeType: string;
    attachmentId?: string;
  }> = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const content = (item as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;

    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const type = (block as { type?: unknown }).type;
      const blockData = (block as { data?: unknown }).data;
      const mimeType = (block as { mimeType?: unknown }).mimeType;

      if (
        type === 'image' &&
        typeof blockData === 'string' &&
        typeof mimeType === 'string'
      ) {
        const record = block as Record<string, unknown>;
        images.push({
          data: blockData,
          mimeType,
          ...(typeof record['attachmentId'] === 'string'
            ? { attachmentId: record['attachmentId'] }
            : {}),
        });
      }
    }
  }

  return images.length > 0 ? images : undefined;
}

function getMidTurnInjectedFiles(
  data: unknown,
): Array<{ name: string; mimeType: string; attachmentId: string }> | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const items = (data as { items?: unknown }).items;
  if (!Array.isArray(items)) return undefined;
  const files = items.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const content = (item as { content?: unknown }).content;
    if (!Array.isArray(content)) return [];
    return content.flatMap((block) => {
      if (!block || typeof block !== 'object') return [];
      const record = block as Record<string, unknown>;
      return record['type'] === 'resource' &&
        typeof record['attachmentId'] === 'string'
        ? [
            {
              name: record['attachmentId'],
              attachmentId: record['attachmentId'],
              mimeType:
                typeof record['mimeType'] === 'string'
                  ? record['mimeType']
                  : 'application/octet-stream',
            },
          ]
        : [];
    });
  });
  return files.length > 0 ? files : undefined;
}

/**
 * Collect text content blocks from mid-turn injected message items. The
 * degraded-media drain echo ships an empty `messages` array whose items carry
 * only the unavailability notice, so the echo text can be empty while the
 * items still hold renderable text.
 */
export function getMidTurnInjectedText(message: {
  text: string;
  data?: unknown;
}): string {
  const { data } = message;
  if (message.text || !data || typeof data !== 'object') return message.text;
  const items = (data as { items?: unknown }).items;
  if (!Array.isArray(items) || items.length === 0) return message.text;

  const texts: string[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const content = (item as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;

    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if ((block as { type?: unknown }).type !== 'text') continue;
      const text = (block as { text?: unknown }).text;
      if (typeof text === 'string' && text.length > 0) texts.push(text);
    }
  }

  return texts.join('\n');
}

function isBackgroundNotificationBlock(
  block: DaemonTextTranscriptBlock,
): boolean {
  const extended = block as ExtendedDaemonTextTranscriptBlock;
  return extended.meta?.['source'] === 'background_notification';
}

function getBackgroundNotificationData(
  block: DaemonTextTranscriptBlock,
): Record<string, unknown> | undefined {
  const extended = block as ExtendedDaemonTextTranscriptBlock;
  return getRecord(extended.meta?.['backgroundTask']) ?? undefined;
}

/**
 * The `role: 'system'` notice an assistant block renders as, with the payloads
 * the notice row carries, or `undefined` when the block renders as assistant
 * text. This is the renderer's own decision, kept in one place because a
 * `meta.source` list cannot express it: the compression notice is recognised by
 * payload keys (`meta.contextCompressionNotice` / `meta.contextCompression`)
 * while its `meta.source` is `slash_command` (#12141).
 */
type AssistantSystemNotice =
  | {
      source: 'background_notification';
      data: Record<string, unknown> | undefined;
    }
  | { source: 'vision_bridge_notice'; data: unknown }
  | { source: 'model_change'; data: ModelChangeDividerData }
  | {
      source: 'reasoning_effort_change';
      data: ReasoningEffortChangeDividerData;
    }
  | {
      source: 'context_compression';
      notice: ContextCompressionMeta | undefined;
      noticePayload: unknown;
      compression: ContextCompressionMeta | undefined;
      compressionPayload: unknown;
    };

function classifyAssistantSystemNotice(
  block: DaemonTextTranscriptBlock,
): AssistantSystemNotice | undefined {
  if (isBackgroundNotificationBlock(block)) {
    return {
      source: 'background_notification',
      data: getBackgroundNotificationData(block),
    };
  }
  const meta = getRecord(block.meta);
  if (meta?.['source'] === 'vision_bridge_notice') {
    return { source: 'vision_bridge_notice', data: meta['visionBridgeNotice'] };
  }
  if (meta?.['source'] === 'model_change') {
    const modelChange = parseModelChangeDividerData(meta['modelChange']);
    if (modelChange) {
      return { source: 'model_change', data: modelChange };
    }
  }
  if (meta?.['source'] === 'reasoning_effort_change') {
    const effortChange = parseReasoningEffortChangeDividerData(
      meta['reasoningEffortChange'],
    );
    if (effortChange) {
      return { source: 'reasoning_effort_change', data: effortChange };
    }
  }
  const noticePayload = meta?.['contextCompressionNotice'];
  const notice = parseContextCompressionMeta(noticePayload);
  const compressionPayload = meta?.['contextCompression'];
  const compression = parseContextCompressionMeta(compressionPayload);
  // A payload this client cannot read means it and the daemon disagree on the
  // schema. Take the ordinary path then and let the block's own text through:
  // rendering only the half that still parses would drop the other half's
  // sentence, and `content` carries both.
  const unreadable =
    (noticePayload !== undefined && notice === undefined) ||
    (compressionPayload !== undefined && compression === undefined);
  if (!(notice || compression) || unreadable) return undefined;
  return {
    source: 'context_compression',
    notice,
    noticePayload,
    compression,
    compressionPayload,
  };
}

/**
 * Whether an assistant block renders as a `role: 'system'` notice instead of
 * assistant text. Consumers that publish a turn's final answer ask the adapter
 * rather than re-deriving the notice set, so a future notice source is excluded
 * from them by construction.
 */
export function assistantBlockRendersAsSystemNotice(
  block: DaemonTranscriptBlock,
): boolean {
  return (
    block.kind === 'assistant' &&
    classifyAssistantSystemNotice(block as DaemonTextTranscriptBlock) !==
      undefined
  );
}

function isTextBlockEmpty(block: DaemonTextTranscriptBlock): boolean {
  return block.text.length === 0;
}

/**
 * Sum the per-block token usage the SDK reducer stamped onto assistant blocks
 * when several merge into one rendered message. Returns undefined when neither
 * side has usage, so the message field stays absent rather than a spurious 0/0.
 */
function mergeAssistantUsage(
  a:
    | { inputTokens: number; outputTokens: number; cachedTokens?: number }
    | undefined,
  b:
    | { inputTokens: number; outputTokens: number; cachedTokens?: number }
    | undefined,
):
  | { inputTokens: number; outputTokens: number; cachedTokens?: number }
  | undefined {
  if (!a) return b;
  if (!b) return a;
  const cachedTokens = (a.cachedTokens ?? 0) + (b.cachedTokens ?? 0);
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    ...(cachedTokens > 0 ? { cachedTokens } : {}),
  };
}

export function transcriptBlocksToDaemonMessages(
  blocks: readonly DaemonTranscriptBlock[],
  options: TranscriptMessageOptions = {},
): DaemonMessage[] {
  const messages: DaemonMessage[] = [];
  const retainSourceIdentity = options.includeSourceIdentity === true;
  const safeToolProjection = options.safeToolProjection === true;
  const promptCancelledText =
    options.labels?.promptCancelled ?? 'Request cancelled.';
  // Replay can contain thousands of blocks. Keep tool calls indexed by callId
  // so later tool updates, parented children, and permission placeholders
  // merge in O(1)
  // instead of scanning the rendered message list for every block.
  // Subagent-owned assistant/thought/tool blocks are expected to carry
  // parentToolCallId; unparented blocks are rendered as top-level transcript.
  const toolsByCallId = new Map<string, DaemonMessageToolCall>();
  const serverStartTimes = new Map<string, number>();
  const executionTimes = new Map<
    string,
    Pick<DaemonToolTranscriptBlock, 'startedAt' | 'completedAt' | 'durationMs'>
  >();
  const permissionToolInfoByCallId = new Map<string, PermissionToolInfo>();
  const {
    agentUpdates: backgroundAgentTaskUpdates,
    tasksByExecution: backgroundTasksByExecution,
    lastConsumedTaskIndex,
    automaticTaskIds,
  } = collectBackgroundTaskUpdates(blocks);
  let currentAssistantIdx: number | null = null;
  let currentThinkingIdx: number | null = null;
  // Tool cards are standalone transcript turns. Once a tool is emitted,
  // the next top-level assistant/thought block must start a fresh assistant
  // message instead of being appended to text that appeared before the tool.
  let needsNewContentMessage = false;
  let previousPromptId: string | undefined;
  let hasConversationContent = options.assumePriorConversation === true;
  let lastKnownModelId: string | undefined;
  let lastKnownModelLabel: string | undefined;
  const pushModelChangeDivider = (
    blockId: string,
    text: string,
    change: ModelChangeDividerData,
    timestamp: number,
    legacyTextDerived = false,
  ) => {
    const previousModelId = change.previousModelId ?? lastKnownModelId;
    const previousModelLabel =
      change.previousModelLabel ??
      (previousModelId && previousModelId === lastKnownModelId
        ? lastKnownModelLabel
        : undefined);
    const changed =
      previousModelId !== undefined
        ? previousModelId !== change.modelId
        : legacyTextDerived;
    lastKnownModelId = change.modelId;
    lastKnownModelLabel = change.modelLabel;
    if (!hasConversationContent || !changed) return;
    messages.push({
      id: blockId,
      role: 'system',
      content: text,
      variant: 'info',
      source: 'model_change',
      data: {
        ...change,
        ...(previousModelId ? { previousModelId } : {}),
        ...(previousModelLabel ? { previousModelLabel } : {}),
      },
      timestamp,
      sourceBlockIds: [blockId],
    });
    needsNewContentMessage = true;
  };
  const pushReasoningEffortDivider = (
    blockId: string,
    text: string,
    change: ReasoningEffortChangeDividerData,
    timestamp: number,
  ) => {
    if (!hasConversationContent) return;
    if (change.previous && change.previous === change.next) return;
    messages.push({
      id: blockId,
      role: 'system',
      content: text,
      variant: 'info',
      source: 'reasoning_effort_change',
      data: change,
      timestamp,
      sourceBlockIds: [blockId],
    });
    needsNewContentMessage = true;
  };
  const backgroundTurns = new Map<string, DaemonBackgroundTurn>();
  const shellLaunchByTaskId = new Map<
    string,
    { toolUseId: string; description?: string; startedAt?: number }
  >();
  for (const block of blocks) {
    if (block.kind !== 'tool' || block.status === 'failed') continue;
    const resolvedName = resolveToolCallName(block.toolName, block.rawInput);
    if (!resolvedName) continue;
    const rawOutText =
      typeof block.rawOutput === 'string'
        ? block.rawOutput
        : typeof getRecord(block.rawOutput)?.['output'] === 'string'
          ? (getRecord(block.rawOutput)?.['output'] as string)
          : undefined;
    const shellTaskId = rawOutText
      ? backgroundShellTaskId({
          callId: block.toolCallId,
          toolName: resolvedName,
          status: 'completed',
          rawOutput: rawOutText,
        })
      : undefined;
    if (!shellTaskId) continue;
    const rawDesc = getString(
      getToolArgs(block, safeToolProjection),
      'description',
    )?.trim();
    shellLaunchByTaskId.set(shellTaskId, {
      toolUseId: block.toolCallId,
      ...(rawDesc ? { description: rawDesc } : {}),
      startedAt: block.serverTimestamp ?? block.clientReceivedAt,
    });
  }
  const loadedToolIds = new Set(
    blocks.flatMap((block) =>
      block.kind === 'tool' ? [block.toolCallId] : [],
    ),
  );
  const completedTaskIds = new Set<string>();
  const pendingQuestions = new Set<string>();
  const displayUserText = (text: string, injected = false) => {
    const reply = parseAsyncUserReply(text);
    if (!reply) return text;
    // A mid-turn echo may be loaded without its question. An ordinary
    // prompt can also be pasted protocol text, so require a pending call.
    const matched = pendingQuestions.delete(reply.toolUseId);
    return matched || injected ? reply.text : text;
  };

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    // Wall-clock of this block, surfaced as a hover tooltip on the rendered
    // message. Prefer the daemon-authoritative stamp so every client agrees;
    // fall back to the local receive time when the daemon left it unset.
    const blockTime = block.serverTimestamp ?? block.clientReceivedAt;
    const blockMeta = getRecord(
      (block as ExtendedDaemonTextTranscriptBlock).meta,
    );
    const backgroundTurn =
      parseDaemonBackgroundTurn(
        block.backgroundTurn ?? blockMeta?.['backgroundTurn'],
      ) ?? (block.promptId ? backgroundTurns.get(block.promptId) : undefined);
    const promptId = backgroundTurn?.turnId ?? block.promptId;
    if (
      promptId !== undefined &&
      previousPromptId !== undefined &&
      promptId !== previousPromptId
    ) {
      currentAssistantIdx = null;
      currentThinkingIdx = null;
      needsNewContentMessage = true;
    }
    if (promptId !== undefined) previousPromptId = promptId;
    if (
      backgroundTurn &&
      blockMeta?.['source'] !== 'background_task_completed' &&
      !(
        block.kind === 'status' && block.source === 'background_task_completed'
      ) &&
      !('parentToolCallId' in block && block.parentToolCallId) &&
      !backgroundTurns.has(backgroundTurn.turnId)
    ) {
      const backgroundTask = backgroundTasksByExecution.get(
        backgroundTurn.turnId,
      );
      const shellLaunch =
        backgroundTurn.kind === 'shell'
          ? shellLaunchByTaskId.get(backgroundTurn.taskId)
          : undefined;
      const resolvedLabel =
        backgroundTurn.label ??
        shellLaunch?.description ??
        getString(backgroundTask, 'description') ??
        getString(backgroundTask, 'commandLabel');
      const resolvedToolUseId =
        backgroundTurn.toolUseId ?? shellLaunch?.toolUseId;
      const effectiveTurn: DaemonBackgroundTurn =
        resolvedLabel !== backgroundTurn.label ||
        resolvedToolUseId !== backgroundTurn.toolUseId
          ? {
              ...backgroundTurn,
              ...(resolvedLabel ? { label: resolvedLabel } : {}),
              ...(resolvedToolUseId ? { toolUseId: resolvedToolUseId } : {}),
            }
          : backgroundTurn;
      const durationMs =
        shellLaunch?.startedAt !== undefined &&
        effectiveTurn.startedAt > shellLaunch.startedAt
          ? effectiveTurn.startedAt - shellLaunch.startedAt
          : undefined;
      backgroundTurns.set(effectiveTurn.turnId, effectiveTurn);
      messages.push({
        id: `background-turn:${effectiveTurn.turnId}`,
        role: 'system',
        variant: 'info',
        source: 'background_notification_turn_started',
        content: effectiveTurn.label ?? effectiveTurn.kind,
        data: {
          ...effectiveTurn,
          backgroundTask,
          ...(durationMs !== undefined ? { durationMs } : {}),
        },
        backgroundTurn: effectiveTurn,
        timestamp: effectiveTurn.startedAt,
        sourceBlockIds: [block.id],
      });
      currentAssistantIdx = null;
      currentThinkingIdx = null;
      needsNewContentMessage = true;
    }
    if (
      blockMeta?.['source'] === 'background_notification_turn_started' ||
      (block.kind === 'status' &&
        block.source === 'background_notification_turn_started')
    )
      continue;
    if (
      (block.kind === 'status' &&
        block.source === 'background_task_completed') ||
      ((block.kind === 'assistant' || block.kind === 'user') &&
        blockMeta?.['source'] === 'background_task_completed')
    ) {
      const task = getRecord(
        block.kind === 'status' ? block.data : blockMeta?.['backgroundTask'],
      );
      const taskId = getString(task, 'taskId');
      if (taskId) completedTaskIds.add(taskId);
      const displayOnly = task?.['displayOnly'] === true;
      const awaitingProcessing =
        !displayOnly && (lastConsumedTaskIndex.get(taskId ?? '') ?? -1) <= i;
      if (
        (!displayOnly && !awaitingProcessing) ||
        (task?.['kind'] === 'agent' &&
          loadedToolIds.has(getString(task, 'toolUseId') ?? ''))
      )
        continue;
      messages.push({
        id: block.id,
        role: 'system',
        variant: 'info',
        source: 'background_task_completed',
        content: block.text,
        data: {
          ...task,
          awaitingProcessing,
        },
        timestamp: blockTime,
        sourceBlockIds: [block.id],
      });
      currentAssistantIdx = null;
      currentThinkingIdx = null;
      needsNewContentMessage = true;
      continue;
    }
    const notificationTaskId = getString(
      getRecord(blockMeta?.['backgroundTask']),
      'taskId',
    );
    if (
      blockMeta?.['source'] === 'background_notification' &&
      notificationTaskId &&
      (backgroundTurn ||
        completedTaskIds.has(notificationTaskId) ||
        automaticTaskIds.has(notificationTaskId))
    )
      continue;

    switch (block.kind) {
      case 'user': {
        const textBlock = block as DaemonTextTranscriptBlock;
        if (isBackgroundNotificationBlock(textBlock)) {
          currentAssistantIdx = null;
          currentThinkingIdx = null;
          needsNewContentMessage = true;
          messages.push({
            id: block.id,
            role: 'system',
            content: textBlock.text,
            variant: 'info',
            source: 'background_notification',
            data: getBackgroundNotificationData(textBlock),
            timestamp: blockTime,
            sourceBlockIds: [block.id],
          });
          break;
        }
        currentAssistantIdx = null;
        currentThinkingIdx = null;
        needsNewContentMessage = false;
        const meta = getRecord(
          (textBlock as ExtendedDaemonTextTranscriptBlock).meta,
        );
        const source = getString(meta, 'source');
        const sentFrom = textBlock.meta?.sourceAnnotation;
        const inputAnnotations = textBlock.meta?.inputAnnotations;
        const images = textBlock.images?.map((img) => ({
          data: img.data,
          mimeType: img.mimeType || 'image/*',
          ...(img.attachmentId ? { attachmentId: img.attachmentId } : {}),
        }));
        const files = textBlock.files?.map((file) => ({
          name: file.name,
          mimeType: file.mimeType || 'text/plain',
          ...(file.data !== undefined ? { data: file.data } : {}),
          ...(file.text !== undefined ? { text: file.text } : {}),
          ...(file.attachmentId ? { attachmentId: file.attachmentId } : {}),
        }));
        if (source === 'mid_turn_message_injected') {
          messages.push({
            id: block.id,
            role: 'system',
            content: displayUserText(textBlock.text, true),
            variant: 'info',
            source,
            timestamp: blockTime,
            ...(images && images.length > 0 ? { images } : {}),
            ...(files && files.length > 0 ? { files } : {}),
          });
          needsNewContentMessage = true;
          break;
        }
        // An @-mention renders as an ordinary user message; one an agent
        // posted into the session carries that agent as its author.
        const agentMessage = agentMessageOfBlock(textBlock, meta);
        const msg: DaemonUserMessage = {
          id: block.id,
          role: 'user',
          content: displayUserText(textBlock.text),
          timestamp: blockTime,
          sourceBlockIds: [block.id],
          ...(source ? { source } : {}),
          ...(inputAnnotations?.length ? { inputAnnotations } : {}),
          ...(sentFrom ? { sentFrom } : {}),
          ...(agentMessage ? { agentMessage } : {}),
          ...(agentMessage?.author
            ? {
                author: {
                  name: agentMessage.author.name,
                  ...(agentMessage.author.color
                    ? { color: agentMessage.author.color }
                    : {}),
                },
              }
            : {}),
        };
        // Attach images if present
        if (images && images.length > 0) {
          msg.images = images;
        }
        if (files && files.length > 0) msg.files = files;
        messages.push(msg);
        hasConversationContent = true;
        if (!agentMessage && !backgroundTurn) pendingQuestions.clear();
        break;
      }

      case 'assistant': {
        const textBlock = block as DaemonTextTranscriptBlock;
        const { parentToolCallId } = textBlock;
        const notice = classifyAssistantSystemNotice(textBlock);
        if (notice) {
          currentAssistantIdx = null;
          currentThinkingIdx = null;
          needsNewContentMessage = true;
        }
        if (notice?.source === 'background_notification') {
          messages.push({
            id: block.id,
            role: 'system',
            content: textBlock.text,
            variant: 'info',
            source: 'background_notification',
            data: notice.data,
            timestamp: blockTime,
            sourceBlockIds: [block.id],
          });
          break;
        }
        const meta = getRecord(textBlock.meta);
        const source = getString(meta, 'source');
        const reportedArtifacts = readReportedArtifacts(meta ?? undefined);
        if (notice?.source === 'vision_bridge_notice') {
          messages.push({
            id: block.id,
            role: 'system',
            content: textBlock.text,
            variant: 'info',
            source: 'vision_bridge_notice',
            ...(notice.data !== undefined ? { data: notice.data } : {}),
            timestamp: blockTime,
          });
          break;
        }
        if (notice?.source === 'model_change') {
          pushModelChangeDivider(
            block.id,
            textBlock.text,
            notice.data,
            blockTime,
          );
          break;
        }
        if (notice?.source === 'reasoning_effort_change') {
          pushReasoningEffortDivider(
            block.id,
            textBlock.text,
            notice.data,
            blockTime,
          );
          break;
        }
        if (notice?.source === 'context_compression') {
          // The invocation note keeps its own `_meta` key, so folding the turn
          // into one block cannot overwrite it; it renders as the row ahead of
          // the compression it belongs to.
          if (notice.notice) {
            messages.push({
              id: `${block.id}-notice`,
              role: 'system',
              content: textBlock.text,
              variant: 'info',
              source: 'context_compression',
              data: notice.noticePayload,
              timestamp: blockTime,
            });
          }
          const compression = notice.compression;
          if (!compression) break;
          // One block carries the whole compression: the progress frame creates
          // it and the result merges into the same id, flipping `phase` to
          // 'done', so the row is replaced in place rather than doubled. A block
          // that stopped streaming without a result is a failed or cancelled
          // run — its turn reports that itself, and a stale "compressing" row
          // would only contradict it.
          if (
            compression.phase === 'progress' &&
            textBlock.streaming !== true
          ) {
            break;
          }
          messages.push({
            id: block.id,
            role: 'system',
            content: textBlock.text,
            variant: 'info',
            source: 'context_compression',
            // The raw payload, not the parsed view: SystemMessage falls back to
            // `content` when it meets a payload this client cannot read.
            data: notice.compressionPayload,
            timestamp: blockTime,
          });
          break;
        }
        const agentMessage = parentToolCallId
          ? undefined
          : agentMessageOfBlock(textBlock, meta);
        if (agentMessage?.kind === 'agent_message') {
          // A workspace agent's reply is always its own message: it is never
          // folded into the main assistant's text, nor is the next assistant
          // text folded into it. It shows even without text, since a failed
          // or cancelled run still has a status to report.
          messages.push({
            id: block.id,
            role: 'assistant',
            content: textBlock.text,
            isStreaming: textBlock.streaming,
            timestamp: blockTime,
            sourceBlockIds: [block.id],
            agentMessage,
            ...(agentMessage.author
              ? {
                  author: {
                    name: agentMessage.author.name,
                    ...(agentMessage.author.color
                      ? { color: agentMessage.author.color }
                      : {}),
                  },
                }
              : {}),
            ...(textBlock.usage ? { usage: textBlock.usage } : {}),
          });
          hasConversationContent = true;
          currentAssistantIdx = null;
          currentThinkingIdx = null;
          needsNewContentMessage = true;
          break;
        }
        if (!textBlock.text && !textBlock.usage) break;
        hasConversationContent = true;

        const parentSubAgent = parentToolCallId
          ? toolsByCallId.get(parentToolCallId)
          : undefined;
        if (parentSubAgent) {
          appendSubContent(parentSubAgent, textBlock.text, block.id);
          break;
        }

        const insightSegments =
          reportedArtifacts.length > 0
            ? null
            : splitInsightSegments(textBlock.text);
        if (insightSegments) {
          let lastProgress: ParsedInsight | null = null;
          let hasTerminal = false;
          let readyCount = 0;
          let errorCount = 0;
          let textCount = 0;
          let lastAssistantSegmentIndex: number | null = null;
          for (const seg of insightSegments) {
            if (seg.kind === 'insight') {
              if (seg.data.type === 'insight_progress') {
                lastProgress = seg.data;
              } else if (seg.data.type === 'insight_ready') {
                hasTerminal = true;
                messages.push({
                  id: `${block.id}-ir-${readyCount++}`,
                  role: 'insight_ready',
                  path: seg.data.path,
                  timestamp: blockTime,
                  sourceBlockIds: [block.id],
                });
              } else if (seg.data.type === 'insight_error') {
                hasTerminal = true;
                messages.push({
                  id: `${block.id}-ie-${errorCount++}`,
                  role: 'insight_error',
                  error: seg.data.error,
                  timestamp: blockTime,
                  sourceBlockIds: [block.id],
                });
              }
            } else {
              messages.push({
                id: retainSourceIdentity
                  ? `${block.id}-t-${textCount++}`
                  : `${block.id}-t-${messages.length}`,
                role: 'assistant',
                content: seg.text,
                ...(source ? { source } : {}),
                ...(parentToolCallId ? { parentToolCallId } : {}),
                isStreaming: textBlock.streaming,
                ...(backgroundTurn ? { backgroundTurn } : {}),
                timestamp: blockTime,
                sourceBlockIds: [block.id],
              });
              currentAssistantIdx = messages.length - 1;
              lastAssistantSegmentIndex = currentAssistantIdx;
              currentThinkingIdx = null;
            }
          }
          if (textBlock.branchRecordId && lastAssistantSegmentIndex !== null) {
            const assistant = messages[lastAssistantSegmentIndex];
            if (assistant?.role === 'assistant') {
              messages[lastAssistantSegmentIndex] = {
                ...assistant,
                branchRecordId: textBlock.branchRecordId,
              };
            }
          }
          if (lastProgress && !hasTerminal) {
            messages.push({
              id: `${block.id}-ip`,
              role: 'insight_progress',
              stage: lastProgress.stage,
              progress: lastProgress.progress,
              detail: lastProgress.detail,
              timestamp: blockTime,
              sourceBlockIds: [block.id],
            });
          }
          needsNewContentMessage = true;
          break;
        }

        const previousAssistant =
          currentAssistantIdx !== null
            ? messages[currentAssistantIdx]
            : undefined;
        const target =
          previousAssistant?.role === 'assistant' &&
          previousAssistant.parentToolCallId === parentToolCallId
            ? previousAssistant
            : undefined;
        if (
          target &&
          (target.source === 'slash_command') ===
            (source === 'slash_command') &&
          !needsNewContentMessage &&
          textBlock.segmentId === undefined &&
          !isTextBlockEmpty(textBlock)
        ) {
          const usage = mergeAssistantUsage(target.usage, textBlock.usage);
          messages[currentAssistantIdx!] = {
            ...target,
            content: target.content + textBlock.text,
            ...(reportedArtifacts.length
              ? {
                  reportedArtifacts: [
                    ...(target.reportedArtifacts ?? []),
                    ...reportedArtifacts,
                  ],
                }
              : {}),
            isStreaming: textBlock.streaming,
            sourceBlockIds: unionMessageIds(target.sourceBlockIds, block.id),
            ...(textBlock.branchRecordId
              ? { branchRecordId: textBlock.branchRecordId }
              : {}),
            ...(usage ? { usage } : {}),
          };
          needsNewContentMessage = false;
          currentThinkingIdx = null;
        } else if (textBlock.text.trim().length > 0) {
          messages.push({
            id: block.id,
            role: 'assistant',
            content: textBlock.text,
            ...(source ? { source } : {}),
            ...(parentToolCallId ? { parentToolCallId } : {}),
            ...(reportedArtifacts.length ? { reportedArtifacts } : {}),
            ...(backgroundTurn ? { backgroundTurn } : {}),
            isStreaming: textBlock.streaming,
            timestamp: blockTime,
            sourceBlockIds: [block.id],
            ...(textBlock.branchRecordId
              ? { branchRecordId: textBlock.branchRecordId }
              : {}),
            ...(textBlock.usage ? { usage: textBlock.usage } : {}),
          });
          currentAssistantIdx = messages.length - 1;
          currentThinkingIdx = null;
          needsNewContentMessage = false;
        } else if (textBlock.usage && target) {
          const usage = mergeAssistantUsage(target.usage, textBlock.usage);
          messages[currentAssistantIdx!] = {
            ...target,
            ...(textBlock.branchRecordId
              ? { branchRecordId: textBlock.branchRecordId }
              : {}),
            ...(usage ? { usage } : {}),
          };
        }
        break;
      }

      case 'thought': {
        hasConversationContent = true;
        const textBlock = block as DaemonTextTranscriptBlock;
        const { parentToolCallId } = textBlock;
        const parentSubAgent = parentToolCallId
          ? toolsByCallId.get(parentToolCallId)
          : undefined;
        if (parentSubAgent) {
          appendSubContent(parentSubAgent, textBlock.text, block.id);
          break;
        }
        const previousThinking =
          currentThinkingIdx !== null
            ? messages[currentThinkingIdx]
            : undefined;
        const target =
          previousThinking?.role === 'thinking' &&
          previousThinking.parentToolCallId === parentToolCallId
            ? previousThinking
            : undefined;
        if (
          target &&
          !needsNewContentMessage &&
          textBlock.segmentId === undefined
        ) {
          messages[currentThinkingIdx!] = {
            ...target,
            content: target.content + textBlock.text,
            isStreaming: textBlock.streaming,
            sourceBlockIds: unionMessageIds(target.sourceBlockIds, block.id),
          };
          needsNewContentMessage = false;
        } else {
          messages.push({
            id: block.id,
            role: 'thinking',
            content: textBlock.text,
            ...(parentToolCallId ? { parentToolCallId } : {}),
            isStreaming: textBlock.streaming,
            timestamp: blockTime,
            sourceBlockIds: [block.id],
          });
          currentThinkingIdx = messages.length - 1;
          needsNewContentMessage = false;
        }
        currentAssistantIdx = null;
        break;
      }

      case 'tool': {
        hasConversationContent = true;
        const toolBlock = block as DaemonToolTranscriptBlock;
        if (
          toolBlock.toolName === 'ask_user_question_async' &&
          toolBlock.status === 'completed' &&
          !backgroundTurn &&
          !toolBlock.parentToolCallId
        ) {
          pendingQuestions.add(toolBlock.toolCallId);
        }
        const prior = executionTimes.get(toolBlock.toolCallId);
        const timing = {
          startedAt: validTime(toolBlock.startedAt) ?? prior?.startedAt,
          completedAt: prior?.completedAt ?? validTime(toolBlock.completedAt),
          durationMs: validTime(toolBlock.durationMs) ?? prior?.durationMs,
        };
        const projectedToolCall = daemonToolBlockToToolCall(
          prior ? { ...toolBlock, ...timing } : toolBlock,
          safeToolProjection,
        );
        const backgroundAgentUpdate = backgroundAgentTaskUpdates.get(
          projectedToolCall.callId,
        );
        const toolCall = projectTerminalBackgroundAgentTool(
          projectedToolCall,
          backgroundAgentUpdate?.status,
          backgroundAgentUpdate?.endTime,
          safeToolProjection,
        );
        if (!usesSeparateClock(toolCall, toolBlock)) {
          executionTimes.set(toolCall.callId, timing);
        }
        if (toolBlock.serverTimestamp !== undefined) {
          serverStartTimes.set(toolCall.callId, toolBlock.serverTimestamp);
        }
        if (backgroundAgentUpdate) {
          toolCall.backgroundResultPending =
            backgroundAgentUpdate.awaitingProcessing;
        }
        const parentSubAgent = toolCall.parentToolCallId
          ? toolsByCallId.get(toolCall.parentToolCallId)
          : undefined;
        const existingTool = toolsByCallId.get(toolCall.callId);

        if (existingTool) {
          existingTool.backgroundResultPending =
            toolCall.backgroundResultPending;
          mergeToolCall(existingTool, toolCall, {
            replaceArgs:
              safeToolProjection ||
              toolBlock.rawInput !== undefined ||
              existingTool.args === undefined,
            replaceRawOutput:
              safeToolProjection ||
              getRuntimeToolRawOutput(toolBlock) !== undefined ||
              existingTool.rawOutput === undefined,
          });
          break;
        }

        if (parentSubAgent) {
          appendSubTool(parentSubAgent, toolCall);
          toolsByCallId.set(toolCall.callId, toolCall);
          break;
        }

        appendToolCallMessage(messages, block.id, toolCall, blockTime);
        toolsByCallId.set(toolCall.callId, toolCall);
        currentAssistantIdx = null;
        currentThinkingIdx = null;
        needsNewContentMessage = true;
        break;
      }

      case 'shell': {
        hasConversationContent = true;
        const shellBlock = block as DaemonShellTranscriptBlock;
        const lastMsg = messages[messages.length - 1];
        if (lastMsg && lastMsg.role === 'tool_group') {
          const targetIdx = findShellOutputTargetIndex(lastMsg.tools);
          const targetTool = lastMsg.tools[targetIdx];
          if (targetTool) {
            const previousOutput =
              typeof targetTool.rawOutput === 'string'
                ? targetTool.rawOutput
                : '';
            const nextTool = {
              ...targetTool,
              rawOutput: previousOutput + shellBlock.text,
              sourceBlockIds: unionMessageIds(
                targetTool.sourceBlockIds,
                block.id,
              ),
            };
            messages[messages.length - 1] = {
              ...lastMsg,
              sourceBlockIds: unionMessageIds(lastMsg.sourceBlockIds, block.id),
              tools: [
                ...lastMsg.tools.slice(0, targetIdx),
                nextTool,
                ...lastMsg.tools.slice(targetIdx + 1),
              ],
            };
            if (toolsByCallId.get(targetTool.callId) === targetTool) {
              toolsByCallId.set(targetTool.callId, nextTool);
            }
          }
        } else {
          messages.push({
            id: block.id,
            role: 'tool_group',
            sourceBlockIds: [block.id],
            tools: [
              {
                callId: block.id,
                toolName: 'shell',
                status: 'completed',
                kind: 'execute',
                rawOutput: shellBlock.text,
                sourceBlockIds: [block.id],
              },
            ],
            timestamp: blockTime,
          });
          needsNewContentMessage = true;
        }
        break;
      }

      case 'user_shell': {
        hasConversationContent = true;
        const shellBlock = block as DaemonUserShellTranscriptBlock;
        messages.push({
          id: block.id,
          role: 'user_shell',
          sourceBlockIds: [block.id],
          command: shellBlock.command,
          output: shellBlock.text,
          ...(shellBlock.cwd ? { cwd: shellBlock.cwd } : {}),
          ...(shellBlock.status ? { status: shellBlock.status } : {}),
          ...(shellBlock.exitCode !== undefined
            ? { exitCode: shellBlock.exitCode }
            : {}),
          ...(shellBlock.signal !== undefined
            ? { signal: shellBlock.signal }
            : {}),
          ...(shellBlock.aborted !== undefined
            ? { aborted: shellBlock.aborted }
            : {}),
          ...(shellBlock.timedOut !== undefined
            ? { timedOut: shellBlock.timedOut }
            : {}),
          ...(shellBlock.truncated !== undefined
            ? { truncated: shellBlock.truncated }
            : {}),
          ...(shellBlock.error !== undefined
            ? { error: shellBlock.error }
            : {}),
          ...(shellBlock.originatorClientId !== undefined
            ? { originatorClientId: shellBlock.originatorClientId }
            : {}),
          ...(shellBlock.executionId !== undefined
            ? { executionId: shellBlock.executionId }
            : {}),
          ...(shellBlock.durationMs !== undefined
            ? { durationMs: shellBlock.durationMs }
            : {}),
          timestamp: blockTime,
        });
        needsNewContentMessage = true;
        break;
      }

      case 'permission': {
        hasConversationContent = true;
        const permBlock = block as DaemonPermissionTranscriptBlock;
        rememberPermissionToolInfo(
          permBlock,
          permissionToolInfoByCallId,
          safeToolProjection,
        );
        const permissionToolCall = permissionBlockToToolCall(
          permBlock,
          safeToolProjection,
        );
        if (!permissionToolCall) break;
        if (
          permBlock.serverTimestamp !== undefined &&
          !serverStartTimes.has(permissionToolCall.callId)
        ) {
          serverStartTimes.set(
            permissionToolCall.callId,
            permBlock.serverTimestamp,
          );
        }
        const isSubAgentPermission = isSubAgentToolCall(permissionToolCall);
        // Pending permissions are rendered by the dedicated permission UI.
        if (!permBlock.resolved) {
          break;
        }

        // A neutral resolution closes the prompt. Only a document snapshot
        // treats it as final without a tool result.
        const neutral = isNeutralPermissionResolution(permBlock.resolved);
        const awaitingResult =
          isApprovedPermissionResolution(permBlock.resolved) ||
          (neutral && !safeToolProjection);
        if (awaitingResult) {
          if (!isSubAgentPermission) {
            permissionToolCall.status = 'in_progress';
          }
        } else {
          permissionToolCall.status = neutral ? 'completed' : 'failed';
          permissionToolCall.endTime = permBlock.updatedAt;
        }

        const existingPermission = toolsByCallId.get(permissionToolCall.callId);
        if (existingPermission) {
          const previousStatus = existingPermission.status;
          const previousEndTime = existingPermission.endTime;
          permissionToolCall.toolName = existingPermission.toolName;
          // The approval's display title is a fallback, not a replacement
          // for a real call title whose producer supplied provenance.
          if (existingPermission.titleIsMachine !== undefined) {
            permissionToolCall.title = undefined;
          }
          mergeToolCall(existingPermission, permissionToolCall);
          if (
            isTerminalToolStatus(previousStatus) ||
            (isSubAgentPermission && awaitingResult)
          ) {
            existingPermission.status = previousStatus;
            existingPermission.endTime = previousEndTime;
          }
          break;
        }

        // The daemon can skip the initial tool_call. Keep the placeholder
        // so parented children and the final update can merge by callId.
        appendToolCallMessage(
          messages,
          block.id,
          permissionToolCall,
          blockTime,
        );
        toolsByCallId.set(permissionToolCall.callId, permissionToolCall);
        needsNewContentMessage = true;
        break;
      }

      case 'status':
      case 'debug': {
        const statusBlock = block;
        if (isUnrecognizedDaemonDebug(statusBlock)) break;
        // Mid-turn injected echoes are user content, not daemon diagnostics:
        // run them past no filter, or an injected message that merely starts
        // like a status line ("Model switched: …") or plan JSON would be
        // dropped or misrendered.
        if (statusBlock.source === 'mid_turn_message_injected') {
          const midTurnInjectedImages = getMidTurnInjectedImages(
            statusBlock.data,
          );
          const midTurnInjectedFiles = getMidTurnInjectedFiles(
            statusBlock.data,
          );
          messages.push({
            id: block.id,
            role: 'system',
            content: displayUserText(getMidTurnInjectedText(statusBlock), true),
            variant: 'info',
            timestamp: blockTime,
            source: statusBlock.source,
            ...(statusBlock.data !== undefined
              ? { data: statusBlock.data }
              : {}),
            ...(midTurnInjectedImages ? { images: midTurnInjectedImages } : {}),
            ...(midTurnInjectedFiles ? { files: midTurnInjectedFiles } : {}),
          });
          needsNewContentMessage = true;
          break;
        }
        const branchDisplayName =
          statusBlock.source === 'session_branched'
            ? getSessionBranchDisplayName(statusBlock.data)
            : null;
        const text =
          branchDisplayName && options.labels?.branchSuccess
            ? options.labels.branchSuccess(branchDisplayName)
            : statusBlock.text;
        if (statusBlock.source !== 'stop_hook_notice') {
          if (
            statusBlock.kind === 'status' &&
            (statusBlock.source === 'model_change' ||
              (statusBlock.source === undefined &&
                isIgnoredWebShellStatus(text)))
          ) {
            const structuredModelChange = parseModelChangeDividerData(
              statusBlock.data,
            );
            const parsedModelChange =
              structuredModelChange ??
              (text.startsWith('Model switched: ')
                ? parseModelChangeDividerData({
                    modelId: text.slice('Model switched: '.length),
                  })
                : undefined);
            if (parsedModelChange) {
              pushModelChangeDivider(
                block.id,
                text,
                parsedModelChange,
                blockTime,
                structuredModelChange === undefined,
              );
            }
            break;
          }
          if (
            statusBlock.kind === 'status' &&
            statusBlock.source === 'reasoning_effort_change'
          ) {
            const parsedEffortChange = parseReasoningEffortChangeDividerData(
              statusBlock.data,
            );
            if (parsedEffortChange) {
              pushReasoningEffortDivider(
                block.id,
                text,
                parsedEffortChange,
                blockTime,
              );
            }
            break;
          }
          if (isIgnoredWebShellStatus(text)) break;
          const todos = parsePlanTodos(text);
          if (todos) {
            hasConversationContent = true;
            messages.push({
              id: block.id,
              role: 'plan',
              todos,
              timestamp: blockTime,
              sourceBlockIds: [block.id],
            });
            needsNewContentMessage = true;
            break;
          }
        }
        // Status blocks and the debug blocks that survive the filter above are
        // daemon-level diagnostics, not tool output. Keeping them in the main
        // transcript avoids hiding global messages such as SSE lag warnings,
        // malformed-event debug lines, or shell result notices inside
        // whichever subAgent happened to be active.
        messages.push({
          id: block.id,
          role: 'system',
          content: text,
          variant: 'info',
          timestamp: blockTime,
          sourceBlockIds: [block.id],
          ...(statusBlock.source ? { source: statusBlock.source } : {}),
          ...(statusBlock.data !== undefined ? { data: statusBlock.data } : {}),
        });
        needsNewContentMessage = true;
        break;
      }

      case 'error': {
        const errorBlock = block;
        const errorKind = errorBlock.errorKind;
        messages.push({
          id: block.id,
          role: 'system',
          content: getErrorDisplayText(errorBlock, options.labels),
          variant: 'error',
          retryable:
            errorBlock.source === 'turn_error' &&
            isRetryableTurnErrorKind(errorKind, errorBlock.code),
          ...(backgroundTurn ? { backgroundTurn } : {}),
          timestamp: blockTime,
          sourceBlockIds: [block.id],
          ...(errorBlock.source ? { source: errorBlock.source } : {}),
          ...getErrorMessageData(errorBlock.data, errorKind),
        });
        needsNewContentMessage = true;
        break;
      }

      case 'prompt_cancelled': {
        pendingQuestions.clear();
        const cancelledData: Record<string, unknown> = {};
        if (block.elapsedMs !== undefined) {
          cancelledData['elapsedMs'] = block.elapsedMs;
        }
        if (block.reason) {
          cancelledData['reason'] = block.reason;
        }
        messages.push({
          id: block.id,
          role: 'system',
          content: promptCancelledText,
          variant: 'info',
          source: 'prompt_cancelled',
          ...(backgroundTurn ? { backgroundTurn } : {}),
          ...(Object.keys(cancelledData).length > 0
            ? { data: cancelledData }
            : {}),
          timestamp: blockTime,
          sourceBlockIds: [block.id],
        });
        needsNewContentMessage = true;
        break;
      }

      default:
        break;
    }
  }

  for (const tool of toolsByCallId.values()) {
    // Skill previews can carry model instructions. Clear them after merging
    // late tool names and output chunks so earlier text cannot reappear.
    if (
      safeToolProjection &&
      (isSkillToolName(tool.toolName) || tool.toolName === 'tool_call')
    ) {
      tool.rawOutput = undefined;
    }
    const permissionInfo = permissionToolInfoByCallId.get(tool.callId);
    if (tool.titleIsMachine === undefined && permissionInfo?.title) {
      tool.title = permissionInfo.title;
    }
    if (!Array.isArray(tool.args?.questions) && permissionInfo?.args) {
      tool.args = permissionInfo.args;
    }
    if (isActiveToolStatus(tool.status) && tool.endTime === undefined) {
      const agent = isSubAgentToolCall(tool);
      const shell = /^(shell|bash|run_shell_command|execute_command)$/i.test(
        tool.toolName,
      );
      const start = agent
        ? undefined
        : executionTimes.get(tool.callId)?.startedAt;
      tool.startTime =
        start ??
        (agent || shell ? serverStartTimes.get(tool.callId) : undefined) ??
        tool.startTime;
    }
  }

  synchronizeToolGroupSourceIdentity(messages);
  attachTurnPromptIds(messages, blocks);
  attachMessageMetadata(messages, blocks);
  if (!retainSourceIdentity) stripSourceIdentity(messages);
  return messages;
}

/**
 * Copies the daemon-stamped per-turn `promptId` from contributing blocks onto
 * the messages built from them.
 *
 * A block id is only an ordinal within one projection, so it cannot identify a
 * turn across a reload; `promptId` can. It is attached regardless of
 * `includeSourceIdentity`, which governs the tool-group record identity that
 * host source references use, not turn identity.
 */
function attachTurnPromptIds(
  messages: DaemonMessage[],
  blocks: readonly DaemonTranscriptBlock[],
): void {
  const promptIdByBlockId = new Map<string, string>();
  for (const block of blocks) {
    if (block.promptId) promptIdByBlockId.set(block.id, block.promptId);
  }
  if (promptIdByBlockId.size === 0) return;
  for (const message of messages) {
    if (message.promptId) continue;
    for (const id of [message.id, ...(message.sourceBlockIds ?? [])]) {
      const promptId = promptIdByBlockId.get(id);
      if (promptId) {
        message.promptId = promptId;
        break;
      }
    }
  }
}

declare const __QWEN_HTML_EXPORT__: true | undefined;

function attachMessageMetadata(
  messages: DaemonMessage[],
  blocks: readonly DaemonTranscriptBlock[],
): void {
  const byId = new Map(blocks.map((block) => [block.id, block]));
  for (const message of messages) {
    const sources = [message.id, ...(message.sourceBlockIds ?? [])].flatMap(
      (id) => (byId.get(id) ? [byId.get(id)!] : []),
    );
    const records = [
      ...new Set(sources.flatMap((block) => block.sourceRecordIds ?? [])),
    ];
    if (records.length) message.sourceRecordIds = records;
    if (typeof __QWEN_HTML_EXPORT__ === 'undefined') {
      for (const [index, source] of sources.entries()) {
        if (index && source === sources[0]) continue;
        const omitted = readOmittedArtifacts(
          source.kind === 'tool'
            ? getRecord(source.rawOutput)?.['_portableArtifacts']
            : source.kind === 'assistant' || source.kind === 'user'
              ? source.meta?.['sessionArtifacts']
              : undefined,
        );
        if (omitted?.length) (message.omittedArtifacts ??= []).push(...omitted);
      }
    }
    if (message.role === 'tool_group') {
      // Per-call records let a folded group's links narrow to the exact
      // occurrence; the group-level union alone cannot disambiguate repeats.
      const stampRecords = (tool: DaemonMessageToolCall): void => {
        // sourceBlockIds[0] can be the approval block that seeded the call;
        // union every block of the tool's OWN call (sub-agent blocks carry a
        // different toolCallId and must not leak into the parent's records).
        const ownRecords = [
          ...new Set(
            (tool.sourceBlockIds ?? [])
              .map((id) => byId.get(id))
              .filter(
                (block) =>
                  (block?.kind === 'tool' || block?.kind === 'permission') &&
                  block.toolCallId === tool.callId,
              )
              .flatMap((block) => block?.sourceRecordIds ?? []),
          ),
        ];
        const block = byId.get(tool.sourceBlockIds?.[0] ?? tool.callId);
        const records = ownRecords.length
          ? ownRecords
          : (block?.sourceRecordIds ?? []);
        if (records.length) tool.sourceRecordIds = [...records];
        tool.subTools?.forEach(stampRecords);
      };
      message.tools.forEach(stampRecords);
    }
    for (const block of sources) {
      const meta = 'meta' in block ? getRecord(block.meta) : undefined;
      const local =
        getString(meta, 'localCommandId') ??
        (block.promptId?.startsWith('local-command:')
          ? block.promptId
          : undefined);
      if (local) {
        message.localCommandId = local;
        break;
      }
    }
  }
}

function synchronizeToolGroupSourceIdentity(messages: DaemonMessage[]): void {
  const collect = (tools: readonly DaemonMessageToolCall[]): string[] => {
    const ids: string[] = [];
    for (const tool of tools) {
      ids.push(...(tool.sourceBlockIds ?? []));
      if (tool.subTools) ids.push(...collect(tool.subTools));
    }
    return ids;
  };
  for (const message of messages) {
    if (message.role !== 'tool_group') continue;
    message.sourceBlockIds = unionMessageIds(
      message.sourceBlockIds,
      ...collect(message.tools),
    );
  }
}

function stripSourceIdentity(messages: DaemonMessage[]): void {
  const stripTools = (tools: DaemonMessageToolCall[]): void => {
    for (const tool of tools) {
      delete tool.sourceBlockIds;
      if (tool.subTools) stripTools(tool.subTools);
    }
  };
  for (const message of messages) {
    delete message.sourceBlockIds;
    if (message.role === 'tool_group') stripTools(message.tools);
  }
}

function appendSubTool(
  parent: DaemonMessageToolCall,
  toolCall: DaemonMessageToolCall,
): void {
  parent.subTools ||= [];
  parent.subTools.push(toolCall);
  parent.sourceBlockIds = unionMessageIds(
    parent.sourceBlockIds,
    ...(toolCall.sourceBlockIds ?? []),
  );
}

function unionMessageIds(
  current: readonly string[] | undefined,
  ...incoming: string[]
): string[] {
  return [...new Set([...(current ?? []), ...incoming])];
}

function appendSubContent(
  parent: DaemonMessageToolCall,
  text: string,
  blockId: string,
): void {
  parent.subContent = (parent.subContent || '') + text;
  parent.sourceBlockIds = unionMessageIds(parent.sourceBlockIds, blockId);
}

function appendToolCallMessage(
  messages: DaemonMessage[],
  blockId: string,
  toolCall: DaemonMessageToolCall,
  timestamp?: number,
): void {
  // Native CLI groups every tool call of one scheduler batch into a single
  // bordered tool_group (mapToDisplay in useReactToolScheduler). The daemon
  // transcript carries no batch marker, so the replay-stable equivalent is
  // adjacency: a tool block arriving while a tool_group is still the latest
  // visible message joins that group instead of opening a new box.
  //
  // Sub-agent calls stay in their own single-tool groups — MessageList's
  // groupParallelAgents relies on that shape to render consecutive agent
  // launches as ParallelAgentsGroup.
  //
  // Synthetic raw-shell groups (pushed by the `shell` block fallback) use the
  // bare block id without the `tg-` prefix and never absorb real tool calls.
  // TodoWrite merges like any other tool.
  const isStandalone = (t: DaemonMessageToolCall) => isSubAgentToolCall(t);
  const last = messages[messages.length - 1];
  if (
    last &&
    last.role === 'tool_group' &&
    last.id.startsWith('tg-') &&
    !isStandalone(toolCall) &&
    !last.tools.some(isStandalone)
  ) {
    last.tools.push(toolCall);
    last.sourceBlockIds = unionMessageIds(last.sourceBlockIds, blockId);
    return;
  }
  messages.push({
    id: `tg-${blockId}`,
    role: 'tool_group',
    tools: [toolCall],
    timestamp,
    sourceBlockIds: [blockId],
  });
}

/**
 * Pick which tool in a group should receive a raw shell output chunk.
 *
 * Shell transcript blocks carry no toolCallId, so attachment is heuristic.
 * Single-tool groups (the only shape before adjacent-merge) keep the old
 * "last tool" behavior. In merged groups, prefer the most recent `execute`
 * tool that is still running — the scheduler executes one tool at a time, so
 * that is the tool producing output. On replay every status is already
 * terminal; fall back to the most recent `execute` tool, then to the last
 * tool so groups without kind metadata behave exactly as before.
 */
function findShellOutputTargetIndex(
  tools: readonly DaemonMessageToolCall[],
): number {
  for (let i = tools.length - 1; i >= 0; i--) {
    const tool = tools[i];
    if (tool.kind === 'execute' && tool.status === 'in_progress') {
      return i;
    }
  }
  for (let i = tools.length - 1; i >= 0; i--) {
    if (tools[i].kind === 'execute') {
      return i;
    }
  }
  return tools.length - 1;
}

function mergeToolCall(
  target: DaemonMessageToolCall,
  source: DaemonMessageToolCall,
  options: {
    replaceArgs?: boolean;
    replaceRawOutput?: boolean;
  } = {},
): void {
  target.status = source.status ?? target.status;
  if (source.title !== undefined) {
    target.title = source.title;
    target.titleIsMachine = source.titleIsMachine;
  }
  if (
    source.toolName &&
    (source.toolName !== 'unknown' || target.toolName === 'unknown')
  ) {
    target.toolName = source.toolName;
  }
  target.generatedUiToolCallId =
    source.generatedUiToolCallId ?? target.generatedUiToolCallId;
  target.kind = source.kind ?? target.kind;
  target.sourceBlockIds = unionMessageIds(
    target.sourceBlockIds,
    ...(source.sourceBlockIds ?? []),
  );
  target.content = source.content ?? target.content;
  if (source.durationMs !== undefined || source.startTime === undefined) {
    target.durationMs = source.durationMs;
    target.startTime = source.startTime;
    target.endTime = source.endTime;
  } else {
    target.endTime = source.endTime ?? target.endTime;
  }
  target.snapshotTime = source.snapshotTime ?? target.snapshotTime;
  target.answerTimestamp = source.answerTimestamp ?? target.answerTimestamp;
  target.wasCancelled = source.wasCancelled ?? target.wasCancelled;
  if (options.replaceRawOutput !== false) {
    target.rawOutput = source.rawOutput ?? target.rawOutput;
  }
  if (options.replaceArgs !== false) {
    target.args = source.args ?? target.args;
  }
  target.executionMode = source.executionMode ?? target.executionMode;
  target.subagentSessionReady =
    target.subagentSessionReady === true
      ? true
      : (source.subagentSessionReady ?? target.subagentSessionReady);
  target.locations = source.locations ?? target.locations;
}

function isTerminalToolStatus(status: DaemonMessageToolCallStatus): boolean {
  return status === 'completed' || status === 'failed';
}

function parsePlanTodos(text: string): DaemonMessageTodoItem[] | undefined {
  const rawJson = text.startsWith('plan: ')
    ? text.slice('plan: '.length)
    : undefined;
  if (!rawJson) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(rawJson) as unknown;
    const record = getRecord(parsed);
    if (
      record?.['sessionUpdate'] !== 'plan' ||
      !Array.isArray(record['entries'])
    ) {
      return undefined;
    }
    const todos = parseTodoItemsFromEntries(record['entries']);
    return todos.length > 0 ? todos : undefined;
  } catch {
    return undefined;
  }
}

function getRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function getString(
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function usesSeparateClock(
  tool: DaemonMessageToolCall,
  block: DaemonToolTranscriptBlock,
) {
  return (
    isSubAgentToolCall(tool) ||
    isAskUserQuestionToolName(tool.toolName) ||
    tool.toolName === 'ask_user_question_async' ||
    block.background === true ||
    tool.executionMode === 'background' ||
    backgroundShellTaskId(tool) !== undefined
  );
}

function validTime(value?: number): number | undefined {
  return value !== undefined && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function terminalToolTiming(block: DaemonToolTranscriptBlock) {
  const start = validTime(block.startedAt);
  const end = validTime(block.completedAt);
  const durationMs =
    validTime(block.durationMs) ??
    (start !== undefined && end !== undefined && end >= start
      ? end - start
      : undefined);
  // A lone start makes elapsed formatters count until now, even on replay.
  if (durationMs === undefined) return { startTime: undefined, endTime: end };
  if (start !== undefined && Number.isFinite(start + durationMs)) {
    return { startTime: start, endTime: start + durationMs, durationMs };
  }
  return {
    startTime:
      end !== undefined && end >= durationMs ? end - durationMs : undefined,
    endTime: end,
    durationMs,
  };
}

export function daemonToolBlockToToolCall(
  block: DaemonToolTranscriptBlock,
  safeToolProjection: boolean,
): DaemonMessageToolCall {
  const rawOutput = getToolRawOutput(block, safeToolProjection);
  const executionMode = safeToolProjection
    ? block.background === true
      ? 'background'
      : 'foreground'
    : getRecord(rawOutput)?.['executionMode'];
  const isBackgroundAgent = isBackgroundAgentBlock(block, rawOutput);
  const content = safeToolProjection ? undefined : normalizeToolContent(block);
  const statusMap: Record<string, DaemonMessageToolCallStatus> = {
    running: 'in_progress',
    pending: 'pending',
    confirming: 'pending',
    background: 'pending',
    completed: 'completed',
    failed: 'failed',
    cancelled: safeToolProjection ? 'failed' : 'completed',
    canceled: safeToolProjection ? 'failed' : 'completed',
    in_progress: 'in_progress',
  };
  const isComplete =
    block.status === 'completed' ||
    block.status === 'failed' ||
    block.status === 'cancelled' ||
    block.status === 'canceled';
  const forceBackgroundPending =
    isBackgroundAgent && (!safeToolProjection || !isComplete);
  let toolName =
    resolveToolCallName(block.toolName, block.rawInput) || 'unknown';
  if (!isSkillToolName(toolName) && isSkillTranscriptBlock(block)) {
    toolName = 'skill';
  }
  const answerTimestamp =
    block.status === 'completed' && isAskUserQuestionToolName(toolName)
      ? (block.completedAt ??
        (block.startedAt !== undefined && block.durationMs !== undefined
          ? block.startedAt + block.durationMs
          : block.serverTimestamp))
      : undefined;

  const tool: DaemonMessageToolCall = {
    callId: block.toolCallId,
    generatedUiToolCallId: block.toolCallId,
    toolName,
    title: block.title === block.toolName ? toolName : block.title,
    titleIsMachine: block.titleIsMachine,
    status:
      (forceBackgroundPending ? 'pending' : statusMap[block.status]) ||
      (block.status as DaemonMessageToolCallStatus) ||
      'in_progress',
    kind: inferToolKind(block.toolName, block.toolKind),
    rawOutput,
    args:
      safeToolProjection && isSkillToolName(toolName)
        ? skillPreviewArgs(block)
        : getToolArgs(block, safeToolProjection),
    executionMode: isTaskExecutionMode(executionMode)
      ? executionMode
      : undefined,
    subagentSessionReady: block.subagentSessionReady,
    parentToolCallId: block.parentToolCallId,
    ...(block.parentToolCallId ? { subToolTimestamp: block.createdAt } : {}),
    // Replay rebuilds the AgentTool block's identity from its persisted
    // `task_execution` display; a live sub-content frame that already adopted
    // a path via `appendSubContent` keeps first-wins there.
    ...(block.agent ? { agentPath: block.agent.agentName } : {}),
    ...(answerTimestamp !== undefined ? { answerTimestamp } : {}),
    ...(isCancelledStatus(block.status) ? { wasCancelled: true } : {}),
    ...(content ? { content } : {}),
    sourceBlockIds: [block.id],
  };
  const separateClock = usesSeparateClock(tool, block);
  if (!separateClock || isTodoWriteToolName(toolName)) {
    tool.snapshotTime =
      validTime(block.completedAt) ??
      validTime(block.serverTimestamp) ??
      block.updatedAt;
  }
  if (separateClock) {
    tool.startTime = block.createdAt;
    tool.endTime =
      isComplete && !forceBackgroundPending ? block.updatedAt : undefined;
  } else if (isComplete) {
    Object.assign(tool, terminalToolTiming(block));
  } else {
    tool.startTime = validTime(block.startedAt) ?? block.clientReceivedAt;
    tool.endTime = undefined;
  }
  return tool;
}

function isSkillLabel(value: unknown): boolean {
  return typeof value === 'string' && /\bskills?\b/i.test(value);
}

function previewMentionsSkill(
  preview: DaemonToolTranscriptBlock['preview'],
): boolean {
  if (preview?.kind === 'generic') return isSkillLabel(preview.summary);
  if (preview?.kind !== 'key_value') return false;
  return preview.rows.some(
    (row) =>
      row.label === 'skill' ||
      (row.label === 'name' && isSkillLabel(row.value)),
  );
}

function structuredSkillIdentifier(rawInput: unknown): string | undefined {
  const input = getRecord(rawInput);
  if (!input) return undefined;
  const name = input['name'];
  if (typeof name === 'string' && !isSkillLabel(name)) return undefined;
  const inner = getRecord(input['arguments']);
  const value = inner?.['skill'];
  return typeof value === 'string' ? value : undefined;
}

function isDeferredSkillBlock(block: DaemonToolTranscriptBlock): boolean {
  if (block.toolName !== 'tool_call') return false;
  const rawInput = getRecord(block.rawInput);
  if (
    typeof rawInput?.['name'] === 'string' &&
    (isSkillToolName(rawInput['name']) || isSkillLabel(rawInput['name']))
  ) {
    return true;
  }
  return (
    previewMentionsSkill(block.preview) ||
    structuredSkillIdentifier(block.rawInput) !== undefined
  );
}

function isSkillTranscriptBlock(block: DaemonToolTranscriptBlock): boolean {
  if (
    (block.toolName !== undefined &&
      (isSkillToolName(block.toolName) || isSkillLabel(block.toolName))) ||
    isDeferredSkillBlock(block)
  ) {
    return true;
  }
  if (block.toolName !== undefined && block.toolName !== '') return false;
  const rawName = getRecord(block.rawInput)?.['name'];
  return (
    (typeof rawName === 'string' && isSkillLabel(rawName)) ||
    previewMentionsSkill(block.preview) ||
    structuredSkillIdentifier(block.rawInput) !== undefined
  );
}

function skillPreviewArgs(block: DaemonToolTranscriptBlock) {
  const { preview, rawInput } = block;
  const input = getRecord(rawInput);
  if (preview?.kind === 'key_value') {
    const exportedSkillQuery =
      (block as DaemonToolTranscriptBlock & { skillQuery?: boolean })
        .skillQuery === true;
    if (
      preview.rows.length === 1 &&
      preview.rows[0].label === 'Query' &&
      (exportedSkillQuery ||
        (preview.rows[0].value === input?.['query'] && isSkillQuery(input)))
    )
      return PROJECTED_SKILL_QUERY;
    const skill = preview.rows.find((row) => row.label === 'skill')?.value;
    if (skill) return { skill };
    if (
      preview.rows.some((row) => row.label === 'Query') &&
      typeof input?.['query'] === 'string'
    ) {
      return undefined;
    }
  }
  const resolved = resolveToolCallName(block.toolName, block.rawInput);
  const nativeSkill =
    block.toolName !== 'tool_call' &&
    resolved !== undefined &&
    isSkillToolName(resolved);
  const inner = getRecord(input?.['arguments']);
  const structured =
    inner?.['skill'] ?? (nativeSkill ? input?.['skill'] : undefined);
  return typeof structured === 'string' ? { skill: structured } : undefined;
}

function getToolArgs(
  block: DaemonToolTranscriptBlock,
  safeToolProjection: boolean,
): Record<string, unknown> | undefined {
  if (!safeToolProjection) {
    const rawInput = getRecord(block.rawInput);
    return block.toolName === 'tool_call' &&
      resolveToolCallName(block.toolName, rawInput) !== block.toolName
      ? getRecord(rawInput?.['arguments'])
      : rawInput;
  }
  return daemonToolPreviewToArgs(block.preview);
}

function permissionBlockToToolCall(
  block: DaemonPermissionTranscriptBlock,
  safeToolProjection: boolean,
): DaemonMessageToolCall | undefined {
  const toolCall = getRecord(block.toolCall);
  if (!safeToolProjection && !toolCall) return undefined;
  const rawInput = safeToolProjection
    ? daemonToolPreviewToArgs(block.preview)
    : toolCall
      ? getToolCallRawInput(toolCall)
      : undefined;
  // AskUserQuestion permissions are rendered by the shell as a dedicated
  // interactive form from the pending permission itself. Emitting a synthetic
  // generic tool card here would show the same permission twice, especially
  // when older daemon events only expose it as kind: "think".
  if (Array.isArray(rawInput?.['questions'])) return undefined;

  const meta = toolCall ? getRecord(toolCall['_meta']) : undefined;
  const kind = safeToolProjection
    ? block.toolKind
    : getString(toolCall, 'kind');
  const toolName =
    (safeToolProjection
      ? block.toolName
      : (getString(meta, 'toolName') ??
        getString(toolCall, 'toolName') ??
        getString(toolCall, 'name'))) ??
    (rawInput?.['subagent_type'] ? 'agent' : undefined) ??
    (kind === 'fetch' ? 'web_fetch' : kind);
  const toolCallId = safeToolProjection
    ? block.toolCallId
    : (getString(toolCall, 'toolCallId') ?? getString(toolCall, 'id'));
  if (!toolCallId || !toolName) return undefined;

  const syntheticTool: DaemonMessageToolCall = {
    callId: toolCallId,
    toolName,
    title: safeToolProjection
      ? block.title
      : (getString(toolCall, 'title') ?? block.title),
    status: 'pending',
    kind: inferToolKind(toolName, kind),
    args: rawInput,
    startTime: block.createdAt,
    sourceBlockIds: [block.id],
  };

  return syntheticTool;
}

function rememberPermissionToolInfo(
  block: DaemonPermissionTranscriptBlock,
  infoByCallId: Map<string, PermissionToolInfo>,
  safeToolProjection: boolean,
): void {
  const toolCall = getRecord(block.toolCall);
  const toolCallId = safeToolProjection
    ? block.toolCallId
    : (getString(toolCall, 'toolCallId') ?? getString(toolCall, 'id'));
  if (!toolCallId) return;
  const title = safeToolProjection
    ? block.title
    : (getString(toolCall, 'title') ?? block.title);
  const rawInput = safeToolProjection
    ? daemonToolPreviewToArgs(block.preview)
    : toolCall
      ? getToolCallRawInput(toolCall)
      : undefined;
  if (!Array.isArray(rawInput?.['questions'])) return;
  infoByCallId.set(toolCallId, {
    ...(title ? { title } : {}),
    ...(rawInput ? { args: rawInput } : {}),
  });
}

function isApprovedPermissionResolution(resolved: string): boolean {
  const [primary = '', detail = ''] = resolved.toLowerCase().split(':', 2);
  if (isApprovalToken(primary)) return true;
  if (primary !== 'selected') return false;
  return isApprovalToken(detail.trim());
}

function isNeutralPermissionResolution(resolved: string): boolean {
  return resolved.trim().toLowerCase() === 'resolved';
}

function isApprovalToken(token: string): boolean {
  return (
    token === 'allow' ||
    token === 'allowed' ||
    token === 'approve' ||
    token === 'approved' ||
    token === 'accept' ||
    token === 'accepted' ||
    token === 'confirm' ||
    token === 'confirmed' ||
    token === 'proceed' ||
    token === 'proceed_once' ||
    token === 'proceed_once_and_switch_to_default' ||
    token === 'proceed_always_project' ||
    token === 'proceed_always_user' ||
    token === 'allow_once' ||
    token === 'allow_always' ||
    token === 'allow_session_workspace' ||
    token === 'allow_session_directory' ||
    token === 'success' ||
    token === 'succeeded'
  );
}

function getToolCallRawInput(
  toolCall: Record<string, unknown>,
): Record<string, unknown> | undefined {
  return (
    getRecord(toolCall['rawInput']) ??
    getRecord(toolCall['input']) ??
    getRecord(toolCall['args'])
  );
}

function isBackgroundAgentBlock(
  block: DaemonToolTranscriptBlock,
  rawOutput: unknown,
): boolean {
  const name = block.toolName?.toLowerCase();
  if (name !== 'agent' && name !== 'task') return false;
  if (block.background === true) return true;
  const raw = getRecord(rawOutput);
  return raw?.['status'] === 'background';
}

function getToolRawOutput(
  block: DaemonToolTranscriptBlock,
  safeToolProjection: boolean,
): unknown {
  if (!safeToolProjection) return getRuntimeToolRawOutput(block);
  return daemonToolResultPreviewToOutput(block.resultPreview);
}

function getRuntimeToolRawOutput(block: DaemonToolTranscriptBlock): unknown {
  if (isAskUserQuestionBlock(block) && block.status === 'failed') {
    return getToolContentText(block) ?? block.details ?? block.rawOutput;
  }

  // `details` is the daemon's redacted JSON dump of the tool *input* whenever
  // rawInput is present (see the SDK normalizer), so it is never a result:
  // falling back to it renders the call's own arguments — `{}` for empty
  // args — as the completed tool's output.
  if (!isCancelledStatus(block.status) || !block.details) {
    return block.rawOutput;
  }

  if (
    block.rawOutput &&
    typeof block.rawOutput === 'object' &&
    !Array.isArray(block.rawOutput)
  ) {
    return {
      ...(block.rawOutput as Record<string, unknown>),
      status: block.status,
      reason: block.details,
    };
  }

  return {
    status: block.status,
    reason: block.details,
    text:
      typeof block.rawOutput === 'string' && block.rawOutput
        ? block.rawOutput
        : block.details,
  };
}

function daemonToolResultPreviewToOutput(
  preview: DaemonToolTranscriptBlock['resultPreview'],
): unknown {
  if (!preview) return undefined;
  if (preview.kind === 'shell_result') return preview.result;
  if (preview.kind === 'question_answers') {
    return {
      type: 'ask_user_question_answers',
      text: preview.text,
      answers: preview.answers,
    };
  }
  if (preview.kind === 'text') return preview.text;
  if (preview.kind === 'generic') return preview.summary;
  return {
    entries: preview.entries.map((entry) => ({
      content: entry.content,
      status: entry.status,
      ...(entry.priority ? { priority: entry.priority } : {}),
      _meta: {
        qwenTodo: {
          id: entry.id,
          ...(entry.blockedBy ? { blockedBy: [...entry.blockedBy] } : {}),
        },
      },
    })),
    ...(preview.planId || preview.revision !== undefined
      ? {
          plan: {
            ...(preview.planId ? { id: preview.planId } : {}),
            ...(preview.revision !== undefined
              ? { revision: preview.revision }
              : {}),
          },
        }
      : {}),
  };
}

function daemonToolPreviewToArgs(
  preview: DaemonToolTranscriptBlock['preview'] | undefined,
): Record<string, unknown> | undefined {
  if (!preview) return undefined;
  switch (preview.kind) {
    case 'ask_user_question':
      return {
        questions: preview.questions.map((question) => ({
          ...(question.header ? { header: question.header } : {}),
          question: question.question,
          options: question.options.map((option) => ({
            label: option.label,
            ...(option.description ? { description: option.description } : {}),
          })),
        })),
      };
    case 'todo_list':
      return daemonToolResultPreviewToOutput(preview) as Record<
        string,
        unknown
      >;
    case 'command':
      return {
        command: preview.command,
        ...(preview.cwd ? { cwd: preview.cwd } : {}),
      };
    case 'file_diff':
      return {
        path: preview.path,
        ...(preview.oldText !== undefined ? { oldText: preview.oldText } : {}),
        ...(preview.newText !== undefined ? { newText: preview.newText } : {}),
        ...(preview.patch !== undefined ? { patch: preview.patch } : {}),
      };
    case 'file_read':
      return {
        path: preview.path,
        ...(preview.range ? { range: [...preview.range] } : {}),
      };
    case 'web_fetch':
      return {
        url: preview.url,
        ...(preview.method ? { method: preview.method } : {}),
      };
    case 'subagent_delegation':
      return {
        subagent_type: preview.agentName,
        prompt: preview.task,
        ...(preview.parentDelegationId
          ? { parentDelegationId: preview.parentDelegationId }
          : {}),
      };
    default:
      return undefined;
  }
}

// The transcript store uses copy-on-write: an unchanged tool keeps its block
// identity across frames. Keying by the block, rather than its content array,
// also handles callers that replace a block while reusing its content array.
const normalizedToolContentCache = new WeakMap<
  DaemonToolTranscriptBlock,
  readonly DaemonMessageToolCallContent[]
>();

function normalizeToolContent(
  block: DaemonToolTranscriptBlock,
): readonly DaemonMessageToolCallContent[] | undefined {
  const value = block.content;
  if (!Array.isArray(value)) return undefined;

  const cached = normalizedToolContentCache.get(block);
  if (cached !== undefined) return cached;

  const content = value.flatMap((entry): DaemonMessageToolCallContent[] => {
    const item = getRecord(entry);
    if (!item) return [];

    const type = item['type'];
    if (type === 'content') {
      const body = getRecord(item['content']);
      if (!body || typeof body['type'] !== 'string') return [];
      return [
        {
          type: 'content',
          content: { ...body, type: body['type'] },
        },
      ];
    }

    if (type === 'diff') {
      const newText = item['newText'];
      if (typeof newText !== 'string') return [];

      const path = item['path'];
      const oldText = item['oldText'];
      return [
        {
          type: 'diff',
          ...(typeof path === 'string' ? { path } : {}),
          ...(typeof oldText === 'string' ? { oldText } : {}),
          newText,
        },
      ];
    }

    if (type === 'terminal') {
      const terminalId = item['terminalId'];
      return [
        {
          type: 'terminal',
          ...(typeof terminalId === 'string' ? { terminalId } : {}),
        },
      ];
    }

    return [];
  });

  if (content.length === 0) return undefined;
  const frozen = Object.freeze(content);
  normalizedToolContentCache.set(block, frozen);
  return frozen;
}

function isAskUserQuestionBlock(block: DaemonToolTranscriptBlock): boolean {
  return !!block.toolName && isAskUserQuestionToolName(block.toolName);
}

function getToolContentText(
  block: DaemonToolTranscriptBlock,
): string | undefined {
  if (!Array.isArray(block.content)) return undefined;
  const parts = block.content
    .map((item) => item?.content?.text)
    .filter((text): text is string => Boolean(text));
  if (!parts || parts.length === 0) return undefined;
  return parts.join('\n');
}

function isCancelledStatus(status: string): boolean {
  return status === 'cancelled' || status === 'canceled';
}

/**
 * The visible assistant text of a block's text, with insight protocol frames
 * (`insight_progress` / `insight_ready` / `insight_error`) stripped exactly as
 * `transcriptBlocksToDaemonMessages` strips them. A payload-only block — one
 * whose only content is such a frame — renders to no assistant text and
 * therefore yields an empty string, so callers that publish a turn's final
 * answer can skip it instead of leaking raw protocol JSON.
 */
export function assistantVisibleTextOf(text: string): string {
  const segments = splitInsightSegments(text);
  if (!segments) return text.trim();
  return segments
    .filter(
      (segment): segment is { kind: 'text'; text: string } =>
        segment.kind === 'text',
    )
    .map((segment) => segment.text)
    .join(' ');
}

function inferToolKind(
  toolName?: string,
  toolKind?: string,
): DaemonMessageToolKind | undefined {
  if (toolKind) return toolKind as DaemonMessageToolKind;
  if (!toolName) return undefined;
  const name = toolName.toLowerCase();
  if (name === 'bash' || name === 'execute') return 'execute';
  if (name === 'read') return 'read';
  if (name === 'edit' || name === 'write') return 'edit';
  if (name.includes('search') || name === 'grep' || name === 'glob')
    return 'search';
  if (name === 'agent' || name === 'task') return 'other';
  return undefined;
}
