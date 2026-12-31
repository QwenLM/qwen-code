import { getSourcesByTurn } from './sources/sourceEntries';
import {
  captureHistoryPosition,
  type HistoryPosition,
  HistoryScrollSnapshot,
  historyRange,
  restoreHistoryPosition,
  waitForHistoryRow,
} from './HistoryScrollSnapshot';
import { splitTurnIds, useHistoricalTurns } from './useHistoricalTurns';
import {
  forwardRef,
  memo,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useCallback,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
  type FocusEvent as ReactFocusEvent,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
} from 'react';
import { createPortal } from 'react-dom';
import {
  measureElement as measureVirtualElement,
  useVirtualizer,
} from '@tanstack/react-virtual';
import type {
  DaemonBackgroundTurn,
  DaemonContextMemoryDetail,
  DaemonSessionArtifact,
} from '@qwen-code/sdk/daemon';
import type {
  ThinkingMessage as DaemonThinkingMessage,
  Message,
  ACPToolCall,
  TurnCollapseHead,
} from '../adapters/types';
import type { PermissionRequest } from '../adapters/types';
import {
  groupParallelAgents as groupParallelAgentsBase,
  type ParallelAgentDisplayItem,
} from '../adapters/parallelAgentGrouping';
import {
  backgroundShellTaskId,
  isBackgroundSubAgentToolCall,
  isTerminalBackgroundAgentStatus,
  isSubAgentToolCall,
  projectTerminalBackgroundAgentTool,
  type TerminalBackgroundAgentStatus,
} from '../adapters/toolClassification';
import { CompactModeContext } from '../WebShellContexts';
import {
  useWebShellCustomization,
  type WebShellAssistantFeedbackRating,
  type WebShellAssistantTurnFooterRenderInfo,
  type WebShellSource,
} from '../customization';
import { useI18n } from '../i18n';
import { isAutomaticTriggerSource } from '../utils/automatic-trigger';
import {
  BACKGROUND_NOTIFICATION_RESPONSE,
  SUBSTANTIVE_REPLY_MIN_LENGTH as DELIVERABLE_MIN_LENGTH,
  isShellCompletionAckRow,
  shellAckRowFromMessage,
  type ShellAckRow,
} from '../utils/shellCompletionAck';
import { isBackgroundMarkerOwnedByTurn } from '../utils/background-turn';
import { formatDuration } from './messages/StatsMessage';
import { useWebShellPortalRoot } from '../portalRoot';
import { useTranscriptRenderMode } from '../transcriptRenderMode';
import { useAssistantFeedback } from '../hooks/useAssistantFeedback';
import { resolveScrollBehavior } from '../hooks/usePrefersReducedMotion';
import {
  feedbackUserMessageOf,
  notifyAssistantFeedback,
  shouldOfferAssistantFeedback,
} from '../utils/assistantFeedback';
import {
  hasAssistantChartBlock,
  resolveAssistantChartRegistry,
  type ChartLanguageRegistry,
} from './messages/MarkdownChartRenderer';
import { MessageItem } from './MessageItem';
import { useReadAloudTranscriptTeardown } from '../read-aloud/read-aloud-controller';
import { useMessageLocate, type LocateFlashTarget } from './useMessageLocate';
import {
  restoreTurnFolds,
  useSessionReading,
  type SessionReading,
} from './session-reading';
import { useTranscriptRowMeasurements } from './useTranscriptRowMeasurements';
import { useTranscriptBottomScrollSettle } from './message-list-restore-scroll';
import { Checkbox } from './ui/checkbox';
import { streamingTailUpdatePosition } from './streaming-tail';
import type { MessageDeletionControls } from '../hooks/useMessageDeletion';
import { summaryRunFirstMemberId, summaryRunId } from './summaryRunId';
import {
  mergeCompactToolGroups,
  splitStandaloneToolGroups,
} from './messages/compactToolGroups';
import { OpenTrajectoryScope } from '../trajectory/TrajectoryLink';
import {
  stripReplyQuotesForPreview,
  type ReplyQuote,
} from '../utils/reply-quote';
import { useReplyQuoteMessageListBridge } from './reply-quote-bridge';
import {
  displayItemMatchesLocateTarget,
  findRecordMessageIndex,
  toolNodeMatchesCallId,
} from './message-locate-records';
export { displayItemMatchesLocateTarget } from './message-locate-records';
import type { ChatTarget } from '../trajectory/trajectory-links';
import type { SessionContentGenerator } from './messages/AssistantMessage';
import type { HookStatisticsTurn } from './messages/hook-statistics-context';
import { collectHookStatisticsTurns } from './messages/hook-statistics-turns';
import {
  displayAssistantContent,
  displayAutofixTranscriptMessages,
  sessionUsesAutofixPr,
} from './messages/autofix-pr-answer-json';
import {
  findSettledMessageStatus,
  settleStaleStreamingMessageCached,
  staleStreamingContentSignature,
  type SettledMessageStatusSnapshot,
} from './messages/streaming-settlement';
import { MessageTimestamp } from './MessageTimestamp';
import * as watchFixUi from './WatchFixCheckCollapseRow';
import { useChatNoiseModeFilter } from '../chat-noise-mode/use-chat-noise-mode-filter';
import {
  TurnOutputs,
  type TurnOutputFileChange,
  type TurnOutputOpenRequest,
  type TurnOutputScheduledTask,
} from './artifacts/TurnOutputs';
import type { WebShellSessionArtifact } from './artifacts/session-artifact-contract';
import {
  attachTurnOutputs,
  isTurnStartMessage,
} from './artifacts/attach-turn-outputs';
import { ParallelAgentsGroup } from './messages/tools/ParallelAgentsGroup';
import { useSharedNow } from '../hooks/useSharedNow';
import { useChatNavigationVisible } from '../hooks/useChatNavigationVisible';
import {
  isActiveToolStatus,
  isCompletedAskUserQuestion,
  isAskUserQuestionToolName,
  toolContainsCallId,
} from './messages/toolFormatting';
import { McpAppSessionContext } from '../mcpAppHostContext';
import { getMcpAppDisplay } from './messages/McpApp';
import {
  collectCardRevisions,
  GeneratedUiRevisionsContext,
  type GeneratedUiRevision,
  type GeneratedUiRevisions,
} from '../generated-ui/revisions';
import {
  createToolRevealStore,
  ToolRevealFollowPauseProvider,
  ToolRevealProvider,
  useToolRevealStore,
} from '../toolRevealContext';
import {
  deriveDesktopTurnSummary,
  getTurnLayout,
  isFocusVisibleElement,
  TurnCollapseLabel,
  TurnTooltipProvider,
} from './TurnExecution';
import turnCollapseStyles from './TurnCollapseRow.module.css';
import * as swarm from './swarm/SwarmOpenActions';
import flashStyles from './MessageLocateFlash.module.css';
import styles from './MessageList.module.css';
import {
  SESSION_TIMELINE_MIN_VISIBLE_ENTRIES,
  WEB_SHELL_HISTORICAL_MAX_PAGES,
  WEB_SHELL_TRANSCRIPT_RELOAD_BLOCKS,
} from '../constants/sessions';
import type { AttachmentPreviewRequest } from '../adapters/messageTypes';
import type { UserShellMessageActions } from './messages/UserShellMessage';
import type {
  ConversationSearchHit,
  ConversationSearchMatch,
} from '../daemon/session/turn-navigation-store';

export { shouldAdjustVirtualScrollPosition } from './useMessageLocate';

const noopTurnOutputAction = () => undefined;
declare const __QWEN_HTML_EXPORT__: true | undefined;
const RELOAD_TRANSCRIPT_DELAY_MS = 15_000;
const AGENT_SUMMARY_COLLAPSE_DELAY_MS = 400;
// A reconciled-terminal sibling whose completion notification is delayed (not
// lost) lands within moments; bound the unmatched-completion hold so a truly
// lost notification cannot hide the final footer forever.
const UNMATCHED_AGENT_COMPLETION_GRACE_MS = 5_000;

export interface MessageListProps {
  deletion?: MessageDeletionControls;
  messages: Message[];
  trajectorySessionId?: string;
  trajectoryOpenFromChat?: (target: ChatTarget) => void;
  frozenViewport?: boolean;
  historicalAnchor?: MutableRefObject<
    { position?: HistoryPosition } | undefined
  >;
  hookStatisticsSessionId?: string;
  activeHookPromptBlockId?: string;
  terminalBackgroundShellTaskIds?: ReadonlySet<string>;
  pendingApproval: PermissionRequest | null;
  /** Run /context detail, exactly like typing it (context-usage panels). */
  onShowContextDetail?: () => void;
  /** Open a context instruction file in a read-only preview. */
  onOpenMemoryFile?: (
    file: DaemonContextMemoryDetail,
    workspaceCwd: string,
  ) => void;
  /** Click an uploaded image in a user message to preview it in the right panel. */
  onImagePreview?: (src: string, alt?: string) => void;
  onAttachmentPreview?: (file: AttachmentPreviewRequest) => void;
  onInsightReportOpen?: (path: string) => void;
  userShellActions?: UserShellMessageActions;
  /** Open the in-place editor; return true when a host owns the lifecycle. */
  onEditUserMessage?: (
    targetTurnIndex: number,
    content: string,
  ) => boolean | void;
  /** Send the text confirmed in the in-place editor. `false` keeps it open. */
  onSubmitUserMessageEdit?: (
    targetTurnIndex: number,
    content: string,
  ) => boolean | void | Promise<boolean | void>;
  loadingTranscript?: boolean;
  catchingUp?: boolean;
  hasOlderHistory?: boolean;
  historyBoundary?: string;
  loadingOlderHistory?: boolean;
  historyCapacityReached?: boolean;
  historyPaginationError?: boolean;
  onLoadOlderHistory?: (options?: { force?: boolean }) => Promise<void>;
  /**
   * Identity of the session whose transcript `messages` show. Block ids are
   * per-session ordinals, so changing it resets the reading pause, collapse
   * overrides, pagination keep-open, pending page snapshots and scroll anchor.
   */
  sessionKey?: string;
  /** The live viewport keeps this state while a history page replaces the list. */
  liveSettlementRef?: MutableRefObject<SettledStaleMessages | undefined>;
  /**
   * True when this transcript renders a child/subagent session rather than the
   * main user session. Subagent handoffs (such as `autofix-pr`'s internal
   * Answer JSON) stay visible here because they belong to the parent session.
   */
  isChildSession?: boolean;
  /**
   * Session-level `autofix-pr` gate when the caller passes a paged/windowed
   * transcript slice (e.g. historical viewport pages). When omitted,
   * `MessageList` derives it from `messages`.
   */
  sessionHasAutofixPr?: boolean;
  sessionReading?: SessionReading;
  transcriptBlockCount?: number;
  transcriptActivity?: {
    getSnapshot(): {
      lastEventId?: number;
      blocks?: { readonly length: number };
    };
    subscribe(listener: () => void): () => void;
  };
  onReloadTranscript?: (signal: AbortSignal) => Promise<void>;
  transcriptReloadPaused?: boolean;
  /**
   * True while the agent is still answering. The newest turn then stays
   * expanded and un-collapsible so streaming output is never hidden. When
   * false, stale assistant/thinking/tool-group-thought streaming flags left
   * by a restored replay are settled before render — and stay settled when
   * the session responds again, for as long as their content is unchanged —
   * which is what hosts observe through MarkdownRenderContext.isStreaming.
   */
  isResponding?: boolean;
  welcomeHeader?: ReactNode;
  centerWelcomeHeader?: boolean;
  workspaceCwd?: string;
  tailContent?: ReactNode;
  tailKey?: string;
  /** Position a selection within the tail once its virtual row is mounted. */
  onLocateTail?: (viewport: HTMLElement) => void;
  virtualScrollThreshold?: number;
  activeTurnStartedAt?: number;
  /**
   * When true, scroll the tail content into view the moment it first appears
   * even if the user had scrolled up. Opt-in per caller so unrelated inline
   * panels don't yank the reader to the bottom. Defaults to false.
   */
  autoScrollTailIntoView?: boolean;
  /**
   * Height reserved for app-level floating UI below the transcript, such as the
   * bottom todo/status panel. When it changes while the transcript is following
   * the bottom, perform one more bottom alignment after layout settles.
   */
  bottomOverlayInset?: number;
  hideSessionTimeline?: boolean;
  disableChatNoiseFilter?: boolean;
  timelineAction?: ReactNode;
  hideFirstUserMessage?: boolean;
  firstTurnMetrics?: {
    durationMs?: number;
    inputTokens?: number;
    outputTokens?: number;
    cachedTokens?: number;
  };
  includeSubagentToolUsageInMetrics?: boolean;
  showRetryHint?: boolean;
  onRetryClick?: () => void;
  failedPromptMessageId?: string;
  failedPromptStatus?: 'failed' | 'uncertain';
  onRetryFailedPrompt?: () => void;
  onBranchSession?: (branchRecordId?: string) => void | Promise<void>;
  onCanScrollToBottomChange?: (canScrollToBottom: boolean) => void;
  turnFileChanges?: ReadonlyMap<string, readonly TurnOutputFileChange[]>;
  turnArtifacts?: ReadonlyMap<string, readonly WebShellSessionArtifact[]>;
  sourceEntries?: readonly WebShellSource[];
  sourceSessionId?: string;
  mcpAppSessionId?: string;
  onSourceOpen?: (source: WebShellSource) => void;
  turnScheduledTasks?: ReadonlyMap<string, readonly TurnOutputScheduledTask[]>;
  onReviewChanges?: (
    changes: readonly TurnOutputFileChange[],
    selectedPath?: string,
  ) => void;
  onOpenArtifact?: (artifactId: string, previewContent?: string) => void;
  onDownloadArtifact?: (artifact: WebShellSessionArtifact) => Promise<void>;
  onOpenScheduledTask?: (task: TurnOutputScheduledTask) => void;
  onTurnOutputOpen?: (request: TurnOutputOpenRequest) => void;
  onToolResultOpen?: (itemId: string) => void;
  onError?: (error: unknown, fallback: string) => void;
  generateContent?: SessionContentGenerator;
  onQuoteReply?: (quote: ReplyQuote) => void;
  onLocateReplyQuote?: (quote: ReplyQuote) => void;
}

function sameIdentities(
  left: readonly unknown[],
  right: readonly unknown[],
): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => Object.is(value, right[index]))
  );
}

function getLastUserMessageId(messages: Message[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role === 'user') return msg.id;
  }
  return null;
}

function getLastMessage(messages: Message[]): Message | undefined {
  return messages[messages.length - 1];
}

function getLastTurnStartMessageId(messages: Message[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg && isTurnStartMessage(msg)) return msg.id;
  }
  return null;
}

export interface BackgroundRoundGroupSummary {
  groupId: string;
  turnId: string;
  roundCount: number;
  kind?: DaemonBackgroundTurn['kind'];
  label?: string;
  firstStartedAt?: number;
  lastStartedAt?: number;
  collapsed: boolean;
  /** Marker message ids for every round in this folded span. */
  markerIds: readonly string[];
  hiddenMessageIds: readonly string[];
  hiddenToolCallIds: readonly string[];
  /** O(1) lookup sets mirroring hiddenMessageIds / hiddenToolCallIds. */
  hiddenMessageIdSet: ReadonlySet<string>;
  hiddenToolCallIdSet: ReadonlySet<string>;
}

export type DisplayItem =
  | (Extract<ParallelAgentDisplayItem, { type: 'message' }> & {
      /** Metrics info for the final answer assistant message. */
      turnCollapse?: TurnCollapseHead;
    })
  | Extract<ParallelAgentDisplayItem, { type: 'parallel_agents' }>
  | {
      type: 'turn_collapse';
      key: string;
      turnCollapse: TurnCollapseHead;
      tools: ACPToolCall[];
    }
  | {
      type: 'background_round_collapse';
      key: string;
      backgroundRoundCollapse: BackgroundRoundGroupSummary;
    }
  | watchFixUi.WatchFixDisplayItem
  | {
      type: 'turn_outputs';
      omittedArtifacts?: Message['omittedArtifacts'];
      key: string;
      turnId: string;
      changes: readonly TurnOutputFileChange[];
      artifacts: readonly WebShellSessionArtifact[];
      scheduledTasks: readonly TurnOutputScheduledTask[];
    };

export type TurnTimelineNodeKind =
  | 'thought'
  | 'commentary'
  | 'tool'
  | 'agents'
  | 'plan'
  | 'status'
  | 'none';

export interface TurnTimelineNode {
  kind: TurnTimelineNodeKind;
  timestamp?: number;
  label?: string;
}

export interface SessionTimelineEntry {
  id: string;
  label: string;
  detail: string;
  timestamp?: number;
  nodeKinds: TurnTimelineNodeKind[];
  isScheduledTask?: boolean;
}

export interface SessionTimelineRange {
  startIndex: number;
  endIndex: number;
  currentIndex: number;
}

function updateCompactStreamingThinkingTail(
  messages: readonly Message[],
  tail: DaemonThinkingMessage,
  tailPosition: number,
): Message[] | undefined {
  const group = messages.at(tailPosition);
  if (
    group?.role !== 'tool_group' ||
    summaryRunFirstMemberId(group.id) === undefined ||
    !group.thoughts?.length
  ) {
    return undefined;
  }
  const thought = group.thoughts[group.thoughts.length - 1];
  if (thought?.isStreaming !== true) return undefined;

  const thoughts = group.thoughts.slice();
  thoughts[thoughts.length - 1] = {
    ...thought,
    content: tail.content,
    isStreaming: true,
  };
  const result = messages.slice();
  result[result.length + tailPosition] = {
    ...group,
    thoughts,
    ...(group.id === summaryRunId(tail.id)
      ? { timestamp: tail.timestamp }
      : {}),
  };
  return result;
}

/**
 * Ids an idle render settled, mapped to the content they held at settle time.
 * Reads ignore latches recorded for another `sessionKey`: block ids are
 * per-projection ordinals, so a different session's latch can never be
 * trusted to denote the rows on screen.
 */
export interface SettledStaleMessages {
  sessionKey: string | undefined;
  ids: ReadonlyMap<string, string>;
}

export function groupParallelAgents(sourceMessages: Message[]): DisplayItem[] {
  return groupParallelAgentsBase(
    normalizeTerminalBackgroundAgentTools(sourceMessages),
  );
}

export function getDisplayItemVirtualKey(item: DisplayItem): string {
  if (item.type === 'parallel_agents') return `group:${item.key}`;
  if (item.type === 'turn_outputs') return `outputs:${item.key}`;
  if (item.type === 'background_round_collapse') return `bgr:${item.key}`;
  if (item.type === 'watch_fix_check_collapse') return `wfc:${item.key}`;
  if (item.type === 'watch_fix_round') return `wfr:${item.key}`;
  if (item.type === 'turn_collapse') {
    const liveKey = item.turnCollapse.liveStartedAt;
    return liveKey === undefined
      ? `tc:${item.key}`
      : `tc:${item.key}:${liveKey}`;
  }
  return `msg:${item.key}`;
}

export { attachTurnOutputs };

export function pinActiveParallelAgentsToTurnEnd(
  items: DisplayItem[],
  automaticallyExpandedKeys?: ReadonlySet<string>,
): DisplayItem[] {
  const shouldPin = (item: DisplayItem) =>
    item.type === 'parallel_agents' &&
    (automaticallyExpandedKeys?.has(item.key) === true ||
      item.agents.some((agent) => isActiveToolStatus(agent.status)));
  const hasPinnedGroup = items.some((item) => shouldPin(item));
  if (!hasPinnedGroup) return items;

  const result: DisplayItem[] = [];
  let activeGroups: DisplayItem[] = [];
  const flushActiveGroups = () => {
    result.push(...activeGroups);
    activeGroups = [];
  };

  for (const item of items) {
    if (item.type === 'message' && isTurnStartMessage(item.message)) {
      flushActiveGroups();
      result.push(item);
    } else if (shouldPin(item)) {
      activeGroups.push(item);
    } else {
      result.push(item);
    }
  }
  flushActiveGroups();
  return result;
}

export interface ApplyTurnCollapseOptions {
  /**
   * Per-turn user override keyed by the turn's user-message id:
   * `true` = forced expanded, `false` = forced collapsed. Turns absent from the
   * map follow the default (completed turns collapse).
   */
  overrides: ReadonlyMap<string, boolean>;
  /**
   * True while the agent is still answering. The final turn then stays expanded
   * and un-collapsible so live output is never hidden.
   */
  isResponding: boolean;
  activeTurnStartedAt?: number;
  backgroundSummaryGraceActive?: boolean;
  /**
   * Whether the final turn's collapse should keep waiting for unmatched
   * background-agent completions. Pass false once the bounded grace expires
   * so a lost notification cannot pin the turn expanded forever.
   */
  waitForUnmatchedAgentCompletions?: boolean;
  /**
   * Bound the matched-notification ordering wait (final answer already on
   * screen before the completion landed, summary narration still expected).
   * Pass false once the caller's grace window expires so a summary that never
   * arrives cannot pin the turn (and its parallel-agents group) open forever.
   */
  waitForOrderedNarration?: boolean;
  terminalBackgroundShellTaskIds?: ReadonlySet<string>;
  automaticallyExpandedAgentKeys?: ReadonlySet<string>;
  /**
   * Tool-call id of a pending approval, if any. The turn containing it is
   * force-expanded so the inline approve/reject UI is never folded away (mirrors
   * compact mode's `isForceExpandGroup`).
   */
  pendingApprovalCallId?: string | null;
  includeSubagentToolUsageInMetrics?: boolean;
  /**
   * Turns kept expanded despite being complete. Two sources: pagination
   * split-turn detection (the tail was on screen before pagination completed
   * the user prompt), and the anchor fallback (a turn collapsed while a
   * history anchor sat on it). Entries persist until the user toggles the
   * turn or the screen is cleared; an explicit user toggle always wins.
   */
  paginatedExpanded?: ReadonlySet<string>;
  chartRegistry?: ChartLanguageRegistry | null;
  /** Master switch; when false the items pass through untouched. */
  enabled: boolean;
}

/**
 * A workspace agent's reply in the session. It is never the session's own
 * answer: its record can land inside a main-model turn (the user prompted
 * while the agent ran), and taking it as that turn's final answer would fold
 * the main reply on collapse and move the copy / feedback / branch footer
 * onto the agent's reply.
 */
function isAgentReply(item: DisplayItem): boolean {
  return (
    item.type === 'message' &&
    item.message.role === 'assistant' &&
    item.message.agentMessage?.kind === 'agent_message'
  );
}

function isFinalContentCandidate(
  item: DisplayItem,
  includeBackgroundNotifications: boolean,
): boolean {
  return (
    item.type === 'message' &&
    !isAgentReply(item) &&
    (item.message.role === 'assistant' ||
      (includeBackgroundNotifications &&
        item.message.role === 'system' &&
        item.message.source === 'background_notification')) &&
    // `content` is typed `string`, but daemon SSE text can be undefined at
    // runtime (transcriptToMessages copies `textBlock.text` through). Guard it:
    // `applyTurnCollapse` runs in render, so a bare `.trim()` would blank the
    // whole transcript.
    !!item.message.content &&
    item.message.content.trim().length > 0
  );
}

function isBackgroundTurnMarker(item: DisplayItem): boolean {
  return (
    item.type === 'message' &&
    item.message.role === 'system' &&
    item.message.source === 'background_notification_turn_started'
  );
}

/**
 * The ack rule itself lives in utils/shellCompletionAck.ts so the /copy
 * path applies the same classification. This wrapper projects the turn's
 * display rows into the rule's row view: message rows keep their fields,
 * parallel-agent groups count as execution work, and turn chrome
 * (turn_outputs cards and turn_collapse rows) is transparent to the rule.
 *
 * A reply is folded away from the turn's final answer only on positive
 * signals: it is the daemon-tagged reply to a background shell completion
 * (or the raw result notification itself), the turn already produced a
 * main answer before that specific marker, only thoughts, markers, daemon
 * bookkeeping rows, and turn chrome sit between the marker and the reply,
 * and nothing but thoughts, markers, task-completed bookkeeping, turn
 * chrome, and a reply the rule itself folds follows it. A reply to a
 * failed or cancelled task, an untagged reply, or one followed by work or
 * user steering stays the turn's final answer.
 */
// Shared projections for non-message display rows: the rule reads only
// isWorkStep (parallel-agent groups) and isTurnChrome (turn chrome) from
// them, so three constants cover every non-message item type.
const inertAckRow: ShellAckRow = {
  role: 'inert',
  hasContent: false,
  contentLength: 0,
  isWorkStep: false,
  isAgentReply: false,
  isCompletionRow: false,
};
const workAckRow: ShellAckRow = { ...inertAckRow, isWorkStep: true };
const chromeAckRow: ShellAckRow = { ...inertAckRow, isTurnChrome: true };

function isShellCompletionAckItem(
  items: readonly DisplayItem[],
  start: number,
  end: number,
  index: number,
  purpose: 'primary' | 'collapse',
): boolean {
  const candidate = items[index]!;
  if (
    candidate.type !== 'message' ||
    (candidate.message.role !== 'assistant' &&
      candidate.message.role !== 'system') ||
    (candidate.message.source !== BACKGROUND_NOTIFICATION_RESPONSE &&
      candidate.message.source !== 'background_notification')
  )
    return false;
  const rows: ShellAckRow[] = [];
  for (let i = start + 1; i <= end; i++) {
    const item = items[i]!;
    rows.push(
      item.type === 'message'
        ? shellAckRowFromMessage(item.message)
        : item.type === 'parallel_agents'
          ? workAckRow
          : item.type === 'turn_outputs' || item.type === 'turn_collapse'
            ? chromeAckRow
            : inertAckRow,
    );
  }
  return isShellCompletionAckRow(
    rows,
    index - (start + 1),
    -1,
    rows.length - 1,
    purpose,
  );
}

/**
 * Summary arrival and the visible tail include every reply. For a collapsed
 * turn we can also retain an earlier tagged result without making that
 * result the primary answer used by the footer, timeline or /copy.
 */
function findFinalAnswerIndex(
  items: readonly DisplayItem[],
  start: number,
  end: number,
  includeBackgroundNotifications = true,
  shellReplies: 'primary' | 'collapse' | 'all' = 'primary',
): number {
  let hasLaterWork = false;
  for (let i = end; i > start; i--) {
    const item = items[i]!;
    if (isBackgroundTurnMarker(item)) {
      hasLaterWork = false;
    } else if (isExecutionWorkStep(item)) {
      hasLaterWork = true;
    } else if (
      !hasLaterWork &&
      isFinalContentCandidate(item, includeBackgroundNotifications)
    ) {
      if (
        shellReplies !== 'all' &&
        isShellCompletionAckItem(items, start, end, i, shellReplies)
      ) {
        continue;
      }
      return i;
    }
  }
  return -1;
}

// Pick a primary report for turn actions and the timeline. A shorter
// follow-up may still be a correction, so visibility is decided separately.
function isDeliverableAnswer(item: DisplayItem): boolean {
  if (item.type !== 'message' || item.message.role !== 'assistant') {
    return false;
  }
  if (isAgentReply(item)) return false;
  const content = item.message.content;
  return (
    typeof content === 'string' && content.length >= DELIVERABLE_MIN_LENGTH
  );
}

function isDeliverableBackScanBoundary(item: DisplayItem): boolean {
  return (
    isExecutionWorkStep(item) ||
    isBackgroundTurnMarker(item) ||
    (item.type === 'message' &&
      item.message.role === 'system' &&
      item.message.source === 'mid_turn_message_injected')
  );
}

function resolveDeliverableAnswerIdx(
  items: readonly DisplayItem[],
  start: number,
  candidateIdx: number,
): number {
  if (candidateIdx < 0 || isDeliverableAnswer(items[candidateIdx]!)) {
    return candidateIdx;
  }
  for (let i = candidateIdx - 1; i > start; i--) {
    if (isDeliverableBackScanBoundary(items[i]!)) return candidateIdx;
    if (isDeliverableAnswer(items[i]!)) return i;
  }
  return candidateIdx;
}

function collectFinalAssistantTurnIds(
  items: readonly DisplayItem[],
  {
    isResponding,
    latestTurnAwaitsAgentSummary,
    gateBackgroundAgentStatus,
  }: {
    isResponding: boolean;
    latestTurnAwaitsAgentSummary: boolean;
    gateBackgroundAgentStatus: boolean;
  },
): ReadonlyMap<string, string> {
  const userIdxs: number[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.type === 'message' && isTurnStartMessage(item.message)) {
      userIdxs.push(i);
    }
  }

  const turnIdByAssistantId = new Map<string, string>();
  for (let k = 0; k < userIdxs.length; k++) {
    const start = userIdxs[k];
    const end = (k + 1 < userIdxs.length ? userIdxs[k + 1] : items.length) - 1;
    if (
      k === userIdxs.length - 1 &&
      (isResponding ||
        (gateBackgroundAgentStatus && latestTurnAwaitsAgentSummary))
    ) {
      continue;
    }
    // A turn that still owns active background-agent work is not final,
    // whether it is the latest turn or the user has moved on to a newer one.
    if (
      gateBackgroundAgentStatus &&
      turnHasActiveBackgroundAgent(items, start, end)
    ) {
      continue;
    }
    const turnHead = items[start];
    // The same resolution the collapsed view applies: the footer, the
    // actions and the feedback bind to the row the turn actually shows.
    const answerIdx = resolveDeliverableAnswerIdx(
      items,
      start,
      findFinalAnswerIndex(items, start, end, false),
    );
    if (answerIdx < 0) continue;
    const item = items[answerIdx];
    if (
      turnHead?.type === 'message' &&
      item.type === 'message' &&
      item.message.role === 'assistant'
    ) {
      turnIdByAssistantId.set(item.message.id, turnHead.message.id);
    }
  }
  return turnIdByAssistantId;
}

// A passive completion can split one streamed answer into several rows.
// Keep those segments, but stop at work or an automatic execution marker.
function findAnswerStartIndex(
  items: readonly DisplayItem[],
  start: number,
  answerIdx: number,
): number {
  let answerStartIdx = answerIdx;
  if (answerIdx < 0 || !isFinalContentCandidate(items[answerIdx]!, false)) {
    return answerStartIdx;
  }
  let crossedCompletion = false;
  for (let i = answerIdx - 1; i > start; i--) {
    const item = items[i]!;
    if (item.type !== 'message') break;
    if (item.message.role === 'system' && item.message.source === 'mod_log') {
      continue;
    }
    if (
      item.message.role === 'system' &&
      item.message.source === 'background_task_completed'
    ) {
      crossedCompletion = true;
    } else if (crossedCompletion && item.message.role === 'assistant') {
      answerStartIdx = i;
      crossedCompletion = false;
    } else {
      break;
    }
  }
  return answerStartIdx;
}

function isTurnFromSession(data: unknown): boolean {
  if (!data || typeof data !== 'object' || !('backgroundTask' in data)) {
    return false;
  }
  const task = (data as { backgroundTask?: { fromSession?: unknown } })
    .backgroundTask;
  return !!task?.fromSession;
}

/**
 * A turn's hideable "steps": tool activity, plans, mid-turn assistant text,
 * non-final background notifications, and background result markers. Final
 * content and other system/shell/insight rows (errors, cancellations, command
 * output) are kept visible even when the turn is collapsed.
 */
function isHideableStep(
  item: DisplayItem,
  isFinalAnswer: boolean,
  charts?: ChartLanguageRegistry | null,
): boolean {
  if (item.type === 'parallel_agents') return true;
  if (item.type !== 'message') return false;
  switch (item.message.role) {
    case 'tool_group':
      return !item.message.tools.some(isCompletedAskUserQuestion);
    case 'plan':
      return true;
    case 'assistant':
      if (hasAssistantChartBlock(item.message.content, charts)) return false;
      return !isFinalAnswer && !isAgentReply(item);
    case 'thinking':
      return true;
    case 'system':
      if (item.message.source === 'background_notification') {
        return !isFinalAnswer;
      }
      // A turn another session's reply started keeps its source in view.
      if (
        item.message.source === 'background_notification_turn_started' &&
        isTurnFromSession(item.message.data)
      ) {
        return false;
      }
      return (
        item.message.source === 'background_notification_turn_started' ||
        item.message.source === 'background_task_completed' ||
        item.message.source === 'vision_bridge_notice'
      );
    case 'user':
    case 'user_shell':
    case 'btw':
    case 'insight_progress':
    case 'insight_ready':
    case 'insight_error':
      return false;
    default: {
      // Compile-time exhaustiveness: a newly added DaemonMessage role fails to
      // assign to `never` here. At runtime (e.g. a newer daemon sending an
      // unknown role) it falls through as not-hideable — kept visible rather
      // than crashing the transcript or vanishing from a collapsed turn.
      const _exhaustive: never = item.message;
      return false;
    }
  }
}

function isMidTurnInjectedDebugMessage(message: { source?: string }): boolean {
  return message.source === 'mid_turn_message_injected';
}

export function getTurnTimelineNode(
  item: DisplayItem,
  t?: (key: string, vars?: Record<string, string | number>) => string,
): TurnTimelineNode {
  if (item.type === 'parallel_agents') {
    return {
      kind: 'agents',
      timestamp: item.timestamp,
      label: t ? t('timeline.parallelAgents') : 'Parallel agents',
    };
  }
  if (item.type === 'turn_outputs') return { kind: 'none' };
  if (item.type !== 'message') return { kind: 'none' };

  const { message } = item;
  switch (message.role) {
    case 'thinking':
      return {
        kind: 'thought',
        timestamp: message.timestamp,
        label: t ? t('timeline.thinking') : 'Thinking',
      };
    case 'assistant':
      if (item.turnCollapse)
        return { kind: 'none', timestamp: message.timestamp };
      if (!compactTimelineText(message.content, 1))
        return { kind: 'none', timestamp: message.timestamp };
      return {
        kind: 'commentary',
        timestamp: message.timestamp,
        label: t ? t('timeline.assistantUpdate') : 'Assistant update',
      };
    case 'tool_group': {
      const count = message.tools.length;
      return {
        kind: 'tool',
        timestamp: message.timestamp,
        label: t
          ? t('timeline.toolCalls', { count })
          : `${count} tool call${count === 1 ? '' : 's'}`,
      };
    }
    case 'plan':
      return {
        kind: 'plan',
        timestamp: message.timestamp,
        label: t ? t('timeline.planUpdate') : 'Plan update',
      };
    case 'system':
      return isMidTurnInjectedDebugMessage(message)
        ? {
            kind: 'status',
            timestamp: message.timestamp,
            label: t ? t('timeline.statusUpdate') : 'Status update',
          }
        : { kind: 'none', timestamp: message.timestamp };
    case 'user':
    case 'user_shell':
    case 'btw':
    case 'insight_progress':
    case 'insight_ready':
    case 'insight_error':
      return { kind: 'none', timestamp: message.timestamp };
    default: {
      const _exhaustive: never = message;
      return { kind: 'none' };
    }
  }
}

function compactTimelineText(
  raw: string | null | undefined,
  maxLength: number,
  options: { stripMarkdown?: boolean } = {},
): string {
  const source =
    options.stripMarkdown === true ? cleanTimelineMarkdown(raw) : (raw ?? '');
  const compact = source.replace(/\s+/g, ' ').trim();
  if (maxLength <= 0) return '';
  if (!compact) return '';
  const chars = Array.from(compact);
  return chars.length > maxLength
    ? `${chars.slice(0, maxLength - 1).join('')}…`
    : compact;
}

function cleanTimelineMarkdown(raw: string | null | undefined): string {
  if (!raw) return '';
  const inlinePlaceholders: string[] = [];
  const stashInline = (value: string) => {
    const key = `\u0000${inlinePlaceholders.length}\u0000`;
    inlinePlaceholders.push(value);
    return key;
  };

  let cleaned = raw
    .replace(/```[^\n`]*\n?([\s\S]*?)```/g, (_match, code: string) =>
      stashInline(code),
    )
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`\n]+)`/g, (_match, code: string) => stashInline(code))
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '');

  cleaned = stripBalancedTimelineMarker(cleaned, '~~');
  cleaned = stripBalancedTimelineMarker(cleaned, '**');
  cleaned = stripBalancedTimelineMarker(cleaned, '__');
  cleaned = cleaned
    .replace(/\*([^*\s][^*]*?\S)\*/g, '$1')
    .replace(
      /(^|[^\p{L}\p{N}_])_([^_\s][^_]*?\S)_(?=$|[^\p{L}\p{N}_])/gu,
      '$1$2',
    );

  for (const [index, value] of inlinePlaceholders.entries()) {
    cleaned = cleaned.split(`\u0000${index}\u0000`).join(value);
  }
  return cleaned;
}

function stripBalancedTimelineMarker(raw: string, marker: string): string {
  let result = '';
  let index = 0;
  while (index < raw.length) {
    const start = raw.indexOf(marker, index);
    if (start === -1) return result + raw.slice(index);

    const contentStart = start + marker.length;
    const end = raw.indexOf(marker, contentStart);
    if (end === -1) return result + raw.slice(index);

    const content = raw.slice(contentStart, end);
    result +=
      content.trim().length === 0
        ? raw.slice(index, end + marker.length)
        : raw.slice(index, start) + content;
    index = end + marker.length;
  }
  return result;
}

function timelineLabelForTurn(
  message: Message,
  t?: (key: string, vars?: Record<string, string | number>) => string,
): string {
  const raw =
    message.role === 'user'
      ? stripReplyQuotesForPreview(message.content)
      : message.role === 'user_shell'
        ? message.command
        : '';
  const compact = compactTimelineText(raw, 32);
  if (!compact) return t ? t('timeline.userTurn') : 'User turn';
  return compact;
}

function isScheduledTaskMessage(message: {
  role: Message['role'];
  source?: string;
}): boolean {
  return message.role === 'user' && isAutomaticTriggerSource(message.source);
}

// Collapse and timeline turns start at chat prompts and shell prompts; new-chat
// auto-follow still uses getLastUserMessageId so shell prompts do not jump.
// (`isTurnStartMessage` is shared from `./artifacts/attach-turn-outputs`.)

// Find the turn head (user message id) owning the message referenced by a
// `msg:` row key, when the message is still present.
function turnIdOfMessageRow(
  messages: Message[],
  rowKey: string,
): string | undefined {
  if (!rowKey.startsWith('msg:')) return undefined;
  let messageId = rowKey.slice('msg:'.length);
  // Compact-aggregate row keys embed the run's first member id. Resolve
  // through it so the key still maps to its turn when looked up in the raw
  // message list, including after a page extending the run re-keyed the
  // aggregate.
  messageId = summaryRunFirstMemberId(messageId) ?? messageId;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.id !== messageId) continue;
    for (let j = i; j >= 0; j--) {
      const candidate = messages[j];
      if (candidate && isTurnStartMessage(candidate)) return candidate.id;
    }
    return undefined;
  }
  return undefined;
}

// True when the given turn currently renders as a collapsed turn_collapse row.
function isTurnCollapsedInVisibleItems(
  items: DisplayItem[],
  turnId: string,
): boolean {
  for (const item of items) {
    if (item.type === 'turn_collapse' && item.turnCollapse.turnId === turnId) {
      return item.turnCollapse.collapsed;
    }
  }
  return false;
}

function timelineDetailSnippetForMessage(
  message: Message,
  t?: (key: string, vars?: Record<string, string | number>) => string,
): string {
  switch (message.role) {
    case 'thinking':
      // Thinking content may include private model reasoning; keep details label-only.
      return t ? t('timeline.kind.thought') : 'thinking';
    case 'assistant':
      return compactTimelineText(message.content, 120, { stripMarkdown: true });
    case 'tool_group': {
      const count = message.tools.length;
      return t
        ? t('timeline.toolCalls', { count })
        : `${count} tool call${count === 1 ? '' : 's'}`;
    }
    case 'plan':
      return t ? t('timeline.planDetail') : 'plan update';
    case 'system':
      return isMidTurnInjectedDebugMessage(message)
        ? compactTimelineText(message.content, 120, { stripMarkdown: true })
        : '';
    case 'user':
    case 'user_shell':
    case 'btw':
    case 'insight_progress':
    case 'insight_ready':
    case 'insight_error':
      return '';
    default: {
      const _exhaustive: never = message;
      return '';
    }
  }
}

function timelineDetailSnippetForItem(
  item: DisplayItem,
  t?: (key: string, vars?: Record<string, string | number>) => string,
): string {
  if (item.type === 'parallel_agents') {
    const count = item.agents.length;
    return t
      ? t('timeline.parallelAgentsDetail', { count })
      : `${count} parallel agent${count === 1 ? '' : 's'}`;
  }
  if (item.type === 'turn_outputs') return '';
  if (item.type !== 'message') return '';
  return timelineDetailSnippetForMessage(item.message, t);
}

function getKindLabel(
  kind: TurnTimelineNodeKind,
  t?: (key: string, vars?: Record<string, string | number>) => string,
): string {
  if (!t) return SESSION_TIMELINE_KIND_LABEL[kind];
  return t(`timeline.kind.${kind}`);
}

function timelineDetailForTurn(
  turnItems: readonly DisplayItem[],
  finalAssistantId: string | null,
  nodeKinds: readonly TurnTimelineNodeKind[],
  t?: (key: string, vars?: Record<string, string | number>) => string,
): string {
  if (finalAssistantId !== null) {
    for (const item of turnItems) {
      if (item.type !== 'message') continue;
      const { message } = item;
      if (message.id !== finalAssistantId || message.role !== 'assistant') {
        continue;
      }
      const finalAnswerDetail = compactTimelineText(message.content, 180, {
        stripMarkdown: true,
      });
      if (finalAnswerDetail) return finalAnswerDetail;
    }
  }

  const snippets: string[] = [];
  for (let i = 0; i < turnItems.length; i += 1) {
    const item = turnItems[i]!;
    if (
      item.type === 'message' &&
      finalAssistantId !== null &&
      item.message.id === finalAssistantId
    ) {
      continue;
    }
    const snippet = timelineDetailSnippetForItem(item, t);
    if (snippet) snippets.push(snippet);
  }

  const detail = compactTimelineText(snippets.join(' · '), 180);
  if (detail) return detail;
  if (nodeKinds.length > 0) {
    return nodeKinds.map((kind) => getKindLabel(kind, t)).join(' · ');
  }
  return t ? t('timeline.noActivity') : 'No activity';
}

export function getSessionTimelineEntries(
  messages: readonly Message[],
  t?: (key: string, vars?: Record<string, string | number>) => string,
): SessionTimelineEntry[] {
  const entries: SessionTimelineEntry[] = [];
  const displayMessages = displayAutofixTranscriptMessages(messages);
  let turnStart: Message | null = null;
  let turnItems: Message[] = [];

  const pushTurn = () => {
    if (!turnStart) return;
    const timelineItems = groupParallelAgents(turnItems);
    // The same resolution the collapsed view applies: the timeline labels
    // the turn with the row the turn actually shows.
    const finalAssistantIndex = resolveDeliverableAnswerIdx(
      timelineItems,
      -1,
      findFinalAnswerIndex(timelineItems, -1, timelineItems.length - 1, false),
    );
    const finalAssistantItem =
      finalAssistantIndex >= 0 ? timelineItems[finalAssistantIndex] : null;
    const finalAssistantId =
      finalAssistantItem?.type === 'message' &&
      finalAssistantItem.message.role === 'assistant' &&
      !finalAssistantItem.message.isStreaming &&
      compactTimelineText(finalAssistantItem.message.content, 1, {
        stripMarkdown: true,
      }).length > 0
        ? finalAssistantItem.message.id
        : null;
    const nodeKinds: TurnTimelineNodeKind[] = [];
    for (const item of timelineItems) {
      if (
        item.type === 'message' &&
        finalAssistantId !== null &&
        item.message.id === finalAssistantId
      ) {
        continue;
      }
      const node = getTurnTimelineNode(item, t);
      if (node.kind !== 'none' && !nodeKinds.includes(node.kind)) {
        nodeKinds.push(node.kind);
      }
    }

    entries.push({
      id: turnStart.id,
      label: timelineLabelForTurn(turnStart, t),
      detail: timelineDetailForTurn(
        timelineItems,
        finalAssistantId,
        nodeKinds,
        t,
      ),
      timestamp: turnStart.timestamp,
      nodeKinds,
      ...(isScheduledTaskMessage(turnStart) ? { isScheduledTask: true } : {}),
    });
  };

  for (const message of displayMessages) {
    if (isTurnStartMessage(message)) {
      pushTurn();
      turnStart = message;
      turnItems = [];
      continue;
    }
    if (turnStart) {
      turnItems.push(message);
    }
  }
  pushTurn();

  return entries;
}

function TimelineClockIcon() {
  return (
    <svg
      className={styles.sessionTimelineDetailsIcon}
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="8" cy="8" r="6.25" />
      <path d="M8 4.5v4l-2.5 2" />
    </svg>
  );
}

function toolTimelineSignature(tool: ACPToolCall): string {
  const rawOutput =
    tool.rawOutput && typeof tool.rawOutput === 'object'
      ? (tool.rawOutput as Record<string, unknown>)
      : undefined;
  return [
    tool.callId,
    tool.toolName,
    tool.kind ?? '',
    tool.status,
    tool.parentToolCallId ?? '',
    tool.subContent ? 'sub-content' : '',
    tool.subTools?.length ?? 0,
    String(tool.args?.subagent_type ?? ''),
    tool.args?.run_in_background === true ? 'background' : '',
    String(rawOutput?.['type'] ?? ''),
    String(rawOutput?.['status'] ?? ''),
  ].join(':');
}

export function getSessionTimelineSignature(
  messages: readonly Message[],
): string {
  return messages
    .map((message) => {
      const base = `${message.id}:${message.role}:${message.timestamp ?? ''}`;
      switch (message.role) {
        case 'assistant':
        case 'thinking':
          return `${base}:${message.isStreaming ? 'streaming' : message.content}`;
        case 'tool_group':
          return `${base}:${message.tools.map(toolTimelineSignature).join(',')}`;
        case 'system':
          return `${base}:${message.variant}:${message.source ?? ''}:${message.content}`;
        case 'user':
          return `${base}:${message.content}`;
        case 'user_shell':
          return `${base}:${message.command}`;
        case 'plan':
        case 'btw':
        case 'insight_progress':
        case 'insight_ready':
        case 'insight_error':
          return base;
        default: {
          const _exhaustive: never = message;
          return base;
        }
      }
    })
    .join('|');
}

function isExecutionWorkStep(item: DisplayItem): boolean {
  if (item.type === 'parallel_agents') return true;
  if (item.type !== 'message') return false;
  return item.message.role === 'tool_group' || item.message.role === 'plan';
}

function activeExecutionKey(item: DisplayItem): string | null {
  if (
    item.type === 'turn_outputs' ||
    item.type === 'background_round_collapse' ||
    item.type === 'watch_fix_check_collapse'
  ) {
    return null;
  }
  if (item.type === 'watch_fix_round') {
    return watchFixUi.activeWatchFixExecutionKey(item);
  }

  if (item.type === 'turn_collapse') {
    if (item.turnCollapse.liveStartedAt === undefined) return null;
    if (
      item.turnCollapse.toolCallCount === undefined ||
      item.turnCollapse.toolCallCount <= 0
    ) {
      return null;
    }
    return `turn:${item.turnCollapse.turnId}:${item.turnCollapse.toolCallCount}`;
  }

  if (item.type === 'parallel_agents') {
    const activeAgents = item.agents.filter((agent) =>
      isActiveToolStatus(agent.status),
    );
    if (activeAgents.length === 0) return null;
    return `agents:${item.key}:${activeAgents.map((agent) => agent.callId).join(',')}`;
  }

  if (item.message.role !== 'tool_group') return null;
  const activeTools = item.message.tools.filter((tool) =>
    isActiveToolStatus(tool.status),
  );
  if (activeTools.length === 0) return null;
  return `tools:${item.message.id}:${activeTools.map((tool) => tool.callId).join(',')}`;
}

function latestActiveExecutionKey(
  items: readonly DisplayItem[],
): string | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const key = activeExecutionKey(items[i]!);
    if (key) return key;
  }
  return null;
}

function terminalTurnTimestamp(item: DisplayItem): number | undefined {
  if (item.type !== 'message' || item.message.role !== 'system') {
    return undefined;
  }
  return item.message.source === 'prompt_cancelled' ||
    item.message.source === 'turn_error'
    ? item.message.timestamp
    : undefined;
}

function isTurnErrorItem(item: DisplayItem): boolean {
  return (
    item.type === 'message' &&
    item.message.role === 'system' &&
    item.message.source === 'turn_error'
  );
}

function assistantContentTimestamp(item: DisplayItem): number | undefined {
  if (item.type !== 'message' || item.message.role !== 'assistant') {
    return undefined;
  }
  return item.message.content?.trim() ? item.message.timestamp : undefined;
}

/**
 * Main-agent token usage contribution of a row. Subagent usage is carried by
 * the root agent tool's execution summary and is added separately below.
 */
function itemAssistantUsage(item: DisplayItem):
  | {
      inputTokens: number;
      outputTokens: number;
      cachedTokens?: number;
    }
  | undefined {
  return item.type === 'message' && item.message.role === 'assistant'
    ? item.message.usage
    : undefined;
}

interface TurnTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
}

function finiteTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function subagentUsage(
  tool: ACPToolCall,
): { callId: string; usage: TurnTokenUsage } | undefined {
  if (tool.parentToolCallId || !isSubAgentToolCall(tool)) return undefined;
  const raw =
    tool.rawOutput && typeof tool.rawOutput === 'object'
      ? (tool.rawOutput as Record<string, unknown>)
      : undefined;
  const summary =
    raw?.['executionSummary'] && typeof raw['executionSummary'] === 'object'
      ? (raw['executionSummary'] as Record<string, unknown>)
      : undefined;
  const inputTokens = finiteTokenCount(summary?.['inputTokens']);
  const outputTokens = finiteTokenCount(summary?.['outputTokens']);
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  const cachedTokens = finiteTokenCount(summary?.['cachedTokens']);
  return {
    callId: tool.callId,
    usage: {
      inputTokens: inputTokens ?? 0,
      outputTokens: outputTokens ?? 0,
      ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    },
  };
}

function itemSubagentUsages(
  item: DisplayItem,
): Array<{ callId: string; usage: TurnTokenUsage }> {
  if (item.type === 'parallel_agents') {
    return item.agents.flatMap((agent) => subagentUsage(agent) ?? []);
  }
  if (item.type !== 'message' || item.message.role !== 'tool_group') return [];
  return item.message.tools.flatMap((tool) => subagentUsage(tool) ?? []);
}

/**
 * Walk backwards from `index` to the user-message row that heads its turn and
 * return that turn's id, or null when `index` precedes the first turn.
 */
export function findTurnIdForIndex(
  items: readonly DisplayItem[],
  index: number,
): string | null {
  for (let i = Math.min(index, items.length - 1); i >= 0; i--) {
    const item = items[i];
    if (item.type === 'message' && isTurnStartMessage(item.message)) {
      return item.message.id;
    }
    if (watchFixUi.isWatchFixDisplayItem(item)) {
      return watchFixUi.getWatchFixTurnId(item);
    }
  }
  return null;
}

export function getTurnIdByDisplayIndex(
  items: readonly DisplayItem[],
): Array<string | null> {
  const turnIds: Array<string | null> = [];
  let currentTurnId: string | null = null;
  for (const item of items) {
    if (item.type === 'message' && isTurnStartMessage(item.message)) {
      currentTurnId = item.message.id;
    } else if (watchFixUi.isWatchFixDisplayItem(item)) {
      currentTurnId = watchFixUi.getWatchFixTurnId(item);
    }
    turnIds.push(currentTurnId);
  }
  return turnIds;
}

function timelineIndexForDisplayIndex(
  visibleItems: readonly DisplayItem[],
  index: number,
  entryIndexById: ReadonlyMap<string, number>,
  turnIdByDisplayIndex?: readonly (string | null)[],
): number | null {
  const turnId =
    turnIdByDisplayIndex === undefined
      ? findTurnIdForIndex(visibleItems, index)
      : (turnIdByDisplayIndex[index] ?? null);
  if (!turnId) return null;
  return entryIndexById.get(turnId) ?? null;
}

export function getSessionTimelineRangeForIndexes(
  visibleItems: readonly DisplayItem[],
  visibleItemIndexes: readonly number[],
  entryIndexById: ReadonlyMap<string, number>,
  currentItemIndex?: number | null,
  turnIdByDisplayIndex: readonly (string | null)[] = getTurnIdByDisplayIndex(
    visibleItems,
  ),
): SessionTimelineRange | null {
  let startIndex = Number.POSITIVE_INFINITY;
  let endIndex = -1;

  for (const visibleItemIndex of visibleItemIndexes) {
    if (visibleItemIndex < 0 || visibleItemIndex >= visibleItems.length) {
      continue;
    }
    const timelineIndex = timelineIndexForDisplayIndex(
      visibleItems,
      visibleItemIndex,
      entryIndexById,
      turnIdByDisplayIndex,
    );
    if (timelineIndex === null) continue;
    startIndex = Math.min(startIndex, timelineIndex);
    endIndex = Math.max(endIndex, timelineIndex);
  }

  if (endIndex < 0) return null;

  const currentIndex =
    currentItemIndex === undefined || currentItemIndex === null
      ? null
      : timelineIndexForDisplayIndex(
          visibleItems,
          currentItemIndex,
          entryIndexById,
          turnIdByDisplayIndex,
        );

  return {
    startIndex,
    endIndex,
    currentIndex:
      currentIndex !== null &&
      currentIndex >= startIndex &&
      currentIndex <= endIndex
        ? currentIndex
        : endIndex,
  };
}

/**
 * Fold each completed turn down to its prompt and final answer, hiding the
 * intermediate steps (thinking, tool calls, mid-turn assistant text) behind a
 * toggle attached to the prompt row. A turn spans one user message up to the
 * next; its "final answer" is the last assistant row carrying visible content.
 * The leading user row of every collapsible turn is tagged with a
 * `TurnCollapseHead`; when collapsed, the hidden middle rows are dropped and the
 * final answer's own thinking is stripped so only its purple-prefixed content
 * remains. Returns the original array untouched when disabled or when there is
 * nothing to collapse.
 */
/** Does any tool-carrying row in [start, end] hold a tool matching `pred`? */
function someTurnToolCall(
  items: readonly DisplayItem[],
  start: number,
  end: number,
  pred: (tool: ACPToolCall) => boolean,
): boolean {
  for (let i = start; i <= end; i++) {
    const item = items[i];
    if (item.type === 'parallel_agents') {
      if (item.agents.some(pred)) return true;
    } else if (item.type === 'message' && item.message.role === 'tool_group') {
      if (item.message.tools.some(pred)) return true;
    }
  }
  return false;
}

/** Does any tool group / parallel-agents row in [start, end] own `callId`? */
function turnOwnsCallId(
  items: DisplayItem[],
  start: number,
  end: number,
  callId: string | null | undefined,
): boolean {
  if (!callId) return false;
  return someTurnToolCall(items, start, end, (tool) =>
    toolContainsCallId(tool, callId),
  );
}

function turnHasActiveAgent(
  items: DisplayItem[],
  start: number,
  end: number,
): boolean {
  return someTurnToolCall(
    items,
    start,
    end,
    (tool) => isSubAgentToolCall(tool) && isActiveToolStatus(tool.status),
  );
}

function turnHasMcpApp(
  items: DisplayItem[],
  start: number,
  end: number,
): boolean {
  return someTurnToolCall(
    items,
    start,
    end,
    (tool) => getMcpAppDisplay(tool.rawOutput) !== undefined,
  );
}

function completedBackgroundShellTaskIds(
  items: readonly DisplayItem[],
  terminalTaskIds?: ReadonlySet<string>,
) {
  const taskIds = new Set(terminalTaskIds);
  for (const item of items) {
    if (item.type !== 'message' || item.message.role !== 'system') continue;
    if (
      item.message.source !== 'background_notification' &&
      item.message.source !== 'background_task_completed' &&
      item.message.source !== 'background_notification_turn_started'
    )
      continue;
    let data = item.message.data;
    if (
      item.message.source === 'background_notification_turn_started' &&
      data &&
      typeof data === 'object' &&
      'backgroundTask' in data
    ) {
      data = data.backgroundTask ?? data;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
    if (!('kind' in data) || data.kind !== 'shell') continue;
    // Shell background notifications are terminal-only.
    const taskId = 'taskId' in data ? data.taskId : undefined;
    if (typeof taskId === 'string') taskIds.add(taskId);
  }
  return taskIds;
}

function turnHasPendingBackgroundShell(
  items: readonly DisplayItem[],
  start: number,
  end: number,
  completedTaskIds: ReadonlySet<string>,
): boolean {
  return someTurnToolCall(items, start, end, (tool) => {
    const taskId = backgroundShellTaskId(tool);
    return taskId !== undefined && !completedTaskIds.has(taskId);
  });
}

function turnHasActiveBackgroundAgent(
  items: readonly DisplayItem[],
  start: number,
  end: number,
): boolean {
  return someTurnToolCall(
    items,
    start,
    end,
    (tool) =>
      isBackgroundSubAgentToolCall(tool) && isActiveToolStatus(tool.status),
  );
}

function turnHasAutomaticallyExpandedAgent(
  items: DisplayItem[],
  start: number,
  end: number,
  automaticallyExpandedAgentKeys: ReadonlySet<string> | undefined,
): boolean {
  if (!automaticallyExpandedAgentKeys?.size) return false;
  for (let i = start; i <= end; i++) {
    const item = items[i];
    if (
      item.type === 'parallel_agents' &&
      automaticallyExpandedAgentKeys.has(item.key)
    ) {
      return true;
    }
  }
  return false;
}

function backgroundAgentCallIds(item: DisplayItem): string[] {
  // Launches core rejected (status 'failed') never registered a background
  // task, so no completion notification can ever arrive for them; counting
  // them as awaited would keep the turn open forever.
  if (item.type === 'parallel_agents') {
    return item.agents
      .filter(
        (agent) =>
          isBackgroundSubAgentToolCall(agent) && agent.status !== 'failed',
      )
      .map((agent) => agent.callId);
  }
  if (item.type === 'message' && item.message.role === 'tool_group') {
    return item.message.tools
      .filter(
        (tool) =>
          isBackgroundSubAgentToolCall(tool) && tool.status !== 'failed',
      )
      .map((tool) => tool.callId);
  }
  return [];
}

function backgroundAgentCompletionForMessage(message: Message): {
  callId?: string;
  status: TerminalBackgroundAgentStatus;
  endTime?: number;
} | null {
  if (
    message.role !== 'system' ||
    (message.source !== 'background_notification' &&
      message.source !== 'background_task_completed' &&
      message.source !== 'background_notification_turn_started')
  ) {
    return null;
  }
  const identifiesAgent =
    message.content
      ?.trimStart()
      .toLowerCase()
      .startsWith('background agent ') === true;
  let data = message.data;
  if (
    message.source === 'background_notification_turn_started' &&
    data &&
    typeof data === 'object' &&
    'backgroundTask' in data
  ) {
    data = data.backgroundTask ?? data;
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return identifiesAgent
      ? {
          status: 'completed',
          ...(message.timestamp !== undefined
            ? { endTime: message.timestamp }
            : {}),
        }
      : null;
  }
  const { kind, toolUseId, status } = data as {
    kind?: unknown;
    toolUseId?: unknown;
    status?: unknown;
  };
  if (kind !== 'agent' && !(kind === undefined && identifiesAgent)) return null;
  const terminalStatus =
    status === undefined
      ? 'completed'
      : isTerminalBackgroundAgentStatus(status)
        ? status
        : undefined;
  if (!terminalStatus) return null;
  return {
    ...(typeof toolUseId === 'string' ? { callId: toolUseId } : {}),
    status: terminalStatus,
    ...(message.timestamp !== undefined ? { endTime: message.timestamp } : {}),
  };
}

function backgroundAgentCompletion(
  item: DisplayItem,
): ReturnType<typeof backgroundAgentCompletionForMessage> {
  return item.type === 'message'
    ? backgroundAgentCompletionForMessage(item.message)
    : null;
}

function normalizeTerminalBackgroundAgentTools(messages: Message[]): Message[] {
  const updates = new Map<
    string,
    NonNullable<ReturnType<typeof backgroundAgentCompletionForMessage>>
  >();
  for (const message of messages) {
    const completion = backgroundAgentCompletionForMessage(message);
    if (completion?.callId) updates.set(completion.callId, completion);
  }
  if (updates.size === 0) return messages;

  let changed = false;
  const normalized = messages.map((message) => {
    if (message.role !== 'tool_group') return message;
    let toolsChanged = false;
    const tools = message.tools.map((tool) => {
      const update = updates.get(tool.callId);
      if (
        !update ||
        !isBackgroundSubAgentToolCall(tool) ||
        !isActiveToolStatus(tool.status)
      ) {
        return tool;
      }
      const normalizedTool = projectTerminalBackgroundAgentTool(
        tool,
        update.status,
        update.endTime,
      );
      if (normalizedTool === tool) return tool;
      toolsChanged = true;
      return normalizedTool;
    });
    if (!toolsChanged) return message;
    changed = true;
    return { ...message, tools };
  });
  return changed ? normalized : messages;
}

interface BackgroundAgentSummaryState {
  lastNotificationIndex: number;
  sawAgentCompletion: boolean;
  unmatchedAgentCallIds: ReadonlySet<string>;
}

// Returns null when nothing in this turn's tail awaits a background summary:
// no notification landed, or a terminal turn status precedes every one.
function backgroundAgentSummaryState(
  items: DisplayItem[],
  start: number,
  end: number,
  agentNotificationsOnly: boolean,
): BackgroundAgentSummaryState | null {
  let lastNotificationIndex = -1;
  let latestNotificationAgentCallId: string | undefined;
  for (let i = end; i > start; i--) {
    const item = items[i];
    if (item.type !== 'message' || item.message.role !== 'system') continue;
    if (
      item.message.source === 'turn_error' ||
      item.message.source === 'prompt_cancelled'
    ) {
      if (lastNotificationIndex < 0) return null;
      continue;
    }
    if (item.message.source === 'background_notification') {
      const completion = backgroundAgentCompletion(item);
      if (agentNotificationsOnly && !completion) continue;
      if (lastNotificationIndex < 0) {
        lastNotificationIndex = i;
        latestNotificationAgentCallId = completion?.callId;
      }
    }
  }
  if (lastNotificationIndex < 0) return null;

  let latestAgentLaunchIndex = -1;
  if (latestNotificationAgentCallId) {
    for (let i = end; i >= 0; i--) {
      if (
        backgroundAgentCallIds(items[i]).includes(latestNotificationAgentCallId)
      ) {
        latestAgentLaunchIndex = i;
        break;
      }
    }
  }
  // A notification can land turns after its launch, so the callId-correlated
  // scan above may cross turns. The anonymous fallback must stay inside this
  // turn: sweeping older turns would let a launch whose notification was lost
  // pin this turn open forever.
  for (let i = end; i >= start; i--) {
    if (latestAgentLaunchIndex >= 0) break;
    if (backgroundAgentCallIds(items[i]).length > 0) {
      latestAgentLaunchIndex = i;
      break;
    }
  }

  const unmatchedAgentCallIds = new Set<string>();
  let sawAgentCompletion = false;
  if (latestAgentLaunchIndex >= 0) {
    let batchStart = latestAgentLaunchIndex;
    for (let i = latestAgentLaunchIndex; i >= 0; i--) {
      const item = items[i];
      if (item.type === 'message' && isTurnStartMessage(item.message)) {
        batchStart = i;
        break;
      }
    }

    const anonymousCompletionCandidates: Array<ReadonlySet<string>> = [];
    for (let i = batchStart; i <= end; i++) {
      const item = items[i];
      for (const callId of backgroundAgentCallIds(item)) {
        unmatchedAgentCallIds.add(callId);
      }
      const completion = backgroundAgentCompletion(item);
      if (!completion) continue;
      sawAgentCompletion = true;
      if (completion.callId) {
        unmatchedAgentCallIds.delete(completion.callId);
      } else {
        anonymousCompletionCandidates.push(new Set(unmatchedAgentCallIds));
      }
    }
    for (const candidates of anonymousCompletionCandidates) {
      for (const callId of candidates) {
        if (!unmatchedAgentCallIds.has(callId)) continue;
        unmatchedAgentCallIds.delete(callId);
        break;
      }
    }
  }
  return { lastNotificationIndex, sawAgentCompletion, unmatchedAgentCallIds };
}

function turnAwaitsBackgroundSummary(
  items: DisplayItem[],
  start: number,
  end: number,
  agentNotificationsOnly = false,
  waitForUnmatchedAgentCompletions = true,
  waitForOrderedNarration = true,
): boolean {
  const state = backgroundAgentSummaryState(
    items,
    start,
    end,
    agentNotificationsOnly,
  );
  if (!state) return false;
  // A lost completion may hold the turn only for the caller's grace window;
  // the ordering rule below is reserved for matched notifications whose
  // summary narration is still expected. It is bounded the same way: when the
  // model already delivered its final answer before the notification and no
  // narration follows within the caller's grace window, the wait releases so
  // the turn (and its parallel-agents group) can collapse.
  if (state.sawAgentCompletion && state.unmatchedAgentCallIds.size > 0) {
    return waitForUnmatchedAgentCompletions;
  }
  for (let i = state.lastNotificationIndex + 1; i <= end; i++) {
    const item = items[i];
    if (item.type === 'message' && item.message.role === 'thinking') {
      return false;
    }
  }
  // The gate counts the tagged ack as the landed summary, so the ack fold
  // must not hide it here or a completed shell turn would never collapse.
  return (
    waitForOrderedNarration &&
    findFinalAnswerIndex(items, start, end, false, 'all') <
      state.lastNotificationIndex
  );
}

export function applyTurnCollapse(
  items: DisplayItem[],
  {
    overrides,
    isResponding,
    activeTurnStartedAt,
    backgroundSummaryGraceActive = true,
    waitForUnmatchedAgentCompletions = true,
    waitForOrderedNarration = true,
    terminalBackgroundShellTaskIds,
    automaticallyExpandedAgentKeys,
    pendingApprovalCallId,
    includeSubagentToolUsageInMetrics = true,
    paginatedExpanded,
    chartRegistry,
    enabled,
  }: ApplyTurnCollapseOptions,
): DisplayItem[] {
  if (!enabled || items.length === 0) return items;

  const userIdxs: number[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.type === 'message' && isTurnStartMessage(item.message)) {
      userIdxs.push(i);
    }
  }
  if (userIdxs.length === 0) return items;

  const completedShellTaskIds = completedBackgroundShellTaskIds(
    items,
    terminalBackgroundShellTaskIds,
  );

  const result: DisplayItem[] = [];
  // Anything before the first prompt (e.g. a session-restore banner) is not
  // part of any turn and passes through verbatim.
  for (let i = 0; i < userIdxs[0]; i++) result.push(items[i]);

  for (let k = 0; k < userIdxs.length; k++) {
    const start = userIdxs[k];
    const end = (k + 1 < userIdxs.length ? userIdxs[k + 1] : items.length) - 1;
    const head = items[start] as Extract<DisplayItem, { type: 'message' }>;
    const turnId = head.message.id;
    const promptTs = head.message.timestamp;
    const isLastTurn = k === userIdxs.length - 1;
    const isActiveTurn = isLastTurn && isResponding;
    const hasActiveAgent = turnHasActiveAgent(items, start, end);
    const hasMcpApp = turnHasMcpApp(items, start, end);
    const hasPendingBackgroundShell = turnHasPendingBackgroundShell(
      items,
      start,
      end,
      completedShellTaskIds,
    );
    const hasAutomaticallyExpandedAgent = turnHasAutomaticallyExpandedAgent(
      items,
      start,
      end,
      automaticallyExpandedAgentKeys,
    );
    const awaitsBackgroundSummary =
      isLastTurn &&
      backgroundSummaryGraceActive &&
      turnAwaitsBackgroundSummary(
        items,
        start,
        end,
        false,
        waitForUnmatchedAgentCompletions,
        waitForOrderedNarration,
      );
    const hasPendingApproval = turnOwnsCallId(
      items,
      start,
      end,
      pendingApprovalCallId,
    );

    const rawAnswerIdx = findFinalAnswerIndex(items, start, end);
    // The ack rule can rescue a sub-floor report: the unskipped walk lands
    // past the candidate exactly when the ack skip moved it, and the
    // deliverable back-scan must not run — it would demote the rescued
    // report to any earlier long row.
    const answerIdx =
      rawAnswerIdx >= 0 &&
      findFinalAnswerIndex(items, start, end, true, 'all') > rawAnswerIdx
        ? rawAnswerIdx
        : resolveDeliverableAnswerIdx(items, start, rawAnswerIdx);
    const splitStart = findAnswerStartIndex(items, start, rawAnswerIdx);
    const answerStartIdx = Math.min(answerIdx, splitStart);
    const answerEndIdx = splitStart < rawAnswerIdx ? rawAnswerIdx : answerIdx;

    // The final run can contain a correction even when the shell completion
    // classifier picked an earlier report. Preserve it in addition to that
    // report, without extending the range over intermediate steps.
    // A trailing tool or notification does not erase the last text, but
    // neither should it make that text the target of turn actions.
    let tailEnd = -1;
    let tailStart = -1;
    if (!isActiveTurn) {
      for (let i = end; i > start; i--) {
        if (isFinalContentCandidate(items[i]!, false)) {
          if (tailEnd < 0) tailEnd = i;
          tailStart = i;
        } else if (tailEnd >= 0) {
          break;
        }
      }
    }
    const tail = items[tailEnd];
    const firstShellReply =
      tailEnd === answerIdx &&
      tail?.type === 'message' &&
      tail.message.role === 'assistant' &&
      tail.message.source === BACKGROUND_NOTIFICATION_RESPONSE
        ? findFinalAnswerIndex(items, start, end, false, 'collapse')
        : -1;

    const exchangeAnswers: Array<[number, number]> = [];
    const keepExchangeAnswer = (from: number, to: number, includeBg = true) => {
      const idx = findFinalAnswerIndex(items, from, to, includeBg);
      if (idx >= 0) {
        exchangeAnswers.push([findAnswerStartIndex(items, from, idx), idx]);
      }
    };
    let promptAnswerEnd = start;
    let exchangeStart = start;
    let exchangeFromSession = false;
    let segmentOwnedByTurn = true;
    for (let i = start + 1; i <= end; i++) {
      const item = items[i]!;
      if (
        item.type !== 'message' ||
        item.message.role !== 'system' ||
        item.message.source !== 'background_notification_turn_started'
      ) {
        continue;
      }
      const nextFromSession = isTurnFromSession(item.message.data);
      const owned =
        !nextFromSession &&
        isBackgroundMarkerOwnedByTurn(
          item.message,
          turnId,
          items,
          start,
          i - 1,
          (toolUseId, taskId) =>
            someTurnToolCall(
              items,
              start,
              i - 1,
              (tool) =>
                (toolUseId !== undefined &&
                  toolContainsCallId(tool, toolUseId)) ||
                (taskId !== undefined &&
                  backgroundShellTaskId(tool) === taskId),
            ),
        );
      if (exchangeStart === start) promptAnswerEnd = i - 1;
      if (segmentOwnedByTurn && !exchangeFromSession) {
        if (nextFromSession) {
          // A relay only takes over the prompt segment, so an owned marker's
          // own status row must not displace that segment's answer.
          keepExchangeAnswer(start, promptAnswerEnd, false);
        } else if (!owned) {
          keepExchangeAnswer(exchangeStart, i - 1, false);
        }
      }
      if (exchangeFromSession) keepExchangeAnswer(exchangeStart, i - 1);
      segmentOwnedByTurn = owned;
      exchangeStart = i;
      exchangeFromSession = nextFromSession;
    }
    const isAnswerAt = (i: number) =>
      (i >= answerStartIdx && i <= answerEndIdx) ||
      (i >= tailStart && i <= tailEnd) ||
      i === firstShellReply ||
      exchangeAnswers.some(([from, to]) => i >= from && i <= to);
    let hiddenCount = 0;
    let terminalTs: number | undefined;
    let cancelledElapsedMs: number | undefined;
    let assistantTs: number | undefined;
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    const tools: ACPToolCall[] = [];
    let thinkingCount = 0;
    let hasUsage = false;
    const countedSubagents = new Set<string>();
    let hasTurnError = false;
    for (let i = start + 1; i <= end; i++) {
      const item = items[i]!;
      const isStep = isHideableStep(item, isAnswerAt(i), chartRegistry);
      if (isStep) {
        hiddenCount++;
      }
      if (isTurnErrorItem(item)) {
        hasTurnError = true;
      }
      if (item.type === 'parallel_agents') tools.push(...item.agents);
      if (item.type === 'message' && item.message.role === 'tool_group') {
        for (const tool of item.message.tools) {
          if (!isAskUserQuestionToolName(tool.toolName)) tools.push(tool);
        }
      }
      if (item.type === 'message' && item.message.role === 'thinking') {
        thinkingCount++;
      } else if (
        item.type === 'message' &&
        item.message.role === 'tool_group' &&
        item.message.thoughts
      ) {
        // Compact mode folds thinking into tool summaries; count it too.
        thinkingCount += item.message.thoughts.length;
      }
      if (
        item.type === 'message' &&
        item.message.role === 'system' &&
        item.message.source === 'prompt_cancelled'
      ) {
        const data = item.message.data;
        const elapsed =
          data && typeof data === 'object' && 'elapsedMs' in data
            ? data.elapsedMs
            : undefined;
        if (
          typeof elapsed === 'number' &&
          Number.isFinite(elapsed) &&
          elapsed >= 0
        ) {
          cancelledElapsedMs = elapsed;
        }
      }
      const terminalTimestamp = terminalTurnTimestamp(item);
      if (terminalTimestamp !== undefined) {
        terminalTs =
          terminalTs === undefined
            ? terminalTimestamp
            : Math.max(terminalTs, terminalTimestamp);
      }
      const assistantTimestamp = assistantContentTimestamp(item);
      if (assistantTimestamp !== undefined) {
        assistantTs =
          assistantTs === undefined
            ? assistantTimestamp
            : Math.max(assistantTs, assistantTimestamp);
      }
      const usage = itemAssistantUsage(item);
      if (usage) {
        inputTokens += usage.inputTokens;
        outputTokens += usage.outputTokens;
        cachedTokens += usage.cachedTokens ?? 0;
        hasUsage = true;
      }
      if (includeSubagentToolUsageInMetrics) {
        for (const subagent of itemSubagentUsages(item)) {
          if (countedSubagents.has(subagent.callId)) continue;
          countedSubagents.add(subagent.callId);
          inputTokens += subagent.usage.inputTokens;
          outputTokens += subagent.usage.outputTokens;
          cachedTokens += subagent.usage.cachedTokens ?? 0;
          hasUsage = true;
        }
      }
    }

    const liveStartedAt =
      isActiveTurn || awaitsBackgroundSummary
        ? (activeTurnStartedAt ?? promptTs ?? Date.now())
        : undefined;
    const lastStepTs = terminalTs ?? assistantTs;
    const elapsedMs =
      cancelledElapsedMs ??
      (promptTs !== undefined &&
      lastStepTs !== undefined &&
      lastStepTs >= promptTs
        ? lastStepTs - promptTs
        : undefined);
    const hasMetrics =
      hasUsage || elapsedMs !== undefined || liveStartedAt !== undefined;

    if (hasPendingApproval || (hiddenCount === 0 && !hasMetrics)) {
      // Nothing to add: the inline approve/reject UI must stay reachable, or the
      // turn has neither foldable steps nor a measured metric. Emit it untouched.
      for (let i = start; i <= end; i++) result.push(items[i]);
      continue;
    }

    // A turn with foldable steps gets a chevron and defaults to expanded while
    // streaming, while background work is still active, or when the latest
    // turn is incomplete; otherwise it collapses once a newer turn starts. A
    // step-less turn (e.g. a plain "hi" reply) has nothing to fold, so it stays
    // expanded: desktop shows a chevron-less metrics line, while narrow
    // viewports inline the compact token metric on the header's first line and
    // keep the full metrics in title/aria-description. An explicit user toggle
    // always wins; a turn whose tail was shown before pagination finished its
    // head stays open so that content never vanishes mid-read.
    const shouldStayOpen =
      isActiveTurn ||
      hasActiveAgent ||
      hasMcpApp ||
      hasPendingBackgroundShell ||
      hasAutomaticallyExpandedAgent ||
      awaitsBackgroundSummary ||
      ((hasTurnError || answerIdx < 0) && isLastTurn);
    const expanded =
      hiddenCount === 0
        ? true
        : overrides.has(turnId)
          ? (overrides.get(turnId) as boolean)
          : paginatedExpanded?.has(turnId)
            ? true
            : shouldStayOpen;
    const collapsed = !expanded;
    // Push the user message
    result.push({
      type: 'message',
      key: head.key,
      message: head.message,
    });

    // Insert standalone turn_collapse item right after user message
    // This keeps the toggle at the top of the turn regardless of expand state
    const turnCollapseInfo: TurnCollapseHead = {
      turnId,
      collapsed,
      hiddenCount,
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
      ...(hasUsage ? { inputTokens, outputTokens } : {}),
      ...(cachedTokens > 0 ? { cachedTokens } : {}),
      ...(tools.length ? { toolCallCount: tools.length } : {}),
      ...(thinkingCount > 0 ? { thinkingCount } : {}),
      ...(liveStartedAt !== undefined ? { liveStartedAt } : {}),
    };
    result.push({
      type: 'turn_collapse',
      key: `tc-${turnId}`,
      turnCollapse: turnCollapseInfo,
      tools,
    });

    if (!collapsed) {
      for (let i = start + 1; i <= end; i++) {
        const item = items[i]!;
        // Attach turnCollapse to the tail of the displayed answer for
        // metrics display: with a completion-split answer the range runs
        // to the raw segment, and the footer must follow its end.
        if (
          i === answerEndIdx &&
          item.type === 'message' &&
          item.message.role === 'assistant'
        ) {
          result.push({
            ...item,
            turnCollapse: turnCollapseInfo,
          });
        } else {
          result.push(item);
        }
      }
      continue;
    }

    // Collapsed: omit hideable rows so their DOM and layout work disappear.
    // Keep the final answer and non-step rows (errors, cancellations, command
    // output) in their original places. Expanded rows remain individual
    // virtualizer entries instead of one oversized turn wrapper.
    for (let i = start + 1; i <= end; i++) {
      const item = items[i];
      if (i === answerEndIdx && isActiveTurn) continue;
      if (
        i === answerEndIdx &&
        item.type === 'message' &&
        item.message.role === 'assistant'
      ) {
        result.push({
          ...item,
          turnCollapse: turnCollapseInfo,
        });
        continue;
      }
      if (!isHideableStep(item, isAnswerAt(i), chartRegistry))
        result.push(item);
    }
  }

  return result;
}

export const MIN_FOLDED_BACKGROUND_ROUNDS = 3;
const MAX_FOLDABLE_BACKGROUND_ROUND_TOOLS = 12;
// Only purely read-only tool kinds are trusted unconditionally by kind.
// `execute` (which includes writers such as `image_gen` and `autofix_pr`),
// `think` (which can include mutating helpers), and `other` (used for MCP
// tools as well as every replayed tool in `transcript-replay.ts`) all fall
// through to the explicit built-in name allowlist below so unknown or
// mutating tools fail closed.
const FOLDABLE_BACKGROUND_ROUND_TOOL_KINDS = new Set([
  'read',
  'search',
  'fetch',
]);
const FOLDABLE_BACKGROUND_ROUND_TOOL_NAMES = new Set([
  'run_shell_command',
  'shell',
  'bash',
  'execute',
  'monitor',
  'read_file',
  'read',
  'read_many_files',
  'grep_search',
  'grep',
  'glob',
  'list_directory',
  'ls',
  'web_fetch',
  'web_search',
  'todo_write',
  'task_stop',
  'list_agents',
  'get_goal',
  'cron_list',
]);
const MUTATING_BACKGROUND_ROUND_TOOLS = new Set([
  'edit',
  'write_file',
  'write',
  'notebook_edit',
  'replace',
  'multi_edit',
  'apply_patch',
  'delete_file',
]);

function isAnyBackgroundRoundMarker(item: DisplayItem): item is Extract<
  DisplayItem,
  { type: 'message' }
> & {
  message: Extract<Message, { role: 'system' }>;
} {
  return (
    item.type === 'message' &&
    item.message.role === 'system' &&
    item.message.source === 'background_notification_turn_started'
  );
}

function isBackgroundRoundStartItem(item: DisplayItem): boolean {
  return (
    isAnyBackgroundRoundMarker(item) &&
    !isTurnFromSession(item.message.data) &&
    item.message.backgroundTurn?.kind !== 'peer'
  );
}

function backgroundRoundTaskStatus(data: unknown): string | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data))
    return undefined;
  const bgTask = (data as { backgroundTask?: unknown }).backgroundTask;
  if (!bgTask || typeof bgTask !== 'object' || Array.isArray(bgTask)) {
    return undefined;
  }
  const status = (bgTask as { status?: unknown }).status;
  return typeof status === 'string' ? status : undefined;
}

function backgroundSystemNoticeStatus(data: unknown): string | undefined {
  const nested = backgroundRoundTaskStatus(data);
  if (nested) return nested;
  if (!data || typeof data !== 'object' || Array.isArray(data))
    return undefined;
  const status = (data as { status?: unknown }).status;
  return typeof status === 'string' ? status : undefined;
}

function isBackgroundSystemCrossSessionOrPeer(
  msg: Extract<Message, { role: 'system' }>,
): boolean {
  if (isTurnFromSession(msg.data) || msg.backgroundTurn?.kind === 'peer') {
    return true;
  }
  if (!msg.data || typeof msg.data !== 'object' || Array.isArray(msg.data)) {
    return false;
  }
  const rec = msg.data as { fromSession?: unknown; kind?: unknown };
  if (rec.kind === 'peer') return true;
  return (
    typeof rec.fromSession === 'object' &&
    rec.fromSession !== null &&
    !Array.isArray(rec.fromSession) &&
    typeof (rec.fromSession as { sessionId?: unknown }).sessionId === 'string'
  );
}

function backgroundRoundLabel(
  message: Extract<Message, { role: 'system' }>,
): string | undefined {
  const kind = message.backgroundTurn?.kind;
  const turnLabel = message.backgroundTurn?.label?.trim();
  if (turnLabel && turnLabel !== kind) return turnLabel;
  if (
    message.data &&
    typeof message.data === 'object' &&
    !Array.isArray(message.data)
  ) {
    const bgTask = (message.data as { backgroundTask?: unknown })
      .backgroundTask;
    if (bgTask && typeof bgTask === 'object' && !Array.isArray(bgTask)) {
      const rec = bgTask as { description?: unknown; commandLabel?: unknown };
      const desc =
        typeof rec.description === 'string' ? rec.description.trim() : '';
      if (desc && desc !== kind) return desc;
      const cmd =
        typeof rec.commandLabel === 'string' ? rec.commandLabel.trim() : '';
      if (cmd && cmd !== kind) return cmd;
    }
  }
  return undefined;
}

function isMutatingBackgroundRoundTool(tool: ACPToolCall): boolean {
  const normalizedName = tool.toolName.toLowerCase();
  if (MUTATING_BACKGROUND_ROUND_TOOLS.has(normalizedName)) return true;
  if (
    tool.kind === 'edit' ||
    tool.kind === 'delete' ||
    tool.kind === 'move' ||
    tool.kind === 'switch_mode'
  ) {
    return true;
  }
  if (
    tool.kind !== undefined &&
    FOLDABLE_BACKGROUND_ROUND_TOOL_KINDS.has(tool.kind)
  ) {
    return false;
  }
  return !FOLDABLE_BACKGROUND_ROUND_TOOL_NAMES.has(normalizedName);
}

function isFoldableBackgroundRoundSegment(
  items: readonly DisplayItem[],
  start: number,
  end: number,
  pendingApprovalCallId: string | null,
  charts?: ChartLanguageRegistry | null,
): boolean {
  const head = items[start];
  if (!head || head.type !== 'message' || head.message.role !== 'system') {
    return false;
  }
  if (!head.message.backgroundTurn) return false;
  if (backgroundRoundTaskStatus(head.message.data) === 'failed') return false;

  let toolCount = 0;
  for (let i = start; i < end; i++) {
    const item = items[i]!;
    if (item.type !== 'message' || item.turnCollapse) return false;
    const msg = item.message;
    switch (msg.role) {
      case 'thinking':
        if (msg.isStreaming) return false;
        break;
      case 'assistant':
        if (msg.isStreaming || isAgentReply(item)) return false;
        if (hasAssistantChartBlock(msg.content, charts)) return false;
        break;
      case 'system': {
        if (msg.variant === 'error') return false;
        if (isBackgroundSystemCrossSessionOrPeer(msg)) return false;
        const noticeStatus = backgroundSystemNoticeStatus(msg.data);
        if (noticeStatus === 'failed' || noticeStatus === 'cancelled') {
          return false;
        }
        if (
          msg.source !== 'background_notification_turn_started' &&
          msg.source !== 'background_task_completed' &&
          msg.source !== 'hook_statistics'
        ) {
          return false;
        }
        break;
      }
      case 'tool_group':
        if (msg.thoughts?.some((thought) => thought.isStreaming)) return false;
        for (const tool of msg.tools) {
          toolCount += 1;
          if (toolCount > MAX_FOLDABLE_BACKGROUND_ROUND_TOOLS) return false;
          if (
            pendingApprovalCallId &&
            toolContainsCallId(tool, pendingApprovalCallId)
          ) {
            return false;
          }
          if (isActiveToolStatus(tool.status)) return false;
          if (tool.status === 'failed') return false;
          if (
            isCompletedAskUserQuestion(tool) ||
            getMcpAppDisplay(tool.rawOutput) !== undefined
          ) {
            return false;
          }
          if (isMutatingBackgroundRoundTool(tool)) return false;
        }
        break;
      default:
        return false;
    }
  }
  return true;
}

export interface BackgroundRoundCollapseOptions {
  overrides?: ReadonlyMap<string, boolean>;
  pendingApprovalCallId?: string | null;
  chartRegistry?: ChartLanguageRegistry | null;
  enabled?: boolean;
}

/**
 * Collapses long runs of consecutive routine background wakeup rounds inside
 * expanded turns into a single toggleable summary row.
 *
 * - Runs at the end of a turn keep the latest round visible so live progress
 *   remains immediately readable, folding the preceding N - 1 rounds once a
 *   run reaches {@link MIN_FOLDED_BACKGROUND_ROUNDS}.
 * - Earlier runs followed by substantive or failed work fold all N rounds once
 *   the run reaches {@link MIN_FOLDED_BACKGROUND_ROUNDS}.
 */
export function applyBackgroundRoundCollapse(
  items: DisplayItem[],
  options: BackgroundRoundCollapseOptions = {},
): DisplayItem[] {
  const {
    overrides = new Map<string, boolean>(),
    pendingApprovalCallId = null,
    chartRegistry,
    enabled = true,
  } = options;
  if (!enabled || items.length < MIN_FOLDED_BACKGROUND_ROUNDS) return items;

  const sliceStarts: Array<{ start: number; turnId: string }> = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item.type === 'message' && isTurnStartMessage(item.message)) {
      sliceStarts.push({ start: i, turnId: item.message.id });
    }
  }
  if (sliceStarts.length === 0 || sliceStarts[0]!.start > 0) {
    sliceStarts.unshift({ start: 0, turnId: 'preamble' });
  }

  let changed = false;
  const result: DisplayItem[] = [];

  for (let s = 0; s < sliceStarts.length; s++) {
    const { start: sliceStart, turnId } = sliceStarts[s]!;
    const sliceEnd =
      s + 1 < sliceStarts.length ? sliceStarts[s + 1]!.start : items.length;

    const isRecapRow = (item: DisplayItem): boolean =>
      item.type === 'message' &&
      item.message.role === 'system' &&
      item.message.source === 'recap';

    interface BackgroundSegment {
      start: number;
      end: number;
      foldable: boolean;
    }
    const segments: BackgroundSegment[] = [];
    for (let i = sliceStart; i < sliceEnd; i++) {
      if (!isBackgroundRoundStartItem(items[i]!)) continue;
      let segEnd = i + 1;
      while (
        segEnd < sliceEnd &&
        !isAnyBackgroundRoundMarker(items[segEnd]!) &&
        !isRecapRow(items[segEnd]!) &&
        items[segEnd]!.type !== 'turn_outputs' &&
        items[segEnd]!.type !== 'turn_collapse'
      ) {
        segEnd += 1;
      }
      segments.push({
        start: i,
        end: segEnd,
        foldable: isFoldableBackgroundRoundSegment(
          items,
          i,
          segEnd,
          pendingApprovalCallId,
          chartRegistry,
        ),
      });
      i = segEnd - 1;
    }

    if (segments.length < MIN_FOLDED_BACKGROUND_ROUNDS) {
      for (let i = sliceStart; i < sliceEnd; i++) result.push(items[i]!);
      continue;
    }

    interface FoldSpan {
      start: number;
      end: number;
      segs: BackgroundSegment[];
    }
    const foldSpans: FoldSpan[] = [];
    let idx = 0;
    while (idx < segments.length) {
      if (!segments[idx]!.foldable) {
        idx += 1;
        continue;
      }
      const run: BackgroundSegment[] = [segments[idx]!];
      let next = idx + 1;
      while (
        next < segments.length &&
        segments[next]!.foldable &&
        segments[next]!.start === run[run.length - 1]!.end
      ) {
        run.push(segments[next]!);
        next += 1;
      }
      if (run.length >= MIN_FOLDED_BACKGROUND_ROUNDS) {
        const lastEnd = run[run.length - 1]!.end;
        let trailingOnlyOutputs = true;
        for (let k = lastEnd; k < sliceEnd; k++) {
          const tail = items[k]!;
          if (tail.type !== 'turn_outputs' && !isRecapRow(tail)) {
            trailingOnlyOutputs = false;
            break;
          }
        }
        const foldedSegs = trailingOnlyOutputs ? run.slice(0, -1) : run;
        if (foldedSegs.length >= 2) {
          foldSpans.push({
            start: foldedSegs[0]!.start,
            end: foldedSegs[foldedSegs.length - 1]!.end,
            segs: foldedSegs,
          });
        }
      }
      idx = next;
    }

    if (foldSpans.length === 0) {
      for (let i = sliceStart; i < sliceEnd; i++) result.push(items[i]!);
      continue;
    }

    changed = true;
    let cursor = sliceStart;
    for (const span of foldSpans) {
      while (cursor < span.start) {
        result.push(items[cursor]!);
        cursor += 1;
      }
      const markerIds: string[] = [];
      for (const seg of span.segs) {
        const segHead = items[seg.start];
        if (segHead?.type === 'message') {
          markerIds.push(segHead.message.id);
        }
      }
      const firstMarkerId = markerIds[0] ?? String(span.start);
      // Key on the first marker id, and consult any member marker id in the
      // span if `groupId` has no direct override yet, so expanding stays open
      // whether new rounds append at the tail, the user prompt prepends above
      // a preamble, or earlier rounds of the same run prepend via pagination.
      const groupId = firstMarkerId;
      const directOverride = overrides.get(groupId);
      const collapsed =
        directOverride !== undefined
          ? directOverride !== true
          : !markerIds.some((id) => overrides.get(id) === true);

      let commonKind: DaemonBackgroundTurn['kind'] | undefined;
      let kindMixed = false;
      let lastLabel: string | undefined;
      let firstStartedAt: number | undefined;
      let lastStartedAt: number | undefined;
      const hiddenMessageIds: string[] = [];
      const hiddenToolCallIds: string[] = [];

      for (const seg of span.segs) {
        const segHead = items[seg.start];
        if (segHead?.type === 'message' && segHead.message.role === 'system') {
          const kind = segHead.message.backgroundTurn?.kind;
          if (kind) {
            if (commonKind === undefined) commonKind = kind;
            else if (commonKind !== kind) kindMixed = true;
          }
          const lbl = backgroundRoundLabel(segHead.message);
          if (lbl) lastLabel = lbl;
          const startedAt =
            segHead.message.backgroundTurn?.startedAt ??
            segHead.message.timestamp;
          if (startedAt !== undefined && Number.isFinite(startedAt)) {
            if (firstStartedAt === undefined || startedAt < firstStartedAt) {
              firstStartedAt = startedAt;
            }
            if (lastStartedAt === undefined || startedAt > lastStartedAt) {
              lastStartedAt = startedAt;
            }
          }
        }
        for (let k = seg.start; k < seg.end; k++) {
          const entry = items[k]!;
          if (entry.type === 'message') {
            hiddenMessageIds.push(entry.message.id);
            if (entry.message.role === 'tool_group') {
              for (const tool of entry.message.tools) {
                hiddenToolCallIds.push(tool.callId);
                if (tool.subTools) {
                  for (const sub of tool.subTools) {
                    hiddenToolCallIds.push(sub.callId);
                  }
                }
              }
            }
          }
        }
      }

      const summary: BackgroundRoundGroupSummary = {
        groupId,
        turnId,
        roundCount: span.segs.length,
        ...(commonKind && !kindMixed ? { kind: commonKind } : {}),
        ...(lastLabel ? { label: lastLabel } : {}),
        ...(firstStartedAt !== undefined ? { firstStartedAt } : {}),
        ...(lastStartedAt !== undefined ? { lastStartedAt } : {}),
        collapsed,
        markerIds,
        hiddenMessageIds,
        hiddenToolCallIds,
        hiddenMessageIdSet: new Set(hiddenMessageIds),
        hiddenToolCallIdSet: new Set(hiddenToolCallIds),
      };
      result.push({
        type: 'background_round_collapse',
        key: groupId,
        backgroundRoundCollapse: summary,
      });
      if (!collapsed) {
        for (let k = span.start; k < span.end; k++) {
          result.push(items[k]!);
        }
      }
      cursor = span.end;
    }
    while (cursor < sliceEnd) {
      result.push(items[cursor]!);
      cursor += 1;
    }
  }

  return changed ? result : items;
}

// A call id can repeat across loaded windows; the persisted records of the
// hidden rows are what tell the two folded containers apart.
function hiddenRecordsMatch(
  hiddenMessageIdSet: ReadonlySet<string>,
  records: readonly string[] | undefined,
  recordSourceItems: readonly DisplayItem[] | undefined,
): boolean {
  if (!records?.length || !recordSourceItems) return true;
  return recordSourceItems.some(
    (entry) =>
      entry.type === 'message' &&
      hiddenMessageIdSet.has(entry.message.id) &&
      entry.message.sourceRecordIds?.some((id) => records.includes(id)),
  );
}

export function findCollapsedBackgroundRoundGroupId(
  items: readonly DisplayItem[],
  messageId: string,
  callId?: string,
  records?: readonly string[],
  recordSourceItems?: readonly DisplayItem[],
): string | null {
  const collapsedSummaries = items.filter(
    (
      item,
    ): item is Extract<DisplayItem, { type: 'background_round_collapse' }> =>
      item.type === 'background_round_collapse' &&
      item.backgroundRoundCollapse.collapsed,
  );
  // The message id is the stronger identity: a call id can sit in several
  // folded containers at once, so it only decides after no id matched.
  for (const item of collapsedSummaries) {
    const { groupId, hiddenMessageIdSet } = item.backgroundRoundCollapse;
    if (
      messageId &&
      hiddenMessageIdSet.has(messageId) &&
      hiddenRecordsMatch(hiddenMessageIdSet, records, recordSourceItems)
    ) {
      return groupId;
    }
  }
  for (const item of collapsedSummaries) {
    const { groupId, hiddenMessageIdSet, hiddenToolCallIdSet } =
      item.backgroundRoundCollapse;
    if (
      callId &&
      hiddenToolCallIdSet.has(callId) &&
      hiddenRecordsMatch(hiddenMessageIdSet, records, recordSourceItems)
    ) {
      return groupId;
    }
  }
  // A records-only target (folded thought, parallel agent) has neither id
  // nor call id in the hidden sets; the hidden rows' records still name it.
  if (records?.length) {
    for (const item of collapsedSummaries) {
      if (
        hiddenRecordsMatch(
          item.backgroundRoundCollapse.hiddenMessageIdSet,
          records,
          recordSourceItems,
        )
      ) {
        return item.backgroundRoundCollapse.groupId;
      }
    }
  }
  return null;
}

/**
 * Locate a tool by call id when available because compacting or splitting can
 * move it under a different message id. Otherwise locate the message itself.
 */
export function findDisplayItemIndex(
  items: readonly DisplayItem[],
  messageId: string,
  callId?: string,
  records?: readonly string[],
): number {
  const recordsMatch = (ids?: readonly string[]) =>
    !records?.length || !!ids?.some((id) => records.includes(id));
  // Call id first: splitting keeps the original id on segment 0, so an
  // exact-id scan would land on the sibling segment. When the caller knows
  // the persisted records, require them on every hit so a call id repeated
  // across loaded windows cannot land on the wrong occurrence.
  if (callId) {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (
        item.type === 'message' &&
        item.message.role === 'tool_group' &&
        item.message.tools.some((tool) => toolContainsCallId(tool, callId)) &&
        recordsMatch(item.message.sourceRecordIds)
      ) {
        return i;
      }
      if (
        item.type === 'parallel_agents' &&
        item.agents.some((agent) =>
          toolNodeMatchesCallId(agent, callId, records),
        )
      ) {
        return i;
      }
    }
  }
  // The exact display identity outranks a records match: a thought or
  // assistant row can share its record with the tool card that folded it,
  // and a records-only scan would retarget the jump onto that card.
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (
      item.type === 'message' &&
      (item.message.id === messageId ||
        (item.message.role === 'tool_group' &&
          item.message.thoughts?.some((t) => t.id === messageId))) &&
      recordsMatch(item.message.sourceRecordIds)
    ) {
      return i;
    }
  }
  if (records?.length) {
    const standaloneIndex = findRecordMessageIndex(items, records, messageId);
    if (standaloneIndex >= 0) return standaloneIndex;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (
        item.type === 'message' &&
        item.message.role === 'tool_group' &&
        item.message.sourceRecordIds?.some((id) => records.includes(id))
      ) {
        return i;
      }
      if (
        item.type === 'parallel_agents' &&
        item.agents.some((agent) =>
          agent.sourceRecordIds?.some((id) => records.includes(id)),
        )
      ) {
        return i;
      }
    }
  }
  // A call id that matches nothing must not fall back to the message id:
  // the id may name a sibling segment or another occurrence entirely.
  if (callId) return -1;
  return -1;
}

function displayItemSourceBlockIds(
  item: DisplayItem | undefined,
  messages: readonly Message[],
): string | undefined {
  if (!item) return undefined;
  if (item.type === 'message') return item.message.sourceBlockIds?.join(',');
  const sources = messages.filter((message) => {
    if (item.type === 'parallel_agents') {
      return (
        message.role === 'tool_group' &&
        item.agents.some((agent) =>
          message.tools.some((tool) => toolContainsCallId(tool, agent.callId)),
        )
      );
    }
    if (item.type === 'background_round_collapse') {
      return item.backgroundRoundCollapse.hiddenMessageIdSet.has(message.id);
    }
    if (watchFixUi.isWatchFixDisplayItem(item)) {
      return watchFixUi.matchesCollapsedWatchFixMessage(item, message.id);
    }
    return (
      message.id ===
      (item.type === 'turn_outputs' ? item.turnId : item.turnCollapse.turnId)
    );
  });
  return (
    sources.flatMap((message) => message.sourceBlockIds ?? []).join(',') ||
    undefined
  );
}

export interface MessageListHandle {
  /**
   * Scroll the transcript so the given message is visible and briefly
   * highlight it. Returns false when the message is not in the list.
   */
  scrollToMessage: (
    messageId: string,
    callId?: string,
    searchMatch?: ConversationSearchMatch,
    records?: readonly string[],
    passive?: boolean,
  ) => boolean;
  /** 定位持久化历史搜索结果；调用方可取消仍在加载的选择。 */
  scrollToSearchHit?: (
    hit: ConversationSearchHit,
    isCurrent?: () => boolean,
  ) => Promise<boolean | 'cancelled'>;
  /** Jump to an indexed or provisional turn by ordinal in the daemon viewport. */
  scrollToTurnOrdinal?: (ordinal: number) => void;
  /** Read the turn ordinal currently centered in the viewport, if indexed. */
  getCurrentTurnOrdinal?: () => number | undefined;
  /** Resume bottom-follow mode and scroll to the latest output. */
  scrollToBottom: (behavior?: ScrollBehavior) => void;
  /**
   * Whether the live assistant reply is settled, including while browsing
   * history. Undefined when the id is absent from the live transcript.
   */
  isMessageSettled?: (messageId: string) => boolean | undefined;
}

const HEADER_INDEX = 0;
const ESTIMATE_HEADER = 120;
const ESTIMATE_MESSAGE = 80;
const ESTIMATE_TURN_COLLAPSE = 32;
const ESTIMATE_TAIL = 240;
const FOLLOW_BOTTOM_THRESHOLD_PX = 30;
const LOAD_OLDER_HISTORY_THRESHOLD_PX = 160;
const OLDER_HISTORY_ANCHOR_WAIT_FRAMES = 30;
export const VIRTUAL_SCROLL_THRESHOLD = 200;

export function shouldUseVirtualScroll(
  totalCount: number,
  threshold = VIRTUAL_SCROLL_THRESHOLD,
): boolean {
  return totalCount > threshold;
}

function hasNonDurationMetrics(collapse: TurnCollapseHead): boolean {
  return (
    (collapse.inputTokens !== undefined &&
      collapse.outputTokens !== undefined) ||
    (collapse.toolCallCount !== undefined && collapse.toolCallCount > 0)
  );
}

interface TurnCollapseRowProps {
  tools: ACPToolCall[];
  turnCollapse: TurnCollapseHead;
  onToggleCollapse: (turnId: string, nextExpanded: boolean) => void;
  layout: ReturnType<typeof getTurnLayout>;
}

function hasTurnMetadataRow(turn: TurnCollapseHead): boolean {
  return (
    turn.hiddenCount > 0 ||
    turn.liveStartedAt !== undefined ||
    hasNonDurationMetrics(turn)
  );
}

const TurnCollapseRow = memo(function TurnCollapseRow({
  tools,
  turnCollapse,
  onToggleCollapse,
  layout,
}: TurnCollapseRowProps) {
  const narrow = layout === 'phone';
  const { t, language } = useI18n();
  const hasToggle = turnCollapse.hiddenCount > 0;
  const liveStartedAt = turnCollapse.liveStartedAt;
  const showMetadataRow = hasTurnMetadataRow(turnCollapse);

  const now = useSharedNow(liveStartedAt !== undefined && showMetadataRow);
  const elapsedSeenRef = useRef(0);
  const previousLiveStartedAtRef = useRef<number | undefined>(liveStartedAt);
  if (previousLiveStartedAtRef.current !== liveStartedAt) {
    previousLiveStartedAtRef.current = liveStartedAt;
    elapsedSeenRef.current = 0;
  }
  let displayElapsedMs: number | undefined;
  if (liveStartedAt !== undefined && showMetadataRow) {
    elapsedSeenRef.current = Math.max(
      elapsedSeenRef.current,
      Math.max(0, now - liveStartedAt),
    );
    displayElapsedMs = elapsedSeenRef.current;
  } else if (showMetadataRow && turnCollapse.elapsedMs !== undefined) {
    elapsedSeenRef.current = 0;
    displayElapsedMs = turnCollapse.elapsedMs;
  } else {
    elapsedSeenRef.current = 0;
    displayElapsedMs = undefined;
  }

  const [rowFocusVisible, setRowFocusVisible] = useState(false);
  if (narrow && rowFocusVisible) {
    setRowFocusVisible(false);
  }

  if (!showMetadataRow) return null;
  const toggleExpanded = () => {
    if (!hasToggle) return;
    const nextExpanded = turnCollapse.collapsed;
    onToggleCollapse(turnCollapse.turnId, nextExpanded);
  };
  const turnSummaryData =
    !narrow || hasToggle
      ? deriveDesktopTurnSummary(
          tools,
          turnCollapse,
          displayElapsedMs,
          t,
          language,
        )
      : undefined;
  const desktopSummaryData = !narrow ? turnSummaryData : undefined;

  return (
    <div
      className={
        hasToggle
          ? `${turnCollapseStyles.collapseRow} ${turnCollapseStyles.collapseRowClickable}`
          : turnCollapseStyles.collapseRow
      }
      role={hasToggle ? 'button' : undefined}
      tabIndex={hasToggle ? 0 : undefined}
      aria-expanded={hasToggle ? !turnCollapse.collapsed : undefined}
      aria-label={
        hasToggle
          ? turnCollapse.collapsed
            ? t('turn.expand')
            : t('turn.collapse')
          : undefined
      }
      aria-description={hasToggle ? turnSummaryData?.fallbackTitle : undefined}
      onClick={hasToggle ? toggleExpanded : undefined}
      onPointerDown={hasToggle ? () => setRowFocusVisible(false) : undefined}
      onFocus={
        hasToggle
          ? (event) => {
              if (!narrow && isFocusVisibleElement(event.currentTarget)) {
                setRowFocusVisible(true);
              }
            }
          : undefined
      }
      onBlur={hasToggle ? () => setRowFocusVisible(false) : undefined}
      onKeyDown={
        hasToggle
          ? (event) => {
              if (event.key === 'Escape') {
                setRowFocusVisible(false);
                return;
              }
              if (event.key !== 'Enter' && event.key !== ' ') return;
              event.preventDefault();
              toggleExpanded();
            }
          : undefined
      }
    >
      {hasToggle && (
        <span
          data-testid={`toggle-${turnCollapse.turnId}`}
          className={turnCollapseStyles.collapseIcon}
          title={turnCollapse.collapsed ? t('turn.expand') : t('turn.collapse')}
        >
          <span
            className={
              turnCollapse.collapsed
                ? turnCollapseStyles.chevronRight
                : turnCollapseStyles.chevronDown
            }
            aria-hidden="true"
          />
        </span>
      )}
      <TurnCollapseLabel
        tools={tools}
        turnCollapse={turnCollapse}
        displayElapsedMs={displayElapsedMs}
        isLive={liveStartedAt !== undefined}
        narrow={narrow}
        compact={layout === 'compact'}
        interactiveParent={hasToggle}
        rowFocusVisible={!narrow && rowFocusVisible}
        desktopSummaryData={desktopSummaryData}
      />
    </div>
  );
});

const BackgroundRoundCollapseRow = memo(function BackgroundRoundCollapseRow({
  summary,
  onToggle,
}: {
  summary: BackgroundRoundGroupSummary;
  onToggle: (
    groupId: string,
    nextExpanded: boolean,
    markerIds: readonly string[],
  ) => void;
}) {
  const { t } = useI18n();
  const countKey =
    summary.kind === 'shell'
      ? 'background.rounds.shell'
      : summary.kind === 'monitor'
        ? 'background.rounds.monitor'
        : summary.kind === 'agent'
          ? 'background.rounds.agent'
          : summary.kind === 'workflow'
            ? 'background.rounds.workflow'
            : 'background.rounds.generic';
  const countLabel = t(countKey, { count: summary.roundCount });
  const durationLabel =
    summary.firstStartedAt !== undefined &&
    summary.lastStartedAt !== undefined &&
    summary.lastStartedAt > summary.firstStartedAt
      ? formatDuration(summary.lastStartedAt - summary.firstStartedAt)
      : undefined;
  const toggleLabel = summary.collapsed
    ? t('background.rounds.expand')
    : t('background.rounds.collapse');
  const toggleExpanded = () =>
    onToggle(summary.groupId, summary.collapsed, summary.markerIds);

  return (
    <div
      className={turnCollapseStyles.backgroundRoundRow}
      data-background-round-collapse={summary.groupId}
      data-collapsed={summary.collapsed ? 'true' : 'false'}
      role="button"
      tabIndex={0}
      aria-expanded={!summary.collapsed}
      aria-label={`${toggleLabel}: ${countLabel}`}
      title={toggleLabel}
      onClick={toggleExpanded}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        toggleExpanded();
      }}
    >
      <span className={turnCollapseStyles.collapseIcon} aria-hidden="true">
        <span
          className={
            summary.collapsed
              ? turnCollapseStyles.chevronRight
              : turnCollapseStyles.chevronDown
          }
        />
      </span>
      <span className={turnCollapseStyles.backgroundRoundCount}>
        {countLabel}
      </span>
      {summary.label && (
        <>
          <span
            className={turnCollapseStyles.backgroundRoundSep}
            aria-hidden="true"
          >
            ·
          </span>
          <span
            className={turnCollapseStyles.backgroundRoundDetail}
            title={summary.label}
          >
            {summary.label}
          </span>
        </>
      )}
      {durationLabel && (
        <span className={turnCollapseStyles.backgroundRoundDuration}>
          {durationLabel}
        </span>
      )}
    </div>
  );
});

function getChatRowClassName(item: DisplayItem): string | undefined {
  if (watchFixUi.isStatusCollapseType(item.type)) return styles.turnStatusRow;
  if (item.type === 'turn_outputs') return styles.turnContentRow;
  if (item.type !== 'message') return undefined;
  if (item.turnCollapse) return styles.turnAnswerRow;
  return undefined;
}

const SESSION_TIMELINE_KIND_LABEL: Record<TurnTimelineNodeKind, string> = {
  thought: 'thinking',
  commentary: 'assistant update',
  tool: 'tool calls',
  agents: 'parallel agents',
  plan: 'plan update',
  status: 'status update',
  none: 'turn',
};

type SessionTimelineTooltip = {
  entry: SessionTimelineEntry;
  top: number;
  left?: number;
  right?: number;
  clamped: boolean;
  themeVars: CSSProperties;
};

const SESSION_TIMELINE_TOOLTIP_THEME_VARS = [
  '--background',
  '--foreground',
  '--muted-foreground',
  '--border',
  '--font-sans',
];

const SESSION_TIMELINE_TOOLTIP_ID = 'session-timeline-detail-tooltip';

const SessionTimeline = memo(function SessionTimeline({
  entries,
  currentTurnId,
  currentRange,
  hidden,
  onSelect,
  action,
}: {
  action?: ReactNode;
  entries: readonly SessionTimelineEntry[];
  currentTurnId: string | null;
  currentRange: SessionTimelineRange | null;
  hidden: boolean;
  onSelect: (turnId: string) => void;
}) {
  const portalRoot = useWebShellPortalRoot();
  const { t, isRtl } = useI18n();
  const panelRef = useRef<HTMLElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const programmaticScrollRef = useRef(false);
  const focusScrollGuardRef = useRef(false);
  const focusScrollGuardFrameRef = useRef<number | null>(null);
  const focusScrollGuardFallbackRef = useRef<number | null>(null);
  const [tooltip, setTooltip] = useState<SessionTimelineTooltip | null>(null);

  const currentIndex =
    currentRange !== null
      ? currentRange.currentIndex
      : entries.findIndex((entry) => entry.id === currentTurnId);

  const hideTooltip = useCallback(() => setTooltip(null), []);

  const handleViewportScroll = useCallback(() => {
    if (programmaticScrollRef.current || focusScrollGuardRef.current) return;
    hideTooltip();
  }, [hideTooltip]);

  const buildTooltip = useCallback(
    (entry: SessionTimelineEntry, el: HTMLElement) => {
      const panel = panelRef.current;
      if (!panel) return null;
      const computedStyle = getComputedStyle(panel);
      const rect = el.getBoundingClientRect();
      // Anchor to the 28px hovered tick, not the full-width button. The tick
      // sits at the button's inline start: rect.left in LTR, rect.right in RTL,
      // where the card opens toward the content from the right edge instead.
      const anchor = isRtl
        ? { right: window.innerWidth - (rect.right - 28 - 8) }
        : { left: rect.left + 28 + 8 };
      return {
        entry,
        top: rect.top + rect.height / 2,
        ...anchor,
        clamped: false,
        themeVars: Object.fromEntries(
          SESSION_TIMELINE_TOOLTIP_THEME_VARS.map((name) => [
            name,
            computedStyle.getPropertyValue(name),
          ]),
        ) as CSSProperties,
      };
    },
    [isRtl],
  );

  const findTooltipAnchor = useCallback((entry: SessionTimelineEntry) => {
    const viewport = viewportRef.current;
    if (!viewport) return null;
    const item = Array.from(
      viewport.querySelectorAll<HTMLElement>(
        '[data-testid="session-timeline-entry"]',
      ),
    ).find((node) => node.getAttribute('data-turn-id') === entry.id);
    return item?.querySelector<HTMLButtonElement>('button') ?? null;
  }, []);

  const isTooltipAnchorVisible = useCallback((anchor: HTMLElement) => {
    const viewport = viewportRef.current;
    if (!viewport) return false;
    const viewportRect = viewport.getBoundingClientRect();
    const anchorRect = anchor.getBoundingClientRect();
    return (
      anchorRect.bottom >= viewportRect.top &&
      anchorRect.top <= viewportRect.bottom
    );
  }, []);

  const syncTooltip = useCallback(() => {
    setTooltip((current) => {
      if (!current) return null;
      const anchor = findTooltipAnchor(current.entry);
      if (!anchor || !isTooltipAnchorVisible(anchor)) return null;
      return buildTooltip(current.entry, anchor);
    });
  }, [buildTooltip, findTooltipAnchor, isTooltipAnchorVisible]);

  const showTooltip = useCallback(
    (entry: SessionTimelineEntry, el: HTMLElement) => {
      setTooltip(buildTooltip(entry, el));
    },
    [buildTooltip],
  );

  const guardFocusScroll = useCallback(() => {
    if (typeof window === 'undefined') return;
    if (focusScrollGuardFrameRef.current !== null) {
      window.cancelAnimationFrame(focusScrollGuardFrameRef.current);
    }
    if (focusScrollGuardFallbackRef.current !== null) {
      window.clearTimeout(focusScrollGuardFallbackRef.current);
    }
    focusScrollGuardRef.current = true;
    focusScrollGuardFrameRef.current = window.requestAnimationFrame(() => {
      focusScrollGuardFrameRef.current = null;
      focusScrollGuardRef.current = false;
      syncTooltip();
    });
    focusScrollGuardFallbackRef.current = window.setTimeout(() => {
      focusScrollGuardFallbackRef.current = null;
      focusScrollGuardRef.current = false;
    }, 100);
  }, [syncTooltip]);

  useLayoutEffect(() => {
    if (hidden) return;
    const viewport = viewportRef.current;
    if (!viewport || currentIndex < 0) return;
    const item = viewport.querySelector<HTMLElement>(
      `[data-timeline-index="${currentIndex}"]`,
    );
    if (!item) return;
    const itemCenter = item.offsetTop + item.offsetHeight / 2;
    const maxScrollTop = viewport.scrollHeight - viewport.clientHeight;
    const nextScrollTop = Math.max(
      0,
      Math.min(itemCenter - viewport.clientHeight / 2, maxScrollTop),
    );
    if (viewport.scrollTop === nextScrollTop) return;
    programmaticScrollRef.current = true;
    viewport.scrollTop = nextScrollTop;
    const frame = window.requestAnimationFrame(() => {
      programmaticScrollRef.current = false;
      syncTooltip();
    });
    const fallback = window.setTimeout(() => {
      programmaticScrollRef.current = false;
    }, 100);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(fallback);
      programmaticScrollRef.current = false;
    };
  }, [currentIndex, hidden, syncTooltip]);

  useLayoutEffect(() => {
    if (!tooltip || typeof window === 'undefined') return;
    window.addEventListener('resize', syncTooltip);
    return () => {
      window.removeEventListener('resize', syncTooltip);
    };
  }, [syncTooltip, tooltip]);

  useLayoutEffect(
    () => () => {
      if (focusScrollGuardFrameRef.current !== null) {
        window.cancelAnimationFrame(focusScrollGuardFrameRef.current);
      }
      if (focusScrollGuardFallbackRef.current !== null) {
        window.clearTimeout(focusScrollGuardFallbackRef.current);
      }
      focusScrollGuardRef.current = false;
    },
    [],
  );

  useLayoutEffect(() => {
    if (!tooltip || tooltip.clamped) return;
    const panel = panelRef.current;
    const tooltipEl = tooltipRef.current;
    if (!panel || !tooltipEl || typeof window === 'undefined') return;
    const rect = tooltipEl.getBoundingClientRect();
    const margin = 12;
    let nextTop = tooltip.top;
    if (rect.top < margin) {
      nextTop += margin - rect.top;
    } else if (rect.bottom > window.innerHeight - margin) {
      nextTop -= rect.bottom - (window.innerHeight - margin);
    }
    if (nextTop === tooltip.top) return;
    setTooltip((current) =>
      current?.entry.id === tooltip.entry.id
        ? { ...current, top: nextTop, clamped: true }
        : current,
    );
  }, [tooltip]);

  if (hidden || entries.length === 0) return null;

  return (
    <div className={styles.sessionTimelineLayer} aria-hidden="false">
      <nav
        ref={panelRef}
        className={styles.sessionTimelinePanel}
        aria-label={t('timeline.sessionTimeline')}
        data-testid="session-timeline"
        onMouseLeave={hideTooltip}
      >
        <div
          ref={viewportRef}
          className={styles.sessionTimelineViewport}
          data-testid="session-timeline-viewport"
          onScroll={handleViewportScroll}
        >
          <ol className={styles.sessionTimelineList}>
            {entries.map((entry, index) => {
              const isInCurrentRange =
                currentRange !== null &&
                index >= currentRange.startIndex &&
                index <= currentRange.endIndex;
              const isCurrent =
                currentRange !== null
                  ? index === currentRange.currentIndex
                  : entry.id === currentTurnId;
              const nodeKinds = entry.nodeKinds.join(',');
              const ariaLabel = [
                `${t('timeline.turnPrefix', { index: index + 1 })}: ${entry.label}`,
                isCurrent ? t('timeline.currentTurn') : null,
              ]
                .filter(Boolean)
                .join('. ');
              const revealTooltip = (
                event:
                  | ReactMouseEvent<HTMLButtonElement>
                  | ReactFocusEvent<HTMLButtonElement>,
              ) => showTooltip(entry, event.currentTarget);
              const revealFocusedTooltip = (
                event: ReactFocusEvent<HTMLButtonElement>,
              ) => {
                guardFocusScroll();
                showTooltip(entry, event.currentTarget);
              };
              const describedByTooltip = tooltip?.entry.id === entry.id;
              return (
                <li
                  key={entry.id}
                  className={styles.sessionTimelineItem}
                  data-testid="session-timeline-entry"
                  data-turn-id={entry.id}
                  data-timeline-index={index}
                  data-node-kinds={nodeKinds}
                  data-in-current-range={isInCurrentRange ? 'true' : undefined}
                >
                  <button
                    type="button"
                    className={joinClassNames(
                      styles.sessionTimelineButton,
                      isInCurrentRange
                        ? styles.sessionTimelineButtonInRange
                        : undefined,
                      isCurrent
                        ? styles.sessionTimelineButtonCurrent
                        : undefined,
                    )}
                    aria-current={isCurrent ? 'step' : undefined}
                    aria-describedby={
                      describedByTooltip
                        ? SESSION_TIMELINE_TOOLTIP_ID
                        : undefined
                    }
                    aria-label={ariaLabel}
                    onClick={() => onSelect(entry.id)}
                    onFocus={revealFocusedTooltip}
                    onBlur={hideTooltip}
                    onMouseEnter={revealTooltip}
                    onMouseLeave={hideTooltip}
                  >
                    <span className={styles.sessionTimelineTick} />
                  </button>
                </li>
              );
            })}
          </ol>
        </div>
        {action}
        {tooltip &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              ref={tooltipRef}
              className={styles.sessionTimelineDetails}
              id={SESSION_TIMELINE_TOOLTIP_ID}
              data-testid="session-timeline-detail"
              data-title={tooltip.entry.label}
              data-detail={tooltip.entry.detail}
              data-scheduled-task={
                tooltip.entry.isScheduledTask ? 'true' : undefined
              }
              role="tooltip"
              style={{
                ...tooltip.themeVars,
                top: tooltip.top,
                left: tooltip.left,
                right: tooltip.right,
              }}
            >
              <span className={styles.sessionTimelineDetailsTitle}>
                {tooltip.entry.isScheduledTask && <TimelineClockIcon />}
                <span className={styles.sessionTimelineDetailsTitleText}>
                  {tooltip.entry.label}
                </span>
              </span>
              <span className={styles.sessionTimelineDetailsDetail}>
                {tooltip.entry.detail}
              </span>
            </div>,
            portalRoot ?? document.body,
          )}
      </nav>
    </div>
  );
});

function joinClassNames(
  ...classNames: Array<string | undefined>
): string | undefined {
  const result = classNames.filter(Boolean).join(' ');
  return result || undefined;
}

const EMPTY_SESSION_TIMELINE_ENTRIES: SessionTimelineEntry[] = [];

function LoadingTranscriptSkeleton({ label }: { label: string }) {
  return (
    <>
      <div role="status" aria-live="polite" className={styles.srOnly}>
        {label}
      </div>
      <div
        className={styles.loadingSkeleton}
        data-testid="message-list-loading-skeleton"
        aria-hidden="true"
      >
        <div className={styles.loadingSkeletonUserRow}>
          <div className={styles.loadingSkeletonUserBubble}>
            <span className={styles.loadingSkeletonLineWide} />
            <span className={styles.loadingSkeletonLineShort} />
          </div>
        </div>
        <div className={styles.loadingSkeletonAssistantRow}>
          <div className={styles.loadingSkeletonAssistantBlock}>
            <span className={styles.loadingSkeletonLineMedium} />
            <span className={styles.loadingSkeletonLineWide} />
            <span className={styles.loadingSkeletonLineNarrow} />
          </div>
        </div>
        <div className={styles.loadingSkeletonUserRow}>
          <div className={styles.loadingSkeletonUserBubbleCompact}>
            <span className={styles.loadingSkeletonLineMedium} />
          </div>
        </div>
        <div className={styles.loadingSkeletonAssistantRow}>
          <div className={styles.loadingSkeletonAssistantBlock}>
            <span className={styles.loadingSkeletonLineWide} />
            <span className={styles.loadingSkeletonLineMedium} />
          </div>
        </div>
      </div>
    </>
  );
}

function GeneratedUiRevisionsProvider({
  messages,
  scrollToMessage,
  children,
}: {
  messages: readonly Message[];
  scrollToMessage: (messageId: string, callId: string) => boolean;
  children: ReactNode;
}) {
  const parentRevealStore = useToolRevealStore();
  const revealStore = useMemo(
    () => parentRevealStore ?? createToolRevealStore(),
    [parentRevealStore],
  );
  // Keyed by content so streaming updates elsewhere keep the same value.
  const revisionKey = useMemo(
    () => JSON.stringify([...collectCardRevisions(messages)]),
    [messages],
  );
  const revisions = useMemo<GeneratedUiRevisions>(
    () => ({
      replacedBy: new Map(
        JSON.parse(revisionKey) as Array<[string, GeneratedUiRevision]>,
      ),
      locate: ({ messageId, callId }) => {
        const scroll = () => scrollToMessage(messageId, callId);
        revealStore.request(callId, (target) => {
          target.focus({ preventScroll: true });
          scroll();
        });
        if (!scroll()) revealStore.cancel(callId);
      },
    }),
    [revisionKey, revealStore, scrollToMessage],
  );

  return (
    <ToolRevealProvider store={revealStore}>
      <GeneratedUiRevisionsContext.Provider value={revisions}>
        {children}
      </GeneratedUiRevisionsContext.Provider>
    </ToolRevealProvider>
  );
}

export const MessageList = memo(
  forwardRef<MessageListHandle, MessageListProps>(function MessageList(
    {
      messages,
      deletion,
      trajectorySessionId,
      trajectoryOpenFromChat,
      frozenViewport = false,
      historicalAnchor,
      hookStatisticsSessionId,
      activeHookPromptBlockId: activeHookPrompt,
      sessionKey,
      liveSettlementRef,
      isChildSession = false,
      sessionHasAutofixPr,
      sessionReading,
      terminalBackgroundShellTaskIds,
      pendingApproval,
      onShowContextDetail,
      onOpenMemoryFile,
      onImagePreview,
      onAttachmentPreview,
      onInsightReportOpen,
      userShellActions,
      onEditUserMessage,
      onSubmitUserMessageEdit,
      loadingTranscript,
      catchingUp,
      hasOlderHistory = false,
      historyBoundary,
      loadingOlderHistory = false,
      historyCapacityReached = false,
      historyPaginationError = false,
      onLoadOlderHistory,
      transcriptBlockCount = 0,
      transcriptActivity,
      onReloadTranscript,
      isResponding = false,
      transcriptReloadPaused = isResponding,
      activeTurnStartedAt,
      welcomeHeader,
      centerWelcomeHeader = false,
      workspaceCwd,
      tailContent,
      tailKey = 'tail',
      onLocateTail,
      virtualScrollThreshold = VIRTUAL_SCROLL_THRESHOLD,
      autoScrollTailIntoView = false,
      bottomOverlayInset = 0,
      hideSessionTimeline = false,
      disableChatNoiseFilter = false,
      timelineAction,
      hideFirstUserMessage = false,
      firstTurnMetrics,
      includeSubagentToolUsageInMetrics = true,
      showRetryHint = false,
      onRetryClick,
      failedPromptMessageId,
      failedPromptStatus,
      onRetryFailedPrompt,
      onBranchSession,
      onCanScrollToBottomChange,
      turnFileChanges,
      turnArtifacts,
      sourceEntries,
      sourceSessionId,
      mcpAppSessionId = sourceSessionId,
      onSourceOpen,
      turnScheduledTasks,
      onReviewChanges,
      onOpenArtifact,
      onDownloadArtifact,
      onOpenScheduledTask,
      onTurnOutputOpen,
      onToolResultOpen,
      onError,
      generateContent,
      onQuoteReply,
      onLocateReplyQuote,
    },
    ref,
  ) {
    const frozenViewportRef = useRef(frozenViewport);
    frozenViewportRef.current = frozenViewport;
    const readAloudSessionKey = sessionKey ?? sourceSessionId;
    useReadAloudTranscriptTeardown(readAloudSessionKey, messages);
    const { t } = useI18n();
    const transcriptRenderMode = useTranscriptRenderMode();
    const compactMode = useContext(CompactModeContext);
    const editableUserTurn = useMemo(() => {
      const turnIndexById = new Map<string, number>();
      let lastId: string | undefined;
      let turnIndex = 0;
      for (const message of messages) {
        if (message.role !== 'user' || message.agentMessage?.sentTo) continue;
        turnIndexById.set(message.id, turnIndex);
        lastId = message.id;
        turnIndex += 1;
      }
      return { lastId, turnIndexById, ...swarm.collectSwarmTurns(messages) };
    }, [messages]);
    const historicalTurns = useHistoricalTurns(
      messages,
      frozenViewport ? editableUserTurn.turnIndexById : undefined,
    );
    // Render-phase caches below are reusable only against this post-commit
    // identity. An abandoned render cannot advance it, so its cache writes are
    // rejected by the next committed render.
    const previousMessagesRef = useRef<Message[] | undefined>(undefined);
    const streamingTailPosition = streamingTailUpdatePosition(
      previousMessagesRef.current,
      messages,
    );
    useLayoutEffect(() => {
      previousMessagesRef.current = messages;
    }, [messages]);
    const mergedMessagesCache = useRef<
      | {
          sourceMessages: readonly Message[];
          compactMode: boolean;
          pendingApproval: PermissionRequest | null;
          value: Message[];
        }
      | undefined
    >(undefined);
    // Rows an idle render found still carrying a streaming flag stay settled
    // when the session responds again, but only while their content matches
    // the recorded signature — a stale replay row never grows, so growth
    // releases the id and lets a genuinely live row that reused it stream
    // again. Advanced only post-commit — render-phase writes go to the
    // pending ref.
    const localSettlementRef = useRef<SettledStaleMessages | undefined>(
      undefined,
    );
    const settledStaleMessagesRef = liveSettlementRef ?? localSettlementRef;
    const pendingSettledMessagesRef = useRef<SettledStaleMessages | undefined>(
      undefined,
    );
    const settledStaleCopiesRef = useRef<WeakMap<Message, Message> | undefined>(
      undefined,
    );
    const mergedMessages = useMemo(() => {
      const cached = mergedMessagesCache.current;
      let value: Message[] | undefined;
      if (
        streamingTailPosition &&
        cached?.sourceMessages === previousMessagesRef.current &&
        cached?.compactMode === compactMode &&
        cached.pendingApproval === pendingApproval
      ) {
        const tail = messages.at(streamingTailPosition);
        if (
          tail?.role === 'assistant' &&
          cached.value.at(streamingTailPosition)?.id === tail.id
        ) {
          value = cached.value.slice();
          value[value.length + streamingTailPosition] = tail;
        } else if (tail?.role === 'thinking') {
          value = compactMode
            ? updateCompactStreamingThinkingTail(
                cached.value,
                tail,
                streamingTailPosition,
              )
            : splitStandaloneToolGroups(messages);
        }
      }
      if (!value) {
        const standaloneTools = splitStandaloneToolGroups(messages);
        value = compactMode
          ? mergeCompactToolGroups(standaloneTools, pendingApproval)
          : standaloneTools;
      }
      mergedMessagesCache.current = {
        sourceMessages: messages,
        compactMode,
        pendingApproval,
        value,
      };
      // A restored replay can retain streaming flags on assistant/thinking
      // text after the daemon has already reported the whole session idle,
      // and nothing repairs them at the source. Idle renders settle those
      // flags for display — stale tool statuses are not covered — and record
      // the settled ids so responding renders keep them settled instead of
      // reviving them until the next idle render. The cache keeps the
      // unsettled array so the compact thinking-tail patcher can still find
      // the streaming flag it patches on.
      const settleCopyCache = (settledStaleCopiesRef.current ??= new WeakMap());
      const committedLatch = settledStaleMessagesRef.current;
      const settledIds =
        committedLatch !== undefined && committedLatch.sessionKey === sessionKey
          ? committedLatch.ids
          : undefined;
      if (isResponding) {
        // Only the branch that produced a pending latch may promote it; a
        // discarded idle render's write must not leak into this commit.
        pendingSettledMessagesRef.current = undefined;
        if (!settledIds?.size) return value;
        let surviving: Map<string, string> | undefined;
        let changed = false;
        const settled = value.map((message) => {
          // A latched aggregated group also latches its first member's id so
          // the row stays settled when a pending approval force-expands the
          // run; keep that entry alive while the group is present.
          const memberId = summaryRunFirstMemberId(message.id);
          if (memberId !== undefined) {
            const memberSignature = settledIds.get(memberId);
            if (memberSignature !== undefined) {
              (surviving ??= new Map()).set(memberId, memberSignature);
            }
          }
          // The standalone first member of a latched group re-aggregates once
          // the pending approval resolves; keep the group entry alive too.
          const groupSignature = settledIds.get(summaryRunId(message.id));
          if (groupSignature !== undefined) {
            (surviving ??= new Map()).set(
              summaryRunId(message.id),
              groupSignature,
            );
          }
          const signature = settledIds.get(message.id);
          if (signature === undefined) return message;
          if (staleStreamingContentSignature(message) !== signature) {
            // The content moved past the settle point: this row is genuinely
            // live, not stale — release the id and let it stream.
            return message;
          }
          (surviving ??= new Map()).set(message.id, signature);
          changed = true;
          return settleStaleStreamingMessageCached(settleCopyCache, message);
        });
        // Release and prune post-commit: rows no longer present and rows
        // whose content changed drop out of the latch.
        if ((surviving?.size ?? 0) !== settledIds.size) {
          pendingSettledMessagesRef.current = {
            sessionKey,
            ids: surviving ?? new Map(),
          };
        }
        return changed ? settled : value;
      }
      let stale: Map<string, string> | undefined;
      const settled = value.map((message) => {
        const next = settleStaleStreamingMessageCached(
          settleCopyCache,
          message,
        );
        if (next !== message) {
          const signature = staleStreamingContentSignature(message);
          if (signature !== undefined) {
            (stale ??= new Map()).set(message.id, signature);
            // The aggregated group's synthetic id dissolves when a pending
            // approval force-expands the run; latch the first member's id too
            // so its standalone re-emission stays settled.
            const memberId = summaryRunFirstMemberId(message.id);
            const firstThought =
              message.role === 'tool_group'
                ? message.thoughts?.[0]?.content
                : undefined;
            if (memberId !== undefined && firstThought !== undefined) {
              stale.set(memberId, firstThought);
            }
            if (message.role === 'thinking') {
              stale.set(
                summaryRunId(message.id),
                JSON.stringify([message.content]),
              );
            }
          }
        }
        return next;
      });
      if (!stale) return value;
      pendingSettledMessagesRef.current = {
        sessionKey,
        ids: new Map([...(settledIds ?? []), ...stale]),
      };
      return settled;
    }, [
      compactMode,
      isResponding,
      messages,
      pendingApproval,
      sessionKey,
      settledStaleMessagesRef,
      streamingTailPosition,
    ]);
    const settledMessageStatusRef = useRef<
      SettledMessageStatusSnapshot | undefined
    >(undefined);
    useLayoutEffect(() => {
      settledMessageStatusRef.current = {
        messages: mergedMessages,
        isResponding,
      };
      const pending = pendingSettledMessagesRef.current;
      if (!pending) return;
      settledStaleMessagesRef.current = pending;
      pendingSettledMessagesRef.current = undefined;
    }, [mergedMessages, isResponding, settledStaleMessagesRef]);
    const displayItemsCache = useRef<
      | {
          sourceMessages: readonly Message[];
          compactMode: boolean;
          pendingApproval: PermissionRequest | null;
          isResponding: boolean;
          turnFileChanges?: ReadonlyMap<
            string,
            readonly TurnOutputFileChange[]
          >;
          turnArtifacts?: ReadonlyMap<string, readonly DaemonSessionArtifact[]>;
          turnScheduledTasks?: ReadonlyMap<
            string,
            readonly TurnOutputScheduledTask[]
          >;
          value: DisplayItem[];
        }
      | undefined
    >(undefined);
    const displayItems = useMemo(() => {
      const cached = displayItemsCache.current;
      let value: DisplayItem[] | undefined;
      if (
        streamingTailPosition &&
        isResponding &&
        cached?.sourceMessages === previousMessagesRef.current &&
        cached?.compactMode === compactMode &&
        cached.pendingApproval === pendingApproval &&
        cached.isResponding === isResponding &&
        cached.turnFileChanges === turnFileChanges &&
        cached.turnArtifacts === turnArtifacts &&
        cached.turnScheduledTasks === turnScheduledTasks
      ) {
        const tail = mergedMessages.at(streamingTailPosition);
        const previousTail = cached.value.at(streamingTailPosition);
        if (
          tail &&
          previousTail?.type === 'message' &&
          previousTail.message.id === tail.id
        ) {
          value = cached.value.slice();
          value[value.length + streamingTailPosition] = {
            ...previousTail,
            message: tail,
          };
        }
      }
      value ??= attachTurnOutputs(
        groupParallelAgents(mergedMessages),
        isResponding,
        turnFileChanges,
        turnArtifacts,
        turnScheduledTasks,
      );
      displayItemsCache.current = {
        sourceMessages: messages,
        compactMode,
        pendingApproval,
        isResponding,
        turnFileChanges,
        turnArtifacts,
        turnScheduledTasks,
        value,
      };
      return value;
    }, [
      mergedMessages,
      messages,
      streamingTailPosition,
      compactMode,
      pendingApproval,
      isResponding,
      turnFileChanges,
      turnArtifacts,
      turnScheduledTasks,
    ]);
    const latestBackgroundNotificationId = useMemo(() => {
      for (let i = mergedMessages.length - 1; i >= 0; i -= 1) {
        const message = mergedMessages[i];
        if (
          message?.role === 'system' &&
          message.source === 'background_notification'
        ) {
          return message.id;
        }
      }
      return null;
    }, [mergedMessages]);
    const [
      backgroundNotificationBaselineId,
      setBackgroundNotificationBaselineId,
    ] = useState<string | null>(latestBackgroundNotificationId);
    const loadingBackgroundNotificationHistory = Boolean(
      loadingTranscript || catchingUp,
    );
    const wasLoadingBackgroundNotificationHistory = useRef(
      loadingBackgroundNotificationHistory,
    );
    const hasEstablishedBackgroundNotificationBaseline = useRef(
      mergedMessages.length > 0,
    );
    const firstMessageBatchEstablishesBackgroundNotificationBaseline =
      !hasEstablishedBackgroundNotificationBaseline.current &&
      mergedMessages.length > 0;
    const establishingBackgroundNotificationBaseline =
      loadingBackgroundNotificationHistory ||
      wasLoadingBackgroundNotificationHistory.current ||
      firstMessageBatchEstablishesBackgroundNotificationBaseline;
    useLayoutEffect(() => {
      if (establishingBackgroundNotificationBaseline) {
        setBackgroundNotificationBaselineId(latestBackgroundNotificationId);
      }
      if (mergedMessages.length > 0) {
        hasEstablishedBackgroundNotificationBaseline.current = true;
      }
      wasLoadingBackgroundNotificationHistory.current =
        loadingBackgroundNotificationHistory;
    }, [
      establishingBackgroundNotificationBaseline,
      latestBackgroundNotificationId,
      loadingBackgroundNotificationHistory,
      mergedMessages.length,
    ]);
    const backgroundSummaryGraceActive =
      !establishingBackgroundNotificationBaseline &&
      latestBackgroundNotificationId !== null &&
      backgroundNotificationBaselineId !== latestBackgroundNotificationId;
    const latestTurnStartIndex = useMemo(() => {
      for (let i = displayItems.length - 1; i >= 0; i -= 1) {
        const item = displayItems[i];
        if (item.type === 'message' && isTurnStartMessage(item.message)) {
          return i;
        }
      }
      return 0;
    }, [displayItems]);
    // Forced-'pending' background-agent statuses only mean "live work" where
    // reconciliation can classify them; a static transcript has no live state,
    // so a stale card there must not suppress the final footer.
    const gateBackgroundAgentStatus = transcriptRenderMode === 'interactive';
    const latestTurnHasActiveBackgroundAgent = useMemo(
      () =>
        gateBackgroundAgentStatus &&
        turnHasActiveBackgroundAgent(
          displayItems,
          latestTurnStartIndex,
          displayItems.length - 1,
        ),
      [displayItems, gateBackgroundAgentStatus, latestTurnStartIndex],
    );
    const latestTurnBackgroundSummaryState = useMemo(
      () =>
        backgroundAgentSummaryState(
          displayItems,
          latestTurnStartIndex,
          displayItems.length - 1,
          true,
        ),
      [displayItems, latestTurnStartIndex],
    );
    // The grace reset/timer keys on the unmatched set, not the raw
    // notification id: a notification that cannot change which agents are
    // unmatched — an earlier-turn agent completing, or any monitor/shell-task
    // notification — must neither restart the bound nor re-arm an expired one.
    const latestTurnUnmatchedAgentKey = useMemo(() => {
      const callIds = latestTurnBackgroundSummaryState?.unmatchedAgentCallIds;
      return callIds && callIds.size > 0 ? [...callIds].sort().join('|') : '';
    }, [latestTurnBackgroundSummaryState]);
    const latestTurnHoldsUnmatchedAgentCompletion =
      backgroundSummaryGraceActive &&
      !latestTurnHasActiveBackgroundAgent &&
      (latestTurnBackgroundSummaryState?.sawAgentCompletion ?? false) &&
      (latestTurnBackgroundSummaryState?.unmatchedAgentCallIds.size ?? 0) > 0;
    const [
      unmatchedCompletionGraceExpired,
      setUnmatchedCompletionGraceExpired,
    ] = useState(false);
    // Re-arm the latch only when the episode changes: the unmatched set or
    // the turn itself changed, or streaming ended and the hold can gate the
    // footer again. A benign matched-notification hold never consumes the
    // latch because the timer below only runs for unmatched completions.
    useEffect(() => {
      setUnmatchedCompletionGraceExpired(false);
    }, [latestTurnUnmatchedAgentKey, latestTurnStartIndex, isResponding]);
    useEffect(() => {
      // isResponding hides the turn anyway, so the grace must not be
      // consumed while streaming; the full window starts when the hold can
      // actually gate the final footer.
      if (!latestTurnHoldsUnmatchedAgentCompletion || isResponding) return;
      const timer = setTimeout(
        () => setUnmatchedCompletionGraceExpired(true),
        UNMATCHED_AGENT_COMPLETION_GRACE_MS,
      );
      return () => clearTimeout(timer);
    }, [
      latestTurnHoldsUnmatchedAgentCompletion,
      latestTurnUnmatchedAgentKey,
      latestTurnStartIndex,
      isResponding,
    ]);
    // The ordering rule (the final answer already on screen before a matched
    // completion notification, summary narration still expected) has no
    // natural expiry: a model that finished before its background agents
    // reconciled would pin the turn — and its parallel-agents group — open
    // forever. Bound it with the same grace window as unmatched completions.
    const latestTurnHoldsOrderedSummary = useMemo(
      () =>
        backgroundSummaryGraceActive &&
        !latestTurnHasActiveBackgroundAgent &&
        !isResponding &&
        (latestTurnBackgroundSummaryState?.sawAgentCompletion ?? false) &&
        (latestTurnBackgroundSummaryState?.unmatchedAgentCallIds.size ?? 0) ===
          0 &&
        turnAwaitsBackgroundSummary(
          displayItems,
          latestTurnStartIndex,
          displayItems.length - 1,
          true,
          true,
          true,
        ),
      [
        backgroundSummaryGraceActive,
        displayItems,
        isResponding,
        latestTurnBackgroundSummaryState,
        latestTurnHasActiveBackgroundAgent,
        latestTurnStartIndex,
      ],
    );
    const [orderedSummaryGraceExpired, setOrderedSummaryGraceExpired] =
      useState(false);
    // Key the grace on the latest turn's own agent-completion notification,
    // not the global latest background notification: a monitor/shell-task
    // banner landing mid-wait must neither restart the bound nor re-arm an
    // expired one (the same rule the unmatched latch follows), or an active
    // background task could pin the waiting turn open indefinitely.
    const latestTurnOrderedNotificationId = useMemo(() => {
      const state = latestTurnBackgroundSummaryState;
      if (!state || state.lastNotificationIndex < 0) return '';
      const item = displayItems[state.lastNotificationIndex];
      return item?.type === 'message' ? item.message.id : '';
    }, [displayItems, latestTurnBackgroundSummaryState]);
    useEffect(() => {
      setOrderedSummaryGraceExpired(false);
    }, [latestTurnOrderedNotificationId, latestTurnStartIndex, isResponding]);
    useEffect(() => {
      if (!latestTurnHoldsOrderedSummary) return;
      const timer = setTimeout(
        () => setOrderedSummaryGraceExpired(true),
        UNMATCHED_AGENT_COMPLETION_GRACE_MS,
      );
      return () => clearTimeout(timer);
    }, [
      latestTurnHoldsOrderedSummary,
      latestTurnOrderedNotificationId,
      latestTurnStartIndex,
      isResponding,
    ]);
    const latestTurnAwaitsAgentSummary = useMemo(
      () =>
        backgroundSummaryGraceActive &&
        turnAwaitsBackgroundSummary(
          displayItems,
          latestTurnStartIndex,
          displayItems.length - 1,
          true,
          latestTurnHasActiveBackgroundAgent ||
            !unmatchedCompletionGraceExpired,
          !orderedSummaryGraceExpired,
        ),
      [
        backgroundSummaryGraceActive,
        displayItems,
        latestTurnHasActiveBackgroundAgent,
        latestTurnStartIndex,
        orderedSummaryGraceExpired,
        unmatchedCompletionGraceExpired,
      ],
    );
    const latestTurnParallelAgentKeys = useMemo(() => {
      const keys = new Set<string>();
      for (let i = latestTurnStartIndex; i < displayItems.length; i += 1) {
        const item = displayItems[i];
        if (item.type === 'parallel_agents') keys.add(item.key);
      }
      return keys;
    }, [displayItems, latestTurnStartIndex]);
    const backgroundSummaryAgentContext = useMemo(() => {
      if (!backgroundSummaryGraceActive) {
        return { key: null };
      }
      let notificationIndex = -1;
      let callId: string | undefined;
      for (let i = displayItems.length - 1; i >= 0; i -= 1) {
        const item = displayItems[i];
        if (
          item.type !== 'message' ||
          item.message.role !== 'system' ||
          item.message.source !== 'background_notification'
        ) {
          continue;
        }
        const completion = backgroundAgentCompletion(item);
        if (!completion) continue;
        notificationIndex = i;
        callId = completion.callId;
        break;
      }
      for (let i = notificationIndex - 1; i >= 0; i -= 1) {
        const item = displayItems[i];
        if (item.type !== 'parallel_agents') continue;
        if (!callId || item.agents.some((agent) => agent.callId === callId)) {
          return { key: item.key };
        }
      }
      return { key: null };
    }, [backgroundSummaryGraceActive, displayItems]);
    const containerRef = useRef<HTMLDivElement>(null);
    const isSessionTimelineVisible = useChatNavigationVisible(
      containerRef,
      !hideSessionTimeline,
      'timeline',
    );
    const [automaticallyExpandedAgentKeys, setAutomaticallyExpandedAgentKeys] =
      useState<ReadonlySet<string>>(() => new Set());
    const handleAutomaticAgentExpansionChange = useCallback(
      (key: string, expanded: boolean) => {
        setAutomaticallyExpandedAgentKeys((current) => {
          if (current.has(key) === expanded) return current;
          const next = new Set(current);
          if (expanded) next.add(key);
          else next.delete(key);
          return next;
        });
      },
      [],
    );
    const sessionTimelineCache = useRef<{
      signature: string;
      t: typeof t;
      entries: SessionTimelineEntry[];
    } | null>(null);
    // Signature + entries are O(transcript text); only pay while the rail can show.
    const sessionTimelineEntries = useMemo(() => {
      if (!isSessionTimelineVisible) return EMPTY_SESSION_TIMELINE_ENTRIES;
      const signature = getSessionTimelineSignature(mergedMessages);
      if (
        sessionTimelineCache.current?.signature !== signature ||
        sessionTimelineCache.current?.t !== t
      ) {
        sessionTimelineCache.current = {
          signature,
          t,
          entries: getSessionTimelineEntries(mergedMessages, t),
        };
      }
      return sessionTimelineCache.current.entries;
    }, [isSessionTimelineVisible, mergedMessages, t]);
    const sessionTimelineEntryIndexById = useMemo(
      () =>
        new Map(
          sessionTimelineEntries.map((entry, index) => [entry.id, index]),
        ),
      [sessionTimelineEntries],
    );
    const fallbackCurrentTimelineTurnId = useMemo(
      () => getLastTurnStartMessageId(mergedMessages),
      [mergedMessages],
    );
    const [sessionTimelineRange, setSessionTimelineRange] =
      useState<SessionTimelineRange | null>(null);
    const currentTimelineTurnId =
      sessionTimelineRange !== null
        ? (sessionTimelineEntries[sessionTimelineRange.currentIndex]?.id ??
          fallbackCurrentTimelineTurnId)
        : fallbackCurrentTimelineTurnId;
    const finalAssistantTurnIdsCache = useRef<
      | {
          sourceMessages: readonly Message[];
          isResponding: boolean;
          latestTurnAwaitsAgentSummary: boolean;
          gateBackgroundAgentStatus: boolean;
          value: ReadonlyMap<string, string>;
        }
      | undefined
    >(undefined);
    const finalAssistantTurnIdByAssistantId = useMemo(() => {
      const cached = finalAssistantTurnIdsCache.current;
      let value: ReadonlyMap<string, string>;
      if (
        streamingTailPosition &&
        isResponding &&
        cached?.sourceMessages === previousMessagesRef.current &&
        cached?.isResponding === isResponding &&
        cached.latestTurnAwaitsAgentSummary === latestTurnAwaitsAgentSummary &&
        cached.gateBackgroundAgentStatus === gateBackgroundAgentStatus
      ) {
        value = cached.value;
      } else {
        value = collectFinalAssistantTurnIds(displayItems, {
          isResponding,
          latestTurnAwaitsAgentSummary,
          gateBackgroundAgentStatus,
        });
      }
      finalAssistantTurnIdsCache.current = {
        sourceMessages: messages,
        isResponding,
        latestTurnAwaitsAgentSummary,
        gateBackgroundAgentStatus,
        value,
      };
      return value;
    }, [
      displayItems,
      messages,
      streamingTailPosition,
      gateBackgroundAgentStatus,
      isResponding,
      latestTurnAwaitsAgentSummary,
    ]);
    // A page can start with the end of an earlier turn. Give its completed
    // answer the usual footer space before its prompt arrives. Turn-specific
    // controls still require the actual prompt.
    const splitAnswerId = useMemo(() => {
      if (!hasOlderHistory && !frozenViewport) return;
      const next = displayItems.findIndex(
        (item) => item.type === 'message' && isTurnStartMessage(item.message),
      );
      if (
        next <= 0 ||
        (gateBackgroundAgentStatus &&
          turnHasActiveBackgroundAgent(displayItems, 0, next - 1))
      )
        return;
      const answer =
        displayItems[findFinalAnswerIndex(displayItems, -1, next - 1, false)];
      return answer?.type === 'message' ? answer.message.id : undefined;
    }, [
      displayItems,
      hasOlderHistory,
      frozenViewport,
      gateBackgroundAgentStatus,
    ]);
    const latestFinalAssistantTurnId = useMemo(() => {
      let latest: string | undefined;
      for (const turnId of finalAssistantTurnIdByAssistantId.values()) {
        latest = turnId;
      }
      return latest;
    }, [finalAssistantTurnIdByAssistantId]);

    // ── Per-turn collapse ────────────────────────────────────────────────
    // Completed turns fold down to their prompt + final answer (toggle on the
    // prompt row). `collapseOverrides` records explicit user toggles keyed by
    // the turn's user-message id; turns absent from it follow the default
    // (collapsed once complete). `displayItems` stays the full, pre-collapse
    // list — used only to locate rows hidden inside a collapsed turn — while
    // `visibleItems` is what actually renders.
    const {
      collapseCompletedTurns,
      markdown,
      sourceReferences,
      assistantFeedback,
      overscan = 15,
    } = useWebShellCustomization();
    const chartRegistry = resolveAssistantChartRegistry(
      markdown,
      transcriptRenderMode === 'document',
    );
    // `sourceSessionId` is the transcript's own session, which is what a mark
    // belongs to.
    const {
      ratings: assistantFeedbackRatings,
      rate: rateAssistantFeedback,
      ratingForTurn: assistantFeedbackRatingForTurn,
    } = useAssistantFeedback(sourceSessionId);
    // A turn's mark is keyed by the daemon-stamped prompt id, which a replay
    // only carries on the prompt's own (turn-head) block — see
    // `shouldOfferAssistantFeedback` and the adapter's prompt-id pass.
    const assistantFeedbackHeadById = useMemo(() => {
      const heads = new Map<string, Message>();
      for (const message of messages) {
        if (isTurnStartMessage(message)) heads.set(message.id, message);
      }
      return heads;
    }, [messages]);
    const hookSession = hookStatisticsSessionId ?? sourceSessionId;
    const hookTurns = useMemo(() => {
      if (!hookSession || transcriptRenderMode === 'document')
        return new Map<string, HookStatisticsTurn>();
      return collectHookStatisticsTurns(
        messages,
        hookSession,
        activeHookPrompt,
      );
    }, [messages, hookSession, transcriptRenderMode, activeHookPrompt]);
    const stripAutofixAnswerJson = useMemo(
      () =>
        !isChildSession &&
        (sessionHasAutofixPr ?? sessionUsesAutofixPr(messages)),
      [isChildSession, sessionHasAutofixPr, messages],
    );
    const assistantFeedbackEnabled = shouldOfferAssistantFeedback({
      renderMode: transcriptRenderMode,
      sessionId: sourceSessionId,
      options: assistantFeedback,
    });
    const [turnLayout, setTurnLayout] =
      useState<TurnCollapseRowProps['layout']>('wide');
    const syncNarrowTurnHeader = useCallback((el: HTMLElement | null) => {
      if (!el) return;
      setTurnLayout(getTurnLayout(el.clientWidth));
    }, []);
    // Kept in a ref so a host passing the options object inline does not
    // invalidate the handler (and therefore every rendered message) per render.
    const assistantFeedbackOptionsRef = useRef(assistantFeedback);
    assistantFeedbackOptionsRef.current = assistantFeedback;
    const messagesRef = useRef(messages);
    messagesRef.current = messages;
    const handleAssistantFeedbackRate = useCallback(
      (
        promptId: string,
        turnId: string,
        rating: WebShellAssistantFeedbackRating | null,
      ) => {
        const previousRating = assistantFeedbackRatingForTurn(promptId);
        rateAssistantFeedback(promptId, rating);
        const onRate = assistantFeedbackOptionsRef.current?.onRate;
        if (!onRate) return;
        notifyAssistantFeedback(onRate, {
          rating,
          previousRating,
          sessionId: sourceSessionId,
          promptId,
          userMessage: feedbackUserMessageOf(messagesRef.current, turnId),
        });
      },
      [assistantFeedbackRatingForTurn, rateAssistantFeedback, sourceSessionId],
    );
    const sourcesByTurnCache = useRef<
      | {
          sourceMessages: readonly Message[];
          dependencies: readonly unknown[];
          value: ReadonlyMap<string, readonly WebShellSource[]>;
        }
      | undefined
    >(undefined);
    const sourcesByTurn = useMemo(() => {
      const dependencies = [
        sourceEntries,
        workspaceCwd,
        sourceSessionId,
        sourceReferences,
      ] as const;
      const cached = sourcesByTurnCache.current;
      return streamingTailPosition &&
        isResponding &&
        cached &&
        cached.sourceMessages === previousMessagesRef.current &&
        sameIdentities(cached.dependencies, dependencies)
        ? cached.value
        : getSourcesByTurn(
            messages,
            sourceEntries ?? [],
            workspaceCwd,
            sourceSessionId,
            sourceReferences,
          );
    }, [
      messages,
      sourceEntries,
      workspaceCwd,
      sourceSessionId,
      sourceReferences,
      streamingTailPosition,
      isResponding,
    ]);
    useLayoutEffect(() => {
      // Keep StrictMode replays and abandoned renders out of the cache.
      sourcesByTurnCache.current = {
        sourceMessages: messages,
        dependencies: [
          sourceEntries,
          workspaceCwd,
          sourceSessionId,
          sourceReferences,
        ],
        value: sourcesByTurn,
      };
    }, [
      messages,
      sourceEntries,
      workspaceCwd,
      sourceSessionId,
      sourceReferences,
      sourcesByTurn,
    ]);
    const collapseEnabled = collapseCompletedTurns ?? true;
    const [collapseOverrides, setCollapseOverrides] = useState<
      ReadonlyMap<string, boolean>
    >(() => restoreTurnFolds(messages, sessionReading?.initial));
    const [backgroundRoundOverrides, setBackgroundRoundOverrides] = useState<
      ReadonlyMap<string, boolean>
    >(() => new Map());
    const {
      reset: resetWatch,
      apply: foldWatch,
      expandForAnchor,
      expandContainer,
      renderRow: renderWatch,
    } = watchFixUi.useWatchFixCheckCollapse(
      findDisplayItemIndex,
      findTurnIdForIndex,
      collapseOverrides,
      setCollapseOverrides,
    );
    const chatNoise = useChatNoiseModeFilter({
      sessionKey,
      disabled: disableChatNoiseFilter || transcriptRenderMode === 'document',
      isResponding,
      activeTurnStartedAt,
      pendingApprovalCallId: pendingApproval?.toolCallId ?? null,
      chartRegistry,
    });
    const chatNoiseRef = useRef(chatNoise);
    useLayoutEffect(() => {
      chatNoiseRef.current = chatNoise;
    }, [chatNoise]);
    // Turns kept expanded despite being complete. Two sources: pagination
    // split-turn detection (tail was on screen before the user prompt
    // arrived), and the anchor fallback (a turn collapsed while a history
    // anchor sat on it). Entries persist until the user toggles the turn or
    // the screen is cleared.
    const [paginatedExpandedTurns, setPaginatedExpandedTurns] = useState<
      ReadonlySet<string>
    >(() => new Set());
    // Pending split-turn detection snapshots keyed by load generation: a load
    // can resolve SDK-side before its page commits to the transcript, letting
    // a next load enqueue its own snapshot before the earlier page lands.
    const pendingPaginationTurnCompares = useRef(
      new Map<number, { ids: Set<string>; resolved: boolean }>(),
    );
    const shouldFollow = useRef(true);
    if (frozenViewport) shouldFollow.current = false;
    const followPausedByUserRef = useRef(false);
    const userScrollIntentUntil = useRef(0);
    const userScrollGeneration = useRef(0);
    const lastScrollTop = useRef(0);
    const plainRowHeights = useRef(new Map<string, number>());
    const olderHistoryLoadInFlight = useRef(false);
    const olderHistoryLoadGeneration = useRef(0);
    const scrollCooldown = useRef(false);
    const scrollCooldownCount = useRef(0);
    const locateScrollTimer = useRef<ReturnType<typeof setTimeout> | null>(
      null,
    );
    const pendingBottomFollowAfterCooldown = useRef(false);
    const initialBottomFollowPending = useRef(true);
    const sessionTimelineFrame = useRef<number | null>(null);
    const lastReportedCanScrollToBottom = useRef<boolean | null>(null);
    const didTrackLastUserMsgRef = useRef(false);
    const prevLastUserMsgId = useRef<string | null>(null);
    const pendingNewUserSmoothScroll = useRef(false);
    const prevLoadingTranscript = useRef(loadingTranscript);
    const pendingTranscriptBottomScroll = useRef(Boolean(loadingTranscript));
    const prevBottomOverlayInset = useRef(bottomOverlayInset);
    const prevActiveExecutionKey = useRef<string | null>(null);
    const prevCatchingUp: MutableRefObject<boolean | undefined> =
      useRef(catchingUp);
    const catchingUpRef = useRef(catchingUp);
    const prevHasTailContent = useRef(false);
    const pendingFollowRecheck = useRef(false);
    const pendingFollowRecheckFrame = useRef<number | undefined>(undefined);
    const pendingOverflowFrame = useRef<number | undefined>(undefined);
    catchingUpRef.current = catchingUp;
    const olderHistoryRetryBlocked = useRef(false);
    const olderHistoryAnchorFrame = useRef<number | undefined>(undefined);
    const olderHistoryAnchorWaitFrame = useRef<number | undefined>(undefined);
    const olderHistoryTopCheckFrame = useRef<number | undefined>(undefined);
    const pendingOlderHistoryTopLoad = useRef<number | undefined>(undefined);
    const reloadTranscriptTimer = useRef<number | undefined>(undefined);
    const reloadTranscriptAbort = useRef<AbortController | undefined>(
      undefined,
    );
    const transcriptReloadBaseline = useRef<
      | {
          lastEventId?: number;
        }
      | undefined
    >(undefined);
    const transcriptBlockCountRef = useRef(transcriptBlockCount);
    const transcriptReloadPausedRef = useRef(transcriptReloadPaused);
    transcriptBlockCountRef.current = transcriptBlockCount;
    transcriptReloadPausedRef.current =
      transcriptReloadPaused || frozenViewport;
    const lastUnderfillAutoLoad = useRef<{
      loader: typeof onLoadOlderHistory;
      position: string | number;
      pages: number;
    } | null>(null);
    const beforePrepend = useRef<HistoryPosition | null>(null);
    // /recap pins local messages above the actual paging boundary.
    const historyHead = messages.find(
      (message) => !message?.id.startsWith('local-'),
    )?.id;
    const [olderHistoryAnchor, setOlderHistoryAnchor] = useState<{
      position: HistoryPosition;
      head?: string;
      ready?: () => void;
      messageCount: number;
      virtual: boolean;
      settled: boolean;
      generation: number;
      fallbackKey?: string;
    } | null>(null);
    const restoringOlderHistoryRef = useRef(false);
    restoringOlderHistoryRef.current = olderHistoryAnchor?.virtual === true;
    // A prefetched page may reach the external store before React commits
    // the scroll handler's state. Install the anchor before consuming it.
    useLayoutEffect(() => {
      olderHistoryAnchor?.ready?.();
    }, [olderHistoryAnchor]);
    const mergedMessageCountRef = useRef(mergedMessages.length);
    useLayoutEffect(() => {
      mergedMessageCountRef.current = mergedMessages.length;
    }, [mergedMessages.length]);
    const rawMessagesRef = useRef(messages);
    useLayoutEffect(() => {
      rawMessagesRef.current = messages;
    }, [messages]);
    const [
      suppressOlderHistoryLoadingStatus,
      setSuppressOlderHistoryLoadingStatus,
    ] = useState(false);

    const pendingScrollRef = useRef<LocateFlashTarget | null>(null);
    const cancelBottomScrollRef = useRef<() => void>(() => {});

    // Shared subset of the per-session reset performed by the render-phase
    // session switch below and the /clear effect; each caller keeps its
    // remaining resets at the call site.
    const resetSessionScopedViewState = useCallback(() => {
      plainRowHeights.current.clear();
      lastScrollTop.current = 0;
      cancelBottomScrollRef.current();
      if (pendingFollowRecheckFrame.current !== undefined) {
        window.cancelAnimationFrame(pendingFollowRecheckFrame.current);
        pendingFollowRecheckFrame.current = undefined;
      }
      pendingFollowRecheck.current = false;
      followPausedByUserRef.current = false;
      initialBottomFollowPending.current = true;
      pendingPaginationTurnCompares.current.clear();
      setCollapseOverrides((prev) => (prev.size ? new Map() : prev));
      setBackgroundRoundOverrides((prev) => (prev.size ? new Map() : prev));
      resetWatch();
      setPaginatedExpandedTurns((prev) => (prev.size ? new Set() : prev));
    }, [resetWatch]);

    // Shipped routes either remount this list on a session change or, on the
    // managed route, render an empty transcript first so the /clear leg below
    // also resets; two other render sites pass no `sessionKey` at all. The
    // reset below is the component contract for any consumer that keeps one
    // instance mounted across a `sessionKey` change: block ids are
    // per-session ordinals, so stale keep-open and snapshot entries would
    // collide with the new session's reused ids, and an old anchor would
    // restore the previous session's scroll metrics into the new transcript.
    const [trackedSessionKey, setTrackedSessionKey] = useState(sessionKey);
    if (trackedSessionKey !== sessionKey) {
      setTrackedSessionKey(sessionKey);
      resetSessionScopedViewState();
      olderHistoryLoadGeneration.current += 1;
      olderHistoryLoadInFlight.current = false;
      olderHistoryRetryBlocked.current = false;
      lastUnderfillAutoLoad.current = null;
      setOlderHistoryAnchor(null);
    }

    useEffect(() => {
      if (!hasOlderHistory) {
        olderHistoryRetryBlocked.current = false;
        lastUnderfillAutoLoad.current = null;
      }
    }, [hasOlderHistory]);

    const reportCanScrollToBottom = useCallback(() => {
      const el = containerRef.current;
      const canScrollToBottom =
        !shouldFollow.current &&
        el !== null &&
        el.scrollHeight - el.scrollTop - el.clientHeight > 1;
      if (lastReportedCanScrollToBottom.current === canScrollToBottom) return;
      lastReportedCanScrollToBottom.current = canScrollToBottom;
      onCanScrollToBottomChange?.(canScrollToBottom);
    }, [onCanScrollToBottomChange]);

    const scheduleScrollOverflowReport = useCallback(() => {
      if (pendingOverflowFrame.current !== undefined) {
        window.cancelAnimationFrame(pendingOverflowFrame.current);
      }
      pendingOverflowFrame.current = window.requestAnimationFrame(
        reportCanScrollToBottom,
      );
    }, [reportCanScrollToBottom]);

    const setShouldFollow = useCallback(
      (value: boolean) => {
        if (frozenViewportRef.current) value = false;
        if (shouldFollow.current === value) return;
        shouldFollow.current = value;
        scheduleScrollOverflowReport();
      },
      [scheduleScrollOverflowReport],
    );
    const visibleItemsCache = useRef<
      | {
          sourceMessages: readonly Message[];
          dependencies: readonly unknown[];
          value: DisplayItem[];
          virtualizerItems: DisplayItem[];
        }
      | undefined
    >(undefined);
    const reusedVisibleStreamingTailRef = useRef(false);
    const visibleItems = useMemo(() => {
      reusedVisibleStreamingTailRef.current = false;
      const dependencies = [
        historicalTurns,
        collapseOverrides,
        backgroundRoundOverrides,
        foldWatch,
        deletion?.active,
        isResponding,
        activeTurnStartedAt,
        terminalBackgroundShellTaskIds,
        backgroundSummaryGraceActive,
        latestTurnHasActiveBackgroundAgent,
        unmatchedCompletionGraceExpired,
        orderedSummaryGraceExpired,
        collapseEnabled,
        chartRegistry,
        hideFirstUserMessage,
        firstTurnMetrics,
        includeSubagentToolUsageInMetrics,
        automaticallyExpandedAgentKeys,
        compactMode,
        pendingApproval,
        turnFileChanges,
        turnArtifacts,
        turnScheduledTasks,
        paginatedExpandedTurns,
        chatNoise,
      ] as const;
      const cached = visibleItemsCache.current;
      const currentTail = displayItems.at(streamingTailPosition ?? -1);
      if (
        streamingTailPosition &&
        isResponding &&
        cached &&
        cached.sourceMessages === previousMessagesRef.current &&
        sameIdentities(cached.dependencies, dependencies) &&
        currentTail?.type === 'message' &&
        currentTail.message === mergedMessages.at(streamingTailPosition)
      ) {
        const key = getDisplayItemVirtualKey(currentTail);
        let index = -1;
        for (let i = cached.value.length - 1; i >= 0; i -= 1) {
          if (getDisplayItemVirtualKey(cached.value[i]) === key) {
            index = i;
            break;
          }
        }
        const previousTail = index >= 0 ? cached.value[index] : undefined;
        let value: DisplayItem[] | null = null;
        if (
          previousTail?.type === 'message' &&
          (chatNoise.mode === 'show-all' ||
            currentTail.message.role !== 'tool_group')
        ) {
          value = cached.value.slice();
          value[index] = { ...previousTail, message: currentTail.message };
        } else if (index < 0 && chatNoise.isHiddenStreamingTail(currentTail)) {
          value = cached.value;
        }
        if (value) {
          visibleItemsCache.current = {
            ...cached,
            sourceMessages: messages,
            dependencies,
            value,
          };
          reusedVisibleStreamingTailRef.current = true;
          return value;
        }
      }
      const turnItems = applyTurnCollapse(displayItems, {
        overrides: collapseOverrides,
        isResponding,
        activeTurnStartedAt,
        terminalBackgroundShellTaskIds,
        backgroundSummaryGraceActive,
        waitForUnmatchedAgentCompletions:
          latestTurnHasActiveBackgroundAgent ||
          !unmatchedCompletionGraceExpired,
        waitForOrderedNarration: !orderedSummaryGraceExpired,
        automaticallyExpandedAgentKeys,
        pendingApprovalCallId: pendingApproval?.toolCallId ?? null,
        includeSubagentToolUsageInMetrics,
        paginatedExpanded: historicalTurns
          ? historicalTurns.expanded
          : paginatedExpandedTurns,
        chartRegistry,
        enabled: collapseEnabled,
      });
      const collapsedItems = historicalTurns
        ? turnItems.map((item) => {
            if (
              !('turnCollapse' in item) ||
              !item.turnCollapse ||
              !historicalTurns.edges.has(item.turnCollapse.turnId)
            )
              return item;
            const { turnId, collapsed, hiddenCount } = item.turnCollapse;
            return {
              ...item,
              turnCollapse: { turnId, collapsed, hiddenCount },
            };
          })
        : turnItems;
      let metricsApplied = false;
      const itemsWithMetrics = firstTurnMetrics
        ? collapsedItems.map((item) => {
            if (metricsApplied || item.type !== 'turn_collapse') return item;
            metricsApplied = true;
            return {
              ...item,
              turnCollapse: {
                ...item.turnCollapse,
                ...(firstTurnMetrics.durationMs !== undefined &&
                firstTurnMetrics.durationMs > 0
                  ? { elapsedMs: firstTurnMetrics.durationMs }
                  : {}),
                ...(firstTurnMetrics.inputTokens !== undefined
                  ? { inputTokens: firstTurnMetrics.inputTokens }
                  : {}),
                ...(firstTurnMetrics.outputTokens !== undefined
                  ? { outputTokens: firstTurnMetrics.outputTokens }
                  : {}),
                ...(firstTurnMetrics.cachedTokens !== undefined
                  ? { cachedTokens: firstTurnMetrics.cachedTokens }
                  : {}),
              },
            };
          })
        : collapsedItems;
      const bgOpts = {
        overrides: backgroundRoundOverrides,
        pendingApprovalCallId: pendingApproval?.toolCallId ?? null,
        chartRegistry,
        enabled: collapseEnabled,
      };
      const pinnedItems = applyBackgroundRoundCollapse(
        pinActiveParallelAgentsToTurnEnd(
          itemsWithMetrics,
          automaticallyExpandedAgentKeys,
        ),
        bgOpts,
      );
      const firstUserId = hideFirstUserMessage
        ? mergedMessages.find((message) => message.role === 'user')?.id
        : undefined;
      const watchEnabled = collapseEnabled && !deletion?.active;
      const watchSourceItems =
        watchEnabled && watchFixUi.hasWatchFixTrigger(displayItems)
          ? applyBackgroundRoundCollapse(
              pinActiveParallelAgentsToTurnEnd(
                watchFixUi.preserveTurnCollapseMarkers(
                  displayItems,
                  itemsWithMetrics,
                ),
                automaticallyExpandedAgentKeys,
              ),
              bgOpts,
            )
          : displayItems;
      const watchItems = foldWatch({
        items: pinnedItems,
        sourceItems: watchSourceItems,
        enabled: watchEnabled,
        isResponding,
        pendingApprovalCallId: pendingApproval?.toolCallId ?? null,
        historicalEdgeTurns: historicalTurns?.expanded,
        paginatedExpandedTurns,
        firstUserId,
      });
      const noiseItems = chatNoise.apply(watchItems, displayItems);
      const value = firstUserId
        ? noiseItems.filter(
            (item) =>
              item.type !== 'message' || item.message.id !== firstUserId,
          )
        : noiseItems;
      visibleItemsCache.current = {
        sourceMessages: messages,
        dependencies,
        value,
        virtualizerItems: value,
      };
      return value;
    }, [
      displayItems,
      streamingTailPosition,
      collapseOverrides,
      backgroundRoundOverrides,
      foldWatch,
      deletion?.active,
      isResponding,
      activeTurnStartedAt,
      terminalBackgroundShellTaskIds,
      backgroundSummaryGraceActive,
      latestTurnHasActiveBackgroundAgent,
      unmatchedCompletionGraceExpired,
      orderedSummaryGraceExpired,
      collapseEnabled,
      chartRegistry,
      historicalTurns,
      hideFirstUserMessage,
      firstTurnMetrics,
      includeSubagentToolUsageInMetrics,
      mergedMessages,
      messages,
      automaticallyExpandedAgentKeys,
      compactMode,
      pendingApproval,
      turnFileChanges,
      turnArtifacts,
      turnScheduledTasks,
      paginatedExpandedTurns,
      chatNoise,
    ]);
    const virtualizerItems =
      visibleItemsCache.current?.sourceMessages === messages
        ? visibleItemsCache.current.virtualizerItems
        : visibleItems;
    const hasVisibleRowKey = useCallback(
      (key: string) =>
        virtualizerItems.some(
          (item) => String(getDisplayItemVirtualKey(item)) === key,
        ),
      [virtualizerItems],
    );
    const visibleTurnIdsCache = useRef<
      | {
          length: number;
          value: Array<string | null>;
        }
      | undefined
    >(undefined);
    const visibleTurnIdByDisplayIndex = useMemo(() => {
      if (
        reusedVisibleStreamingTailRef.current &&
        visibleTurnIdsCache.current?.length === visibleItems.length
      ) {
        return visibleTurnIdsCache.current.value;
      }
      const value = getTurnIdByDisplayIndex(visibleItems);
      visibleTurnIdsCache.current = { length: visibleItems.length, value };
      return value;
    }, [visibleItems]);

    const hasEnoughSessionTimelineEntries =
      sessionTimelineEntries.length >= SESSION_TIMELINE_MIN_VISIBLE_ENTRIES;

    // ── Scroll-follow state ──────────────────────────────────────────────
    //
    // The scroll behavior follows 6 rules:
    //
    //   1. Default follow-bottom — while the user is looking at the bottom,
    //      new content (streaming tokens, tool cards expanding, approval
    //      cards appearing, any height change) keeps the viewport pinned
    //      to the latest output.
    //
    //   2. Scroll-up pauses follow — if the user scrolls up, the page
    //      assumes they want to read history and stops auto-scrolling.
    //      Even if the model is still streaming, the viewport stays put.
    //
    //   3. Scroll-back-to-bottom resumes — when the user scrolls back
    //      near the bottom (within FOLLOW_BOTTOM_THRESHOLD_PX), follow mode
    //      re-engages
    //      and new content resumes sticking.
    //
    //   4. New message resets follow — after the user sends a message,
    //      follow mode is forced on so the model's reply scrolls in
    //      naturally.
    //
    //   5. Session restore / reconnect — during history replay
    //      (`catchingUp === true`), all auto-scrolling is suppressed to
    //      avoid fighting the rapidly replaying transcript. Once replay
    //      finishes (`catchingUp` flips to falsy), scroll to the bottom
    //      unless the user paused follow to read earlier content.
    //
    //   6. Short content — if the content doesn't overflow the container
    //      (no scrollbar), scrollToBottom is a no-op. This avoids a
    //      visual flash when the model just started replying with a
    //      short first chunk.
    //
    //   - `shouldFollow`      — whether auto-scroll is active
    //   - `lastScrollTop`     — previous scrollTop for direction detection
    //   - `prevLastUserMsgId` — tracks when a new user message appears
    //   - `prevCatchingUp`    — tracks the catchingUp → ready transition
    // ─────────────────────────────────────────────────────────────────────

    const hasTailContent = tailContent !== undefined && tailContent !== null;
    const hasTranscriptItems = messages.length > 0 || hasTailContent;
    const hasTranscriptItemsRef = useRef(hasTranscriptItems);
    hasTranscriptItemsRef.current = hasTranscriptItems;
    const hasHeader = !!welcomeHeader;
    const headerOffset = hasHeader ? 1 : 0;
    const tailContentIndex = headerOffset + visibleItems.length;
    const totalCount = tailContentIndex + (hasTailContent ? 1 : 0);
    const isEmpty = totalCount === 0;
    const showLoadingSkeleton =
      loadingTranscript || (loadingOlderHistory && isEmpty);
    const uncollapsedTotalCount =
      headerOffset + displayItems.length + (hasTailContent ? 1 : 0);
    const useVirtualScroll = shouldUseVirtualScroll(
      uncollapsedTotalCount,
      virtualScrollThreshold,
    );
    const getScrollElement = useCallback((): HTMLElement | null => {
      return containerRef.current;
    }, []);

    const recheckFollowFromScrollGeometry = useCallback(() => {
      const el = containerRef.current;
      if (!el) return;
      const distanceFromBottom =
        el.scrollHeight - el.scrollTop - el.clientHeight;
      const isNearBottom = distanceFromBottom < FOLLOW_BOTTOM_THRESHOLD_PX;
      followPausedByUserRef.current = !isNearBottom;
      setShouldFollow(isNearBottom);
      scheduleScrollOverflowReport();
    }, [scheduleScrollOverflowReport, setShouldFollow]);

    const markUserScrollIntent = useCallback(() => {
      // A pending restore settle must not yank the viewport back down once the
      // user has taken over the scroll position.
      cancelBottomScrollRef.current();
      userScrollIntentUntil.current = Date.now() + 1000;
      userScrollGeneration.current += 1;
    }, []);

    const cancelTranscriptReloadTimer = useCallback(() => {
      if (reloadTranscriptTimer.current !== undefined) {
        window.clearTimeout(reloadTranscriptTimer.current);
        reloadTranscriptTimer.current = undefined;
      }
    }, []);

    const cancelTranscriptReload = useCallback(() => {
      cancelTranscriptReloadTimer();
      reloadTranscriptAbort.current?.abort();
      reloadTranscriptAbort.current = undefined;
    }, [cancelTranscriptReloadTimer]);

    const scheduleTranscriptReload = useCallback(() => {
      cancelTranscriptReloadTimer();
      const baseline = transcriptReloadBaseline.current;
      if (baseline) {
        const lastEventId = transcriptActivity?.getSnapshot().lastEventId;
        if (lastEventId === baseline.lastEventId) return;
        transcriptReloadBaseline.current = undefined;
      }
      if (
        !onReloadTranscript ||
        reloadTranscriptAbort.current !== undefined ||
        followPausedByUserRef.current ||
        transcriptReloadPausedRef.current ||
        transcriptBlockCountRef.current <= WEB_SHELL_TRANSCRIPT_RELOAD_BLOCKS
      ) {
        return;
      }
      reloadTranscriptTimer.current = window.setTimeout(() => {
        reloadTranscriptTimer.current = undefined;
        if (
          transcriptReloadPausedRef.current ||
          followPausedByUserRef.current ||
          transcriptBlockCountRef.current <= WEB_SHELL_TRANSCRIPT_RELOAD_BLOCKS
        ) {
          return;
        }
        const el = containerRef.current;
        if (!el) return;
        const distanceFromBottom =
          el.scrollHeight - el.scrollTop - el.clientHeight;
        if (distanceFromBottom >= FOLLOW_BOTTOM_THRESHOLD_PX) return;
        const controller = new AbortController();
        reloadTranscriptAbort.current = controller;
        void onReloadTranscript(controller.signal)
          .then(() => {
            if (controller.signal.aborted) return;
            const snapshot = transcriptActivity?.getSnapshot();
            transcriptReloadBaseline.current = {
              ...(snapshot?.lastEventId !== undefined
                ? { lastEventId: snapshot.lastEventId }
                : {}),
            };
          })
          .catch((error: unknown) => {
            if (!(error instanceof Error && error.name === 'AbortError')) {
              console.warn('[MessageList] transcript reload failed:', error);
            }
          })
          .finally(() => {
            if (reloadTranscriptAbort.current === controller) {
              reloadTranscriptAbort.current = undefined;
            }
          });
      }, RELOAD_TRANSCRIPT_DELAY_MS);
    }, [cancelTranscriptReloadTimer, onReloadTranscript, transcriptActivity]);

    useEffect(() => {
      transcriptReloadBaseline.current = undefined;
    }, [transcriptActivity]);

    useEffect(() => {
      if (!transcriptActivity) return cancelTranscriptReload;
      let lastEventId = transcriptActivity.getSnapshot().lastEventId;
      const unsubscribe = transcriptActivity.subscribe(() => {
        const nextLastEventId = transcriptActivity.getSnapshot().lastEventId;
        if (nextLastEventId === lastEventId) return;
        lastEventId = nextLastEventId;
        scheduleTranscriptReload();
      });
      return () => {
        unsubscribe();
        cancelTranscriptReload();
      };
    }, [transcriptActivity, scheduleTranscriptReload, cancelTranscriptReload]);

    useEffect(() => {
      if (transcriptReloadPaused) {
        cancelTranscriptReload();
        return;
      }
      scheduleTranscriptReload();
    }, [
      cancelTranscriptReload,
      transcriptReloadPaused,
      scheduleTranscriptReload,
      transcriptBlockCount,
    ]);

    const scheduleFollowRecheck = useCallback(() => {
      pendingFollowRecheck.current = true;
      if (pendingFollowRecheckFrame.current !== undefined) {
        window.cancelAnimationFrame(pendingFollowRecheckFrame.current);
      }
      pendingFollowRecheckFrame.current = window.requestAnimationFrame(() => {
        pendingFollowRecheck.current = false;
        pendingFollowRecheckFrame.current = undefined;
        recheckFollowFromScrollGeometry();
      });
    }, [recheckFollowFromScrollGeometry]);

    useEffect(
      () => () => {
        if (pendingFollowRecheckFrame.current !== undefined) {
          window.cancelAnimationFrame(pendingFollowRecheckFrame.current);
        }
        if (pendingOverflowFrame.current !== undefined) {
          window.cancelAnimationFrame(pendingOverflowFrame.current);
        }
        if (olderHistoryAnchorFrame.current !== undefined) {
          window.cancelAnimationFrame(olderHistoryAnchorFrame.current);
        }
        if (olderHistoryAnchorWaitFrame.current !== undefined) {
          window.cancelAnimationFrame(olderHistoryAnchorWaitFrame.current);
        }
        if (olderHistoryTopCheckFrame.current !== undefined) {
          window.cancelAnimationFrame(olderHistoryTopCheckFrame.current);
        }
        cancelTranscriptReload();
      },
      [cancelTranscriptReload],
    );

    const handleToggleCollapse = useCallback(
      (turnId: string, nextExpanded: boolean) => {
        // Commit the rows with the click so the follow check sees the new layout.
        followPausedByUserRef.current = true;
        setShouldFollow(false);
        setPaginatedExpandedTurns((prev) => {
          if (!prev.has(turnId)) return prev;
          const next = new Set(prev);
          next.delete(turnId);
          return next;
        });
        setCollapseOverrides((prev) => new Map(prev).set(turnId, nextExpanded));
        scheduleFollowRecheck();
      },
      [scheduleFollowRecheck, setShouldFollow],
    );

    const handleToggleBackgroundRoundCollapse = useCallback(
      (
        groupId: string,
        nextExpanded: boolean,
        markerIds: readonly string[] = [],
      ) => {
        const el = containerRef.current;
        if (!el || el.scrollHeight > el.clientHeight + 1) {
          followPausedByUserRef.current = true;
          setShouldFollow(false);
        }
        scheduleFollowRecheck();
        setBackgroundRoundOverrides((prev) => {
          const next = new Map(prev);
          for (const id of markerIds) {
            if (id !== groupId) next.delete(id);
          }
          next.set(groupId, nextExpanded);
          return next;
        });
      },
      [scheduleFollowRecheck, setShouldFollow],
    );

    const handleDisclosureClickCapture = useCallback(
      (event: ReactMouseEvent<HTMLDivElement>) => {
        const target = event.target;
        if (!(target instanceof HTMLElement)) return;
        if (!target.closest('[aria-expanded], summary')) return;
        followPausedByUserRef.current = true;
        setShouldFollow(false);
        scheduleFollowRecheck();
      },
      [scheduleFollowRecheck, setShouldFollow],
    );

    const getItemKey = useCallback(
      (index: number) => {
        if (hasHeader && index === HEADER_INDEX) return 'slot:header';
        if (hasTailContent && index === tailContentIndex) {
          return `slot:tail:${tailKey}`;
        }
        const item = virtualizerItems[index - headerOffset];
        return item ? getDisplayItemVirtualKey(item) : `slot:row:${index}`;
      },
      [
        hasHeader,
        hasTailContent,
        tailContentIndex,
        tailKey,
        virtualizerItems,
        headerOffset,
      ],
    );
    const estimateItemSize = useCallback(
      (index: number) => {
        const measured = plainRowHeights.current.get(getItemKey(index));
        if (measured !== undefined) return measured;
        if (hasHeader && index === HEADER_INDEX) return ESTIMATE_HEADER;
        if (hasTailContent && index === tailContentIndex) return ESTIMATE_TAIL;
        const item = virtualizerItems[index - headerOffset];
        if (item && watchFixUi.isStatusCollapseType(item.type)) {
          return ESTIMATE_TURN_COLLAPSE;
        }
        return ESTIMATE_MESSAGE;
      },
      [
        getItemKey,
        hasHeader,
        hasTailContent,
        headerOffset,
        tailContentIndex,
        virtualizerItems,
      ],
    );

    const releaseScrollCooldown = useCallback(
      (generation: number) => {
        if (scrollCooldownCount.current !== generation) return;
        scrollCooldown.current = false;
        if (!pendingBottomFollowAfterCooldown.current) return;
        pendingBottomFollowAfterCooldown.current = false;
        if (
          catchingUpRef.current ||
          followPausedByUserRef.current ||
          frozenViewportRef.current ||
          !hasTranscriptItemsRef.current
        ) {
          return;
        }
        const el = getScrollElement();
        if (!el) return;
        const height = el.scrollHeight;
        const bottom = height - el.clientHeight;
        if (bottom <= 0) return;
        lastScrollTop.current = bottom;
        if (Math.abs(el.scrollTop - bottom) <= 1) return;
        setShouldFollow(true);
        el.scrollTop = height;
        scheduleScrollOverflowReport();
        reportCanScrollToBottom();
      },
      [
        getScrollElement,
        reportCanScrollToBottom,
        scheduleScrollOverflowReport,
        setShouldFollow,
      ],
    );

    // Rule 6: skip if content doesn't overflow (no scrollbar).
    const scrollToBottom = useCallback(
      (behavior: ScrollBehavior = 'auto') => {
        if (frozenViewportRef.current) return;
        const el = getScrollElement();
        if (!el) return;
        const scrollHeight = el.scrollHeight;
        const bottom = scrollHeight - el.clientHeight;
        if (bottom <= 0) return;
        const effectiveBehavior = resolveScrollBehavior(behavior);
        if (
          effectiveBehavior === 'auto' &&
          Math.abs(el.scrollTop - bottom) <= 1
        ) {
          lastScrollTop.current = bottom;
          return;
        }
        pendingBottomFollowAfterCooldown.current = false;
        scrollCooldownCount.current += 1;
        const gen = scrollCooldownCount.current;
        scrollCooldown.current = true;
        if (effectiveBehavior === 'smooth') {
          el.scrollTo({ top: scrollHeight, behavior: effectiveBehavior });
        } else {
          el.scrollTop = scrollHeight;
        }
        scheduleScrollOverflowReport();
        lastScrollTop.current = bottom;
        reportCanScrollToBottom();
        const releaseCooldown = () => releaseScrollCooldown(gen);
        if (effectiveBehavior === 'smooth') {
          setTimeout(releaseCooldown, 350);
        } else {
          requestAnimationFrame(releaseCooldown);
        }
      },
      [
        getScrollElement,
        releaseScrollCooldown,
        reportCanScrollToBottom,
        scheduleScrollOverflowReport,
      ],
    );

    const discardOlderHistoryAnchor = useCallback(() => {
      olderHistoryLoadGeneration.current += 1;
      olderHistoryLoadInFlight.current = false;
      pendingOlderHistoryTopLoad.current = undefined;
      setSuppressOlderHistoryLoadingStatus(false);
      setOlderHistoryAnchor(null);
    }, []);

    const resumeBottomFollow = useCallback(
      (behavior: ScrollBehavior = 'smooth') => {
        // A pending page can still prepend its messages after explicit
        // navigation, but must not restore the position we just left.
        discardOlderHistoryAnchor();
        followPausedByUserRef.current = false;
        setShouldFollow(true);
        scrollToBottom(behavior);
      },
      [discardOlderHistoryAnchor, scrollToBottom, setShouldFollow],
    );

    const {
      cancel: cancelTranscriptBottomScrollFrames,
      schedule: scheduleTranscriptBottomScrollSettle,
    } = useTranscriptBottomScrollSettle({
      catchingUpRef,
      followPausedByUserRef,
      hasPendingScroll: () => pendingScrollRef.current !== null,
      setShouldFollow,
      scrollToBottom,
    });
    cancelBottomScrollRef.current = cancelTranscriptBottomScrollFrames;

    const pauseForReading = useCallback(() => {
      cancelTranscriptBottomScrollFrames();
      pendingTranscriptBottomScroll.current = false;
      initialBottomFollowPending.current = false;
      followPausedByUserRef.current = true;
      setShouldFollow(false);
    }, [cancelTranscriptBottomScrollFrames, setShouldFollow]);
    const initialReading = useSessionReading(
      sessionReading,
      containerRef,
      messages,
      collapseOverrides,
      userScrollGeneration,
      pauseForReading,
      (id) => {
        const index = findDisplayItemIndex(visibleItems, id);
        return index < 0 ? -1 : index + headerOffset;
      },
      estimateItemSize,
    );
    // TanStack otherwise starts at zero when enabled on an existing list.
    // Reuse the plain rows' sizes so the same offset still identifies the
    // same content, including when the reader is halfway through a table.
    const virtualScrollActive = useRef(useVirtualScroll);
    const prepended =
      !!olderHistoryAnchor && historyHead !== olderHistoryAnchor.head;
    const pagePosition = prepended
      ? olderHistoryAnchor.position
      : historicalAnchor?.current?.position;
    const historyRowIndex = useMemo(() => {
      if (!useVirtualScroll || !pagePosition) return -1;
      const keys = new Set(pagePosition.rows.map((row) => row.key));
      const index = virtualizerItems.findIndex((item) =>
        keys.has(getDisplayItemVirtualKey(item)),
      );
      return index < 0 ? -1 : index + headerOffset;
    }, [useVirtualScroll, pagePosition, virtualizerItems, headerOffset]);
    const virtualizer = useVirtualizer({
      ...initialReading,
      initialOffset: () =>
        plainRowHeights.current.size
          ? lastScrollTop.current
          : (initialReading?.initialOffset ?? 0),
      count: totalCount,
      enabled: useVirtualScroll,
      getScrollElement,
      getItemKey,
      estimateSize: estimateItemSize,
      measureElement: (element, entry, instance) => {
        if (
          entry ||
          !shouldFollow.current ||
          olderHistoryLoadInFlight.current ||
          restoringOlderHistoryRef.current ||
          frozenViewportRef.current ||
          !element.ownerDocument.defaultView?.ResizeObserver
        ) {
          return measureVirtualElement(element, entry, instance);
        }
        // When following the tail, let the observer measure newly mounted
        // rows after layout instead of reading each height during commit.
        const index = instance.indexFromElement(element);
        return (
          instance.itemSizeCache.get(getItemKey(index)) ??
          estimateItemSize(index)
        );
      },
      overscan,
      ...(historyRowIndex >= 0
        ? {
            rangeExtractor: (range) =>
              historyRange(
                range,
                historicalAnchor && !historicalAnchor.current?.position
                  ? -1
                  : historyRowIndex,
              ),
          }
        : {}),
      anchorTo: 'end',
      useFlushSync: false,
      useAnimationFrameWithResizeObserver: true,
      directDomUpdates: true,
    });
    useLayoutEffect(() => {
      const entering = useVirtualScroll && !virtualScrollActive.current;
      if (!useVirtualScroll && virtualScrollActive.current) {
        plainRowHeights.current.clear();
      }
      virtualScrollActive.current = useVirtualScroll;
      if (
        entering &&
        !catchingUp &&
        !followPausedByUserRef.current &&
        shouldFollow.current &&
        !pendingScrollRef.current &&
        !olderHistoryLoadInFlight.current
      ) {
        scrollToBottom();
      }
    }, [useVirtualScroll, catchingUp, scrollToBottom]);
    const measureVirtualRow = useCallback(
      (node: HTMLDivElement | null) => {
        virtualizer.measureElement(node);
        if (
          !node ||
          (!pagePosition &&
            !olderHistoryLoadInFlight.current &&
            !restoringOlderHistoryRef.current)
        )
          return;
        const index = Number(node.dataset.index);
        if (
          Number.isFinite(index) &&
          (historicalAnchor?.current?.position ||
            !virtualizer.itemSizeCache.has(getItemKey(index)))
        ) {
          virtualizer.resizeItem(index, node.offsetHeight);
        }
      },
      [getItemKey, pagePosition, virtualizer, historicalAnchor],
    );
    useLayoutEffect(() => {
      if (
        !olderHistoryAnchor ||
        olderHistoryAnchor.generation !== olderHistoryLoadGeneration.current
      )
        return;
      const current = containerRef.current;
      const position = beforePrepend.current ?? olderHistoryAnchor.position;
      const { rows } = position;
      const firstRow = rows[0];
      if (firstRow && !hasVisibleRowKey(firstRow.key)) {
        // The anchor row can vanish because its turn collapsed while the page
        // was loading (a turn completed by pagination). Re-expand that turn so
        // the anchor can be restored instead of dropping the reader's position.
        const anchorTurnId = turnIdOfMessageRow(
          rawMessagesRef.current,
          firstRow.key,
        );
        if (
          anchorTurnId !== undefined &&
          isTurnCollapsedInVisibleItems(visibleItems, anchorTurnId)
        ) {
          // Re-expanding only helps when it can actually take effect: an
          // explicit user collapse override wins over the keep-open, and a
          // turn already marked keep-open yet still hidden cannot be helped.
          // Fall through and drop the anchor in those cases, or pagination
          // state stays pinned in-flight forever (every later load bails at
          // the in-flight guard).
          if (
            collapseOverrides.get(anchorTurnId) !== false &&
            !paginatedExpandedTurns.has(anchorTurnId)
          ) {
            setPaginatedExpandedTurns((prev) =>
              prev.has(anchorTurnId) ? prev : new Set(prev).add(anchorTurnId),
            );
            setOlderHistoryAnchor((anchor) =>
              anchor
                ? { ...anchor, fallbackKey: `msg:${anchorTurnId}` }
                : anchor,
            );
            return;
          }
          discardOlderHistoryAnchor();
          return;
        }
        // Or the anchor row vanished because the prepended page grew a
        // background-round run past MIN_FOLDED_BACKGROUND_ROUNDS and folded
        // the anchor into a newly-collapsed group. Re-expand that group unless
        // the user explicitly collapsed it so the reader's position holds.
        if (firstRow.key.startsWith('msg:')) {
          const anchorMsgId = firstRow.key.slice('msg:'.length);
          const collapsedBgGroupId = findCollapsedBackgroundRoundGroupId(
            visibleItems,
            anchorMsgId,
          );
          if (
            collapsedBgGroupId &&
            backgroundRoundOverrides.get(collapsedBgGroupId) !== false
          ) {
            setBackgroundRoundOverrides((prev) => {
              if (prev.get(collapsedBgGroupId) === true) return prev;
              const next = new Map(prev);
              next.set(collapsedBgGroupId, true);
              return next;
            });
            return;
          }
          if (expandForAnchor(visibleItems, anchorMsgId)) return;
        }
        if (
          !rows.slice(1).some((row) => hasVisibleRowKey(row.key)) &&
          !(
            olderHistoryAnchor.fallbackKey &&
            hasVisibleRowKey(olderHistoryAnchor.fallbackKey)
          )
        ) {
          discardOlderHistoryAnchor();
          return;
        }
      }
      if (!olderHistoryAnchor.settled && !prepended) return;
      if (!current) {
        olderHistoryLoadInFlight.current = false;
        setOlderHistoryAnchor(null);
        return;
      }
      const unchanged =
        !prepended &&
        (olderHistoryAnchor.virtual
          ? mergedMessages.length === olderHistoryAnchor.messageCount
          : current.scrollHeight === position.scrollHeight);
      if (unchanged) {
        olderHistoryLoadInFlight.current = false;
        if (olderHistoryAnchorFrame.current !== undefined) return;
        // The loader can resolve before the parent commits prepended messages.
        // Keep the anchor through a bounded frame grace instead of clearing it
        // after one busy frame.
        let remainingFrames = OLDER_HISTORY_ANCHOR_WAIT_FRAMES;
        const waitForPrepend = () => {
          olderHistoryAnchorFrame.current = undefined;
          if (
            olderHistoryAnchor.generation !== olderHistoryLoadGeneration.current
          ) {
            return;
          }
          if (
            mergedMessageCountRef.current !== olderHistoryAnchor.messageCount
          ) {
            return;
          }
          remainingFrames -= 1;
          if (remainingFrames > 0) {
            olderHistoryAnchorFrame.current =
              requestAnimationFrame(waitForPrepend);
            return;
          }
          setOlderHistoryAnchor((anchor) =>
            anchor === olderHistoryAnchor ? null : anchor,
          );
        };
        olderHistoryAnchorFrame.current = requestAnimationFrame(waitForPrepend);
        return;
      }
      if (olderHistoryAnchorFrame.current !== undefined) {
        cancelAnimationFrame(olderHistoryAnchorFrame.current);
        olderHistoryAnchorFrame.current = undefined;
      }
      restoreHistoryPosition(current, position, olderHistoryAnchor.fallbackKey);
      if (!olderHistoryAnchor.settled) return;
      if (
        useVirtualScroll &&
        historyRowIndex >= 0 &&
        Math.abs(current.scrollTop - (virtualizer.scrollOffset ?? 0)) > 1
      ) {
        olderHistoryAnchorFrame.current = requestAnimationFrame(() => {
          olderHistoryAnchorFrame.current = undefined;
          if (
            olderHistoryAnchor.generation !== olderHistoryLoadGeneration.current
          )
            return;
          olderHistoryLoadInFlight.current = false;
          setOlderHistoryAnchor(null);
        });
        return;
      }
      olderHistoryLoadInFlight.current = false;
      setOlderHistoryAnchor(null);
    }, [
      discardOlderHistoryAnchor,
      hasVisibleRowKey,
      prepended,
      historyRowIndex,
      useVirtualScroll,
      virtualizer,
      mergedMessages.length,
      olderHistoryAnchor,
      visibleItems,
      collapseOverrides,
      backgroundRoundOverrides,
      expandForAnchor,
      paginatedExpandedTurns,
    ]);
    const virtualItems = virtualizer.getVirtualItems();
    const totalVirtualSize = virtualizer.getTotalSize();
    const sessionTimelineRangeState = useRef<{
      entryIndexById: ReadonlyMap<string, number>;
      headerOffset: number;
      isVisible: boolean;
      turnIdByDisplayIndex: readonly (string | null)[];
      visibleItems: readonly DisplayItem[];
    }>({
      entryIndexById: new Map(),
      headerOffset: 0,
      isVisible: false,
      turnIdByDisplayIndex: [],
      visibleItems: [],
    });
    sessionTimelineRangeState.current = {
      entryIndexById: sessionTimelineEntryIndexById,
      headerOffset,
      isVisible: isSessionTimelineVisible,
      turnIdByDisplayIndex: visibleTurnIdByDisplayIndex,
      visibleItems,
    };

    const updateSessionTimelineRange = useCallback(() => {
      const el = getScrollElement();
      const state = sessionTimelineRangeState.current;
      if (!el || !state.isVisible || state.entryIndexById.size === 0) {
        setSessionTimelineRange((prev) => (prev === null ? prev : null));
        return;
      }

      const viewportRect = el.getBoundingClientRect();
      const viewportTop = viewportRect.top;
      const viewportBottom = viewportRect.bottom;
      const viewportCenter = viewportTop + (viewportBottom - viewportTop) / 2;
      const visibleItemIndexes: number[] = [];
      let currentItemIndex: number | null = null;
      let closestDistance = Number.POSITIVE_INFINITY;

      el.querySelectorAll<HTMLElement>('[data-index]').forEach((row) => {
        const rawIndex = row.dataset.index;
        if (rawIndex === undefined) return;
        const rowIndex = Number(rawIndex);
        if (!Number.isFinite(rowIndex)) return;
        const visibleItemIndex = rowIndex - state.headerOffset;
        if (
          visibleItemIndex < 0 ||
          visibleItemIndex >= state.visibleItems.length
        ) {
          return;
        }

        const rowRect = row.getBoundingClientRect();
        if (rowRect.bottom < viewportTop || rowRect.top > viewportBottom) {
          return;
        }

        visibleItemIndexes.push(visibleItemIndex);
        const rowCenter = rowRect.top + (rowRect.bottom - rowRect.top) / 2;
        const distance = Math.abs(rowCenter - viewportCenter);
        if (distance < closestDistance) {
          closestDistance = distance;
          currentItemIndex = visibleItemIndex;
        }
      });

      const next = getSessionTimelineRangeForIndexes(
        state.visibleItems,
        visibleItemIndexes,
        state.entryIndexById,
        currentItemIndex,
        state.turnIdByDisplayIndex,
      );
      setSessionTimelineRange((prev) => {
        if (
          prev?.startIndex === next?.startIndex &&
          prev?.endIndex === next?.endIndex &&
          prev?.currentIndex === next?.currentIndex
        ) {
          return prev;
        }
        return next;
      });
    }, [getScrollElement]);

    const scheduleSessionTimelineRangeUpdate = useCallback(() => {
      if (sessionTimelineFrame.current !== null) {
        cancelAnimationFrame(sessionTimelineFrame.current);
      }
      sessionTimelineFrame.current = requestAnimationFrame(() => {
        sessionTimelineFrame.current = null;
        updateSessionTimelineRange();
      });
    }, [updateSessionTimelineRange]);

    useEffect(
      () => () => {
        if (locateScrollTimer.current !== null) {
          clearTimeout(locateScrollTimer.current);
          locateScrollTimer.current = null;
        }
        if (sessionTimelineFrame.current !== null) {
          cancelAnimationFrame(sessionTimelineFrame.current);
          sessionTimelineFrame.current = null;
        }
      },
      [],
    );

    useEffect(() => {
      scheduleSessionTimelineRangeUpdate();
    }, [
      scheduleSessionTimelineRangeUpdate,
      totalCount,
      totalVirtualSize,
      useVirtualScroll,
      virtualItems.length,
      isSessionTimelineVisible,
    ]);

    const { flashTarget, flashMessage } = useMessageLocate({
      containerRef,
      frozenViewportRef,
      scrollGeneration: scrollCooldownCount,
      userScrollGeneration,
      useVirtualScroll,
      virtualItems,
      virtualizer,
    });

    const beginLocateScroll = useCallback(() => {
      // Explicit navigation away from the tail — pause follow so the
      // auto-scroll driver doesn't yank the viewport straight back down,
      // and engage the same cooldown scrollToBottom uses so the scroll
      // events this triggers short-circuit handleScroll. Without it, Rule 3
      // (near-bottom → resume follow) would re-enable follow whenever the
      // target sits near the bottom, and the next streaming height change
      // would pull the viewport back to the tail.
      cancelTranscriptBottomScrollFrames();
      pendingTranscriptBottomScroll.current = false;
      initialBottomFollowPending.current = false;
      followPausedByUserRef.current = true;
      setShouldFollow(false);
      scrollCooldownCount.current += 1;
      const gen = scrollCooldownCount.current;
      scrollCooldown.current = true;
      return gen;
    }, [cancelTranscriptBottomScrollFrames, setShouldFollow]);

    const scheduleLocateRelease = useCallback(
      (gen: number) => {
        // Release once the scroll has settled (the virtualizer may re-scroll
        // a frame or two later after measuring the target row). An instant
        // (non-smooth) scroll keeps that cooldown window short and
        // deterministic.
        if (locateScrollTimer.current !== null) {
          clearTimeout(locateScrollTimer.current);
        }
        locateScrollTimer.current = setTimeout(() => {
          locateScrollTimer.current = null;
          if (scrollCooldownCount.current === gen) {
            releaseScrollCooldown(gen);
            scheduleSessionTimelineRangeUpdate();
            scheduleScrollOverflowReport();
          }
        }, 150);
      },
      [
        releaseScrollCooldown,
        scheduleSessionTimelineRangeUpdate,
        scheduleScrollOverflowReport,
      ],
    );

    // A tool group expands in place and scrolls its own row into view, so it
    // pauses tail follow before the height change lands.
    const pauseFollowForToolReveal = useCallback(() => {
      const gen = beginLocateScroll();
      scheduleLocateRelease(gen);
    }, [beginLocateScroll, scheduleLocateRelease]);

    // Scroll a visible row to center and flash the target message inside it.
    const performScrollToRow = useCallback(
      (rowIndex: number, target: LocateFlashTarget) => {
        const gen = beginLocateScroll();
        const userGen = userScrollGeneration.current;
        if (useVirtualScroll) {
          if (frozenViewportRef.current) {
            // The viewport restores its own pixel anchor; index reconciliation
            // would keep recentering it after a later user scroll.
            const offset = virtualizer.getOffsetForIndex(rowIndex, 'center');
            if (offset && containerRef.current)
              containerRef.current.scrollTop = offset[0];
          } else {
            virtualizer.scrollToIndex(rowIndex, { align: 'center' });
          }
        } else {
          containerRef.current
            ?.querySelector(`[data-index="${rowIndex}"]`)
            ?.scrollIntoView({ block: 'center' });
        }
        scheduleLocateRelease(gen);
        if (!target.passive)
          flashMessage(target, getItemKey(rowIndex), gen, userGen);
      },
      [
        useVirtualScroll,
        virtualizer,
        getItemKey,
        flashMessage,
        beginLocateScroll,
        scheduleLocateRelease,
      ],
    );

    const scrollToMessageState = useRef<{
      visibleItems: readonly DisplayItem[];
      displayItems: readonly DisplayItem[];
      headerOffset: number;
      performScrollToRow: (rowIndex: number, target: LocateFlashTarget) => void;
    }>({
      visibleItems: [],
      displayItems: [],
      headerOffset: 0,
      performScrollToRow: () => {},
    });
    scrollToMessageState.current = {
      visibleItems,
      displayItems,
      headerOffset,
      performScrollToRow,
    };

    // A scroll target that currently sits inside a collapsed turn: expand the
    // turn, then finish the scroll once its rows materialize in `visibleItems`.
    const scrollToMessage = useCallback(
      (
        messageId: string,
        callId?: string,
        searchMatch?: ConversationSearchMatch,
        records?: readonly string[],
        passive = false,
      ): boolean => {
        const { visibleItems, displayItems, headerOffset, performScrollToRow } =
          scrollToMessageState.current;
        const target = { messageId, callId, searchMatch, records, passive };
        const { isTargetVisible, revealTarget } = chatNoiseRef.current;
        const visibleIndex = findDisplayItemIndex(
          visibleItems,
          messageId,
          callId,
          records,
        );
        if (
          visibleIndex >= 0 &&
          isTargetVisible(visibleItems, target, displayItems)
        ) {
          pendingScrollRef.current = null;
          performScrollToRow(visibleIndex + headerOffset, target);
          return true;
        }
        const deferLocate = () => {
          cancelTranscriptBottomScrollFrames();
          pendingTranscriptBottomScroll.current = false;
          initialBottomFollowPending.current = false;
          followPausedByUserRef.current = true;
          setShouldFollow(false);
          pendingScrollRef.current = target;
          return true;
        };
        const noiseRevealed = revealTarget(target, displayItems);
        // Not on screen — it may sit inside a collapsed background-round group
        // or a collapsed turn. Expand whichever container hides it and defer
        // the scroll until the row materializes.
        const collapsedBgGroupId = findCollapsedBackgroundRoundGroupId(
          visibleItems,
          messageId,
          callId,
          records,
          displayItems,
        );
        if (
          expandContainer(
            visibleItems,
            target,
            displayItems,
            collapsedBgGroupId,
            setBackgroundRoundOverrides,
            setCollapseOverrides,
          )
        ) {
          return deferLocate();
        }
        const fullIndex = findDisplayItemIndex(
          displayItems,
          messageId,
          callId,
          records,
        );
        if (fullIndex < 0) return false;
        const turnId = findTurnIdForIndex(displayItems, fullIndex);
        if (!turnId) return noiseRevealed ? deferLocate() : false;
        // Expanding the turn cannot reveal a row a collapsed background
        // round still hides; reporting success would arm a stale pending
        // scroll that yanks the viewport later.
        const hiddenByRound = visibleItems.some(
          (item) =>
            item.type === 'background_round_collapse' &&
            item.backgroundRoundCollapse.collapsed &&
            ((item.backgroundRoundCollapse.hiddenMessageIdSet.has(messageId) &&
              hiddenRecordsMatch(
                item.backgroundRoundCollapse.hiddenMessageIdSet,
                records,
                displayItems,
              )) ||
              (!!callId &&
                item.backgroundRoundCollapse.hiddenToolCallIdSet.has(callId) &&
                hiddenRecordsMatch(
                  item.backgroundRoundCollapse.hiddenMessageIdSet,
                  records,
                  displayItems,
                ))),
        );
        if (hiddenByRound && !noiseRevealed) return false;
        setCollapseOverrides((prev) => {
          if (prev.get(turnId) === true) return prev;
          const next = new Map(prev);
          next.set(turnId, true);
          return next;
        });
        return deferLocate();
      },
      [cancelTranscriptBottomScrollFrames, setShouldFollow, expandContainer],
    );

    const { effectiveOnQuoteReply, handleLocateReplyQuote } =
      useReplyQuoteMessageListBridge(
        onQuoteReply,
        onLocateReplyQuote,
        scrollToMessage,
      );

    useImperativeHandle(
      ref,
      () => ({
        scrollToMessage,
        scrollToBottom: resumeBottomFollow,
        isMessageSettled: (messageId: string) =>
          findSettledMessageStatus(settledMessageStatusRef.current, messageId),
      }),
      [scrollToMessage, resumeBottomFollow],
    );

    // Flush a deferred scroll once the expanded turn's rows are visible.
    useEffect(() => {
      const pending = pendingScrollRef.current;
      if (!pending) return;
      const idx = findDisplayItemIndex(
        visibleItems,
        pending.messageId,
        pending.callId,
        pending.records,
      );
      const displayItems = scrollToMessageState.current.displayItems;
      const { isTargetVisible } = chatNoiseRef.current;
      if (idx < 0 || !isTargetVisible(visibleItems, pending, displayItems)) {
        expandContainer(
          visibleItems,
          pending,
          displayItems,
          findCollapsedBackgroundRoundGroupId(
            visibleItems,
            pending.messageId,
            pending.callId,
            pending.records,
            displayItems,
          ),
          setBackgroundRoundOverrides,
          setCollapseOverrides,
        );
        return;
      }
      pendingScrollRef.current = null;
      performScrollToRow(idx + headerOffset, pending);
    }, [visibleItems, headerOffset, performScrollToRow, expandContainer]);

    const loadOlderHistory = useCallback(
      async (userInitiated = false, force = false) => {
        const el = containerRef.current;
        if (
          !el ||
          !onLoadOlderHistory ||
          loadingOlderHistory ||
          olderHistoryLoadInFlight.current ||
          (historyPaginationError && !force) ||
          (olderHistoryRetryBlocked.current && !userInitiated)
        ) {
          return;
        }
        olderHistoryRetryBlocked.current = false;
        olderHistoryLoadInFlight.current = true;
        const generation = ++olderHistoryLoadGeneration.current;
        if (olderHistoryAnchorFrame.current !== undefined) {
          cancelAnimationFrame(olderHistoryAnchorFrame.current);
          olderHistoryAnchorFrame.current = undefined;
        }
        setSuppressOlderHistoryLoadingStatus(!force);
        if (useVirtualScroll) {
          // A leading tool group can change its key when the page arrives.
          const first = scrollToMessageState.current.visibleItems.findIndex(
            (item) => getDisplayItemVirtualKey(item).startsWith('msg:'),
          );
          const key = String(getItemKey(headerOffset + Math.max(0, first)));
          const topMounted = await waitForHistoryRow(
            el,
            key,
            olderHistoryAnchorWaitFrame,
            OLDER_HISTORY_ANCHOR_WAIT_FRAMES,
            () =>
              generation === olderHistoryLoadGeneration.current &&
              containerRef.current === el &&
              hasVisibleRowKey(key),
          );
          if (!topMounted) {
            if (generation === olderHistoryLoadGeneration.current) {
              olderHistoryLoadInFlight.current = false;
              pendingOlderHistoryTopLoad.current = undefined;
              setSuppressOlderHistoryLoadingStatus(false);
            }
            return;
          }
        }
        const position = captureHistoryPosition(el);
        beforePrepend.current = null;
        followPausedByUserRef.current = true;
        const anchor = {
          position,
          head: historyHead,
          messageCount: mergedMessages.length,
          virtual: useVirtualScroll,
          settled: false,
          generation,
        };
        if (userInitiated) {
          await new Promise<void>((ready) => {
            setOlderHistoryAnchor({ ...anchor, ready });
          });
          if (
            generation !== olderHistoryLoadGeneration.current ||
            containerRef.current !== el
          )
            return;
        } else {
          // Underfill already runs during layout, with no reading offset to lose.
          setOlderHistoryAnchor(anchor);
        }
        try {
          // Remember which messages were on screen before the page arrives so
          // a turn the daemon split across pages (tail shown first, head
          // completing later) can be detected and kept expanded.
          pendingPaginationTurnCompares.current.set(generation, {
            ids: new Set(rawMessagesRef.current.map((message) => message.id)),
            resolved: false,
          });
          await onLoadOlderHistory(force ? { force: true } : undefined);
          // The snapshot belongs to this load regardless of anchor state: a
          // superseding anchor drop bumps the generation mid-flight and would
          // otherwise orphan the entry unresolved at the FIFO head, wedging
          // every later split-turn detection.
          const compare = pendingPaginationTurnCompares.current.get(generation);
          if (compare) compare.resolved = true;
          if (generation === olderHistoryLoadGeneration.current) {
            setOlderHistoryAnchor((anchor) =>
              anchor?.generation === generation
                ? { ...anchor, settled: true }
                : anchor,
            );
          }
        } catch {
          // A failed load commits no page, so its snapshot is always safe to
          // drop, including when the load was superseded mid-flight.
          pendingPaginationTurnCompares.current.delete(generation);
          if (generation === olderHistoryLoadGeneration.current) {
            olderHistoryRetryBlocked.current = true;
            olderHistoryLoadInFlight.current = false;
            setOlderHistoryAnchor(null);
          }
        } finally {
          if (generation === olderHistoryLoadGeneration.current) {
            setSuppressOlderHistoryLoadingStatus(false);
          }
        }
      },
      [
        loadingOlderHistory,
        onLoadOlderHistory,
        historyPaginationError,
        historyHead,
        getItemKey,
        hasVisibleRowKey,
        headerOffset,
        mergedMessages.length,
        useVirtualScroll,
      ],
    );

    const retryOlderHistory = useCallback(() => {
      void loadOlderHistory(true, true);
    }, [loadOlderHistory]);

    // After a pagination page commits, mark turns whose user prompt just
    // arrived while their tail was already on screen (the daemon split the
    // turn across pages). `applyTurnCollapse` keeps those expanded so the
    // content the user is reading never silently collapses.
    useLayoutEffect(() => {
      const pending = pendingPaginationTurnCompares.current;
      if (pending.size === 0) return;
      if (!historyHead) return;
      const oldest = pending.entries().next().value;
      if (!oldest) return;
      const [generation, compare] = oldest;
      // A page prepends older messages at the head; live messages that land
      // while the fetch is in flight append at the tail. Wait for the head to
      // change so a mid-flight live update cannot consume the snapshot before
      // the page commits (which would silently skip the split-turn detection).
      // Compare raw message ids, not the compact-mode aggregate ids: a page
      // that extends an aggregated run re-keys the synthetic summary id, but
      // the run members keep their daemon ids.
      if (compare.ids.has(historyHead)) return;
      const newTurnIds = splitTurnIds(messages, compare.ids);
      if (newTurnIds.length === 0) {
        // A changed head while the load is resolved is the page landing, so
        // consume the snapshot even when it completed no split turn —
        // otherwise every later transcript update rescans it for the rest of
        // the session. While the load is still in flight a head change is
        // not the page (a transcript reload or session/branch switch);
        // discarding the snapshot there would let the page commit that
        // follows silently skip detection — the split turn collapses again,
        // the bug this code exists to fix.
        if (!compare.resolved) return;
      } else {
        setPaginatedExpandedTurns((prev) => {
          let next: Set<string> | null = null;
          for (const id of newTurnIds) {
            if (!prev.has(id)) {
              next ??= new Set(prev);
              next.add(id);
            }
          }
          return next ?? prev;
        });
      }
      pending.delete(generation);
      // The page that just committed is visible now: fold its ids into any
      // newer pending snapshot so that load's detection still recognizes the
      // tail a mid-turn page boundary showed.
      for (const remaining of pending.values()) {
        for (const message of messages) {
          if (message) remaining.ids.add(message.id);
        }
      }
    }, [historyHead, messages]);

    useEffect(() => {
      const pendingGeneration = pendingOlderHistoryTopLoad.current;
      if (
        pendingGeneration === undefined ||
        loadingOlderHistory ||
        olderHistoryAnchor ||
        olderHistoryLoadInFlight.current
      ) {
        return;
      }
      pendingOlderHistoryTopLoad.current = undefined;
      if (
        !hasOlderHistory ||
        pendingGeneration !== olderHistoryLoadGeneration.current
      ) {
        return;
      }
      const el = getScrollElement();
      if (el && el.scrollTop <= LOAD_OLDER_HISTORY_THRESHOLD_PX) {
        void loadOlderHistory(true);
      }
    }, [
      getScrollElement,
      hasOlderHistory,
      loadOlderHistory,
      loadingOlderHistory,
      olderHistoryAnchor,
    ]);

    // Rules 2 & 3: detect scroll direction to toggle follow mode.
    // Runs synchronously in the scroll handler — no rAF needed since
    // the browser already coalesces scroll events.
    const handleScroll = useCallback(() => {
      const el = getScrollElement();
      if (!el) return;
      const curr = el.scrollTop;
      if (hasOlderHistory && curr <= LOAD_OLDER_HISTORY_THRESHOLD_PX) {
        void loadOlderHistory(true);
      }
      const hasUserScrollIntent = Date.now() <= userScrollIntentUntil.current;
      if (scrollCooldown.current && !hasUserScrollIntent) {
        lastScrollTop.current = curr;
        return;
      }
      scheduleSessionTimelineRangeUpdate();
      const prev = lastScrollTop.current;
      lastScrollTop.current = curr;
      const distanceFromBottom = el.scrollHeight - curr - el.clientHeight;
      scheduleScrollOverflowReport();

      // Rule 2: scrolling up → pause follow
      if (curr < prev - 1) {
        // Container resizes can clamp scrollTop downward while the viewport is
        // still at the tail. Treat that as follow mode, not a manual scroll-up.
        // Any other upward scroll away from the tail pauses follow, including
        // programmatic scrolls, so layout observers cannot pull it back.
        const isNearBottom = distanceFromBottom < FOLLOW_BOTTOM_THRESHOLD_PX;
        if (hasUserScrollIntent) {
          cancelTranscriptReload();
          followPausedByUserRef.current = true;
          setShouldFollow(false);
        } else if (isNearBottom) {
          followPausedByUserRef.current = false;
          setShouldFollow(true);
        } else if (!followPausedByUserRef.current) {
          cancelTranscriptReload();
          followPausedByUserRef.current = true;
          setShouldFollow(false);
        }
        return;
      }
      // Rule 3: near bottom → resume follow
      // Run only after non-upward scrolls. Otherwise a tiny wheel-up near the
      // tail would pause follow and immediately re-enable it in the same event.
      if (distanceFromBottom < FOLLOW_BOTTOM_THRESHOLD_PX) {
        followPausedByUserRef.current = false;
        setShouldFollow(true);
        scheduleTranscriptReload();
      } else {
        cancelTranscriptReload();
      }
    }, [
      getScrollElement,
      hasOlderHistory,
      loadOlderHistory,
      scheduleScrollOverflowReport,
      scheduleSessionTimelineRangeUpdate,
      scheduleTranscriptReload,
      cancelTranscriptReload,
      setShouldFollow,
    ]);

    useEffect(() => {
      const el = getScrollElement();
      if (!el) return;
      el.addEventListener('scroll', handleScroll, { passive: true });
      return () => el.removeEventListener('scroll', handleScroll);
    }, [getScrollElement, handleScroll]);

    const loadOlderHistoryIfUnderfilled = useCallback(() => {
      if (
        !hasOlderHistory ||
        !onLoadOlderHistory ||
        loadingOlderHistory ||
        historyPaginationError ||
        olderHistoryLoadInFlight.current ||
        olderHistoryAnchor?.settled === false ||
        catchingUp ||
        showLoadingSkeleton
      ) {
        return;
      }
      const el = getScrollElement();
      if (!el || !el.clientHeight) return;
      if (el.scrollHeight > el.clientHeight + 1) {
        lastUnderfillAutoLoad.current = null;
        return;
      }
      // A page of timing or lifecycle records advances history without
      // changing the height of the list.
      const position = historyBoundary ?? totalVirtualSize;
      const previousLoad = lastUnderfillAutoLoad.current;
      const sameLoader = previousLoad?.loader === onLoadOlderHistory;
      if (sameLoader) {
        if (previousLoad.position === position) return;
        if (previousLoad.pages >= WEB_SHELL_HISTORICAL_MAX_PAGES) return;
      }
      lastUnderfillAutoLoad.current = {
        loader: onLoadOlderHistory,
        position,
        pages: sameLoader ? previousLoad.pages + 1 : 1,
      };
      void loadOlderHistory();
    }, [
      catchingUp,
      getScrollElement,
      hasOlderHistory,
      historyBoundary,
      historyPaginationError,
      loadOlderHistory,
      loadingOlderHistory,
      olderHistoryAnchor?.settled,
      onLoadOlderHistory,
      showLoadingSkeleton,
      totalVirtualSize,
    ]);

    // Start the next read before paint so a metadata-only page can't flash blank.
    useLayoutEffect(() => {
      if (isEmpty) loadOlderHistoryIfUnderfilled();
    }, [isEmpty, loadOlderHistoryIfUnderfilled]);

    useEffect(() => {
      if (!isEmpty) loadOlderHistoryIfUnderfilled();
    }, [isEmpty, loadOlderHistoryIfUnderfilled, totalVirtualSize]);

    useEffect(() => {
      const el = getScrollElement();
      if (!el) return;
      const loadOlderHistoryAtTop = () => {
        olderHistoryTopCheckFrame.current = undefined;
        if (el.scrollTop > LOAD_OLDER_HISTORY_THRESHOLD_PX) return;
        if (loadingOlderHistory || olderHistoryLoadInFlight.current) {
          pendingOlderHistoryTopLoad.current =
            olderHistoryLoadGeneration.current;
          return;
        }
        void loadOlderHistory(true);
      };
      const scheduleOlderHistoryTopCheck = () => {
        if (olderHistoryTopCheckFrame.current !== undefined) {
          cancelAnimationFrame(olderHistoryTopCheckFrame.current);
        }
        olderHistoryTopCheckFrame.current = requestAnimationFrame(
          loadOlderHistoryAtTop,
        );
      };
      const markFromWheel = (event: WheelEvent) => {
        markUserScrollIntent();
        if (event.deltaY < 0) scheduleOlderHistoryTopCheck();
      };
      const markFromTouch = () => {
        markUserScrollIntent();
      };
      const markFromTouchMove = () => scheduleOlderHistoryTopCheck();
      const markFromPointer = (event: PointerEvent) => {
        const rect = el.getBoundingClientRect();
        const scrollbarEdge = 20;
        if (
          event.clientX >= rect.right - scrollbarEdge ||
          event.clientY >= rect.bottom - scrollbarEdge
        ) {
          markUserScrollIntent();
        }
      };
      const markFromKey = (event: KeyboardEvent) => {
        if (
          event.key === 'ArrowUp' ||
          event.key === 'ArrowDown' ||
          event.key === 'PageUp' ||
          event.key === 'PageDown' ||
          event.key === 'Home' ||
          event.key === 'End' ||
          event.key === ' '
        ) {
          markUserScrollIntent();
          if (
            event.key === 'ArrowUp' ||
            event.key === 'PageUp' ||
            event.key === 'Home'
          ) {
            scheduleOlderHistoryTopCheck();
          }
        }
      };
      el.addEventListener('wheel', markFromWheel, { passive: true });
      el.addEventListener('touchstart', markFromTouch, {
        passive: true,
      });
      el.addEventListener('touchmove', markFromTouchMove, { passive: true });
      el.addEventListener('pointerdown', markFromPointer, { passive: true });
      el.addEventListener('keydown', markFromKey, { passive: true });
      return () => {
        el.removeEventListener('wheel', markFromWheel);
        el.removeEventListener('touchstart', markFromTouch);
        el.removeEventListener('touchmove', markFromTouchMove);
        el.removeEventListener('pointerdown', markFromPointer);
        el.removeEventListener('keydown', markFromKey);
        if (olderHistoryTopCheckFrame.current !== undefined) {
          cancelAnimationFrame(olderHistoryTopCheckFrame.current);
          olderHistoryTopCheckFrame.current = undefined;
        }
      };
    }, [
      getScrollElement,
      loadOlderHistory,
      loadingOlderHistory,
      markUserScrollIntent,
    ]);

    useLayoutEffect(() => {
      syncNarrowTurnHeader(getScrollElement());
    }, [getScrollElement, syncNarrowTurnHeader]);

    const handleTranscriptResize = useCallback(
      (el: HTMLElement, entries: ResizeObserverEntry[]) => {
        if (entries.some((entry) => entry.target === el)) {
          syncNarrowTurnHeader(el);
          scheduleSessionTimelineRangeUpdate();
        }
        scheduleScrollOverflowReport();
        loadOlderHistoryIfUnderfilled();
        if (
          catchingUpRef.current ||
          followPausedByUserRef.current ||
          pendingFollowRecheck.current ||
          !hasTranscriptItemsRef.current
        ) {
          return;
        }
        if (scrollCooldown.current) {
          pendingBottomFollowAfterCooldown.current = true;
          return;
        }
        setShouldFollow(true);
        scrollToBottom();
      },
      [
        loadOlderHistoryIfUnderfilled,
        scheduleScrollOverflowReport,
        scheduleSessionTimelineRangeUpdate,
        scrollToBottom,
        setShouldFollow,
        syncNarrowTurnHeader,
      ],
    );
    useTranscriptRowMeasurements({
      getScrollElement,
      virtual: useVirtualScroll,
      virtualScrollActive,
      interactive: transcriptRenderMode === 'interactive',
      plainRowHeights,
      onResize: handleTranscriptResize,
      scheduleScrollOverflowReport,
    });

    // Clear screen (e.g. /clear) → reset to follow mode, drop stale per-turn
    // collapse overrides, and disarm any deferred scroll so it can't fire
    // against the next session.
    useEffect(() => {
      if (messages.length === 0) {
        // Without this a stale pre-clear snapshot survives into the next
        // session and can mislabel a complete turn as keep-open (block ids
        // are per-session ordinals), and an old follow recheck reads the
        // next transcript's geometry as a user reading pause.
        resetSessionScopedViewState();
        pendingBottomFollowAfterCooldown.current = false;
        setShouldFollow(true);
        pendingScrollRef.current = null;
        settledStaleMessagesRef.current = undefined;
        pendingSettledMessagesRef.current = undefined;
        if (!hasTranscriptItemsRef.current) {
          const el = getScrollElement();
          if (el && el.scrollTop !== 0) {
            el.scrollTop = 0;
            lastScrollTop.current = 0;
          }
        }
      }
    }, [
      getScrollElement,
      messages.length,
      resetSessionScopedViewState,
      setShouldFollow,
      settledStaleMessagesRef,
    ]);

    // Rule 4: new user message → force follow on so the model's reply
    // scrolls into view as it streams in.
    useLayoutEffect(() => {
      const lastId = getLastUserMessageId(messages);
      if (catchingUp || loadingTranscript || prevLoadingTranscript.current) {
        prevLastUserMsgId.current = lastId;
        didTrackLastUserMsgRef.current = true;
        pendingNewUserSmoothScroll.current = false;
        prevLoadingTranscript.current = loadingTranscript;
        return;
      }
      prevLoadingTranscript.current = loadingTranscript;
      if (!didTrackLastUserMsgRef.current) {
        prevLastUserMsgId.current = lastId;
        didTrackLastUserMsgRef.current = true;
        pendingNewUserSmoothScroll.current = false;
        return;
      }
      const lastMessage = getLastMessage(messages);
      if (
        lastId &&
        lastMessage?.role === 'user' &&
        lastId !== prevLastUserMsgId.current
      ) {
        followPausedByUserRef.current = false;
        setShouldFollow(true);
        // A new prompt supersedes any pending "Show in transcript" scroll.
        pendingScrollRef.current = null;
        pendingNewUserSmoothScroll.current = true;
      } else {
        pendingNewUserSmoothScroll.current = false;
      }
      prevLastUserMsgId.current = lastId;
    }, [messages, catchingUp, loadingTranscript, setShouldFollow]);

    // Rule 5: session restore — when catchingUp flips from true → falsy,
    // replay just finished. Preserve a reading pause across reconnects.
    useLayoutEffect(() => {
      if (
        prevCatchingUp.current &&
        !catchingUp &&
        !followPausedByUserRef.current &&
        pendingScrollRef.current === null &&
        hasTranscriptItemsRef.current
      ) {
        setShouldFollow(true);
        scrollToBottom('auto');
        scheduleTranscriptBottomScrollSettle();
      }
      prevCatchingUp.current = catchingUp;
    }, [
      catchingUp,
      scheduleTranscriptBottomScrollSettle,
      scrollToBottom,
      setShouldFollow,
    ]);

    useLayoutEffect(() => {
      if (loadingTranscript) {
        pendingTranscriptBottomScroll.current = true;
        return;
      }
      if (!pendingTranscriptBottomScroll.current) return;
      if (catchingUp || messages.length === 0) return;

      pendingTranscriptBottomScroll.current = false;
      if (followPausedByUserRef.current || pendingScrollRef.current !== null) {
        return;
      }
      setShouldFollow(true);
      scrollToBottom('auto');
      scheduleTranscriptBottomScrollSettle();
    }, [
      catchingUp,
      loadingTranscript,
      messages.length,
      scheduleTranscriptBottomScrollSettle,
      scrollToBottom,
      setShouldFollow,
    ]);

    useLayoutEffect(() => {
      const insetChanged =
        prevBottomOverlayInset.current !== bottomOverlayInset;
      prevBottomOverlayInset.current = bottomOverlayInset;
      if (!insetChanged) return;
      if (catchingUp || !hasTranscriptItemsRef.current) return;
      if (followPausedByUserRef.current) return;
      setShouldFollow(true);
      // Follow before the resize-clamped scrollTop can be mistaken for a scroll up.
      scrollToBottom('auto');
    }, [bottomOverlayInset, catchingUp, scrollToBottom, setShouldFollow]);

    const runningExecutionKey = useMemo(
      () => latestActiveExecutionKey(visibleItems),
      [visibleItems],
    );

    // Tool summaries and parallel-agent boxes can grow after their first
    // render, which used to leave the row clipped behind the fixed composer.
    // Instead of observing every row resize (too noisy while streaming), scroll
    // once when a new execution row starts, and only while the user is already
    // following the bottom.
    useLayoutEffect(() => {
      if (catchingUp) return;
      if (!runningExecutionKey) {
        prevActiveExecutionKey.current = null;
        return;
      }
      if (runningExecutionKey === prevActiveExecutionKey.current) return;
      prevActiveExecutionKey.current = runningExecutionKey;
      if (shouldFollow.current || !followPausedByUserRef.current) {
        requestAnimationFrame(() => {
          if (!followPausedByUserRef.current) {
            setShouldFollow(true);
            scrollToBottom();
          }
        });
      }
    }, [catchingUp, runningExecutionKey, scrollToBottom, setShouldFollow]);

    // Rule 6: an inline picker/dialog (tailContent) just appeared. It renders
    // at the very bottom of the virtualized list, so if the user had scrolled
    // up it would open below the fold and the action would look like a no-op.
    // Only opt-in callers (autoScrollTailIntoView) force-follow it into view, so
    // unrelated tail panels keep the reader's scroll position.
    useEffect(() => {
      if (
        autoScrollTailIntoView &&
        hasTailContent &&
        !prevHasTailContent.current
      ) {
        followPausedByUserRef.current = false;
        setShouldFollow(true);
        // Re-check follow inside the frame: if the user scrolls up in the gap
        // before it fires (Rule 2 clears the flag), don't fight them.
        requestAnimationFrame(() => {
          if (!followPausedByUserRef.current) scrollToBottom();
        });
      }
      prevHasTailContent.current = hasTailContent;
    }, [
      autoScrollTailIntoView,
      hasTailContent,
      scrollToBottom,
      setShouldFollow,
    ]);

    const renderVirtualItem = useCallback(
      (index: number) => {
        const renderDisplayItem = (displayItem: DisplayItem): ReactNode => {
          if (displayItem.type === 'parallel_agents') {
            return (
              <MessageTimestamp timestamp={displayItem.timestamp}>
                <div
                  className={
                    displayItemMatchesLocateTarget(
                      displayItem,
                      flashTarget,
                      visibleItems,
                    )
                      ? flashStyles.flash
                      : undefined
                  }
                >
                  <ParallelAgentsGroup
                    agents={displayItem.agents}
                    autoManageExpansion={
                      transcriptRenderMode === 'interactive' && !catchingUp
                    }
                    automaticCollapseDelayMs={
                      backgroundSummaryAgentContext.key === displayItem.key &&
                      !latestTurnAwaitsAgentSummary
                        ? AGENT_SUMMARY_COLLAPSE_DELAY_MS
                        : undefined
                    }
                    deferAutomaticCollapse={
                      // Defer only while the completion narration is still
                      // expected after the group's last agent notification.
                      // A group whose agents are all terminal otherwise
                      // collapses — and returns to its chronological
                      // position — even while the main agent keeps working.
                      backgroundSummaryAgentContext.key === displayItem.key &&
                      latestTurnAwaitsAgentSummary
                    }
                    expandActiveWhenLive={
                      isResponding &&
                      latestTurnParallelAgentKeys.has(displayItem.key)
                    }
                    onAutomaticExpansionChange={(expanded) =>
                      handleAutomaticAgentExpansionChange(
                        displayItem.key,
                        expanded,
                      )
                    }
                    pendingApproval={pendingApproval}
                  />
                </div>
              </MessageTimestamp>
            );
          }

          if (displayItem.type === 'turn_outputs') {
            // attachTurnOutputs never emits these rows in static HTML.
            if (typeof __QWEN_HTML_EXPORT__ !== 'undefined') return null;
            return (
              <TurnOutputs
                changes={displayItem.changes}
                turnId={displayItem.turnId}
                artifacts={displayItem.artifacts}
                omittedArtifacts={displayItem.omittedArtifacts}
                sourceSessionId={sourceSessionId}
                scheduledTasks={displayItem.scheduledTasks}
                workspaceCwd={workspaceCwd}
                onOpenRequest={onTurnOutputOpen}
                onReviewChanges={onReviewChanges ?? noopTurnOutputAction}
                onOpenArtifact={onOpenArtifact}
                onDownloadArtifact={onDownloadArtifact}
                onOpenScheduledTask={
                  onOpenScheduledTask ?? noopTurnOutputAction
                }
                onError={onError}
              />
            );
          }

          const links = { sourceSessionId, workspaceCwd, onTurnOutputOpen };
          if (displayItem.type === 'turn_collapse') {
            const { turnCollapse, tools } = displayItem;
            return (
              <>
                <TurnCollapseRow
                  tools={tools}
                  turnCollapse={turnCollapse}
                  onToggleCollapse={handleToggleCollapse}
                  layout={turnLayout}
                />
                {import.meta.env.MODE !== 'transcript' &&
                  turnCollapse.collapsed &&
                  !editableUserTurn.swarmTurns.has(turnCollapse.turnId) && (
                    <swarm.SwarmOpenActionRow tools={tools} {...links} />
                  )}
              </>
            );
          }

          if (displayItem.type === 'background_round_collapse') {
            return (
              <BackgroundRoundCollapseRow
                summary={displayItem.backgroundRoundCollapse}
                onToggle={handleToggleBackgroundRoundCollapse}
              />
            );
          }

          if (watchFixUi.isWatchFixDisplayItem(displayItem)) {
            return renderWatch(displayItem);
          }
          const finalAssistantTurnId =
            displayItem.message.role === 'assistant'
              ? finalAssistantTurnIdByAssistantId.get(displayItem.message.id)
              : undefined;
          let assistantTurnFooterInfo:
            | WebShellAssistantTurnFooterRenderInfo
            | undefined;
          if (
            displayItem.message.role === 'assistant' &&
            finalAssistantTurnId &&
            !frozenViewport
          ) {
            assistantTurnFooterInfo = {
              turnId: finalAssistantTurnId,
              message: {
                id: displayItem.message.id,
                content: displayAssistantContent(displayItem.message, {
                  stripAutofix: stripAutofixAnswerJson,
                }),
                isStreaming: displayItem.message.isStreaming,
                timestamp: displayItem.message.timestamp,
              },
            };
          }
          const feedbackHead = finalAssistantTurnId
            ? assistantFeedbackHeadById.get(finalAssistantTurnId)
            : undefined;
          // A live turn stamps the answer's own block while a replayed turn
          // only stamps the prompt's; both carry the same value.
          const feedbackPromptId =
            displayItem.message.promptId ?? feedbackHead?.promptId;
          // An agent's reply gets a copy button only: no feedback marks (they
          // rate the session's own answer) and no branching from it.
          const agentReply =
            displayItem.message.role === 'assistant' &&
            displayItem.message.agentMessage?.kind === 'agent_message';
          const branchRecordId =
            displayItem.message.role === 'assistant' && !agentReply
              ? displayItem.message.branchRecordId
              : undefined;
          const editableUserContent =
            displayItem.message.role === 'user'
              ? displayItem.message.content
              : undefined;
          // Only the newest user turn can be edited, and only while the
          // transcript still holds the turn the rewind would target.
          const userMessageEditTarget =
            editableUserContent !== undefined &&
            displayItem.message.id === editableUserTurn.lastId &&
            !isResponding &&
            !hasOlderHistory &&
            !historyCapacityReached
              ? {
                  turnIndex:
                    editableUserTurn.turnIndexById.get(
                      displayItem.message.id,
                    ) ?? 0,
                  content: editableUserContent,
                }
              : undefined;

          const row = (
            <MessageItem
              message={displayItem.message}
              overflowKey={historicalTurns?.promptKeys.get(
                displayItem.message.id,
              )}
              sessionKey={readAloudSessionKey}
              hookTurn={hookTurns.get(displayItem.message.id)}
              stripAutofixAnswerJson={
                displayItem.message.role === 'assistant'
                  ? stripAutofixAnswerJson
                  : false
              }
              onLocateBackgroundSource={
                displayItem.message.role === 'system' &&
                displayItem.message.source ===
                  'background_notification_turn_started' &&
                displayItem.message.backgroundTurn?.toolUseId &&
                findDisplayItemIndex(
                  displayItems,
                  '',
                  displayItem.message.backgroundTurn.toolUseId,
                ) >= 0
                  ? scrollToMessage
                  : undefined
              }
              onDeleteMessage={
                deletion &&
                (deletion.active || !deletion.disabled) &&
                deletion.canDelete(displayItem.message) &&
                (displayItem.message.role === 'user' ||
                  displayItem.message.localCommandId) &&
                (displayItem.message.promptId ||
                  displayItem.message.sourceRecordIds?.length ||
                  displayItem.message.localCommandId)
                  ? () => deletion.start(displayItem.message)
                  : undefined
              }
              deleteMessageDisabled={deletion?.active}
              pendingApproval={pendingApproval}
              onShowContextDetail={onShowContextDetail}
              onOpenMemoryFile={onOpenMemoryFile}
              onImagePreview={onImagePreview}
              onAttachmentPreview={onAttachmentPreview}
              onTurnOutputOpen={onTurnOutputOpen}
              onToolResultOpen={onToolResultOpen}
              onInsightReportOpen={onInsightReportOpen}
              userShellActions={userShellActions}
              onEditUserMessage={
                onEditUserMessage && userMessageEditTarget
                  ? () =>
                      onEditUserMessage(
                        userMessageEditTarget.turnIndex,
                        userMessageEditTarget.content,
                      )
                  : undefined
              }
              onSubmitUserMessageEdit={
                onSubmitUserMessageEdit && userMessageEditTarget
                  ? (content) =>
                      onSubmitUserMessageEdit(
                        userMessageEditTarget.turnIndex,
                        content,
                      )
                  : undefined
              }
              workspaceCwd={workspaceCwd}
              showRetryHint={showRetryHint}
              onRetryClick={onRetryClick}
              sendFailed={
                displayItem.message.role === 'user' &&
                displayItem.message.id === failedPromptMessageId
              }
              sendFailedStatus={
                displayItem.message.role === 'user' &&
                displayItem.message.id === failedPromptMessageId
                  ? failedPromptStatus
                  : undefined
              }
              onRetrySend={onRetryFailedPrompt}
              onBranchSession={onBranchSession}
              branchRecordId={branchRecordId}
              showAssistantActions={
                displayItem.message.role === 'assistant' &&
                (agentReply ||
                  splitAnswerId === displayItem.message.id ||
                  finalAssistantTurnIdByAssistantId.has(displayItem.message.id))
              }
              assistantFooterAlwaysVisible={
                !isResponding &&
                finalAssistantTurnId !== undefined &&
                finalAssistantTurnId === latestFinalAssistantTurnId
              }
              showAssistantBranch={
                displayItem.message.role === 'assistant' &&
                !agentReply &&
                finalAssistantTurnId !== undefined &&
                !isResponding &&
                branchRecordId !== undefined
              }
              assistantFeedbackTurnId={
                assistantFeedbackEnabled && !agentReply
                  ? finalAssistantTurnId
                  : undefined
              }
              assistantFeedbackPromptId={
                assistantFeedbackEnabled && !agentReply
                  ? feedbackPromptId
                  : undefined
              }
              assistantFeedbackRating={
                assistantFeedbackEnabled && !agentReply && feedbackPromptId
                  ? assistantFeedbackRatings[feedbackPromptId]
                  : undefined
              }
              onAssistantFeedbackRate={handleAssistantFeedbackRate}
              isLocateFlashing={displayItemMatchesLocateTarget(
                displayItem,
                flashTarget,
                visibleItems,
              )}
              expandOnSearch={Boolean(
                flashTarget?.searchMatch &&
                  displayItem.message.id === flashTarget.messageId,
              )}
              assistantTurnFooterInfo={assistantTurnFooterInfo}
              turnSources={
                finalAssistantTurnId
                  ? sourcesByTurn.get(finalAssistantTurnId)
                  : undefined
              }
              onSourceOpen={onSourceOpen}
              generateContent={generateContent}
              onQuoteReply={effectiveOnQuoteReply}
              onLocateReplyQuote={handleLocateReplyQuote}
            />
          );
          return swarm.wrapSwarmUserRow(
            row,
            displayItem.message,
            editableUserTurn,
            links,
          );
        };

        if (hasHeader && index === HEADER_INDEX) {
          return welcomeHeader;
        }

        if (hasTailContent && index === tailContentIndex) {
          return tailContent;
        }

        const itemIndex = index - headerOffset;
        const item = visibleItems[itemIndex];
        if (!item) return null;

        return renderDisplayItem(item);
      },
      [
        renderWatch,
        hasHeader,
        welcomeHeader,
        hasTailContent,
        tailContent,
        tailContentIndex,
        pendingApproval,
        catchingUp,
        isResponding,
        latestTurnAwaitsAgentSummary,
        latestTurnParallelAgentKeys,
        backgroundSummaryAgentContext,
        transcriptRenderMode,
        handleAutomaticAgentExpansionChange,
        onShowContextDetail,
        onOpenMemoryFile,
        displayItems,
        scrollToMessage,
        readAloudSessionKey,
        onImagePreview,
        onAttachmentPreview,
        onInsightReportOpen,
        userShellActions,
        onEditUserMessage,
        deletion,
        onSubmitUserMessageEdit,
        editableUserTurn,
        hasOlderHistory,
        historyCapacityReached,
        generateContent,
        headerOffset,
        visibleItems,
        flashTarget,
        finalAssistantTurnIdByAssistantId,
        splitAnswerId,
        latestFinalAssistantTurnId,
        assistantFeedbackEnabled,
        assistantFeedbackHeadById,
        hookTurns,
        stripAutofixAnswerJson,
        historicalTurns,
        assistantFeedbackRatings,
        handleAssistantFeedbackRate,
        frozenViewport,
        workspaceCwd,
        showRetryHint,
        onRetryClick,
        failedPromptMessageId,
        failedPromptStatus,
        onRetryFailedPrompt,
        onBranchSession,
        handleToggleCollapse,
        turnLayout,
        handleToggleBackgroundRoundCollapse,
        sourceSessionId,
        onOpenArtifact,
        onDownloadArtifact,
        onOpenScheduledTask,
        onReviewChanges,
        onTurnOutputOpen,
        onToolResultOpen,
        sourcesByTurn,
        onSourceOpen,
        onError,
        effectiveOnQuoteReply,
        handleLocateReplyQuote,
      ],
    );

    const getRowClassName = useCallback(
      (item?: DisplayItem): string | undefined =>
        collapseEnabled &&
        item?.type === 'message' &&
        item.message.id === splitAnswerId
          ? styles.turnAnswerRow
          : item
            ? getChatRowClassName(item)
            : undefined,
      [collapseEnabled, splitAnswerId],
    );
    const autoScrollContentSignal = useVirtualScroll
      ? totalVirtualSize
      : messages;

    // Appended plain rows are observed before paint. A virtual list can
    // replace a row without resizing its sizer, so still scroll it explicitly.
    useLayoutEffect(() => {
      if (catchingUp || !hasTranscriptItemsRef.current) return;
      const isNewUserMessage = pendingNewUserSmoothScroll.current;
      const isInitialContent =
        initialBottomFollowPending.current && messages.length > 0;
      if (isInitialContent) initialBottomFollowPending.current = false;
      if (
        (!isNewUserMessage ||
          (!useVirtualScroll && !pendingFollowRecheck.current)) &&
        !isInitialContent &&
        typeof ResizeObserver !== 'undefined'
      ) {
        pendingNewUserSmoothScroll.current = false;
        return;
      }
      if (scrollCooldown.current && !isNewUserMessage) {
        if (!followPausedByUserRef.current) {
          pendingBottomFollowAfterCooldown.current = true;
        }
        return;
      }
      // Preserve the new-prompt scroll even if a previous disclosure resize is
      // still settling; it targets the latest virtualizer size from this render.
      if (pendingFollowRecheck.current && !isNewUserMessage) return;
      if (
        shouldFollow.current ||
        isNewUserMessage ||
        !followPausedByUserRef.current
      ) {
        if (isInitialContent && pendingScrollRef.current !== null) return;
        if (!followPausedByUserRef.current) {
          setShouldFollow(true);
        }
        scrollToBottom('auto');
        if (isInitialContent && !followPausedByUserRef.current) {
          scheduleTranscriptBottomScrollSettle();
        }
        pendingNewUserSmoothScroll.current = false;
      }
    }, [
      autoScrollContentSignal,
      useVirtualScroll,
      totalCount,
      catchingUp,
      messages.length,
      scheduleTranscriptBottomScrollSettle,
      scrollToBottom,
      setShouldFollow,
    ]);

    const tailMounted =
      hasTailContent &&
      (!useVirtualScroll || virtualItems.at(-1)?.index === tailContentIndex);
    useLayoutEffect(() => {
      const viewport = containerRef.current;
      if (!onLocateTail || !tailMounted || !viewport) return;
      followPausedByUserRef.current = true;
      setShouldFollow(false);
      onLocateTail(viewport);
    }, [onLocateTail, setShouldFollow, tailMounted]);

    useLayoutEffect(() => {
      scheduleScrollOverflowReport();
    }, [autoScrollContentSignal, scheduleScrollOverflowReport, totalCount]);

    const selectionByItem = useMemo(() => {
      const selections = new Map<DisplayItem, string | undefined>();
      if (!deletion?.active) return selections;
      const groupOf = (item: DisplayItem) => {
        const messageId =
          item.type === 'message'
            ? item.message.id
            : item.type === 'turn_collapse'
              ? item.turnCollapse.turnId
              : item.type === 'background_round_collapse'
                ? item.backgroundRoundCollapse.turnId
                : watchFixUi.isWatchFixDisplayItem(item)
                  ? watchFixUi.getWatchFixTurnId(item)
                  : item.turnId;
        return (
          deletion.groupByMessage.get(messageId) ??
          deletion.groupByMessage.get(
            summaryRunFirstMemberId(messageId) ?? messageId,
          )
        );
      };
      const replyGroups = new Set<string>();
      for (const item of visibleItems) {
        if (
          item.type === 'turn_collapse' &&
          hasTurnMetadataRow(item.turnCollapse)
        ) {
          const group = groupOf(item);
          const key = group ?? item.turnCollapse.turnId;
          if (!replyGroups.has(key)) {
            selections.set(item, group);
            replyGroups.add(key);
          }
        }
      }
      let turnId = 'unowned';
      for (const item of visibleItems) {
        if (
          watchFixUi.isStatusCollapseType(item.type) ||
          item.type === 'turn_outputs'
        )
          continue;
        const group = groupOf(item);
        if (item.type === 'message' && isTurnStartMessage(item.message)) {
          turnId = item.message.id;
          selections.set(item, group);
        } else {
          const key = group ?? turnId;
          if (!replyGroups.has(key)) {
            selections.set(item, group);
            replyGroups.add(key);
          }
        }
      }
      return selections;
    }, [deletion, visibleItems]);

    const renderSelection = (item: DisplayItem | undefined) => {
      if (!deletion?.active || !item || !selectionByItem.has(item)) return null;
      const groupId = selectionByItem.get(item);
      return (
        <Checkbox
          className={styles.deletionCheckbox}
          aria-label={t('messageDelete.selectGroup')}
          title={!groupId ? t('messageDelete.unavailable') : undefined}
          checked={groupId ? deletion.selected.has(groupId) : false}
          disabled={
            !groupId || deletion.disabled || !deletion.allowed.has(groupId)
          }
          onCheckedChange={() => {
            if (groupId) deletion.toggle(groupId);
          }}
        />
      );
    };

    const list = (
      <McpAppSessionContext.Provider value={mcpAppSessionId}>
        <OpenTrajectoryScope
          sessionId={trajectorySessionId}
          openFromChat={trajectoryOpenFromChat}
        >
          <div className={styles.listFrame}>
            <SessionTimeline
              action={timelineAction}
              entries={sessionTimelineEntries}
              currentTurnId={currentTimelineTurnId}
              currentRange={sessionTimelineRange}
              hidden={
                !isSessionTimelineVisible || !hasEnoughSessionTimelineEntries
              }
              onSelect={scrollToMessage}
            />
            <div
              ref={containerRef}
              tabIndex={-1}
              className={joinClassNames(
                styles.list,
                deletion?.active ? styles.deletionMode : undefined,
                hasHeader && centerWelcomeHeader
                  ? styles.listWithWelcomeHeader
                  : undefined,
              )}
              data-web-shell-message-list
              onClickCapture={handleDisclosureClickCapture}
            >
              <HistoryScrollSnapshot
                head={historyHead}
                list={containerRef}
                pending={!!olderHistoryAnchor}
                position={beforePrepend}
              />
              {showLoadingSkeleton && (
                <LoadingTranscriptSkeleton label={t('editor.sessionLoading')} />
              )}
              {loadingOlderHistory &&
                !showLoadingSkeleton &&
                !suppressOlderHistoryLoadingStatus && (
                  <div className={styles.historyStatus} role="status">
                    {t('history.loadingEarlier')}
                  </div>
                )}
              {historyCapacityReached && !showLoadingSkeleton && (
                <div className={styles.historyStatus} role="status">
                  {t('history.capacityReached')}
                </div>
              )}
              {historyPaginationError &&
                !showLoadingSkeleton &&
                !historyCapacityReached && (
                  <div className={styles.historyStatus}>
                    <span role="status">{t('history.paginationError')}</span>
                    {onLoadOlderHistory && (
                      <button
                        type="button"
                        className={styles.historyRetryButton}
                        onClick={retryOlderHistory}
                      >
                        {t('history.retry')}
                      </button>
                    )}
                  </div>
                )}
              {useVirtualScroll ? (
                <div
                  ref={virtualizer.containerRef}
                  className={styles.virtualSizer}
                >
                  {virtualItems.map((virtualRow) => (
                    <div
                      key={virtualRow.key}
                      data-index={virtualRow.index}
                      ref={measureVirtualRow}
                      className={joinClassNames(
                        styles.virtualRow,
                        getRowClassName(
                          visibleItems[virtualRow.index - headerOffset],
                        ),
                      )}
                      data-message-row-key={String(
                        getItemKey(virtualRow.index),
                      )}
                      data-source-block-ids={displayItemSourceBlockIds(
                        visibleItems[virtualRow.index - headerOffset],
                        messages,
                      )}
                      data-web-shell-message-row
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        right: 0,
                      }}
                    >
                      {renderSelection(
                        visibleItems[virtualRow.index - headerOffset],
                      )}
                      {renderVirtualItem(virtualRow.index)}
                    </div>
                  ))}
                </div>
              ) : (
                Array.from({ length: totalCount }, (_, index) => {
                  const key = getItemKey(index);
                  const item = visibleItems[index - headerOffset];
                  return (
                    <div
                      key={key}
                      data-index={index}
                      className={getRowClassName(item)}
                      data-message-row-key={String(key)}
                      data-source-block-ids={displayItemSourceBlockIds(
                        item,
                        messages,
                      )}
                      data-web-shell-message-row
                    >
                      {renderSelection(item)}
                      {renderVirtualItem(index)}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </OpenTrajectoryScope>
      </McpAppSessionContext.Provider>
    );

    return import.meta.env.MODE !== 'transcript' &&
      transcriptRenderMode !== 'document' ? (
      <ToolRevealFollowPauseProvider pause={pauseFollowForToolReveal}>
        <GeneratedUiRevisionsProvider
          messages={messages}
          scrollToMessage={scrollToMessage}
        >
          <TurnTooltipProvider>{list}</TurnTooltipProvider>
        </GeneratedUiRevisionsProvider>
      </ToolRevealFollowPauseProvider>
    ) : (
      list
    );
  }),
);
