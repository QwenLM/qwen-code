/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Subagent configuration types.
 *
 * Agent runtime types (PromptConfig, ModelConfig, RunConfig, ToolConfig,
 * AgentTerminateMode) are canonically defined in agents/runtime/agent-types.ts.
 */

import type {
  ModelConfig,
  RunConfig,
  PromptConfig,
  ToolConfig,
} from '../agents/runtime/agent-types.js';
import type { ReasoningEffort } from '../core/reasoning-effort.js';

/**
 * Subagent-only permission mode. NOT a member of the global `ApprovalMode`
 * enum (adding it there would surface it in the session model/approval
 * pickers, where it has no meaning). Valid only on a subagent definition's
 * {@link SubagentConfig.approvalMode}: it resolves to `'default'` run behavior
 * (tool calls require confirmation) and, for an interactive background run,
 * surfaces those confirmations to the parent session instead of auto-denying.
 */
export const BUBBLE_APPROVAL_MODE = 'bubble';

/**
 * Represents the storage level for a subagent configuration.
 * - 'session': Session-level agents provided at runtime, read-only (highest priority)
 * - 'project': Stored in `.qwen/agents/` within the project directory
 * - 'user': Stored in `~/.qwen/agents/` in the user's home directory
 * - 'extension': Provided by an installed extension
 * - 'builtin': Built-in agents embedded in the codebase, always available (lowest priority)
 */
export type SubagentLevel =
  | 'session'
  | 'project'
  | 'user'
  | 'extension'
  | 'builtin';

/**
 * Declares that a subagent's turn is executed by an external agent process
 * speaking ACP or Codex app-server, rather than the in-process reasoning loop.
 *
 * `parseAgentExecutor` validates this strictly: an unrecognized `kind`, a
 * missing/blank `command`, or a malformed `args` yields `undefined`. The
 * frontmatter loader then **rejects the whole definition** rather than dropping
 * the field — a dropped field would leave the definition running in-process,
 * silently substituting a different agent for the one it asked for. This is a
 * deliberate divergence from the lenient drop used for `mcpServers` and `hooks`.
 */
export interface SubagentExecutorSpec {
  /** Protocol used by the external executable. */
  kind: 'acp' | 'codex';
  /** Executable to run, resolved on PATH. */
  command: string;
  /** Arguments passed to `command`. Omitted when the definition declares none. */
  args?: string[];
}

/**
 * Core configuration for a subagent as stored in Markdown files.
 * This interface represents the file-based configuration that gets
 * converted to runtime configuration for AgentHeadless.
 */
export interface SubagentConfig {
  /** Unique name identifier for the subagent */
  name: string;

  /** Human-readable description of when and how to use this subagent */
  description: string;

  /**
   * Optional list of tool names that this subagent is allowed to use.
   * If omitted, the subagent inherits all available tools.
   */
  tools?: string[];

  /**
   * Optional list of tool names that this subagent is NOT allowed to use.
   * Applied after the allowlist (`tools`) and MCP bypass. Supports
   * MCP server-level patterns (e.g., "mcp__server" blocks all tools
   * from that server).
   */
  disallowedTools?: string[];

  /**
   * Optional permission mode for this subagent.
   * Controls how tool calls are approved during execution.
   * Valid values: 'default', 'plan', 'auto-edit', 'yolo', 'bubble'.
   * If omitted, the resolved mode depends on the parent's mode
   * (permissive parent modes win; otherwise defaults to 'auto-edit').
   *
   * `'bubble'` is a subagent-only mode (not a session-level ApprovalMode):
   * it runs like 'default' (tool calls require confirmation), but when the
   * agent runs in the background in an interactive session, a confirmation
   * it needs is surfaced ("bubbled") to the parent session's UI as a queued
   * approval prompt instead of being auto-denied. Non-interactive sessions
   * (and foreground runs, which prompt inline) treat it as plain 'default'.
   */
  approvalMode?: string;

  /**
   * System prompt content that defines the subagent's behavior.
   * Supports ${variable} templating via ContextState.
   */
  systemPrompt: string;

  /** Storage level - determines where the configuration file is stored */
  level: SubagentLevel;

  /** Absolute path to the configuration file. Optional for session subagents. */
  filePath?: string;

  /**
   * Optional model selector.
   * - Omitted or 'inherit': use the main conversation model
   * - 'fast': use the configured fast model when available; supports
   *   authType-qualified fastModel settings and silently inherits otherwise
   * - 'model-id': use the given model with the main conversation authType
   * - 'authType:model-id': use the given authType and model ID
   */
  model?: string;

  /**
   * Optional reasoning effort for this agent alone (CC `effort`): a tier
   * `/effort` accepts, applied to the agent's own model configuration when it
   * runs through `SubagentManager.createAgentHeadless`. An explicit
   * per-invocation effort still wins over it.
   */
  effort?: ReasoningEffort;

  /**
   * Optional runtime configuration. If not provided, uses defaults.
   * Can specify max_time_minutes and max_turns.
   */
  runConfig?: Partial<RunConfig>;

  /**
   * Optional color for runtime display.
   * If 'auto' or omitted, uses automatic color assignment.
   */
  color?: string;

  /**
   * When true, this agent defaults to a background task when spawned.
   * An explicit `run_in_background` tool parameter takes precedence.
   */
  background?: boolean;

  /**
   * Optional Claude-Code-compatible permission mode (`acceptEdits`, `auto`,
   * `bypassPermissions`, `default`, `dontAsk`, `plan`). Carried through from
   * frontmatter for parity with `.claude/agents/*.md` files. At parse time it
   * is normalised to {@link approvalMode} via
   * `claudePermissionModeToApprovalMode()`; if both `permissionMode` and
   * `approvalMode` are present in frontmatter, `approvalMode` wins.
   */
  permissionMode?: string;

  /**
   * Optional maximum number of turns before the agent halts. Positive integer.
   * Top-level promotion of the legacy `runConfig.max_turns` field; when both
   * are set, top-level `maxTurns` wins.
   */
  maxTurns?: number;

  /**
   * Optional per-agent MCP server overrides. CC 2.1.168 declarative-agent
   * field `mcpServers` (`gS8`); carried verbatim so `.claude/agents/*.md`
   * round-trips. Validated shallowly at parse time (record-of-records shape,
   * see `parseAgentMcpServers`); the per-spec union (`stdio` / `sse` / `http`
   * / ...) is enforced by the runtime MCP loader when the subagent spawns.
   */
  mcpServers?: Record<string, unknown>;

  /**
   * Optional per-agent hook overrides. CC 2.1.168 declarative-agent field
   * `hooks` (`TKO`); carried verbatim so `.claude/agents/*.md` round-trips.
   * Validated shallowly at parse time (record-of-arrays shape, see
   * `parseAgentHooks`); the per-matcher discriminated union is enforced by
   * `SessionHooksManager` when the subagent spawns. Keys are
   * `HookEventName` literals (`PreToolUse`, `PostToolUse`, ...).
   */
  hooks?: Record<string, unknown>;

  /**
   * Optional external executor. When present, the subagent's turn is run by an
   * external agent process instead of the in-process `AgentCore` reasoning
   * loop; `SubagentManager.createAgentHeadless` dispatches to the executor
   * injected via `Config.setExternalAgentExecutor`.
   *
   * Absent (the default) keeps the in-process executor. A definition that
   * declares an executor while none is injected fails loudly rather than
   * silently falling back to in-process.
   *
   * `command` is resolved on PATH. Project-level executors require a trusted
   * workspace. Declared host tool restrictions, MCP servers, hooks and
   * model/provider overrides are unsupported and rejected before spawning.
   */
  executor?: SubagentExecutorSpec;

  /** Requires container execution; cannot lower the operator's backend policy. */
  executionBackend?: 'container';

  /**
   * Indicates whether this is a built-in agent.
   * Built-in agents cannot be modified or deleted.
   */
  readonly isBuiltin?: boolean;

  /**
   * For extension-level subagents: the name of the providing extension
   */
  extensionName?: string;
}

/**
 * Concrete model route a subagent definition's `model:` selector resolves
 * to: the model ID plus the auth type a dedicated ContentGenerator must be
 * created with. Returned by `SubagentManager.resolveSubagentModelRoute`
 * for spawn paths that need the definition's provider route (e.g. Agent
 * Team teammates, #10071).
 */
export interface SubagentModelRoute {
  /** Concrete model ID the selector resolved to. */
  modelId: string;
  /** Auth type that hosts the model on this route. */
  authType: string;
}

/**
 * Runtime configuration that converts file-based config to AgentHeadless.
 * This interface maps SubagentConfig to the existing runtime interfaces.
 */
export interface SubagentRuntimeConfig {
  /** Prompt configuration for AgentHeadless */
  promptConfig: PromptConfig;

  /** Model configuration for AgentHeadless */
  modelConfig: ModelConfig;

  /** Runtime execution configuration for AgentHeadless */
  runConfig: RunConfig;

  /** Optional tool configuration for AgentHeadless */
  toolConfig?: ToolConfig;
}

/**
 * Result of a validation operation on a subagent configuration.
 */
export interface ValidationResult {
  /** Whether the configuration is valid */
  isValid: boolean;

  /** Array of error messages if validation failed */
  errors: string[];

  /** Array of warning messages (non-blocking issues) */
  warnings: string[];
}

/**
 * Options for listing subagents.
 */
export interface ListSubagentsOptions {
  /** Filter by storage level */
  level?: SubagentLevel;

  /** Filter by tool availability */
  hasTool?: string;

  /** Sort order for results */
  sortBy?: 'name' | 'lastModified' | 'level';

  /** Sort direction */
  sortOrder?: 'asc' | 'desc';

  /** Force refresh from disk, bypassing cache. Defaults to false. */
  force?: boolean;
}

/**
 * Options for creating a new subagent.
 */
export interface CreateSubagentOptions {
  /** Storage level for the new subagent */
  level: SubagentLevel;

  /** Whether to overwrite existing subagent with same name */
  overwrite?: boolean;

  /** Custom directory path (overrides default level-based path) */
  customPath?: string;

  /** Reject the mutation immediately before writing the agent file. */
  assertCanCommit?: () => void;
}

/**
 * Error thrown when a subagent operation fails.
 */
export class SubagentError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly subagentName?: string,
  ) {
    super(message);
    this.name = 'SubagentError';
  }
}

/**
 * Error codes for subagent operations.
 */
export const SubagentErrorCode = {
  NOT_FOUND: 'NOT_FOUND',
  ALREADY_EXISTS: 'ALREADY_EXISTS',
  INVALID_CONFIG: 'INVALID_CONFIG',
  INVALID_NAME: 'INVALID_NAME',
  FILE_ERROR: 'FILE_ERROR',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  TOOL_NOT_FOUND: 'TOOL_NOT_FOUND',
} as const;

export type SubagentErrorCode =
  (typeof SubagentErrorCode)[keyof typeof SubagentErrorCode];
