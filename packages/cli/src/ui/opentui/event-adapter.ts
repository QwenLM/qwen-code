/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * P1d integration seam: maps qwen-code's real agent-loop stream events
 * (`ServerGeminiStreamEvent`, packages/core) onto the framework-neutral
 * `StreamEvent` consumed by the OpenTUI backend / `ui/model/streaming-model`.
 *
 * Pure + framework-agnostic (no UI-framework imports); unit-testable without
 * a renderer. The OpenTUI backend drains these into the neutral model; the
 * ink path keeps using `useGeminiStream` unchanged.
 *
 * Lossless tool mapping: tool args, result content (resultDisplay) and
 * confirmation requests are carried through as the `tool-args` / `tool-result`
 * / `confirm` events (the neutral model's union is extended locally because
 * this slice may only touch opentui/**).
 */

import {
  isAdvisorDisplay,
  formatAdvisorDisplay,
  type ToolCallConfirmationDetails,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import type { GoalSnapshotLike } from '../utils/goal-card-view.js';
import { formatSubscriptionQuotaDisplay } from '@qwen-code/qwen-code-core/utils/subscription-quota.js';
import { t } from '../../i18n/index.js';
import type { AutoApprovalSnapshot } from '@qwen-code/qwen-code-core/permissions/auto-approval.js';
import type {
  AnsiToken,
  ChatCompressionInfo,
  GoalStateCause,
  GoalSnapshotV2,
  RetryInfo,
  ServerGeminiStreamEvent,
} from '@qwen-code/qwen-code-core';
import { toolSkillActivation } from '@qwen-code/qwen-code-core/services/user-input-record-payloads.js';
import type { StreamEvent } from '../model/streaming-model.js';
import type { TodoItem } from '../components/TodoDisplay.js';
import type {
  ArenaAgentCardData,
  CompressionProps,
  HistoryItemInfo,
  HistoryItemWarning,
  HistoryItemBase,
  HistoryItem,
} from '../types.js';
import { sanitizeSensitiveText } from '../utils/textUtils.js';
import { AGENT_TOOL_NAMES } from '../utils/agent-tool-names.js';
import { formatDuration, formatTokenCount } from '../utils/formatters.js';
import { sanitizeDisplayText } from '../../utils/extension-mention.js';
import { allocateCanonicalHistoryId } from './live-session-model.js';
import { shouldDisplayGoalStateCause } from '../utils/goal-runtime.js';
import { formatInteractiveLoopDetectedMessage } from '../../utils/loop-detected-message.js';
import type { LoopStop } from '../../utils/loop-detected-message.js';

/**
 * Neutral-model union extension: tool detail events the backend folds into
 * tool cards (args preview, result content, approval state), plus turn
 * segmentation and inline images.
 */
type OpenTuiStreamEventData =
  | Exclude<StreamEvent, { type: 'text' | 'user' }>
  | { type: 'history-expanded' }
  | {
      type: 'tool-history';
      item: Extract<HistoryItem, { type: 'tool_group' }>;
      pending: boolean;
    }
  | { type: 'canonical-history' }
  | {
      type: 'canonical-history-replace';
      item: HistoryItem;
      events: OpenTuiStreamEvent[];
    }
  | (Extract<StreamEvent, { type: 'user' }> & {
      recallText?: string;
    })
  /** Widened over the neutral `text` event: a replayed assistant record
   * carries its own recorded time, which ink stamps on the first display run
   * of that record. Live deltas leave it unset and fold as "now". */
  | { type: 'text'; delta: string; timestamp?: number }
  | { type: 'tool-args'; id: string; args: string }
  | { type: 'auto-approval'; id: string; snapshot: AutoApprovalSnapshot }
  /** Real invocation description (live sessions only): the scheduler's
   * tracked call carries the invocation object, so the card title is the
   * tool's own `getDescription()` (ink mapToDisplay parity) instead of a
   * hand-rolled args guess. Yields after `tool-start` once the scheduler
   * builds the invocation. */
  | { type: 'tool-description'; id: string; description: string }
  | {
      type: 'tool-result';
      id: string;
      display: string;
      detailedDisplay?: string;
      /** Structured FileDiff payload: rendered as colored diff lines in the
       * tool card instead of the flattened `display` text (ink
       * DiffResultRenderer parity). */
      diff?: { fileDiff: string; fileName: string };
      /** Structured TodoWrite payload: rendered as a status-icon list in the
       * tool card (ink TodoDisplay parity) instead of the flattened text. */
      todos?: TodoItem[];
      /** Structured AnsiOutputDisplay payload: rendered as a styled token
       * grid in the tool card (ink AnsiOutputText parity) instead of the
       * flattened, color-stripped text. */
      ansi?: {
        grid: AnsiToken[][];
        totalLines?: number;
        totalBytes?: number;
      };
      /** Structured subagent summary: rendered as ink's three coloured runs
       * (SubagentScrollbackSummary parity) instead of the flattened text. */
      subagentSummary?: SubagentSummary;
      /** Vision-bridge egress disclosure (ink ToolMessage renders the notice
       * under the result): tells the user their image/prompt left the
       * machine via the vision model. */
      visionBridgeNotice?: string;
    }
  | {
      type: 'confirm';
      id: string;
      tool: string;
      title: string;
      confirmType?: ToolCallConfirmationDetails['type'];
    }
  /** The call left awaiting_approval (approved, declined, or bounced):
   * releases the transcript card's pending marker and records how it left
   * — 'rejected' when the scheduler cancelled the call (No/Esc), otherwise
   * 'approved' (running means someone approved it). */
  | {
      type: 'confirm-resolved';
      id: string;
      outcome: 'approved' | 'rejected';
    }
  /** The tracked call's own scheduler status: `queued` is true while it sits
   * in 'scheduled' — approved, but not started because the batch still holds
   * another approval. ink reads this status off the same update and draws
   * TOOL_STATUS.PENDING for it. */
  | { type: 'tool-queued'; id: string; queued: boolean }
  /** Structured compression item (/compress command): rendered as the ink
   * CompressionMessage row (spinner/diamond + token counts) instead of the
   * flattened text projection. */
  | { type: 'compaction'; compression: CompressionProps }
  /** Info notice row (ink `addItem({type: INFO})` → InfoMessage): `●` prefix
   * + primary-colored text, e.g. the auto-compact `chat_compressed` notice. */
  | {
      type: 'info';
      text: string;
      historyIsSynthetic?: false;
      presentation?: HistoryItemInfo['presentation'];
    }
  /** Error notice row (ink `type: 'error'` → ErrorMessage): `✕` prefix +
   * error-colored text with an optional inline hint. */
  | { type: 'error'; text: string; hint?: string }
  /** Warning block in the warning color: a block that already starts with its
   * own marker (ink user_prompt_submit_blocked's `✕`) renders as-is; other
   * warnings take the warning triangle. `presentation: 'startup-warning'`
   * marks a startup notice, which renders as the compact one-line warning
   * row. */
  | {
      type: 'warning';
      text: string;
      presentation?: HistoryItemWarning['presentation'];
    }
  /** Retry countdown (ink startRetryCountdown): drives the two pending
   * rows — the retry error line and the `↻` countdown — updated every
   * second until the delay elapses. `message` mirrors RetryInfo.message;
   * `skipDelay` resolves the core delay promise early (Ctrl+Y, ink
   * skipRetryDelayRef); `isContinuation` keeps the failed attempt's
   * streamed content instead of discarding it (ink continuation retries). */
  | {
      type: 'retry-countdown';
      attempt: number;
      maxRetries: number;
      delayMs: number;
      message?: string;
      skipDelay?: () => void;
      isContinuation?: boolean;
    }
  /** Retry without retryInfo: the attempt is starting now, so any prior
   * retry UI is stale (ink clearRetryCountdown). `isContinuation` carries
   * the keep/discard signal core's continuation retries set without a
   * retryInfo, so the backend keeps already-streamed text like ink does. */
  | { type: 'retry-countdown-clear'; isContinuation?: boolean }
  /** Stop-hook system message (ink stop_hook_system_message):
   * `⎿ Stop says:` header + indented markdown body. */
  | { type: 'stop-hook-message'; message: string }
  /** Goal lifecycle card (ink goal_state → GoalStatusMessage/GoalStateCard):
   * carries the v2 snapshot + display cause. */
  | { type: 'goal'; snapshot: GoalSnapshotLike; cause?: string }
  /** Legacy goal card (ink goal_status → GoalStatusMessage kind form, the
   * /goal command path): carried structurally instead of the text
   * projection so the renderer can apply lifecycle colors. */
  | {
      type: 'goal-legacy';
      kind: string;
      condition: string;
      iterations?: number;
      durationMs?: number;
      lastReason?: string;
    }
  /** Away-summary recap (ink away_recap → AwayRecapMessage): `※` gutter +
   * bold "recap:" label, all secondary-colored. */
  | { type: 'away-recap'; text: string }
  /** User `!`-shell command row (ink user_shell → UserShellMessage):
   * `$ ` prefix + the command text. */
  | { type: 'user-shell'; text: string }
  /** Advisor review card (ink advisor → AdvisorMessage): header with the
   * resolved model + the review body as markdown. */
  | { type: 'advisor'; text: string; model: string }
  /** Arena agent card (ink arena_agent_complete → ArenaAgentCard):
   * structured agent result carried so the row can color the status. */
  | { type: 'arena-agent'; agent: ArenaAgentCardData }
  /** Arena session summary card (ink arena_session_complete →
   * ArenaSessionCard): structured cross-agent comparison. */
  | {
      type: 'arena-session';
      sessionStatus: string;
      task: string;
      totalDurationMs: number;
      agents: ArenaAgentCardData[];
    }
  /**
   * Turn segmentation marker (core `finished` / one-shot notices): closes
   * the streaming assistant block WITHOUT settling tool cards or dropping
   * the streaming state. `done` remains the only turn-end event.
   */
  | { type: 'segment-end' }
  /** Inline image from model content (`inlineData` part). */
  | { type: 'image'; mimeType: string; data: string };

export type OpenTuiStreamEvent = OpenTuiStreamEventData & {
  historyId?: number;
  canonicalHistoryItem?: HistoryItem;
  historyDisplay?: HistoryItemBase['display'];
};

/**
 * Optional runtime context for notices that need config-derived values.
 * All fields are optional so the mapper stays usable without a Config
 * (scripted streams, tests).
 */

export interface EventMapperContext {
  /**
   * Formats an `error` event payload for display (ink parity:
   * parseAndFormatApiError + auth-type hints). Falls back to the raw
   * error message when absent.
   */
  formatError?: (error: unknown) => string;
  /** Active model name for the chat-compression notice (ink parity:
   * `modelOverrideRef.current ?? config.getModel()`). */
  getModelName?: () => string;
  /** Configured max session turns for the MaxSessionTurns notice. */
  getMaxSessionTurns?: () => number;
  /**
   * ink parity of the `showCitations(settings)` gate in
   * handleCitationEvent; absent means citations are shown.
   */
  showCitations?: () => boolean;
}

/**
 * Shared with the item projector (item-projection.ts) so the stream mapper
 * and the host-history projection render one identical row shape.
 */
export function formatStopHookLoopText(
  stopHookCount: number,
  reasons: string[],
): string {
  return (
    `Ran ${stopHookCount} stop hooks\n` +
    `  ⎿  Stop hook error: ${reasons[reasons.length - 1] ?? ''}`
  );
}

/** Shared with the item projector — ink redacts the echoed prompt. */
export function formatUserPromptSubmitBlocked(
  reason: string,
  originalPrompt: string,
): string {
  return (
    `✕ UserPromptSubmit operation blocked by hook:\n${reason}\n\n` +
    `Original prompt: ${sanitizeSensitiveText(originalPrompt)}`
  );
}

/** One-line compact JSON for tool-call args (empty object → undefined). */
export function formatToolArgs(
  args: Record<string, unknown> | undefined,
): string | undefined {
  if (!args || Object.keys(args).length === 0) return undefined;
  return JSON.stringify(args);
}

/** Narrows a ToolResultDisplay to its FileDiff shape, if it is one. */
export function extractFileDiff(
  display: unknown,
): { fileDiff: string; fileName: string } | null {
  if (typeof display !== 'object' || display === null) return null;
  const o = display as Record<string, unknown>;
  if (typeof o['fileDiff'] !== 'string') return null;
  return {
    fileDiff: o['fileDiff'],
    fileName: typeof o['fileName'] === 'string' ? o['fileName'] : '',
  };
}

/** Extracts the structured TodoWrite payload (`type: 'todo_list'`). */
export function extractTodos(display: unknown): TodoItem[] | null {
  if (typeof display !== 'object' || display === null) return null;
  const o = display as Record<string, unknown>;
  if (o['type'] !== 'todo_list' || !Array.isArray(o['todos'])) return null;
  return (o['todos'] as unknown[]).filter(
    (t): t is TodoItem =>
      typeof t === 'object' &&
      t !== null &&
      typeof (t as TodoItem).id === 'string' &&
      typeof (t as TodoItem).content === 'string' &&
      typeof (t as TodoItem).status === 'string',
  );
}

/** Extracts the AnsiOutputDisplay token grid (live shell output). */
export function extractAnsiOutput(
  display: unknown,
): { grid: AnsiToken[][]; totalLines?: number; totalBytes?: number } | null {
  if (typeof display !== 'object' || display === null) return null;
  const o = display as Record<string, unknown>;
  if (!Array.isArray(o['ansiOutput'])) return null;
  const grid = (o['ansiOutput'] as unknown[])
    .filter((line): line is unknown[] => Array.isArray(line))
    .map((line) =>
      line.filter(
        (t): t is AnsiToken =>
          typeof t === 'object' &&
          t !== null &&
          typeof (t as AnsiToken).text === 'string',
      ),
    );
  const totalLines =
    typeof o['totalLines'] === 'number' ? o['totalLines'] : undefined;
  const totalBytes =
    typeof o['totalBytes'] === 'number' ? o['totalBytes'] : undefined;
  return { grid, totalLines, totalBytes };
}

/** Stringifies a ToolResultDisplay (string | FileDiff | structured) losslessly. */
export function renderResultDisplay(display: unknown): string {
  const quota = formatSubscriptionQuotaDisplay(display, t);
  if (quota) return quota;
  if (isAdvisorDisplay(display)) return formatAdvisorDisplay(display);
  if (display == null) return '';
  if (typeof display === 'string') return display;
  if (typeof display === 'object') {
    const o = display as Record<string, unknown>;
    if (typeof o['fileDiff'] === 'string') {
      const name =
        typeof o['fileName'] === 'string' && o['fileName']
          ? `${o['fileName']}\n`
          : '';
      return name + o['fileDiff'];
    }
    // AnsiOutputDisplay (live shell output): flatten the token grid to text.
    if (Array.isArray(o['ansiOutput'])) {
      return (o['ansiOutput'] as Array<Array<{ text?: string }>>)
        .map((line) => line.map((t) => t.text ?? '').join(''))
        .join('\n');
    }
    if (
      (o['type'] === 'ask_user_question_answers' ||
        o['type'] === 'shell_result') &&
      typeof o['text'] === 'string'
    ) {
      return o['text'];
    }
    // Structured displays ink's classifyDisplay handles individually.
    if (o['type'] === 'plan_summary') {
      const message = typeof o['message'] === 'string' ? o['message'] : '';
      const plan = typeof o['plan'] === 'string' ? o['plan'] : '';
      return [message, plan].filter(Boolean).join('\n');
    }
    // team_result/task_list are covered by their tools' returnDisplay text;
    // ink renders nothing for the structured object (classifyDisplay none).
    if (o['type'] === 'team_result' || o['type'] === 'task_list') {
      return '';
    }
    if (o['type'] === 'mcp_tool_progress') {
      const msg =
        typeof o['message'] === 'string'
          ? o['message']
          : `Progress: ${o['progress']}`;
      const totalStr = o['total'] != null ? `/${o['total']}` : '';
      return `◌ [${o['progress']}${totalStr}] ${msg}`;
    }
    // mcp_app renders only its fallbackText in ink — the embedded HTML must
    // never reach output, including the (currently unreachable) case where
    // the field is absent: the JSON dump would expose the raw HTML.
    if (o['type'] === 'mcp_app') {
      return typeof o['fallbackText'] === 'string' ? o['fallbackText'] : '';
    }
    // vision_bridge_notice renders summary\nnotice (ink's
    // formatVisionBridgeNoticeDisplay); the generic summary branch below
    // would drop the notice body.
    if (o['type'] === 'vision_bridge_notice') {
      const summary = typeof o['summary'] === 'string' ? o['summary'] : '';
      const notice = typeof o['notice'] === 'string' ? o['notice'] : '';
      return [summary, notice].filter(Boolean).join('\n');
    }
    // task_execution: ink renders exactly one summary line once the subagent
    // reaches a terminal state, and nothing at all while it runs (the running
    // phase belongs to the bottom-of-screen roster). The raw `result` field is
    // the child's whole answer, so inlining it under the parent's tool card
    // dumps an entire sub-transcript into the parent's scrollback.
    if (o['type'] === 'task_execution') {
      return subagentSummaryLine(o);
    }
    // findings_list: count + optional severity summary; the raw fallback
    // dumps every finding object.
    if (o['type'] === 'findings_list') {
      const findings = Array.isArray(o['findings'])
        ? (o['findings'] as unknown[])
        : [];
      const level = typeof o['level'] === 'string' ? ` (${o['level']})` : '';
      const omitted =
        typeof o['omittedFindings'] === 'number' && o['omittedFindings'] > 0
          ? `\n${o['omittedFindings']} additional finding(s) were omitted.`
          : '';
      return `${findings.length} finding(s)${level}${omitted}`;
    }
    // terminal_image: file-path note instead of the multi-MB binary payload
    // (ink renders the image inline; transcripts keep the path reference).
    if (o['type'] === 'terminal_image') {
      const filePath = typeof o['filePath'] === 'string' ? o['filePath'] : '';
      return filePath ? `[terminal image] ${filePath}` : '';
    }
    if (typeof o['summary'] === 'string') return o['summary'];
    if (typeof o['message'] === 'string') return o['message'];
  }
  return JSON.stringify(display, null, 2);
}

/**
 * ink's SubagentScrollbackSummary row as its three coloured runs: the status
 * glyph, the bold `name: ` prefix, and the secondary description/tail/reason.
 */
export interface SubagentSummary {
  glyph: string;
  /** ink's glyph colour: success / error / warning by terminal status. */
  tone: 'success' | 'error' | 'warning';
  prefix: string;
  rest: string;
}

/**
 * One summary per subagent that has reached a terminal state, `null` while it
 * still runs.
 */
export function extractSubagentSummary(
  display: unknown,
): SubagentSummary | null {
  if (typeof display !== 'object' || display === null) return null;
  const o = display as Record<string, unknown>;
  if (o['type'] !== 'task_execution') return null;
  const status = typeof o['status'] === 'string' ? o['status'] : '';
  if (status !== 'completed' && status !== 'failed' && status !== 'cancelled') {
    return null;
  }
  const summary =
    typeof o['executionSummary'] === 'object' && o['executionSummary'] !== null
      ? (o['executionSummary'] as Record<string, unknown>)
      : {};
  const parts: string[] = [];
  const totalToolCalls = summary['totalToolCalls'];
  if (typeof totalToolCalls === 'number') {
    parts.push(`${totalToolCalls} tool${totalToolCalls === 1 ? '' : 's'}`);
  }
  // Direct children this agent spawned = its successful AgentTool calls.
  // Tool-usage stats key on the raw request name, so every alias counts.
  const toolUsage = Array.isArray(summary['toolUsage'])
    ? (summary['toolUsage'] as Array<Record<string, unknown>>)
    : [];
  const spawns = toolUsage
    .filter(
      (tu) =>
        typeof tu['name'] === 'string' && AGENT_TOOL_NAMES.has(tu['name']),
    )
    .reduce(
      (sum, tu) =>
        sum + (typeof tu['success'] === 'number' ? tu['success'] : 0),
      0,
    );
  if (spawns > 0) {
    parts.push(`${spawns} sub-agent${spawns === 1 ? '' : 's'}`);
  }
  const totalDurationMs = summary['totalDurationMs'];
  if (typeof totalDurationMs === 'number') {
    parts.push(formatDuration(totalDurationMs, { hideTrailingZeros: true }));
  }
  const outputTokens = summary['outputTokens'];
  if (typeof outputTokens === 'number' && outputTokens > 0) {
    parts.push(`${formatTokenCount(outputTokens)} tokens`);
  }
  const tail = parts.length > 0 ? ` · ${parts.join(' · ')}` : '';
  const subagent =
    typeof o['subagentName'] === 'string' ? o['subagentName'] : '';
  const description =
    typeof o['taskDescription'] === 'string' ? o['taskDescription'] : '';
  const terminateReason =
    typeof o['terminateReason'] === 'string' ? o['terminateReason'] : '';
  const reason =
    status !== 'completed' && terminateReason ? ` · ${terminateReason}` : '';
  return {
    glyph: status === 'completed' ? '✔' : '✖',
    tone:
      status === 'completed'
        ? 'success'
        : status === 'failed'
          ? 'error'
          : 'warning',
    prefix: subagent ? `${subagent}: ` : '',
    rest: `${description}${tail}${reason}`,
  };
}

/**
 * The same row as plain text, for the consumers that keep the flattened
 * display. Derived from the segments so the two forms cannot drift.
 */
function subagentSummaryLine(o: Record<string, unknown>): string {
  const summary = extractSubagentSummary(o);
  // The leading space is ink's own: its summary sits in a box that adds one
  // column of padding on top of the card body's indent.
  return summary ? ` ${summary.glyph} ${summary.prefix}${summary.rest}` : '';
}

/**
 * The structured payload a result display carries, if any. The tool card has an
 * ink-parity renderer for each of a file diff, a todo list and an ANSI grid,
 * and `renderResultDisplay` would reduce any of them to text — a todo list to
 * its raw JSON. Split out from {@link toolResultEvent} because the live-chunk
 * and resume paths emit an incremental `tool-output` for the flattened text and
 * only want the structured half shared.
 */
export function extractStructuredResult(
  display: unknown,
): Partial<
  Pick<
    Extract<OpenTuiStreamEvent, { type: 'tool-result' }>,
    'diff' | 'todos' | 'ansi' | 'subagentSummary'
  >
> | null {
  const diff = extractFileDiff(display);
  if (diff) return { diff };
  const todos = extractTodos(display);
  if (todos) return { todos };
  const ansi = extractAnsiOutput(display);
  if (ansi) return { ansi };
  const subagentSummary = extractSubagentSummary(display);
  if (subagentSummary) return { subagentSummary };
  return null;
}

/**
 * The tool-result event one result display expands to, or `null` when it
 * carries nothing renderable. Every path that turns a completed or replayed
 * display into events goes through here so the precedence cannot drift between
 * them.
 */
export function toolResultEvent(
  id: string,
  display: unknown,
  visionBridgeNotice?: string,
): OpenTuiStreamEvent | null {
  const notice = visionBridgeNotice ? { visionBridgeNotice } : {};
  const structured = extractStructuredResult(display);
  if (structured)
    return { type: 'tool-result', id, display: '', ...structured, ...notice };
  const text = renderResultDisplay(display);
  return text ? { type: 'tool-result', id, display: text, ...notice } : null;
}

/**
 * Non-STOP finish reasons → user-facing notice (ink useGeminiStream
 * handleFinishedEvent parity; FINISH_REASON_UNSPECIFIED and STOP are
 * silent).
 */
const FINISH_REASON_NOTICES: Record<string, string | undefined> = {
  MAX_TOKENS: 'Response truncated due to token limits.',
  SAFETY: 'Response stopped due to safety reasons.',
  RECITATION: 'Response stopped due to recitation policy.',
  LANGUAGE: 'Response stopped due to unsupported language.',
  BLOCKLIST: 'Response stopped due to forbidden terms.',
  PROHIBITED_CONTENT: 'Response stopped due to prohibited content.',
  SPII: 'Response stopped due to sensitive personally identifiable information.',
  OTHER: 'Response stopped for other reasons.',
  MALFORMED_FUNCTION_CALL: 'Response stopped due to malformed function call.',
  IMAGE_SAFETY: 'Response stopped due to image safety violations.',
  IMAGE_PROHIBITED_CONTENT: 'Response stopped due to image prohibited content.',
  IMAGE_RECITATION: 'Response stopped due to image recitation policy.',
  IMAGE_OTHER: 'Response stopped due to other image-related reasons.',
  NO_IMAGE: 'Response stopped due to no image.',
  UNEXPECTED_TOOL_CALL: 'Response stopped due to unexpected tool call.',
};

/**
 * Stateful mapper: one server event may yield 0..n neutral events. Tracks the
 * thinking→content transition so the model collapses the thought block before
 * the answer starts streaming.
 */
export function createEventMapper(
  context?: EventMapperContext,
): (ev: ServerGeminiStreamEvent) => OpenTuiStreamEvent[] {
  let sawThought = false;
  let thoughtClosed = false;
  let toolSeq = 0;

  return (ev: ServerGeminiStreamEvent): OpenTuiStreamEvent[] => {
    const out: OpenTuiStreamEvent[] = [];
    const closeThought = () => {
      if (sawThought && !thoughtClosed) {
        out.push({ type: 'thinking-end' });
        thoughtClosed = true;
      }
    };

    switch (ev.type) {
      case 'thought': {
        const v = ev.value as { subject?: string; description?: string };
        const delta = v.description ?? '';
        if (delta) {
          sawThought = true;
          thoughtClosed = false;
          out.push({ type: 'thinking', delta });
        }
        break;
      }
      case 'content': {
        closeThought();
        const parts = (
          ev as {
            parts?: Array<{
              text?: string;
              inlineData?: { data?: string; mimeType?: string };
            }>;
          }
        ).parts;
        if (parts) {
          for (const p of parts) {
            if (p.text && p.text.length > 0) {
              out.push({ type: 'text', delta: p.text });
            } else if (p.inlineData?.data) {
              out.push({
                type: 'image',
                mimeType: p.inlineData.mimeType ?? 'image/png',
                data: p.inlineData.data,
              });
            }
          }
        } else {
          const value = ev.value as string;
          if (value) out.push({ type: 'text', delta: value });
        }
        break;
      }
      case 'tool_call_request': {
        closeThought();
        const v = ev.value as {
          callId: string;
          name: string;
          args?: Record<string, unknown>;
        };
        const id = v.callId ?? `tool-${++toolSeq}`;
        out.push({
          type: 'tool-start',
          id,
          tool: v.name,
          title: v.name,
          ...toolSkillActivation(v.name, v.args),
        });
        const args = formatToolArgs(v.args);
        if (args) out.push({ type: 'tool-args', id, args });
        break;
      }
      case 'tool_call_confirmation': {
        closeThought();
        const v = ev.value as {
          request: {
            callId: string;
            name: string;
            args?: Record<string, unknown>;
          };
          details: {
            title?: string;
            type?: ToolCallConfirmationDetails['type'];
          };
        };
        const id = v.request.callId ?? `tool-${++toolSeq}`;
        out.push({
          type: 'confirm',
          id,
          tool: v.request.name,
          title: v.details.title ?? v.request.name,
          ...(v.details.type !== undefined
            ? { confirmType: v.details.type }
            : {}),
        });
        const args = formatToolArgs(v.request.args);
        if (args) out.push({ type: 'tool-args', id, args });
        break;
      }
      case 'tool_call_response': {
        const v = ev.value as {
          callId: string;
          error?: unknown;
          resultDisplay?: unknown;
          executionStatus?: string;
          visionBridgeNotice?: string;
        };
        // ink parity: the egress disclosure rides the tool card whenever a
        // response bridged images (ToolMessage renders it under the result).
        const visionBridgeNotice =
          typeof v.visionBridgeNotice === 'string' && v.visionBridgeNotice
            ? v.visionBridgeNotice
            : undefined;
        const result = toolResultEvent(
          v.callId,
          v.resultDisplay,
          visionBridgeNotice,
        );
        if (result) out.push(result);
        const cancelled = v.executionStatus === 'cancelled';
        const failed = v.error !== undefined || v.executionStatus === 'error';
        out.push({
          type: 'tool-end',
          id: v.callId,
          success: !failed && !cancelled,
          summary: failed ? 'error' : cancelled ? 'cancelled' : 'ok',
        });
        break;
      }
      case 'user_cancelled': {
        closeThought();
        // ink parity: handleUserCancelledEvent clears the retry countdown
        // (stale after the cancel) before adding the info notice.
        out.push({ type: 'retry-countdown-clear' });
        out.push({ type: 'info', text: 'User cancelled the request.' });
        break;
      }
      case 'error': {
        closeThought();
        // ink parity: handleErrorEvent clears the retry countdown
        // unconditionally before adding the pending error item.
        out.push({ type: 'retry-countdown-clear' });
        // ink parity: handleErrorEvent sets a pending error item rendered by
        // ErrorMessage (`✕` + error color) with the retry hint inline.
        const v = ev.value as { error?: unknown };
        const message = context?.formatError
          ? context.formatError(v.error)
          : String(
              (v.error as { message?: string } | undefined)?.message ?? '',
            );
        if (message)
          out.push({
            type: 'error',
            text: message,
            hint: 'Press Ctrl+Y to retry',
          });
        break;
      }
      case 'chat_compressed': {
        // ink parity: useGeminiStream's handleChatCompressionEvent adds a
        // `type: 'info'` history item (InfoMessage row) with this text; a
        // pending retry countdown is stale once the context is swapped.
        closeThought();
        out.push({ type: 'retry-countdown-clear' });
        const v = ev.value as ChatCompressionInfo | null;
        const model = context?.getModelName?.() ?? 'the model';
        const reasonClause =
          v?.triggerReason === 'image_overflow'
            ? `accumulated enough tool screenshots to trigger compaction for ${model}`
            : v?.triggerReason === 'payload_overflow'
              ? `exceeded the endpoint request-body limit for ${model}`
              : v?.triggerReason === 'stalled_tool_calls'
                ? 'was automatically compacted because repeated tool calls made no progress'
                : v?.triggerReason === 'repetitive_tool_calls'
                  ? `was rejected for repetitive tool calls by ${model} and was automatically compacted to recover`
                  : `approached the input token limit for ${model}`;
        // ink's formatCount (useGeminiStream): estimated counts carry a '~'
        // prefix so locally-measured figures don't read as API-reported ones.
        const formatCount = (count?: number, isEstimated?: boolean) =>
          count === undefined
            ? 'unknown'
            : isEstimated
              ? `~${count}`
              : String(count);
        const warningSuffix = v?.warning ? `\n⚠️ ${v.warning}` : '';
        out.push({
          type: 'info',
          text:
            `IMPORTANT: This conversation ${reasonClause}. ` +
            `A compressed context will be sent for future messages (compressed from: ` +
            `${formatCount(v?.originalTokenCount, v?.originalTokenCountIsEstimated)} to ` +
            `${formatCount(v?.newTokenCount, v?.newTokenCountIsEstimated)} tokens).` +
            warningSuffix,
        });
        break;
      }
      case 'max_session_turns': {
        closeThought();
        // ink parity: handleMaxSessionTurnsEvent adds `{type: 'info'}`.
        const turns = context?.getMaxSessionTurns?.();
        out.push({
          type: 'info',
          text:
            `The session has reached the maximum number of turns: ` +
            `${turns ?? 'the configured limit'}. ` +
            `Please update this limit in your setting.json file.`,
        });
        break;
      }
      case 'session_token_limit_exceeded': {
        closeThought();
        // ink parity: handleSessionTokenLimitExceededEvent adds `{type:
        // 'error'}` with a `✗` glyph in the text.
        const v = ev.value as { currentTokens: number; limit: number };
        out.push({
          type: 'error',
          text:
            `✗ Session token limit exceeded: ` +
            `${v.currentTokens.toLocaleString()} tokens > ` +
            `${v.limit.toLocaleString()} limit.\n\n` +
            `★ Solutions:\n` +
            `   • Start a new session: Use /clear command\n` +
            `   • Increase limit: Add "sessionTokenLimit": (e.g., 128000) to your settings.json\n` +
            `   • Compress history: Use /compress command to compress history`,
        });
        break;
      }
      case 'loop_detected': {
        closeThought();
        // ink parity: the halt is an `{type: 'info'}` item.
        out.push({
          type: 'info',
          text: formatInteractiveLoopDetectedMessage(
            ev.value as LoopStop | undefined,
          ),
        });
        break;
      }
      case 'citation': {
        closeThought();
        // ink parity: handleCitationEvent adds `{type: 'info'}` (the core
        // already builds the display string) but early-returns when the
        // user disabled `ui.showCitations`.
        if (context?.showCitations && !context.showCitations()) break;
        const text = ev.value as string;
        if (text) out.push({ type: 'info', text });
        break;
      }
      case 'retry': {
        closeThought();
        // ink parity: retryInfo → startRetryCountdown (restarts the two
        // pending rows every second); no retryInfo → clearRetryCountdown
        // (the attempt is starting now, so any prior retry UI is stale).
        const info = (ev as { retryInfo?: RetryInfo }).retryInfo;
        if (info) {
          out.push({
            type: 'retry-countdown',
            attempt: info.attempt,
            maxRetries: info.maxRetries,
            delayMs: info.delayMs,
            message: info.message,
            skipDelay: info.skipDelay,
            isContinuation: (ev as { isContinuation?: boolean }).isContinuation,
          });
        } else {
          out.push({
            type: 'retry-countdown-clear',
            isContinuation: (ev as { isContinuation?: boolean }).isContinuation,
          });
        }
        break;
      }
      case 'model_fallback': {
        closeThought();
        // ink parity: the model_fallback branch clears the retry countdown
        // (the retry chain died with the primary model) before the notice.
        out.push({ type: 'retry-countdown-clear' });
        const v = ev as { fromModel?: string; toModel?: string };
        // ink parity: model names pass through sanitizeDisplayText before
        // reaching the notice (useGeminiStream).
        const fromModel = sanitizeDisplayText(v.fromModel ?? '') ?? '(unknown)';
        const toModel = sanitizeDisplayText(v.toModel ?? '') ?? '(unknown)';
        out.push({
          type: 'info',
          text: `Model ${fromModel} unavailable, falling back to ${toModel}`,
        });
        break;
      }
      case 'hook_system_message': {
        closeThought();
        // ink parity: stop_hook_system_message renders `⎿ Stop says:` +
        // an indented markdown body.
        out.push({ type: 'stop-hook-message', message: ev.value as string });
        break;
      }
      case 'goal_settlement_failed': {
        closeThought();
        out.push({ type: 'warning', text: ev.value as string });
        break;
      }
      case 'user_prompt_submit_blocked': {
        closeThought();
        const v = ev.value as { reason: string; originalPrompt: string };
        out.push({
          type: 'warning',
          // ink redacts the echoed prompt (HistoryItemDisplay): sensitive
          // patterns masked and the text capped at 200 chars.
          text: formatUserPromptSubmitBlocked(v.reason, v.originalPrompt),
          canonicalHistoryItem: {
            id: allocateCanonicalHistoryId(),
            type: 'user_prompt_submit_blocked',
            reason: v.reason,
            originalPrompt: v.originalPrompt,
          },
        });
        break;
      }
      case 'stop_hook_loop': {
        closeThought();
        // ink parity: the stop_hook_loop item renders via InfoMessage.
        const v = ev.value as {
          iterationCount: number;
          reasons: string[];
          stopHookCount: number;
        };
        out.push({
          type: 'info',
          text: formatStopHookLoopText(v.stopHookCount, v.reasons),
          canonicalHistoryItem: {
            id: allocateCanonicalHistoryId(),
            type: 'stop_hook_loop',
            iterationCount: v.iterationCount,
            reasons: v.reasons,
            stopHookCount: v.stopHookCount,
          },
        });
        break;
      }
      case 'goal_state': {
        closeThought();
        const v = ev as {
          value: GoalSnapshotV2;
          cause?: GoalStateCause;
        };
        // ink gates on `event.cause && shouldDisplayGoalStateCause(cause)`;
        // the shared predicate keeps the exhaustive-switch guard.
        const cause = v.cause;
        if (!cause || !shouldDisplayGoalStateCause(cause as GoalStateCause)) {
          break;
        }
        // ink parity: addItem({type: 'goal_state', snapshot, cause}) renders
        // via GoalStatusMessage (GoalStateCard).
        out.push({
          type: 'goal',
          snapshot: v.value,
          cause,
          canonicalHistoryItem: {
            id: allocateCanonicalHistoryId(),
            type: 'goal_state',
            snapshot: v.value,
            cause,
          },
        });
        break;
      }
      case 'finished': {
        closeThought();
        // ink parity: handleFinishedEvent clears an active auto-retry
        // countdown BEFORE adding the finish-reason notice — the fold
        // only pops when the last item is the retry row, so clearing
        // first (like every other terminal case) is required.
        out.push({ type: 'retry-countdown-clear' });
        // ink parity: handleFinishedEvent adds `{type: 'info'}` for
        // non-STOP finish reasons.
        const value = ev.value as
          | { reason?: string; finishMessage?: string }
          | undefined;
        const reason = value?.reason;
        // `finishMessage` is provider-authored free text; only the safety path
        // curates it (Anthropic refusal details), so other reasons keep their
        // maintained notice even if a provider fills the field (#9005).
        const message =
          (reason === 'SAFETY' ? value?.finishMessage : undefined) ??
          (reason ? FINISH_REASON_NOTICES[reason] : undefined);
        if (message) out.push({ type: 'info', text: `⚠  ${message}` });
        // Segment marker only — the turn settles when the live generator
        // returns (backend emits `done`), NOT here: `finished` arrives
        // before tool execution, so mapping it to `done` flashed a fake
        // "✗ skipped" on every running tool card.
        out.push({ type: 'segment-end' });
        break;
      }
      default:
        break;
    }
    return out;
  };
}

export type { GoalSnapshotLike };

/** Drains a real agent stream into a neutral-event sink. */
export async function pumpServerStream(
  stream: AsyncIterable<ServerGeminiStreamEvent>,
  sink: (ev: OpenTuiStreamEvent) => void,
): Promise<void> {
  const map = createEventMapper();
  for await (const ev of stream) {
    for (const neutral of map(ev)) sink(neutral);
  }
}
