/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RestoreToolResponseBinding } from './utils/restore-tool-response.js';
import type {
  CompactionThresholds,
  CompressionStatus,
  FindingsResultDisplay,
  MCPServerConfig,
  ThoughtSummary,
  ToolCallConfirmationDetails,
  ToolConfirmationOutcome,
  ToolResultDisplay,
  AgentStatus,
  ArenaDiffSummary,
  GoalSnapshotV2,
  GoalStateCause,
} from '@qwen-code/qwen-code-core';
import type {
  SkillActivation,
  SkillInvocation,
} from '@qwen-code/qwen-code-core/services/user-input-record-payloads.js';
import type { PartListUnion } from '@google/genai';
import type { ReactNode } from 'react';

export type { ThoughtSummary };

export enum AuthState {
  // Attempting to authenticate or re-authenticate
  Unauthenticated = 'unauthenticated',
  // Auth dialog is open for user to select auth method
  Updating = 'updating',
  // Successfully authenticated
  Authenticated = 'authenticated',
}

// Only defining the state enum needed by the UI
export enum StreamingState {
  Idle = 'idle',
  Responding = 'responding',
  WaitingForConfirmation = 'waiting_for_confirmation',
}

// Copied from server/src/core/turn.ts for CLI usage
export enum LlmEventType {
  Content = 'content',
  ToolCallRequest = 'tool_call_request',
  // Add other event types if the UI hook needs to handle them
}

export enum ToolCallStatus {
  Pending = 'Pending',
  Canceled = 'Canceled',
  Confirming = 'Confirming',
  Executing = 'Executing',
  Success = 'Success',
  Error = 'Error',
}

export interface InlineImageData {
  data: string;
  mimeType: string;
}

export interface ToolCallEvent {
  type: 'tool_call';
  status: ToolCallStatus;
  callId: string;
  name: string;
  args: Record<string, never>;
  resultDisplay: ToolResultDisplay | undefined;
  confirmationDetails: ToolCallConfirmationDetails | undefined;
}

export interface IndividualToolCallDisplay {
  callId: string;
  name: string;
  description: string;
  /**
   * Raw tool-call arguments, rendered inline under the header when
   * `ui.showToolCallArgs` is on. `description` is only ever a human summary
   * (`invocation.getDescription()`) — for most built-in tools it drops the
   * actual parameters (Edit shows just the filename), which is what the
   * setting exists to recover.
   *
   * Holds the same object reference as the scheduler's `request.args` — no
   * copy, so it costs nothing in memory. Undefined on the daemon path, which
   * never carries args across the boundary; the args row is then skipped.
   */
  args?: Record<string, unknown>;
  skillActivation?: SkillActivation;
  resultDisplay: ToolResultDisplay | string | undefined;
  visionBridgeNotice?: string;
  /**
   * Full tool-result text for the Ctrl+O full-detail transcript (§4.9).
   * Derived (NOT persisted) — extracted via `getToolResponseDisplayText` from
   * the already-persisted `functionResponse` parts at live/resume/replay time.
   * Used only when `fullDetail && isCollapsibleTool(name)` to replace the
   * summary `resultDisplay` for read/search/list tools whose `returnDisplay`
   * is only a count. Undefined → fall back to the summary.
   */
  detailedDisplay?: string;
  /**
   * The findings display a later report_findings call replaced. Kept so a
   * rewind past the replacing call can restore this report's checklist;
   * dropped by history compaction together with resultDisplay.
   */
  supersededFindingsDisplay?: FindingsResultDisplay;
  /** Inline images carried by this tool's persisted response parts. */
  images?: InlineImageData[];
  /** Images hidden after the per-row rendering limit. */
  omittedImageCount?: number;
  status: ToolCallStatus;
  confirmationDetails: ToolCallConfirmationDetails | undefined;
  renderOutputAsMarkdown?: boolean;
  ptyId?: number;
  executionStartTime?: number;
  /** If this tool call operated on a managed-auto-memory file, indicates whether it was a read or write. */
  isMemoryOp?: 'read' | 'write';
}

export interface CompressionProps {
  isPending: boolean;
  originalTokenCount: number | null;
  newTokenCount: number | null;
  compressionStatus: CompressionStatus | null;
  /**
   * Which compression path produced this item. 'summarize' replaces the
   * pre-marker history with a synthetic summary prefix; 'fast' (rule-based,
   * no LLM summary) removes no user prompts from the API history, so its
   * marker must not be treated as a rewind boundary. Absent on items from
   * older sessions, which are treated as 'summarize'.
   */
  compressionKind?: 'summarize' | 'fast';
  /**
   * Token-count provenance (#9309). The compression paths measure on
   * different scales, so estimated numbers are rendered with a '~' prefix
   * to keep consecutive banners from reading as lost context.
   */
  originalTokenCountIsEstimated?: boolean;
  newTokenCountIsEstimated?: boolean;
  /** Allowlisted API error detail when compression failed due to an API error. */
  apiErrorDetail?: string;
}

/**
 * Structured companion to the `/compress` sentences a command streams over ACP.
 *
 * The English sentence stays on the wire so text-only ACP hosts keep rendering
 * something, but a host that owns its own UI language renders the outcome from
 * this instead. Token counts travel as numbers (never preformatted) so the
 * consumer picks its own grouping and estimated marker.
 */
export type ContextCompressionMeta =
  | {
      phase: 'progress';
    }
  | {
      /**
       * Terminal, like `done`: the fast path had nothing to strip. The session
       * merges it into the progress block so the pending row is replaced in
       * place, which is why it carries no counts.
       */
      phase: 'noop';
    }
  | {
      phase: 'done';
      originalTokenCount: number;
      newTokenCount: number;
      originalTokenCountIsEstimated?: boolean;
      newTokenCountIsEstimated?: boolean;
      /** Server-authored advisory; free-form text, not a translation key. */
      warning?: string;
    };

/**
 * A note about the invocation itself, emitted before the compression starts.
 *
 * It rides on its own `_meta` key rather than on `contextCompression`: the
 * reducer folds a turn's text frames into one block and spreads `_meta` key by
 * key, so a note sharing that key would be overwritten by the result frame that
 * follows. A host that reads this key renders the note as its own row beside
 * the compression it belongs to.
 */
export interface ContextCompressionNotice {
  phase: 'notice';
  /** Instruction budget the caller was clipped to. */
  instructionsLimit: number;
}

export interface SummaryProps {
  isPending: boolean;
  stage: 'generating' | 'saving' | 'completed';
  filePath?: string; // Path to the saved summary file
}

export interface HistoryItemBase {
  text?: string; // Text content for user/gemini/info/error messages
  /** Display-only flags that do not affect canonical history semantics. */
  display?: {
    /**
     * If true, the item is kept in history for turn mapping but not
     * rendered in the restored transcript. Set by ui.history.collapseOnResume
     * when resuming a session.
     */
    suppressOnRestore?: boolean;
    /**
     * Identifies special display-only items, like the summary row added
     * when history is collapsed.
     */
    kind?: 'collapse-summary';
  };
}

export type HistoryItemUser = HistoryItemBase & {
  type: 'user';
  text: string;
  recallText?: string;
  promptId?: string;
  /** Source-record link for conversation rewind, never for file restore. */
  rewindId?: string;
  /**
   * Whether this UI history item represents a user turn that reached the model.
   *
   * NOTE: This is set explicitly by slash command processing because visible
   * slash-command invocations may be handled locally without entering API
   * history. Regular user messages leave this undefined and are classified by
   * the legacy lexical fallback in isRealUserTurn. New user-item paths with
   * ambiguous model-history behavior must set this explicitly.
   */
  sentToModel?: boolean;
  skillActivation?: SkillActivation;
};

export type HistoryItemLlm = HistoryItemBase & {
  type: 'gemini';
  text: string;
  images?: InlineImageData[];
  omittedImageCount?: number;
  timestamp?: number;
};

export type HistoryItemLlmContent = HistoryItemBase & {
  type: 'gemini_content';
  text: string;
  images?: InlineImageData[];
  omittedImageCount?: number;
};

export type HistoryItemLlmThought = HistoryItemBase & {
  type: 'gemini_thought';
  text: string;
  durationMs?: number;
  isStreaming?: boolean;
  thoughtGroupId?: number;
};

export type HistoryItemLlmThoughtContent = HistoryItemBase & {
  type: 'gemini_thought_content';
  text: string;
  isStreaming?: boolean;
  thoughtGroupId?: number;
};

export type HistoryItemInfo = HistoryItemBase & {
  type: 'info';
  text: string;
  presentation?: 'subscription-success';
  linkUrl?: string;
  linkText?: string;
};

export type HistoryItemError = HistoryItemBase & {
  type: 'error';
  text: string;
  hint?: string; // Optional inline hint (e.g., retry countdown) displayed in secondary color
};

export type HistoryItemWarning = HistoryItemBase & {
  type: 'warning';
  text: string;
  presentation?: 'startup-warning';
};

export type HistoryItemSuccess = HistoryItemBase & {
  type: 'success';
  text: string;
};

export type HistoryItemRetryCountdown = HistoryItemBase & {
  type: 'retry_countdown';
  text: string;
};

// Dim, tip-style disclosure shown when the vision bridge runs (success or
// cancellation). Failures use the prominent ERROR variant instead.
export type HistoryItemVisionNotice = HistoryItemBase & {
  type: 'vision_notice';
  text: string;
};

export type HistoryItemAbout = HistoryItemBase & {
  type: 'about';
  systemInfo: {
    cliVersion: string;
    osPlatform: string;
    osArch: string;
    osRelease: string;
    nodeVersion: string;
    npmVersion: string;
    sandboxEnv: string;
    modelVersion: string;
    selectedAuthType: string;
    ideClient: string;
    sessionId: string;
    memoryUsage: string;
    baseUrl?: string;
    gitCommit?: string;
    lspStatus?: string;
  };
};

export type HistoryItemHelp = HistoryItemBase & {
  type: 'help';
  timestamp: Date;
};

export type HistoryItemStats = HistoryItemBase & {
  type: 'stats';
  duration: string;
};

/**
 * Structured payload rendered by `/diff`. Kept as plain data (not React nodes)
 * so the same model can feed both the Ink-based interactive display and the
 * plain-text non-interactive / ACP output.
 */
export interface DiffRenderRow {
  filename: string;
  /** Pre-rename path when this row is a rename; absent otherwise. `filename`
   *  is the current (post-rename) path used to address the file. */
  oldPath?: string;
  /** `undefined` for binary files; a line count (lower bound if `truncated`)
   *  otherwise. */
  added?: number;
  /** `undefined` for binary and untracked files. */
  removed?: number;
  isBinary: boolean;
  isUntracked: boolean;
  /** `true` when the file is removed from the worktree relative to HEAD.
   *  Mutually exclusive with `isUntracked`. */
  isDeleted: boolean;
  /** Only set for untracked text files that exceeded the read cap. */
  truncated: boolean;
}

export interface DiffRenderModel {
  filesCount: number;
  linesAdded: number;
  linesRemoved: number;
  rows: DiffRenderRow[];
  /** `filesCount - rows.length` when the per-file cap truncated the listing. */
  hiddenCount: number;
}

export type HistoryItemDiffStats = HistoryItemBase & {
  type: 'diff_stats';
  model: DiffRenderModel;
};

export type HistoryItemModelStats = HistoryItemBase & {
  type: 'model_stats';
};

export type HistoryItemToolStats = HistoryItemBase & {
  type: 'tool_stats';
};

export type HistoryItemSkillStats = HistoryItemBase & {
  type: 'skill_stats';
};

export type HistoryItemQuit = HistoryItemBase & {
  type: 'quit';
  duration: string;
};

/**
 * Displayed after a turn when managed-auto-memory files were written
 * (either in-turn by the model, or by the post-turn dream/extract pipeline).
 */
export type HistoryItemMemorySaved = HistoryItemBase & {
  type: 'memory_saved';
  /** Number of memory files written / updated. */
  writtenCount: number;
  /** Verb to display, e.g. 'Saved' or 'Updated'. Defaults to 'Saved'. */
  verb?: string;
};

export type HistoryItemToolGroup = HistoryItemBase & {
  type: 'tool_group';
  tools: IndividualToolCallDisplay[];
  /** Count of tool calls that wrote to managed-auto-memory files. Pre-computed for badge rendering. */
  memoryWriteCount?: number;
  /** Count of tool calls that read from managed-auto-memory files. Pre-computed for badge rendering. */
  memoryReadCount?: number;
  isUserInitiated?: boolean;
  /**
   * Identity of the scheduler batch that produced this group (#9420).
   * Minted when the batch is scheduled and stamped on both the live
   * pending copy and the committed copy, so the transient double render
   * of one batch collapses by identity — never by callIds, which collide
   * across unrelated batches. Unique per mount, so ids persisted in
   * checkpoints can never match newly minted ones; adapter-built groups
   * carry no id. Neither is ever collapsed.
   */
  batchId?: string;
};

/**
 * Short LLM-generated label summarizing a preceding tool batch. Emitted after
 * the batch completes and consumed by compact-mode rendering to replace the
 * generic "Tool × N" line with something like "Searched in auth/". Also
 * surfaces to SDK clients as a `tool_use_summary` stream message.
 */
export type HistoryItemToolUseSummary = HistoryItemBase & {
  type: 'tool_use_summary';
  summary: string;
  /** Tool callIds this summary describes. Used to locate the target tool_group. */
  precedingToolUseIds: string[];
};

export type HistoryItemNotification = HistoryItemBase & {
  type: 'notification';
  text: string;
};

export type HistoryItemUserShell = HistoryItemBase & {
  type: 'user_shell';
  text: string;
};

export type HistoryItemCompression = HistoryItemBase & {
  type: 'compression';
  compression: CompressionProps;
};

export type HistoryItemSummary = HistoryItemBase & {
  type: 'summary';
  summary: SummaryProps;
};

export type HistoryItemExtensionsList = HistoryItemBase & {
  type: 'extensions_list';
};

export interface ToolDefinition {
  name: string;
  displayName: string;
  description?: string;
  /** Omni media-policy tool that only runs via fixed policies: it is hidden
   * from the model's declarations, so /tools annotates it for the human. */
  fixedOnly?: boolean;
  /**
   * Registered, but its schema is not in the eager model request — the tool
   * is reached on demand via `tool_search`. Set for `shouldDefer` tools and
   * for tools the `tools.eager` allowlist omits (#9827, #10075).
   */
  deferred?: boolean;
}

export interface SkillDefinition {
  name: string;
  description?: string;
  level?: string;
}

export type HistoryItemToolsList = HistoryItemBase & {
  type: 'tools_list';
  tools: ToolDefinition[];
  showDescriptions: boolean;
};

export type HistoryItemSkillsList = HistoryItemBase & {
  type: 'skills_list';
  skills: SkillDefinition[];
};

// JSON-friendly types for using as a simple data model showing info about an
// MCP Server.
export interface JsonMcpTool {
  serverName: string;
  name: string;
  description?: string;
  schema?: {
    parametersJsonSchema?: unknown;
    parameters?: unknown;
  };
}

export interface JsonMcpPrompt {
  serverName: string;
  name: string;
  description?: string;
}

export type HistoryItemMcpStatus = HistoryItemBase & {
  type: 'mcp_status';
  servers: Record<string, MCPServerConfig>;
  tools: JsonMcpTool[];
  prompts: JsonMcpPrompt[];
  authStatus: Record<
    string,
    'authenticated' | 'expired' | 'unauthenticated' | 'not-configured'
  >;
  blockedServers: Array<{ name: string; extensionName: string }>;
  discoveryInProgress: boolean;
  connectingServers: string[];
  showDescriptions: boolean;
  showSchema: boolean;
  showTips: boolean;
};

// --- Context Usage types ---

export type ContextTier = 'safe' | 'warn' | 'auto' | 'hard';

/**
 * Alias for the core compaction-thresholds shape. Re-exported under the
 * CLI-friendly name so consumers in this package don't pull on the core
 * module path; structurally identical to `CompactionThresholds`. The
 * `readonly` modifiers on the core type are immaterial for UI rendering,
 * but kept implicitly through the alias.
 */
export type ContextThresholds = CompactionThresholds;

/** Local category estimates are independent of the reported totalTokens. */
export interface ContextCategoryBreakdown {
  systemPrompt: number;
  builtinTools: number;
  mcpTools: number;
  /** Instructions are separate when present; older producers combine them with memory. */
  instructionFiles?: number;
  memoryFiles: number;
  /** Skill tool definition + the `<available_skills>` listing as sent + loaded bodies. */
  skills: number;
  /** Startup prelude outside the skill listing: environment context, MCP server instructions, deferred-tools reminder. */
  startupContext?: number;
  /**
   * Independent content estimate of the conversation after the startup prelude.
   * It is never derived from or capped by totalTokens. With no
   * provider total (`totalTokens` 0, e.g. after `/model`, `/restore` or a
   * resume) it is nonzero, and it is only *part* of the local estimate that
   * drives the tier: the tier then keys on the request overhead plus this
   * value, not on this value or on `totalTokens` alone.
   */
  messages: number;
  /** @deprecated Legacy residual; accepted in old history but no longer emitted or displayed. */
  unattributed?: number;
  /** Provider-reported cached prefix. An annotation, not a category: the cached prefix spans several categories. */
  cachedTokens?: number;
  freeSpace: number;
  /**
   * Distance from the auto-compaction threshold to the window edge.
   * Derived from `thresholds.auto` (= `contextWindowSize - auto`); retained
   * so the legacy three-segment progress bar in `ContextUsage.tsx` keeps
   * working without a separate code path.
   */
  autocompactBuffer: number;
  /** Three-tier ladder used by auto-compaction (warn / auto / hard) plus the effective window. */
  thresholds: ContextThresholds;
  /**
   * Which tier the current usage sits in. `safe` is below `warn`; `warn` /
   * `auto` / `hard` mean `totalTokens` has crossed the corresponding tier.
   */
  currentTier: ContextTier;
}

export interface ContextToolDetail {
  name: string;
  tokens: number;
}

export interface ContextStartupDetail {
  key: string;
  kind:
    | 'mcp_instructions'
    | 'agent_roster'
    | 'environment'
    | 'git_snapshot'
    | 'deferred_tools'
    | 'other';
  label: string;
  tokens: number;
}

export interface ContextMemoryDetail {
  key?: string;
  path: string;
  tokens: number;
  /**
   * Absolute on-disk path when the row maps to a file the context preview
   * can open: inside the session workspace, or a global memory file. Absent
   * for synthetic aggregates and for instruction files outside that readable
   * scope (parent-directory or extension files), which stay non-interactive.
   */
  absolutePath?: string;
}

export interface ContextSkillDetail {
  name: string;
  /** Token cost of this skill's entry in the `<available_skills>` listing as sent (after budget trimming) */
  tokens: number;
  /** Whether this skill has been invoked and its full body loaded into context */
  loaded?: boolean;
  /** Token cost of the loaded SKILL.md body (only set when loaded is true) */
  bodyTokens?: number;
}

export type HistoryItemContextUsage = HistoryItemBase & {
  type: 'context_usage';
  modelName: string;
  totalTokens: number;
  contextWindowSize: number;
  breakdown: ContextCategoryBreakdown;
  builtinTools: ContextToolDetail[];
  mcpTools: ContextToolDetail[];
  instructionFiles?: ContextMemoryDetail[];
  memoryFiles: ContextMemoryDetail[];
  skills: ContextSkillDetail[];
  skillToolDefinitionTokens?: number;
  startupContextItems?: ContextStartupDetail[];
  /** True when totalTokens is absent or derived from a local estimate rather than provider usage. */
  isEstimated?: boolean;
  /** When true, show per-item detail sections (tools, memory, skills). Default: false (compact). */
  showDetails?: boolean;
};

/**
 * Arena agent completion card data.
 */
export interface ArenaAgentCardData {
  label: string;
  status: AgentStatus;
  durationMs: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  successfulToolCalls: number;
  failedToolCalls: number;
  rounds: number;
  error?: string;
  diff?: string;
  diffSummary?: ArenaDiffSummary;
  modifiedFiles?: string[];
  approachSummary?: string;
}

export type HistoryItemArenaAgentComplete = HistoryItemBase & {
  type: 'arena_agent_complete';
  agent: ArenaAgentCardData;
};

export type HistoryItemArenaSessionComplete = HistoryItemBase & {
  type: 'arena_session_complete';
  sessionStatus: string;
  task: string;
  totalDurationMs: number;
  agents: ArenaAgentCardData[];
};

/**
 * Insight progress message.
 */
export type HistoryItemInsightProgress = HistoryItemBase & {
  type: 'insight_progress';
  progress: InsightProgressProps;
};

export interface BtwProps {
  question: string;
  /** Streamed text while pending, the final answer once settled. */
  answer: string;
  isPending: boolean;
  /** The answer is an error message rather than model output. */
  isError?: boolean;
  /** Retry status shown while a pending request waits to retry. */
  retryStatus?: string;
  /** Earlier answered side questions that can be browsed. */
  historyCount?: number;
  /** 1-based position among the earlier answers while browsing them. */
  browsePosition?: number;
  /** True while ←/→ browse mode is active, which enables `c` and `x`. */
  browsing?: boolean;
  /** The view's own request is still running, even while an earlier answer
   *  is shown, so Space/Enter do not dismiss it. */
  ownRequestPending?: boolean;
  /** Short-lived status line, e.g. after copying the answer. */
  notice?: { text: string; isError?: boolean };
}

export type HistoryItemBtw = HistoryItemBase & {
  type: 'btw';
  btw: BtwProps;
};

/**
 * Independent second-opinion review rendered by `/advisor`. `text` is the
 * reviewer's markdown; `model` is the resolved model id that produced it,
 * shown in the header. An unknown `advisorModel` is passed to the provider
 * as-is and surfaces as an error if rejected; only unresolvable alias
 * selectors fall back to the main model. Configured model fallbacks are not
 * used for advisor requests.
 */
export type HistoryItemAdvisor = HistoryItemBase & {
  type: 'advisor';
  text: string;
  model: string;
};

/**
 * Away-summary recap shown when the user returns to the session after a
 * period of inactivity (or via /recap). Rendered inline as a regular
 * history item (matching Claude Code's away_summary message); scrolls
 * with the conversation, no sticky pinning.
 */
export type HistoryItemAwayRecap = HistoryItemBase & {
  type: 'away_recap';
  text: string;
};

/**
 * UserPromptSubmit hook blocked event.
 * Displayed when a UserPromptSubmit hook blocks the user's prompt.
 */
export type HistoryItemUserPromptSubmitBlocked = HistoryItemBase & {
  type: 'user_prompt_submit_blocked';
  reason: string;
  originalPrompt: string;
};

/**
 * Stop hook loop event.
 * Displayed when Stop hooks create a loop, forcing the agent to continue.
 */
export type HistoryItemStopHookLoop = HistoryItemBase & {
  type: 'stop_hook_loop';
  iterationCount: number;
  reasons: string[];
  stopHookCount: number;
};

/**
 * Stop hook system message.
 * Displayed when Stop hooks return a systemMessage to show to the user.
 */
export type HistoryItemStopHookSystemMessage = HistoryItemBase & {
  type: 'stop_hook_system_message';
  message: string;
};

// --- Doctor diagnostics types ---

export type DoctorCheckStatus = 'pass' | 'warn' | 'fail';

export interface DoctorCheckResult {
  category: string;
  name: string;
  status: DoctorCheckStatus;
  message: string;
  detail?: string;
}

export type HistoryItemDoctor = HistoryItemBase & {
  type: 'doctor';
  checks: DoctorCheckResult[];
  summary: { pass: number; warn: number; fail: number };
};

export type GoalStatusKind =
  | 'set'
  | 'achieved'
  | 'cleared'
  | 'failed'
  | 'aborted'
  | 'paused'
  | 'checking';

export const GOAL_STATUS_KINDS = [
  'set',
  'achieved',
  'cleared',
  'failed',
  'aborted',
  'paused',
  'checking',
] as const satisfies readonly GoalStatusKind[];

/** Narrows an untrusted value (e.g. a persisted transcript field). */
export function isGoalStatusKind(value: unknown): value is GoalStatusKind {
  return (
    typeof value === 'string' &&
    (GOAL_STATUS_KINDS as readonly string[]).includes(value)
  );
}

export const TERMINAL_GOAL_STATUS_KINDS = [
  'achieved',
  'aborted',
  'failed',
] as const satisfies readonly GoalStatusKind[];

export function isTerminalGoalStatusKind(
  kind: GoalStatusKind,
): kind is (typeof TERMINAL_GOAL_STATUS_KINDS)[number] {
  return TERMINAL_GOAL_STATUS_KINDS.includes(
    kind as (typeof TERMINAL_GOAL_STATUS_KINDS)[number],
  );
}

export type HistoryItemGoalStatus = HistoryItemBase & {
  type: 'goal_status';
  kind: GoalStatusKind;
  condition: string;
  /** Set for active, progress, and terminal goal states. */
  iterations?: number;
  setAt?: number;
  durationMs?: number;
  lastReason?: string;
};

export type HistoryItemGoalState = HistoryItemBase & {
  type: 'goal_state';
  snapshot: GoalSnapshotV2;
  cause?: GoalStateCause;
};

// Using Omit<HistoryItem, 'id'> seems to have some issues with typescript's
// type inference e.g. historyItem.type === 'tool_group' isn't auto-inferring that
// 'tools' in historyItem.
// Individually exported types extending HistoryItemBase
export type HistoryItemWithoutId =
  | HistoryItemUser
  | HistoryItemNotification
  | HistoryItemUserShell
  | HistoryItemLlm
  | HistoryItemLlmContent
  | HistoryItemLlmThought
  | HistoryItemLlmThoughtContent
  | HistoryItemInfo
  | HistoryItemError
  | HistoryItemWarning
  | HistoryItemSuccess
  | HistoryItemRetryCountdown
  | HistoryItemVisionNotice
  | HistoryItemAbout
  | HistoryItemHelp
  | HistoryItemToolGroup
  | HistoryItemToolUseSummary
  | HistoryItemStats
  | HistoryItemModelStats
  | HistoryItemToolStats
  | HistoryItemSkillStats
  | HistoryItemQuit
  | HistoryItemCompression
  | HistoryItemSummary
  | HistoryItemCompression
  | HistoryItemExtensionsList
  | HistoryItemToolsList
  | HistoryItemSkillsList
  | HistoryItemMcpStatus
  | HistoryItemContextUsage
  | HistoryItemArenaAgentComplete
  | HistoryItemArenaSessionComplete
  | HistoryItemInsightProgress
  | HistoryItemBtw
  | HistoryItemAdvisor
  | HistoryItemMemorySaved
  | HistoryItemAwayRecap
  | HistoryItemUserPromptSubmitBlocked
  | HistoryItemStopHookLoop
  | HistoryItemStopHookSystemMessage
  | HistoryItemDoctor
  | HistoryItemDiffStats
  | HistoryItemGoalStatus
  | HistoryItemGoalState;

export type HistoryItem = HistoryItemWithoutId & { id: number };

/**
 * Shared visibility predicate: an item collapsed on session resume
 * (`ui.history.collapseOnResume`) sets `display.suppressOnRestore` and is
 * represented only by its collapse-summary row. Both the main view
 * (MainContent) and the Ctrl+O transcript (AppContainer's freeze snapshot)
 * filter on this, so keep the single source of truth here to prevent the two
 * surfaces from diverging.
 */
export const isHistoryItemVisibleAfterRestore = (
  item: Pick<HistoryItem, 'display'>,
): boolean => !item.display?.suppressOnRestore;

// Message types used by internal command feedback (subset of HistoryItem types)
export enum MessageType {
  INFO = 'info',
  SUCCESS = 'success',
  ERROR = 'error',
  WARNING = 'warning',
  USER = 'user',
  ABOUT = 'about',
  HELP = 'help',
  STATS = 'stats',
  MODEL_STATS = 'model_stats',
  TOOL_STATS = 'tool_stats',
  SKILL_STATS = 'skill_stats',
  QUIT = 'quit',
  GEMINI = 'gemini',
  COMPRESSION = 'compression',
  SUMMARY = 'summary',
  EXTENSIONS_LIST = 'extensions_list',
  TOOLS_LIST = 'tools_list',
  SKILLS_LIST = 'skills_list',
  MCP_STATUS = 'mcp_status',
  CONTEXT_USAGE = 'context_usage',
  ARENA_AGENT_COMPLETE = 'arena_agent_complete',
  ARENA_SESSION_COMPLETE = 'arena_session_complete',
  INSIGHT_PROGRESS = 'insight_progress',
  BTW = 'btw',
  ADVISOR = 'advisor',
  NOTIFICATION = 'notification',
  DIFF_STATS = 'diff_stats',
  GOAL_STATUS = 'goal_status',
  GOAL_STATE = 'goal_state',
  VISION_NOTICE = 'vision_notice',
}

export interface InsightProgressProps {
  stage: string;
  progress: number;
  detail?: string;
  isComplete?: boolean;
  error?: string;
}

// Simplified message structure for internal feedback
export type Message =
  | {
      type:
        | MessageType.INFO
        | MessageType.WARNING
        | MessageType.ERROR
        | MessageType.USER;
      content: string; // Renamed from text for clarity in this context
      timestamp: Date;
    }
  | {
      type: MessageType.ABOUT;
      timestamp: Date;
      systemInfo: {
        cliVersion: string;
        osPlatform: string;
        osArch: string;
        osRelease: string;
        nodeVersion: string;
        npmVersion: string;
        sandboxEnv: string;
        modelVersion: string;
        selectedAuthType: string;
        ideClient: string;
        sessionId: string;
        memoryUsage: string;
        baseUrl?: string;
        gitCommit?: string;
        lspStatus?: string;
      };
      content?: string; // Optional content, not really used for ABOUT
    }
  | {
      type: MessageType.HELP;
      timestamp: Date;
      content?: string; // Optional content, not really used for HELP
    }
  | {
      type: MessageType.STATS;
      timestamp: Date;
      duration: string;
      content?: string;
    }
  | {
      type: MessageType.MODEL_STATS;
      timestamp: Date;
      content?: string;
    }
  | {
      type: MessageType.TOOL_STATS;
      timestamp: Date;
      content?: string;
    }
  | {
      type: MessageType.SKILL_STATS;
      timestamp: Date;
      content?: string;
    }
  | {
      type: MessageType.QUIT;
      timestamp: Date;
      duration: string;
      content?: string;
    }
  | {
      type: MessageType.COMPRESSION;
      compression: CompressionProps;
      timestamp: Date;
    }
  | {
      type: MessageType.SUMMARY;
      summary: SummaryProps;
      timestamp: Date;
    }
  | {
      type: MessageType.INSIGHT_PROGRESS;
      progress: InsightProgressProps;
      timestamp: Date;
    };

export interface ConsoleMessageItem {
  type: 'log' | 'warn' | 'error' | 'debug' | 'info';
  content: string;
  count: number;
}

/**
 * Result type for a slash command that should immediately result in a prompt
 * being submitted to the model.
 */
export interface SubmitPromptResult {
  skillInvocation?: SkillInvocation;
  type: 'submit_prompt';
  content: PartListUnion;
  /** Optional callback invoked after the agent turn completes successfully. */
  onComplete?: () => Promise<void>;
  /** Refresh context-file-backed instructions after this prompt writes them. */
  refreshContextFilesOnWrite?: boolean;
  /**
   * Optional per-turn model id. Applies to this submitted prompt (and its
   * tool-call continuations) only — no session change, no persistence.
   */
  modelOverride?: string;
}

/**
 * Defines the result of the slash command processor for its consumer (useLlmStream).
 */
export type SlashCommandProcessorResult =
  | {
      type: 'schedule_tool';
      toolName: string;
      toolArgs: Record<string, unknown>;
      restoreResponseBinding?: RestoreToolResponseBinding;
    }
  | {
      type: 'handled'; // Indicates the command was processed and no further action is needed.
    }
  | SubmitPromptResult;

export interface ShellConfirmationRequest {
  commands: string[];
  onConfirm: (
    outcome: ToolConfirmationOutcome,
    approvedCommands?: string[],
  ) => void;
}

export interface ConfirmationRequest {
  signal?: AbortSignal;
  isCurrent?: () => boolean;
  prompt: ReactNode;
  allowHistoryScroll?: boolean;
  onConfirm: (confirm: boolean) => void;
}

export interface SettingInputRequest {
  settingName: string;
  settingDescription: string;
  sensitive: boolean;
  onSubmit: (value: string) => void;
  onCancel: () => void;
}

export interface PluginChoice {
  name: string;
  description?: string;
}

export interface PluginChoiceRequest {
  marketplaceName: string;
  plugins: PluginChoice[];
  onSelect: (pluginName: string) => void;
  onCancel: () => void;
}
