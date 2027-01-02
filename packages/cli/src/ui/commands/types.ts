/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RestoreToolResponseBinding } from '../utils/restore-tool-response.js';
import {
  manualSkillActivation,
  type SkillInvocation,
} from '@qwen-code/qwen-code-core/services/user-input-record-payloads.js';
import type { MutableRefObject, ReactNode } from 'react';
import type { Content, PartListUnion } from '@google/genai';
import type {
  Config,
  GoalStateResponse,
  GoalStateCause,
  Logger,
  SessionListItem,
  ToolArtifact,
} from '@qwen-code/qwen-code-core';
import type {
  HistoryItemWithoutId,
  HistoryItem,
  HistoryItemBtw,
  ConfirmationRequest,
  ContextCompressionMeta,
  ContextCompressionNotice,
} from '../types.js';
import type { LoadedSettings } from '../../config/settings.js';
import type { UseHistoryManagerReturn } from '../hooks/useHistoryManager.js';
import type { SessionStatsState } from '../contexts/SessionContext.js';
import type {
  ExtensionUpdateAction,
  ExtensionUpdateStatus,
} from '../state/extensions.js';
import type { ExtensionRefreshState } from '../../config/extension-refresh-state.js';
import type { PeerMessaging } from '../../peerMessaging/peer-messaging.js';
import type { ReasoningEffort } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';

export interface NonInteractiveSlashCommandPolicy {
  readonly allowSessionReset: boolean;
  readonly allowWorkspaceSettingsWrite: boolean;
  readonly persistModelSelection: boolean;
  readonly blockedBuiltinCommandNames: readonly string[];
}

// Grouped dependencies for clarity and easier mocking
export interface CommandContext {
  /**
   * Execution mode for the current invocation.
   *
   * - interactive: React/Ink UI mode
   * - non_interactive: non-interactive CLI mode (text/json)
   * - acp: ACP/Zed integration mode
   */
  executionMode?: 'interactive' | 'non_interactive' | 'acp';
  executionPolicy?: NonInteractiveSlashCommandPolicy;
  // Invocation properties for when commands are called.
  invocation?: {
    /** The raw, untrimmed input string from the user. */
    raw: string;
    /** The primary name of the command that was matched. */
    name: string;
    /** The arguments string that follows the command name. */
    args: string;
    /** The visible user history item owned by this invocation. */
    historyItemId?: number;
  };
  // Core services and configuration
  services: {
    // TODO(abhipatel12): Ensure that config is never null.
    config: Config | null;
    settings: LoadedSettings;
    logger: Logger | null;
    extensionRefreshState?: ExtensionRefreshState;
    /**
     * Present only when cross-session messaging is enabled and its socket
     * bound; `/peers` treats null as "the feature is off".
     */
    peerMessaging?: PeerMessaging | null;
  };
  // UI state and history management
  ui: {
    /** The current history items. */
    history: HistoryItem[];
    /** Adds a new item to the history display. */
    addItem: UseHistoryManagerReturn['addItem'];
    /** Clears all history items and the console screen. */
    clear: (sessionId?: string) => void;
    /** Clears transient assistant output before replacing conversation history. */
    clearPendingState?: () => void;
    /**
     * Sets the transient debug message displayed in the application footer in debug mode.
     */
    setDebugMessage: (message: string) => void;
    /** The currently pending history item, if any. */
    pendingItem: HistoryItemWithoutId | null;
    /**
     * Sets a pending item in the history, which is useful for indicating
     * that a long-running operation is in progress.
     *
     * @param item The history item to display as pending, or `null` to clear.
     */
    setPendingItem: (item: HistoryItemWithoutId | null) => void;
    /** The current btw side-question item rendered in the fixed bottom area. */
    btwItem: HistoryItemBtw | null;
    /** Sets the btw item independently of the main pendingItem. */
    setBtwItem: (item: HistoryItemBtw | null) => void;
    /** Cancels a pending btw (aborts the in-flight API call and clears the btw area). */
    cancelBtw: () => void;
    /** Ref to the btw AbortController, set by btwCommand so cancelBtw can abort it. */
    btwAbortControllerRef: MutableRefObject<AbortController | null>;
    /** Ref to whether the agent stream is currently idle (no model turn in flight). */
    isIdleRef: MutableRefObject<boolean>;
    /**
     * Loads a new set of history items, replacing the current history.
     *
     * @param history The array of history items to load.
     * @param mode Expand existing rows without discarding live-only history.
     */
    loadHistory: (history: HistoryItem[], mode?: 'expand') => void;
    /** Refreshes the static history display in Ink. */
    refreshStatic: () => void;
    toggleVimEnabled: () => Promise<boolean>;
    setMemoryFileCount: (count: number) => void;
    reloadCommands: () => void | Promise<void>;
    setSessionName: (name: string | null) => void;
    extensionsUpdateState: Map<string, ExtensionUpdateStatus>;
    dispatchExtensionStateUpdate: (action: ExtensionUpdateAction) => void;
    addConfirmUpdateExtensionRequest: (value: ConfirmationRequest) => void;
  };
  // Session-specific data
  session: {
    stats: SessionStatsState;
    /** A transient list of shell commands the user has approved for this session. */
    sessionShellAllowlist: Set<string>;
    /** Reset session metrics and prompt counters for a fresh session. */
    startNewSession?: (sessionId: string) => void;
    setReasoningEffort?: (effort: ReasoningEffort) => Promise<void>;
    recordModelChange?: () => Promise<void>;
  };
  // Flag to indicate if an overwrite has been confirmed
  overwriteConfirmed?: boolean;
  /** Abort signal for cancelling long-running slash command operations via ESC. */
  abortSignal?: AbortSignal;
  confirmAction?: (title: string, content: string) => Promise<boolean>;
  /**
   * Protects a state change until dispatch settles. Returns false if the
   * command can no longer commit.
   */
  beginCommit?: () => boolean;
}

/**
 * The return type for a command action that results in scheduling a tool call.
 */
export interface ToolActionReturn {
  type: 'tool';
  toolName: string;
  toolArgs: Record<string, unknown>;
  restoreResponseBinding?: RestoreToolResponseBinding;
}

/** The return type for a command action that results in the app quitting. */
export interface QuitActionReturn {
  type: 'quit';
  messages: HistoryItem[];
}

/**
 * The return type for a command action that results in a simple message
 * being displayed to the user.
 */
export interface MessageActionReturn {
  type: 'message';
  messageType: 'info' | 'warning' | 'error';
  content: string;
  /** Files already written by the command; advisory metadata for ACP clients. */
  artifacts?: ToolArtifact[];
}

export type GoalCommandOperation =
  | { kind: 'status' }
  | { kind: 'set'; objective: string }
  | { kind: 'edit'; objective: string }
  | { kind: 'pause' }
  | { kind: 'resume' }
  | { kind: 'clear' };

export interface GoalControlActionReturn {
  type: 'goal_control';
  operation: GoalCommandOperation;
  response: GoalStateResponse;
  cause?: GoalStateCause;
}

/**
 * The return type for a command action that streams multiple messages.
 * Used for long-running operations that need to send progress updates.
 */
export interface StreamMessagesActionReturn {
  type: 'stream_messages';
  messages: AsyncGenerator<
    {
      messageType: 'info' | 'warning' | 'error';
      content: string;
      /**
       * Machine-readable companion to `content` for consumers that render the
       * message themselves. Only the compression commands set it.
       */
      contextCompression?: ContextCompressionMeta;
      /**
       * Same, for the invocation note. A separate key on purpose: the two
       * frames merge into one block, where a shared key would be overwritten.
       */
      contextCompressionNotice?: ContextCompressionNotice;
    },
    void,
    unknown
  >;
}

/**
 * The return type for a command action that needs to open a dialog.
 */
export interface OpenDialogActionReturn {
  type: 'dialog';

  /** Optional session ID to pass directly to the dialog handler (e.g., for /resume <id>). */
  sessionId?: string;

  /** Pre-filtered sessions for the picker (e.g., multiple title matches from /resume <title>). */
  matchedSessions?: SessionListItem[];

  /** Optional session name for /branch — passed through to handleBranch. */
  name?: string;

  /**
   * Optional persist scope for model dialog — controls which settings file
   * the model selection is written to ('workspace' = project, 'user' = global).
   */
  persistScope?: 'workspace' | 'user';

  dialog:
    | 'help'
    | 'arena_start'
    | 'arena_select'
    | 'arena_stop'
    | 'arena_status'
    | 'auth'
    | 'theme'
    | 'editor'
    | 'settings'
    | 'statusline'
    | 'memory'
    | 'model'
    | 'fast-model'
    | 'advisor-model'
    | 'voice-model'
    | 'vision-model'
    | 'compaction-model'
    | 'video-model'
    | 'image-model'
    | 'subagent_create'
    | 'subagent_list'
    | 'skills_manage'
    | 'trust'
    | 'permissions'
    | 'approval-mode'
    | 'effort'
    | 'output-style'
    | 'resume'
    | 'delete'
    | 'branch'
    | 'extensions_manage'
    | 'hooks'
    | 'mcp'
    | 'rewind'
    | 'artifacts'
    | 'diff'
    | 'stats';
}

/**
 * The return type for a command action that results in replacing
 * the entire conversation history.
 */
export interface LoadHistoryActionReturn {
  type: 'load_history';
  history: HistoryItemWithoutId[];
  clientHistory: Content[]; // The history for the generative client
}

/**
 * The return type for a command action that should immediately submit
 * content as a prompt to the model.
 */
export interface SubmitPromptActionReturn {
  type: 'submit_prompt';
  content: PartListUnion;
  /** Optional callback invoked after the agent turn completes successfully. */
  onComplete?: () => Promise<void>;
  /** Refresh context-file-backed instructions after this prompt writes them. */
  refreshContextFilesOnWrite?: boolean;
  /**
   * Optional per-turn model id. When set, this prompt (and any tool-call
   * continuations it spawns) runs on the given model without changing the
   * session's selected model or persisting anything; it auto-reverts on the
   * next user turn.
   */
  modelOverride?: string;
}

/**
 * The return type for a command action that needs to pause and request
 * confirmation for a set of shell commands before proceeding.
 */
export interface ConfirmShellCommandsActionReturn {
  type: 'confirm_shell_commands';
  /** The list of shell commands that require user confirmation. */
  commandsToConfirm: string[];
  /** The original invocation context to be re-run after confirmation. */
  originalInvocation: {
    raw: string;
  };
}

export interface ConfirmActionReturn {
  type: 'confirm_action';
  /** The React node to display as the confirmation prompt. */
  prompt: ReactNode;
  /** The original invocation context to be re-run after confirmation. */
  originalInvocation: {
    raw: string;
  };
}

export type SlashCommandActionReturn =
  | ToolActionReturn
  | MessageActionReturn
  | StreamMessagesActionReturn
  | QuitActionReturn
  | OpenDialogActionReturn
  | LoadHistoryActionReturn
  | SubmitPromptActionReturn
  | GoalControlActionReturn
  | ConfirmShellCommandsActionReturn
  | ConfirmActionReturn;

export enum CommandKind {
  BUILT_IN = 'built-in',
  FILE = 'file',
  MCP_PROMPT = 'mcp-prompt',
  SKILL = 'skill',
}

/**
 * Execution mode for a slash command invocation.
 * - interactive: React/Ink UI mode (terminal)
 * - non_interactive: headless CLI mode (text/JSON output)
 * - acp: ACP/Zed editor integration mode
 */
export type ExecutionMode = 'interactive' | 'non_interactive' | 'acp';

/**
 * The source of a slash command, used for Help grouping, completion badges,
 * and ACP available-command metadata.
 *
 * Distinct from CommandKind: CommandKind drives loader logic (4 values);
 * CommandSource drives display and user mental model (5+ values).
 */
export type CommandSource =
  | 'builtin-command' // BuiltinCommandLoader
  | 'bundled-skill' // BundledSkillLoader
  | 'skill-dir-command' // FileCommandLoader (user/project, no extensionName)
  | 'plugin-command' // FileCommandLoader (extension, extensionName set)
  | 'mcp-prompt' // McpPromptLoader
  | 'workflow-command'; // SavedWorkflowLoader (.qwen/workflows/<name>.js)
// Reserved for future loaders (not implemented in Phase 1):
// | 'plugin-skill'
// | 'dynamic-skill'

export function slashInvocationSentToModel(
  sentToModel: boolean,
  invocation: SkillInvocation | undefined,
  promptId: string | undefined,
): boolean {
  return sentToModel && !(invocation && promptId);
}

export function skillInvocation(command: SlashCommand, displayText: string) {
  if (command.kind !== CommandKind.SKILL) return undefined;
  const source =
    command.source === 'bundled-skill'
      ? 'bundled'
      : (command.skillDetail?.level ?? command.sourceDetail);
  return { displayText, skillActivation: manualSkillActivation(source) };
}

export type CommandSourceDetail =
  | 'user'
  | 'project'
  | 'custom'
  | 'extension'
  | 'plugin';

export interface CommandCompletionItem {
  value: string;
  label?: string;
  description?: string;
  /** Whether the completion represents a directory path. When true, handleAutocomplete should NOT append a trailing space so the user can continue tab-completing deeper into the directory tree. */
  isDirectory?: boolean;
}

// The standardized contract for any command in the system.
export interface SlashCommand {
  name: string;
  altNames?: string[];
  description: string;
  hidden?: boolean;
  /** Higher values win when slash completion candidates have comparable match quality. */
  completionPriority?: number;

  kind: CommandKind;

  // Optional metadata for extension commands
  extensionName?: string;

  // ── Phase 1: source & execution type ──────────────────────────────────
  /**
   * The source of this command. Set by the Loader, not by the command itself.
   * Will replace CommandKind as the canonical source identifier in a future phase.
   */
  source?: CommandSource;

  /**
   * Human-readable source label for display in Help, completion badges, etc.
   * - builtin-command → "Built-in"
   * - bundled-skill   → "Skill"
   * - skill-dir-command → "Custom"
   * - plugin-command  → "Plugin: <extensionName>"
   * - mcp-prompt      → "MCP: <serverName>"
   * Set by the Loader; may be overridden by the command itself.
   */
  sourceLabel?: string;

  /**
   * Stable, non-localized source detail for semantic routing and badges.
   * `sourceLabel` is user-visible display text and may be localized.
   */
  sourceDetail?: CommandSourceDetail;

  // ── Phase 1: mode capability ───────────────────────────────────────────
  /**
   * Which execution modes this command is available in.
   * Explicit declaration is always authoritative. If omitted, the system falls
   * back to a conservative default based on CommandKind.
   * See getEffectiveSupportedModes() in commandUtils.ts for the full logic.
   */
  supportedModes?: ExecutionMode[];

  /**
   * Whether the interactive UI may execute this command immediately while a
   * model response is streaming. Commands opt in only when they do not submit
   * a model turn or mutate conversation state owned by the active turn.
   */
  canRunDuringStreaming?: boolean;

  /** Whether Esc may abandon a running action. Defaults to true. */
  canCancel?: boolean;

  // ── Phase 1: visibility ────────────────────────────────────────────────
  /**
   * Whether users can invoke this command via a slash command.
   * Defaults to true for all commands.
   */
  userInvocable?: boolean;

  /**
   * Whether the model can invoke this command via a tool call.
   * Defaults to false. prompt-type commands (skills, file commands, MCP prompts)
   * should be true. Built-in commands must always be false.
   */
  modelInvocable?: boolean;

  // ── Phase 3 reserved: UX metadata (defined now, unused until Phase 3) ─
  /**
   * Argument hint shown after the command name in the completion menu.
   * Example: "<model-id>" / "show|list|set <id>"
   */
  argumentHint?: string;

  /**
   * Whether command-picker clients should wait for additional user input before
   * submitting this command. Defaults are inferred from command metadata.
   */
  acceptsInput?: boolean;

  /**
   * When true, accepting this command from the slash auto-completion popup
   * (e.g. typing `/skil` and pressing Enter on the highlighted `skills`
   * suggestion) submits `/<name>` immediately rather than just inserting
   * the text and forcing a second Enter.
   *
   * Set this only on commands whose bare action takes no required argument
   * — typically commands whose action just opens a dialog. Commands with
   * subCommands or arg-based completion should leave this false so users
   * can navigate further.
   */
  submitOnAccept?: boolean;

  /**
   * Describes when to use this command — injected into the model-visible
   * description for modelInvocable commands.
   */
  whenToUse?: string;

  /**
   * Non-localized description reserved for model-visible metadata. Stays stable
   * across UI locale changes; `description` is what the UI surface renders.
   */
  modelDescription?: string;

  /** Usage examples shown in Help and completion. */
  examples?: string[];

  /**
   * The documented `/name` of a saved-workflow command. `CommandService` may
   * rename an extension workflow on a collision; a `slashCommands.disabled`
   * entry written with this name still matches the renamed command.
   */
  workflowName?: string;

  /** Parsed skill metadata for skill-backed commands. Used by ACP clients. */
  skillDetail?: {
    name: string;
    // The manifest spelling when `name` carries an owner prefix; carried
    // because the extension-skill store and the manifest both key on it.
    authoredName?: string;
    description?: string;
    filePath?: string;
    level?: string;
    extensionName?: string;
  };

  // The action to run. Optional for parent commands that only group sub-commands.
  action?: (
    context: CommandContext,
    args: string, // TODO: Remove args. CommandContext now contains the complete invocation.
  ) =>
    | void
    | SlashCommandActionReturn
    | Promise<void | SlashCommandActionReturn>;

  // Provides argument completion
  completion?: (
    context: CommandContext,
    partialArg: string,
  ) => Promise<Array<string | CommandCompletionItem> | null>;

  subCommands?: SlashCommand[];
}
