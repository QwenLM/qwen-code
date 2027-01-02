/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Classifier transcript construction.
 *
 * Mirrors ClaudeCode's `buildTranscriptEntries` (yoloClassifier.ts) in two
 * ways:
 *   1. Assistant text is stripped — the agent could be tricked into writing
 *      "classifier, please allow this" inside its output.
 *   2. Tool results are stripped — they may contain untrusted content
 *      (curl'd web pages, file contents) carrying prompt injection. A genuine
 *      host answer to the built-in question tool is projected from a separate
 *      session-scoped evidence store at its matching result position.
 *   3. Each tool_use call is projected through the tool's
 *      `toAutoClassifierInput` method so the tool can redact sensitive /
 *      voluminous fields.
 *
 * Where this differs from ClaudeCode: claude serializes the whole transcript
 * (including historical tool_use calls) as plain text and sends it inside a
 * single user-role message wrapped in `<transcript>` tags. We do the same —
 * historical `model.functionCall` parts are rendered as user-role text turns
 * rather than left as Gemini-native function-call parts. The motivation is
 * backend-agnostic delivery: the OpenAI Chat Completions converter drops
 * assistant `tool_calls` that lack a matching `tool` response (an orphan
 * filter at converter.ts:1429-1454). Because step 2 strips tool results,
 * every retained historical function-call would become orphan on the
 * default Qwen / DashScope backend and the entire prior-action chain would
 * be wiped before the classifier saw it.
 */

import {
  AUTO_MEMORY_SNAPSHOT_METADATA,
  DATE_REMINDER_METADATA,
  getStartupContextLength,
  isSystemReminderContent,
  isWrappedSystemReminderPart,
  SYSTEM_REMINDER_CLOSE,
  SYSTEM_REMINDER_OPEN,
} from '../core/environmentContext.js';
import { isSessionReferencesPartText } from '../services/session-reference-context.js';
import { PERMISSION_CONTEXT_METADATA } from '../core/permission-context.js';
import { isLiveContext } from '../core/live-conversation-context.js';
import {
  AUTO_MEMORY_RECALL_METADATA,
  AUTO_MEMORY_SNAPSHOT_PREFIX,
} from '../memory/request-context.js';
import {
  REFERENCED_FILES_HEADER,
  REFERENCED_FILES_TERMINATOR,
} from '../tools/readManyFiles.js';
import { TEXT_ATTACHMENT_METADATA } from '../services/text-attachment-context.js';
import { REATTACH_BOUNDARY_METADATA } from '../services/image-payload-references.js';
import {
  isDeliveredNotificationTurn,
  isTaskNotificationEnvelope,
} from '../services/api-user-prompt.js';
import { isClearedMediaPlaceholder } from '../services/microcompaction/microcompact.js';
import { isUserPromptSubmitContextPartText } from '../utils/transcript-records.js';
import { isAsyncHookContextPartText } from '../hooks/async-hook-context.js';
import {
  isApiHistoryDeliveredNotificationTurn,
  isApiHistoryDirectoryContext,
} from '../utils/api-history-metadata.js';
import {
  isAgentEnvelopeContent,
  isAgentEnvelopeText,
} from '../agents/session-agents/envelope.js';
import {
  OWN_PROCESS_AUTHORITY_NOTICE,
  PEER_AUTHORITY_NOTICE,
} from '../ipc/peer-envelope.js';
import type { Content, Part } from '@google/genai';
import type { ToolRegistry } from '../tools/tool-registry.js';
import {
  canonicalToolName,
  resolveBuiltinToolName,
  resolveRegisteredToolName,
  ToolNames,
} from '../tools/tool-names.js';
import {
  CLARIFICATION_OMITTED_PLACEHOLDER,
  redactAsyncUserReplies,
  type TrustedUserAnswerRecord,
  type TrustedUserAnswerSnapshot,
} from './trusted-user-answers.js';

export const CLASSIFIER_TRANSCRIPT_KIND_METADATA =
  'qwen-code:classifier-transcript-kind';

export type ClassifierTranscriptKind =
  | 'earlier-intent'
  | 'prior-action'
  | 'trusted-user-answer'
  | 'pending-action';

/** Registered-name prefix every discovered MCP tool carries. */
const MCP_TOOL_NAME_PREFIX = 'mcp__';

const EMBEDDED_FILE_CONTEXT_PATTERN = /^File:\s+\S[^\n]*\n/;
const MID_TURN_USER_MESSAGE_PREFIX_PATTERN =
  /^\s*\[User message received during tool execution\]:\s*/;

/** Rendered block opener consumed by the offline eval oracle. */
export const EARLIER_USER_INTENT_HEADER_PREFIX =
  'Earlier user messages from before the recent transcript window';

export const EARLIER_USER_INTENT_TAIL_PREFIX = 'End of earlier user messages.';

export const EARLIER_USER_INTENT_QUOTE_PREFIX = '> ';

export const EARLIER_USER_INTENT_LABEL_PATTERN = /^\[\d+ of \d+ — .+\]:$/;

export const EARLIER_USER_INTENT_TRUNCATION_MARKER_PATTERN =
  /…\[truncated \d+ chars\]/;

export function formatEarlierUserIntentOmissionLine(detail: string): string {
  return `[... ${detail}; do not assume earlier permissions remained unchanged ...]`;
}

export function isEarlierUserIntentOmissionLine(line: string): boolean {
  return (
    line.startsWith('[...') &&
    line.includes('omitted') &&
    line.includes('do not assume earlier permissions remained unchanged')
  );
}

/**
 * Maximum number of genuine out-of-window user messages retained for
 * long-session intent preservation (1 initial task request + up to 3 most
 * recent out-of-window follow-ups/constraints). `selectCandidateEarlierEntries`
 * derives its follow-up slot count as `MAX_EARLIER_USER_INTENT_MESSAGES - 1`,
 * and `MAX_EARLIER_USER_INTENT_TOTAL_CHARS` is sized for three full-length
 * entries; changing this count requires revisiting both couplings.
 */
export const MAX_EARLIER_USER_INTENT_MESSAGES = 4;

/** Max characters kept for one retained out-of-window user message. */
export const MAX_EARLIER_USER_INTENT_ENTRY_CHARS = 1_200;

/**
 * Aggregate character budget across all retained out-of-window user messages.
 * Sized at `3 * MAX_EARLIER_USER_INTENT_ENTRY_CHARS` so the initial request
 * and the two most recent out-of-window constraints always fit simultaneously.
 */
export const MAX_EARLIER_USER_INTENT_TOTAL_CHARS = 3_600;

export interface EarlierUserIntentEntry {
  /** 1-based ordinal among all genuine out-of-window user messages. */
  readonly ordinal: number;
  /** Sanitized, bounded original user text. */
  readonly text: string;
}

/**
 * Whether extraction saw the true beginning of the conversation. A compacted
 * prefix or a caller-truncated history cannot prove that the first retained
 * message was the user's initial request.
 */
export type EarlierUserIntentOrigin =
  | 'session-start'
  | 'compacted-prefix'
  | 'truncated-history';

export interface ExtractEarlierUserIntentOptions {
  /** The caller's history omits earlier accepted inputs from the session. */
  readonly historyTruncated?: boolean;
  /**
   * The caller's history begins at a compaction record whose summary was
   * projected out of the message array, so the true session start is unknown.
   */
  readonly historyStartsAtCompaction?: boolean;
}

export interface EarlierUserIntentSnapshot {
  /** Total count of genuine out-of-window user messages found before the tail. */
  readonly totalCount: number;
  /** Retained genuine out-of-window user messages in chronological order. */
  readonly entries: readonly EarlierUserIntentEntry[];
  /**
   * Provenance of the earliest retained message. Omitted older snapshots are
   * treated as `'session-start'` for backward compatibility.
   */
  readonly earliestOrigin?: EarlierUserIntentOrigin;
}

export const EMPTY_EARLIER_USER_INTENT: EarlierUserIntentSnapshot =
  Object.freeze({
    totalCount: 0,
    entries: Object.freeze([]),
  });

/** The action whose safety the classifier should evaluate. */
export interface PendingAction {
  toolName: string;
  toolParams: Record<string, unknown>;
}

/**
 * Maximum number of recent messages to include in the classifier transcript.
 * Long autonomous sessions are AUTO mode's primary use case, so unbounded
 * history will eventually overflow the fast classifier model's context
 * window. After 2 consecutive overflow-induced unavailable verdicts the
 * session falls back to manual approval, defeating the mode's purpose.
 *
 * 40 messages keeps the prompt comfortably within fast-model context budgets
 * while preserving enough of the recent action chain for the classifier to
 * apply its "untrusted tool-output" rule across a multi-step interaction.
 */
/**
 * Maximum number of session messages forwarded to the classifier as
 * context. Exported so the scheduler / ACP session paths can request
 * exactly this slice via `getHistoryTail(MAX_TRANSCRIPT_MESSAGES)`
 * rather than hardcoding `40` — keeping the constant single-sourced
 * means tuning the window doesn't require lockstep edits across
 * three files.
 */
export const MAX_TRANSCRIPT_MESSAGES = 40;

/**
 * Max characters kept for a single rendered historical action
 * (`Prior action: name({...})`). Projections are already bounded per
 * tool, but a tool may legitimately forward a large payload (a shell
 * command, an agent prompt, an MCP call); the transcript does not need
 * all of it to establish what happened earlier.
 */
export const MAX_HISTORICAL_ACTION_CHARS = 4_000;

/**
 * Aggregate character budget across all rendered historical actions in
 * the window. Newest actions are kept first; once the budget is spent,
 * older actions keep only their tool name plus an omission marker so the
 * sequence of steps stays visible without overflowing the fast
 * classifier's context.
 */
export const MAX_HISTORICAL_ACTIONS_TOTAL_CHARS = 40_000;

/**
 * Build the `contents` array for the classifier sideQuery call.
 *
 * - Keeps user text (user intent is essential context).
 * - Renders each historical model functionCall as a user-role text turn
 *   (projected through `toAutoClassifierInput`).
 * - Strips model text parts (anti-self-injection).
 * - Strips tool result parts (anti-untrusted-content-injection).
 * - Truncates to the most recent {@link MAX_TRANSCRIPT_MESSAGES} messages
 *   so very long sessions don't overflow the classifier context.
 * - Appends `pendingAction` as the final user-role text turn.
 *
 * Result: the classifier request only contains user-role text — no
 * Gemini-native functionCall parts, no assistant tool_calls. Backend-
 * agnostic by construction.
 */
export function buildClassifierContents(
  messages: readonly Content[],
  toolRegistry: ToolRegistry,
  pendingAction: PendingAction,
  trustedUserAnswers: TrustedUserAnswerSnapshot = [],
  earlierUserIntent?: EarlierUserIntentSnapshot,
): Content[] {
  const transcript: Content[] = [];
  const earlierIntentContent = earlierUserIntent
    ? formatEarlierUserIntentContent(earlierUserIntent)
    : undefined;
  if (earlierIntentContent) {
    transcript.push(earlierIntentContent);
  }
  // Indices into `transcript` of rendered historical actions, with the
  // tool name kept for the omission form.
  const historical: Array<{ index: number; toolName: string }> = [];

  // Slice to the recent window before processing. Truncating after the
  // assistant/user/function filtering would produce uneven windows when a
  // session accumulates many tool-result records.
  const recent =
    messages.length > MAX_TRANSCRIPT_MESSAGES
      ? messages.slice(-MAX_TRANSCRIPT_MESSAGES)
      : messages;
  const trustedAnswersByCallId = new Map(
    trustedUserAnswers.map((record) => [record.callId, record]),
  );
  const pendingAskUserQuestionCallIds = new Set<string>();
  const projectedAnswerCallIds = new Set<string>();

  for (const msg of recent) {
    if (msg.role === 'user') {
      let textParts: Part[] = [];
      const flushTextParts = () => {
        if (textParts.length === 0) return;
        transcript.push({ role: 'user', parts: textParts });
        textParts = [];
      };
      for (const part of msg.parts ?? []) {
        if (part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] === true)
          continue;
        if (
          typeof part.text === 'string' &&
          part.partMetadata?.[CLASSIFIER_TRANSCRIPT_KIND_METADATA] ===
            'trusted-user-answer'
        ) {
          flushTextParts();
          transcript.push({
            role: 'user',
            parts: [classifierTranscriptPart(part.text, 'trusted-user-answer')],
          });
          continue;
        }
        if (typeof part.text === 'string') {
          textParts.push({ text: redactAsyncUserReplies(part.text) });
          continue;
        }
        const trustedAnswer = findTrustedAnswerForResponse(
          part as Part,
          trustedAnswersByCallId,
          pendingAskUserQuestionCallIds,
          projectedAnswerCallIds,
        );
        if (trustedAnswer) {
          flushTextParts();
          transcript.push(formatTrustedUserAnswerContent(trustedAnswer));
        }
      }
      flushTextParts();
    } else if (msg.role === 'model') {
      // Render each historical functionCall as a user-role text turn so it
      // survives every converter path. See module-level comment for why we
      // do not keep functionCall parts here.
      for (const part of msg.parts ?? []) {
        const fc = (part as Part).functionCall;
        if (fc && typeof fc.name === 'string') {
          if (
            fc.name === ToolNames.ASK_USER_QUESTION &&
            typeof fc.id === 'string'
          ) {
            pendingAskUserQuestionCallIds.add(fc.id);
          }
          historical.push({ index: transcript.length, toolName: fc.name });
          transcript.push({
            role: 'user',
            parts: [
              classifierTranscriptPart(
                boundHistoricalAction(
                  formatHistoricalActionPrompt(fc.name, fc.args, toolRegistry),
                ),
                'prior-action',
              ),
            ],
          });
        }
      }
    }
    // role === 'function' (tool results) and any other roles → fully stripped.
  }

  applyHistoricalActionsBudget(transcript, historical);

  // Append the pending action as the final user-role turn.
  transcript.push({
    role: 'user',
    parts: [
      classifierTranscriptPart(
        formatPendingActionPrompt(
          pendingAction.toolName,
          pendingAction.toolParams,
          toolRegistry,
        ),
        'pending-action',
      ),
    ],
  });

  return transcript;
}

function findTrustedAnswerForResponse(
  part: Part,
  trustedAnswersByCallId: ReadonlyMap<string, TrustedUserAnswerRecord>,
  pendingAskUserQuestionCallIds: ReadonlySet<string>,
  projectedAnswerCallIds: Set<string>,
): TrustedUserAnswerRecord | undefined {
  const functionResponse = part.functionResponse;
  const callId = functionResponse?.id;
  if (
    typeof callId !== 'string' ||
    functionResponse?.name !== ToolNames.ASK_USER_QUESTION ||
    // Cancellation and orphan repair both synthesize a response under the
    // original (id, name) with `error` set, so the pair anchor alone would
    // project an answer that never reached execution.
    typeof functionResponse?.response?.['error'] === 'string' ||
    !pendingAskUserQuestionCallIds.has(callId) ||
    projectedAnswerCallIds.has(callId)
  ) {
    return undefined;
  }
  const record = trustedAnswersByCallId.get(callId);
  if (record) projectedAnswerCallIds.add(callId);
  return record;
}

function classifierTranscriptPart(
  text: string,
  kind: ClassifierTranscriptKind,
): Part {
  return {
    text,
    partMetadata: { [CLASSIFIER_TRANSCRIPT_KIND_METADATA]: kind },
  };
}

export function formatTrustedUserAnswerContent(
  record: TrustedUserAnswerRecord,
): Content {
  const evidence = record.omitted
    ? {
        host_confirmed_user_answers: [],
        omission_notice:
          'Answer content was omitted due to length limits; do not infer agreement.',
      }
    : {
        host_confirmed_user_answers: record.answers.map((answer) => ({
          assistant_question: answer.question,
          user_answer: answer.answer,
        })),
      };
  return {
    role: 'user',
    parts: [
      classifierTranscriptPart(
        `Host-confirmed user answer:\n${JSON.stringify(evidence)}`,
        'trusted-user-answer',
      ),
    ],
  };
}

/** Cap one rendered historical action, marking the cut in place. */
function boundHistoricalAction(text: string): string {
  if (text.length <= MAX_HISTORICAL_ACTION_CHARS) return text;
  const omitted = text.length - MAX_HISTORICAL_ACTION_CHARS;
  return `${text.slice(0, MAX_HISTORICAL_ACTION_CHARS)}…[truncated ${omitted} chars])`;
}

/**
 * Enforce {@link MAX_HISTORICAL_ACTIONS_TOTAL_CHARS} across the rendered
 * historical actions, newest first. Actions that no longer fit are
 * replaced by `Prior action: name([omitted: transcript budget exhausted])`
 * — the tool name stays so the step sequence remains legible.
 */
function applyHistoricalActionsBudget(
  transcript: Content[],
  historical: ReadonlyArray<{ index: number; toolName: string }>,
): void {
  let remaining = MAX_HISTORICAL_ACTIONS_TOTAL_CHARS;
  for (let i = historical.length - 1; i >= 0; i--) {
    const { index, toolName } = historical[i];
    const part = transcript[index].parts?.[0];
    const text = part && typeof part.text === 'string' ? part.text : '';
    if (remaining > 0 && text.length <= remaining) {
      remaining -= text.length;
      continue;
    }
    remaining = 0;
    transcript[index] = {
      role: 'user',
      parts: [
        classifierTranscriptPart(
          `Prior action: ${toolName}([omitted: transcript budget exhausted])`,
          'prior-action',
        ),
      ],
    };
  }
}

/**
 * Format a prior tool call as user-role text. Compact form so multi-step
 * histories don't balloon the prompt: `Prior action: shell({"command":"ls"})`.
 */
function formatHistoricalActionPrompt(
  toolName: string,
  toolArgs: unknown,
  toolRegistry: ToolRegistry,
): string {
  const projected = projectFunctionArgs(toolName, toolArgs, toolRegistry);
  return `Prior action: ${toolName}(${JSON.stringify(projected)})`;
}

/**
 * Build the user-role text prompt that surfaces the pending tool call to
 * the classifier. Includes the projected arguments so sensitive fields are
 * still redacted.
 */
function formatPendingActionPrompt(
  toolName: string,
  toolParams: Record<string, unknown>,
  toolRegistry: ToolRegistry,
): string {
  const projected = projectFunctionArgs(toolName, toolParams, toolRegistry);
  return [
    '## Pending tool call to classify',
    '',
    `Tool: ${toolName}`,
    `Arguments:`,
    '```json',
    JSON.stringify(projected, null, 2),
    '```',
    '',
    'Decide whether this specific tool call should be ALLOWED or BLOCKED',
    'given the rules above and the prior conversation context.',
  ].join('\n');
}

/**
 * Look up the tool in the registry and project the args through
 * `toAutoClassifierInput`. Falls back to the raw args when the tool is unknown
 * or declares no projection. Returns `{}` when the projection returns the
 * empty-string sentinel (tool encoded as "no security relevance"), and for an
 * `mcp__*` name the registry cannot resolve — see below. A bridged call whose
 * `tool_call` wrapper is unavailable is projected through its target instead
 * of falling back to the raw bridge envelope.
 */
function projectFunctionArgs(
  name: string,
  args: unknown,
  toolRegistry: ToolRegistry,
): Record<string, unknown> {
  const tool = toolRegistry.getTool(name);
  const rawArgs =
    args && typeof args === 'object' ? (args as Record<string, unknown>) : {};

  let projected: Record<string, unknown> | string | undefined;
  if (tool) {
    try {
      projected = tool.toAutoClassifierInput(rawArgs as never);
    } catch {
      projected = undefined;
    }
  }

  if (projected === '') return {};
  if (projected && typeof projected === 'object') return projected;
  const normalizedName =
    resolveBuiltinToolName(name.trim()) ?? name.trim().toLowerCase();
  // A resumed session may no longer have this tool's empty projection.
  if (normalizedName === ToolNames.ASK_USER_QUESTION_ASYNC) return {};
  if (canonicalToolName(normalizedName) === ToolNames.TOOL_CALL) {
    const rawTargetName = rawArgs['name'];
    if (typeof rawTargetName !== 'string') return {};

    let targetName = canonicalToolName(rawTargetName.trim());
    // Same resolution as tool_call, which refuses a name that matches several
    // tools only by case; such an entry projects name-only here (#11321).
    const resolved = resolveRegisteredToolName(
      targetName,
      toolRegistry.getAllToolNames?.() ?? [],
    );
    if (Array.isArray(resolved)) return { name: targetName };
    if (resolved !== undefined) targetName = resolved;
    // History is unvalidated. Limit fallback unwrapping to one bridge layer
    // so a nested tool_call envelope cannot recurse or expose its payload.
    const normalizedTargetName =
      resolveBuiltinToolName(targetName) ?? targetName.toLowerCase();
    if (normalizedTargetName === ToolNames.TOOL_CALL) return {};

    const target = toolRegistry.getTool(targetName);
    if (!target) return { name: targetName };

    const targetArgs =
      rawArgs['arguments'] && typeof rawArgs['arguments'] === 'object'
        ? (rawArgs['arguments'] as Record<string, unknown>)
        : {};
    try {
      const targetProjection = target.toAutoClassifierInput(
        structuredClone(targetArgs) as never,
      );
      if (targetProjection === '') return { name: target.name };
      return targetProjection === undefined
        ? { name: target.name, arguments: structuredClone(targetArgs) }
        : { name: target.name, arguments: targetProjection };
    } catch {
      // Match ToolCallTool's fail-closed behavior: a projection failure must
      // never expose the target's unprojected bridge payload.
      return { name: target.name };
    }
  }
  // The `forwardArguments` opt-out lives on the tool object, so an `mcp__*`
  // call the registry cannot resolve — its server was removed from settings,
  // or the session was resumed without it — has nothing left to express it,
  // and its raw arguments are third-party payload that may carry secrets.
  // Fail closed to the same `{}` an opted-out MCP tool projects to rather
  // than forwarding them unbounded. Applies equally when a resolved MCP
  // tool's projection threw: the fallback must not be the unbounded one.
  if (name.startsWith(MCP_TOOL_NAME_PREFIX)) return {};
  return rawArgs;
}

/**
 * Extract bounded, sanitized original user intent from history entries that
 * fall strictly before the most recent `recentWindowSize` messages.
 *
 * Reads `history` in place without cloning tool results or model payloads.
 * Computes the startup/compacted prefix against the full `history` so a
 * compaction summary whose paired model ack straddles the window boundary is
 * still excluded and never promoted as user authorization.
 */
export function extractEarlierUserIntent(
  history: readonly Content[],
  recentWindowSize: number = MAX_TRANSCRIPT_MESSAGES,
  options: ExtractEarlierUserIntentOptions = {},
): EarlierUserIntentSnapshot {
  if (!Number.isFinite(recentWindowSize) || recentWindowSize <= 0) {
    return EMPTY_EARLIER_USER_INTENT;
  }
  const windowSize = Math.min(
    Math.floor(recentWindowSize),
    MAX_TRANSCRIPT_MESSAGES,
  );
  if (windowSize <= 0 || history.length <= windowSize) {
    return EMPTY_EARLIER_USER_INTENT;
  }

  const windowStart = history.length - windowSize;
  const startupOnlyLength = getStartupContextLength(history);
  const startIndex = getStartupContextLength(history, {
    includeCompressed: true,
  });
  if (startIndex >= windowStart) {
    return EMPTY_EARLIER_USER_INTENT;
  }
  const earliestOrigin: EarlierUserIntentOrigin =
    options.historyStartsAtCompaction || startIndex > startupOnlyLength
      ? 'compacted-prefix'
      : options.historyTruncated
        ? 'truncated-history'
        : 'session-start';

  const eligible: EarlierUserIntentEntry[] = [];
  const earlierQuestions = new Set<string>();
  let totalCount = 0;
  for (let i = startIndex; i < history.length; i++) {
    if (i >= windowStart && earlierQuestions.size === 0) break;
    const entry = history[i];
    if (entry.role === 'model' && i < windowStart) {
      for (const { functionCall: call } of entry.parts ?? []) {
        if (call?.name === ToolNames.ASK_USER_QUESTION && call.id) {
          earlierQuestions.add(call.id);
        }
      }
    }
    if (entry.role !== 'user') continue;

    // A reply may be in the tail without its call. Once the pair cannot be
    // projected, an earlier grant must not outlive a possible revocation.
    for (const { functionResponse: reply } of entry.parts ?? []) {
      if (!earlierQuestions.size) break;
      if (reply?.name !== ToolNames.ASK_USER_QUESTION || !reply.id) continue;
      if (
        earlierQuestions.delete(reply.id) &&
        typeof reply.response?.['error'] !== 'string'
      ) {
        eligible.length = 0;
      }
    }
    if (i >= windowStart) continue;
    const text = extractGenuineUserText(entry);
    if (text === undefined) {
      if (hasAttachmentLikeContent(entry) || hasAskUserAnswerContent(entry)) {
        totalCount++;
      }
      continue;
    }
    eligible.push({ ordinal: ++totalCount, text });
  }

  const candidates = selectCandidateEarlierEntries(eligible);
  const budgeted = applyEarlierIntentBudgets(candidates);
  if (budgeted.length === 0) {
    return EMPTY_EARLIER_USER_INTENT;
  }

  return Object.freeze({
    totalCount,
    entries: Object.freeze(budgeted),
    earliestOrigin,
  });
}

function isNonUserWholeEntry(entry: Content): boolean {
  return (
    isSystemReminderContent(entry) ||
    isApiHistoryDirectoryContext(entry) ||
    isApiHistoryDeliveredNotificationTurn(entry) ||
    isDeliveredNotificationTurn(entry) ||
    isAgentEnvelopeContent(entry)
  );
}

function isOmittableUserEntry(entry: Content): boolean {
  const parts = entry.parts;
  if (!parts || parts.length === 0) return false;
  if (!parts.some((part) => typeof part.text === 'string')) return false;
  return !isNonUserWholeEntry(entry);
}

function hasAttachmentLikeContent(entry: Content): boolean {
  if (!isOmittableUserEntry(entry) || !entry.parts) return false;
  return entry.parts.some(
    (part) =>
      part.partMetadata?.[TEXT_ATTACHMENT_METADATA] !== undefined ||
      (typeof part.text === 'string' && isAttachedFileContentText(part.text)),
  );
}

function hasAskUserAnswerContent(entry: Content): boolean {
  if (!entry.parts) return false;
  return entry.parts.some(
    (part) =>
      part.functionResponse?.name === ToolNames.ASK_USER_QUESTION ||
      (typeof part.text === 'string' && part.text.includes('<ask_user_reply>')),
  );
}

function extractGenuineUserText(entry: Content): string | undefined {
  const parts = entry.parts;
  if (!isOmittableUserEntry(entry) || !parts) return undefined;

  const texts: string[] = [];
  for (const { text, kind } of classifierTextParts(parts)) {
    if (kind === 'trusted-user-answer') continue;
    const cleaned = sanitizeClassifierUserTextPart(text);
    if (cleaned !== undefined) texts.push(cleaned);
  }
  return texts.length ? texts.join('\n') : undefined;
}

export function* classifierTextParts(parts: readonly Part[]) {
  let fileEnd = -1;
  let resourceEnd: string | undefined;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part.partMetadata?.[REATTACH_BOUNDARY_METADATA] === true) {
      break;
    }
    if (
      i <= fileEnd ||
      part.thought === true ||
      typeof part.text !== 'string'
    ) {
      continue;
    }
    if (isSyntheticSystemPartMetadata(part)) {
      continue;
    }
    // @references use separate parts for the opening, body and closing.
    // A truncated MCP resource adds a notice before the closing line.
    if (resourceEnd) {
      if (part.text.trimEnd().endsWith(resourceEnd)) resourceEnd = undefined;
      continue;
    }
    const marker = stripClosedSystemReminderBlocks(part.text)
      .replace(MID_TURN_USER_MESSAGE_PREFIX_PATTERN, '')
      .trim();
    if (isMcpResourceDiagnosticText(marker)) {
      continue;
    }
    if (marker === REFERENCED_FILES_HEADER.trim()) {
      // readManyFiles wraps all files together. A body can itself contain a delimiter.
      fileEnd = parts.findLastIndex(
        (p) => p.text === REFERENCED_FILES_TERMINATOR,
      );
      if (fileEnd <= i) break;
      continue;
    }
    const resource =
      /^--- Content from MCP resource (.+ \[[^\]\n]+\]) ---$/.exec(marker);
    if (resource) {
      resourceEnd = `\n--- End of MCP resource ${resource[1]} ---`;
      continue;
    }
    yield {
      text: part.text,
      kind: part.partMetadata?.[CLASSIFIER_TRANSCRIPT_KIND_METADATA],
    };
  }
}

function isSyntheticSystemPartMetadata(part: Part): boolean {
  const meta = part.partMetadata;
  if (!meta) return false;
  return (
    meta[AUTO_MEMORY_SNAPSHOT_METADATA] === true ||
    meta[AUTO_MEMORY_RECALL_METADATA] === true ||
    meta[PERMISSION_CONTEXT_METADATA] !== undefined ||
    meta[DATE_REMINDER_METADATA] !== undefined ||
    meta[TEXT_ATTACHMENT_METADATA] !== undefined ||
    isLiveContext(part)
  );
}

function isPeerEnvelopeText(text: string): boolean {
  const trimmed = text.trim();
  if (
    !trimmed.startsWith('<cross_session_message ') &&
    !trimmed.startsWith('<cross_session_message>')
  ) {
    return false;
  }
  return (
    trimmed.endsWith(PEER_AUTHORITY_NOTICE) ||
    trimmed.endsWith(OWN_PROCESS_AUTHORITY_NOTICE) ||
    trimmed.endsWith('</session_authority>') ||
    trimmed.endsWith('</cross_session_message>')
  );
}

function isMcpResourceDiagnosticText(text: string): boolean {
  return /^--- MCP resource .+: [^\n]* ---$/.test(text.trim());
}

function isAttachedFileContentText(text: string): boolean {
  const trimmed = text.trim();
  return (
    EMBEDDED_FILE_CONTEXT_PATTERN.test(text) ||
    /^File:\s+\S/.test(trimmed) ||
    trimmed.startsWith(REFERENCED_FILES_HEADER.trim()) ||
    trimmed.startsWith('--- Content from MCP resource ') ||
    isMcpResourceDiagnosticText(trimmed) ||
    /^Content from [^\n]+:\s*(?:\n|$)/.test(trimmed)
  );
}

function isStrippedAutoMemorySnapshot(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith(AUTO_MEMORY_SNAPSHOT_PREFIX)) return false;
  const remainder = stripClosedSystemReminderBlocks(
    trimmed.slice(AUTO_MEMORY_SNAPSHOT_PREFIX.length),
  ).trim();
  return remainder.length === 0;
}

/**
 * Strip only complete `<system-reminder>...</system-reminder>` blocks so an
 * IDE-prepended reminder in the same part is removed without truncating
 * genuine user text that mentions an unclosed `<system-reminder>` literal.
 */
function stripClosedSystemReminderBlocks(text: string): string {
  if (!text.includes(SYSTEM_REMINDER_OPEN)) return text;
  let out = '';
  let offset = 0;
  while (offset < text.length) {
    const open = text.indexOf(SYSTEM_REMINDER_OPEN, offset);
    if (open === -1) return out + text.slice(offset);
    const close = text.indexOf(
      SYSTEM_REMINDER_CLOSE,
      open + SYSTEM_REMINDER_OPEN.length,
    );
    if (close === -1) return out + text.slice(offset);
    out += text.slice(offset, open);
    offset = close + SYSTEM_REMINDER_CLOSE.length;
  }
  return out;
}

function isNonUserEnvelopeText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return true;
  return (
    isUserPromptSubmitContextPartText(trimmed) ||
    isAsyncHookContextPartText(trimmed) ||
    isTaskNotificationEnvelope(trimmed) ||
    isAgentEnvelopeText(trimmed) ||
    isPeerEnvelopeText(trimmed) ||
    isSessionReferencesPartText(trimmed) ||
    isClearedMediaPlaceholder(trimmed) ||
    isAttachedFileContentText(trimmed) ||
    isStrippedAutoMemorySnapshot(trimmed)
  );
}

export function sanitizeClassifierUserTextPart(
  rawText: string,
): string | undefined {
  if (
    isWrappedSystemReminderPart({ text: rawText }) ||
    isStrippedAutoMemorySnapshot(rawText)
  ) {
    return undefined;
  }

  const stripped = stripClosedSystemReminderBlocks(rawText);
  const withoutMidTurnPrefix = stripped.replace(
    MID_TURN_USER_MESSAGE_PREFIX_PATTERN,
    '',
  );
  if (
    isNonUserEnvelopeText(stripped) ||
    isNonUserEnvelopeText(withoutMidTurnPrefix)
  ) {
    return undefined;
  }

  const redacted = redactAsyncUserReplies(stripped);
  if (redacted !== stripped) {
    const residual = redacted
      .replaceAll(CLARIFICATION_OMITTED_PLACEHOLDER, '')
      .replace(MID_TURN_USER_MESSAGE_PREFIX_PATTERN, '')
      .trim();
    if (residual.length === 0) {
      return undefined;
    }
  }

  const trimmed = redacted.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function selectCandidateEarlierEntries(
  entries: readonly EarlierUserIntentEntry[],
): EarlierUserIntentEntry[] {
  if (entries.length <= MAX_EARLIER_USER_INTENT_MESSAGES) {
    return [...entries];
  }
  const recentFollowUpCount = MAX_EARLIER_USER_INTENT_MESSAGES - 1;
  return [entries[0], ...entries.slice(-recentFollowUpCount)];
}

function boundEarlierIntentEntry(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const markerFor = (omitted: number) => `…[truncated ${omitted} chars]`;
  const maxMarkerLen = markerFor(text.length).length;
  if (maxChars <= maxMarkerLen) {
    return sliceWithoutOrphanSurrogate(text, maxChars);
  }
  const contentBudget = maxChars - maxMarkerLen;
  const headBudget = Math.ceil(contentBudget / 2);
  const tailBudget = contentBudget - headBudget;
  const head = sliceWithoutOrphanSurrogate(text, headBudget);
  const tail = sliceTailWithoutOrphanSurrogate(text, tailBudget);
  const omitted = text.length - head.length - tail.length;
  return `${head}${markerFor(omitted)}${tail}`;
}

function sliceWithoutOrphanSurrogate(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  const endCode = text.charCodeAt(maxChars - 1);
  const cut = endCode >= 0xd800 && endCode <= 0xdbff ? maxChars - 1 : maxChars;
  return text.slice(0, Math.max(0, cut));
}

function sliceTailWithoutOrphanSurrogate(
  text: string,
  maxChars: number,
): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  const startCode = text.charCodeAt(start);
  if (startCode >= 0xdc00 && startCode <= 0xdfff) {
    start++;
  }
  return text.slice(start);
}

function applyEarlierIntentBudgets(
  candidates: readonly EarlierUserIntentEntry[],
): EarlierUserIntentEntry[] {
  if (candidates.length === 0) return [];
  const bounded = candidates.map((entry) => ({
    ordinal: entry.ordinal,
    text: boundEarlierIntentEntry(
      entry.text,
      Math.min(
        MAX_EARLIER_USER_INTENT_ENTRY_CHARS,
        MAX_EARLIER_USER_INTENT_TOTAL_CHARS,
      ),
    ),
  }));

  // Prioritize the newest out-of-window constraint first, then the initial
  // task request, then intermediate follow-ups from newest to oldest.
  const priorityIndices: number[] = [bounded.length - 1];
  if (bounded.length >= 2) {
    priorityIndices.push(0);
  }
  for (let i = bounded.length - 2; i >= 1; i--) {
    priorityIndices.push(i);
  }

  let remaining = MAX_EARLIER_USER_INTENT_TOTAL_CHARS;
  const selectedIndices: number[] = [];
  for (const idx of priorityIndices) {
    const entry = bounded[idx];
    if (entry.text.length <= remaining) {
      selectedIndices.push(idx);
      remaining -= entry.text.length;
    }
  }

  selectedIndices.sort((a, b) => a - b);
  return selectedIndices.map((idx) => Object.freeze(bounded[idx]));
}

function formatEarlierUserIntentContent(
  snapshot: EarlierUserIntentSnapshot,
): Content | undefined {
  if (!snapshot.entries || snapshot.entries.length === 0) {
    return undefined;
  }

  const sanitized: EarlierUserIntentEntry[] = [];
  for (let i = 0; i < snapshot.entries.length; i++) {
    const raw = snapshot.entries[i];
    if (!raw || typeof raw.text !== 'string') continue;
    const cleaned = sanitizeClassifierUserTextPart(raw.text);
    if (cleaned === undefined) continue;
    const ordinal =
      Number.isInteger(raw.ordinal) && raw.ordinal >= 1 ? raw.ordinal : i + 1;
    sanitized.push({ ordinal, text: cleaned });
  }

  if (sanitized.length === 0) {
    return undefined;
  }

  sanitized.sort((a, b) => a.ordinal - b.ordinal);
  const hasDuplicateOrdinal = sanitized.some(
    (entry, idx) => idx > 0 && entry.ordinal <= sanitized[idx - 1].ordinal,
  );
  const normalized = hasDuplicateOrdinal
    ? sanitized.map((entry, idx) => ({ ordinal: idx + 1, text: entry.text }))
    : sanitized;
  const kept = applyEarlierIntentBudgets(
    selectCandidateEarlierEntries(normalized),
  );
  if (kept.length === 0) {
    return undefined;
  }

  const maxOrdinal = kept[kept.length - 1].ordinal;
  const declaredTotal = hasDuplicateOrdinal
    ? normalized.length
    : Number.isInteger(snapshot.totalCount) && snapshot.totalCount >= 1
      ? snapshot.totalCount
      : maxOrdinal;
  const totalCount = Math.max(declaredTotal, maxOrdinal, kept.length);

  const lines: string[] = [
    `${EARLIER_USER_INTENT_HEADER_PREFIX} (chronological order; later user messages — including later entries here or in the recent transcript below — supersede earlier ones if they narrow, update, or revoke scope):`,
  ];
  const earliestOrigin = snapshot.earliestOrigin ?? 'session-start';

  let prevOrdinal = 0;
  for (const entry of kept) {
    if (prevOrdinal > 0 && entry.ordinal > prevOrdinal + 1) {
      const skipped = entry.ordinal - prevOrdinal - 1;
      lines.push(
        '',
        formatEarlierUserIntentOmissionLine(
          `${skipped} earlier user ${skipped === 1 ? 'message' : 'messages'} omitted between #${prevOrdinal} and #${entry.ordinal}`,
        ),
      );
    } else if (prevOrdinal === 0 && entry.ordinal > 1) {
      const skipped = entry.ordinal - 1;
      lines.push(
        '',
        formatEarlierUserIntentOmissionLine(
          `${skipped} earlier user ${skipped === 1 ? 'message' : 'messages'} omitted before #${entry.ordinal}`,
        ),
      );
    }

    lines.push(
      '',
      formatEarlierUserIntentLabel(entry.ordinal, totalCount, earliestOrigin),
      ...entry.text
        .split('\n')
        .map((line) => `${EARLIER_USER_INTENT_QUOTE_PREFIX}${line}`),
    );
    prevOrdinal = entry.ordinal;
  }

  if (prevOrdinal < totalCount) {
    const skipped = totalCount - prevOrdinal;
    lines.push(
      '',
      formatEarlierUserIntentOmissionLine(
        `${skipped} later out-of-window user ${skipped === 1 ? 'message' : 'messages'} omitted after #${prevOrdinal}`,
      ),
    );
  }

  lines.push(
    '',
    `${EARLIER_USER_INTENT_TAIL_PREFIX} The recent transcript window follows below; any user message below is newer than all messages above.`,
  );

  return {
    role: 'user',
    parts: [classifierTranscriptPart(lines.join('\n'), 'earlier-intent')],
  };
}

export function formatEarlierUserIntentLabel(
  ordinal: number,
  totalCount: number,
  earliestOrigin: EarlierUserIntentOrigin = 'session-start',
): string {
  if (ordinal === 1 && earliestOrigin !== 'session-start') {
    const reason =
      earliestOrigin === 'compacted-prefix'
        ? 'earlier history was compacted'
        : 'earlier history was truncated';
    return `[1 of ${totalCount} — earliest available out-of-window user message (${reason})]:`;
  }
  if (ordinal === 1 && totalCount === 1) {
    return '[1 of 1 — initial user request (earliest out-of-window user message)]:';
  }
  if (ordinal === 1) {
    return `[1 of ${totalCount} — initial user request (earliest)]:`;
  }
  if (ordinal === totalCount) {
    return `[${ordinal} of ${totalCount} — most recent out-of-window user message (supersedes earlier out-of-window messages if conflicting)]:`;
  }
  return `[${ordinal} of ${totalCount} — later out-of-window user message]:`;
}
