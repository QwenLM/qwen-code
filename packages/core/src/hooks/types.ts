/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { HookErrorType } from './hook-errors.js';
import type { ChildProcess } from 'child_process';
import type { Part, PartListUnion } from '@google/genai';
import type { ToolArtifact } from '../tools/tools.js';
import type { TaskStatus } from '../agents/tasks/types.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { isCommandHookArgs } from '../utils/exec-hook-config.js';
import { isHookIfRule } from './hook-if-rule.js';

export {
  EXEC_FORM_PROJECT_DIR_PLACEHOLDER,
  isCommandHookArgs,
} from '../utils/exec-hook-config.js';

const debugLogger = createDebugLogger('TRUSTED_HOOKS');

export enum HooksConfigSource {
  Project = 'project',
  User = 'user',
  System = 'system',
  Extensions = 'extensions',
  Session = 'session',
}

/**
 * Event names for the hook system
 */
export enum HookEventName {
  // PreToolUse - Before tool execution
  PreToolUse = 'PreToolUse',
  // PostToolUse - After tool execution
  PostToolUse = 'PostToolUse',
  // PostToolUseFailure - After tool execution fails
  PostToolUseFailure = 'PostToolUseFailure',
  // PostToolBatch - After a batch of tool calls resolves
  PostToolBatch = 'PostToolBatch',
  // Notification - When notifications are sent
  Notification = 'Notification',
  // UserPromptSubmit - When the user submits a prompt
  UserPromptSubmit = 'UserPromptSubmit',
  // UserPromptExpansion - When a slash command expands into a prompt
  UserPromptExpansion = 'UserPromptExpansion',
  // SessionStart - When a new session is started
  SessionStart = 'SessionStart',
  // Stop - Right before Claude concludes its response
  Stop = 'Stop',
  // MessageDisplay - Fires repeatedly as the assistant's reply streams, before Stop
  MessageDisplay = 'MessageDisplay',
  // SubagentStart - When a subagent (Task tool call) is started
  SubagentStart = 'SubagentStart',
  // SubagentStop - Right before a subagent (Task tool call) concludes its response
  SubagentStop = 'SubagentStop',
  // PreCompact - Before conversation compaction
  PreCompact = 'PreCompact',
  // PostCompact - After conversation compaction
  PostCompact = 'PostCompact',
  // SessionEnd - When a session is ending
  SessionEnd = 'SessionEnd',
  // SessionDelete - After an explicitly selected session is deleted
  SessionDelete = 'SessionDelete',
  // When a permission dialog is displayed
  PermissionRequest = 'PermissionRequest',
  // When AUTO-mode classification denies a tool call
  PermissionDenied = 'PermissionDenied',
  // StopFailure - When the turn ends due to an API error (instead of Stop)
  StopFailure = 'StopFailure',
  // TodoCreated - When a new todo item is added to the list (Qwen Code specific)
  TodoCreated = 'TodoCreated',
  // TodoCompleted - When a todo item's status changes to 'completed' (Qwen Code specific)
  TodoCompleted = 'TodoCompleted',
  // InstructionsLoaded - When an instruction or context file is loaded
  InstructionsLoaded = 'InstructionsLoaded',
  FileChanged = 'FileChanged',
}

/**
 * Hook execution phase for todo events
 * Used to split validation from side effects for atomic updates
 */
export enum HookPhase {
  /** Validation phase - hooks should only check and return block/approve decisions, no side effects */
  Validation = 'validation',
  /** PostWrite phase - hooks can perform side effects (logging, HTTP sync, etc.) after data is persisted */
  PostWrite = 'postWrite',
}

/**
 * Fields in the hooks configuration that are not hook event names
 */
export const HOOKS_CONFIG_FIELDS = ['enabled', 'disabled', 'notifications'];

/**
 * Hook configuration entry for command hooks
 */
export interface CommandHookConfig {
  type: HookType.Command;
  command: string;
  /**
   * Exec form: when set, `command` is the executable, spawned directly with
   * these arguments and no shell.
   */
  args?: string[];
  /** Executable as configured, before settings environment expansion. */
  commandForDisplay?: string;
  /** Args as configured, before settings environment expansion, for display. */
  argsForDisplay?: string[];
  name?: string;
  description?: string;
  /** Persisted per-hook switch; `false` keeps the hook from executing. Default true. */
  enabled?: boolean;
  timeout?: number;
  source?: HooksConfigSource;
  env?: Record<string, string>;
  async?: boolean;
  shell?: 'bash' | 'powershell';
  /** Custom status message to display while hook is executing */
  statusMessage?: string;
  onFailure?: HookOnFailure;
  if?: string;
  /** Skill frontmatter only: remove the hook after its first successful run. */
  once?: boolean;
}

/**
 * Hook configuration entry for HTTP hooks
 */
export interface HttpHookConfig {
  type: HookType.Http;
  url: string;
  headers?: Record<string, string>;
  allowedEnvVars?: string[];
  timeout?: number;
  if?: string;
  name?: string;
  description?: string;
  /** Persisted per-hook switch; `false` keeps the hook from executing. Default true. */
  enabled?: boolean;
  statusMessage?: string;
  once?: boolean;
  source?: HooksConfigSource;
  onFailure?: HookOnFailure;
}

/**
 * What happens to the action when a command or HTTP hook fails: `block`
 * treats the failure as the hook's exit code 2.
 */
export type HookOnFailure = 'continue' | 'block';

/**
 * Hook execution outcome - describes the result of hook execution
 */
export type HookExecutionOutcome =
  | 'success' // Hook executed successfully
  | 'blocking' // Hook blocked the operation
  | 'non_blocking_error' // Hook failed but doesn't block
  | 'cancelled' // Hook was cancelled/aborted by the caller
  | 'timeout'; // Hook ran past its timeout; distinct from a user cancel

/**
 * Context provided to function hooks for state access
 */
export interface FunctionHookContext {
  /** Optional messages for conversation context */
  messages?: Array<Record<string, unknown>>;
  /** Optional tool use ID for关联 to specific tool call */
  toolUseID?: string;
  /** Optional abort signal for cancellation */
  signal?: AbortSignal;
}

/**
 * Function hook callback type
 * Supports both simple boolean semantics and complex HookOutput semantics
 * - Return boolean: true=success, false=blocking error
 * - Return HookOutput: for advanced control over hook behavior
 * - Return undefined: treated as {continue: true} (success)
 */
export type FunctionHookCallback = (
  input: HookInput,
  context?: FunctionHookContext,
) => Promise<HookOutput | boolean | undefined>;

/**
 * Hook configuration entry for function hooks (Session Hook specific)
 */
export interface FunctionHookConfig {
  type: HookType.Function;
  id?: string;
  name?: string;
  description?: string;
  timeout?: number;
  callback: FunctionHookCallback;
  errorMessage: string;
  statusMessage?: string;
  /** Optional callback invoked on successful hook execution */
  onHookSuccess?: (result: HookExecutionResult) => void;
}

/**
 * LLM Hook response format - used by prompt hooks
 */
export interface LLMHookResponse {
  /** true = allow operation, false = block operation */
  ok: boolean;
  /** Decision reason (required when ok=false, shown to user) */
  reason?: string;
  /** Optional additional context to add to conversation */
  additionalContext?: string;
}

/**
 * Hook configuration entry for prompt hooks
 * Sends hook input to LLM for single-turn evaluation
 */
export interface PromptHookConfig {
  type: HookType.Prompt;
  /** Prompt template with $ARGUMENTS placeholder for hook input JSON */
  prompt: string;
  /** Optional model override (defaults to the user's current model) */
  model?: string;
  /** Timeout in seconds (default 30) */
  timeout?: number;
  name?: string;
  description?: string;
  /** Persisted per-hook switch; `false` keeps the hook from executing. Default true. */
  enabled?: boolean;
  source?: HooksConfigSource;
  statusMessage?: string;
  if?: string;
}

/**
 * Messages provider callback type for automatically passing conversation history
 * to function hooks during execution
 */
export type MessagesProvider = () => Array<Record<string, unknown>> | undefined;

export type HookConfig =
  | CommandHookConfig
  | HttpHookConfig
  | FunctionHookConfig
  | PromptHookConfig;

/**
 * Hook definition with matcher
 */
export interface HookDefinition {
  matcher?: string;
  sequential?: boolean;
  hooks: HookConfig[];
}

/**
 * Hook implementation types
 */
export enum HookType {
  Command = 'command',
  Http = 'http',
  Function = 'function',
  Prompt = 'prompt',
}

export function isNonBlankHookCommand(command: unknown): command is string {
  return typeof command === 'string' && command.trim().length > 0;
}

/**
 * What a command hook runs, exactly: the command, plus its `args` in exec
 * form, so two exec-form hooks with the same executable stay distinct.
 */
export function commandHookIdentity(hook: CommandHookConfig): string {
  return hook.args === undefined
    ? hook.command
    : JSON.stringify([hook.command, hook.args]);
}

/** A command hook as one readable line, with exec-form `args` appended. */
export function formatCommandHook(
  hook: Pick<CommandHookConfig, 'command' | 'args' | 'argsForDisplay'>,
): string {
  if (!isCommandHookArgs(hook.args)) return hook.command;
  const args = isCommandHookArgs(hook.argsForDisplay)
    ? hook.argsForDisplay
    : hook.args;
  return [hook.command, ...args]
    .map((part) => (/^[^\s"']+$/.test(part) ? part : JSON.stringify(part)))
    .join(' ');
}

const ON_FAILURE_BLOCKING_EVENTS: ReadonlySet<HookEventName> = new Set([
  HookEventName.PreToolUse,
  HookEventName.PostToolUse,
  HookEventName.PostToolBatch,
  HookEventName.UserPromptSubmit,
  HookEventName.UserPromptExpansion,
  HookEventName.PreCompact,
  HookEventName.PermissionRequest,
  HookEventName.TodoCreated,
]);

export function onFailureNoEffectReason(
  config: HookConfig,
  eventName?: HookEventName,
  phase?: HookPhase,
): string | undefined {
  if (config.type !== HookType.Command && config.type !== HookType.Http) {
    return `${config.type} hooks`;
  }
  if (config.type === HookType.Command && config.async === true) {
    return 'async hooks';
  }
  if (
    eventName !== undefined &&
    (!ON_FAILURE_BLOCKING_EVENTS.has(eventName) ||
      (eventName === HookEventName.TodoCreated &&
        phase === HookPhase.PostWrite))
  ) {
    return `${eventName} hooks`;
  }
  return undefined;
}

export function withOnFailure(
  hook: CommandHookConfig | HttpHookConfig,
  key: string,
  eventName?: HookEventName,
  phase?: HookPhase,
): string {
  return hook.onFailure === 'block' &&
    onFailureNoEffectReason(hook, eventName, phase) === undefined
    ? `${key}:onFailure=block`
    : key;
}

/**
 * Generate a unique key for a hook configuration
 */
export function getHookKey(
  hook: HookConfig,
  eventName?: HookEventName,
  phase?: HookPhase,
): string {
  return withIf(hook, getHookKeyWithoutIf(hook, eventName, phase));
}

/**
 * Keeps copies of one hook with different `if` conditions apart. A malformed
 * `if` is ignored, so it does not set its hook apart either.
 */
export function withIf(hook: HookConfig, key: string): string {
  return 'if' in hook && isHookIfRule(hook.if) ? `${key}:if=${hook.if}` : key;
}

function getHookKeyWithoutIf(
  hook: HookConfig,
  eventName?: HookEventName,
  phase?: HookPhase,
): string {
  const name = hook.name ?? '';
  switch (hook.type) {
    case HookType.Command: {
      const identity = commandHookIdentity(hook);
      return withOnFailure(
        hook,
        name ? `${name}:${identity}` : identity,
        eventName,
        phase,
      );
    }
    case HookType.Http:
      return withOnFailure(
        hook,
        name ? `${name}:${hook.url}` : hook.url,
        eventName,
        phase,
      );
    case HookType.Function:
      return name
        ? `${name}:${hook.id ?? 'function'}`
        : (hook.id ?? 'function');
    case HookType.Prompt:
      return name ? `${name}:${hook.prompt}` : hook.prompt;
    default:
      return name || 'unknown';
  }
}

/**
 * Decision types for hook outputs
 */
export type HookDecision = 'ask' | 'block' | 'deny' | 'approve' | 'allow';

/**
 * Base hook input - common fields for all events
 */
export interface HookInput {
  session_id: string;
  source_type?: string;
  source_id?: string;
  transcript_path: string;
  cwd: string;
  hook_event_name: string;
  timestamp: string;
  /**
   * Approval mode of the session. Tool and subagent events report the mode
   * that applied to them instead.
   */
  permission_mode?: PermissionMode;
  /** Present only when the event fires inside a subagent. */
  agent_id?: string;
  /** Prompt id of the model turn the event belongs to, when known. */
  prompt_id?: string;
}

export type InstructionMemoryType = 'user' | 'project' | 'local' | 'extension';

export type InstructionLoadReason = 'session_start' | 'include' | 'refresh';

/**
 * Input for InstructionsLoaded hook events
 */
export interface InstructionsLoadedInput extends HookInput {
  file_path: string;
  memory_type: InstructionMemoryType;
  load_reason: InstructionLoadReason;
  trigger_file_path?: string;
  parent_file_path?: string;
}

export type FileChangeEvent = 'add' | 'change' | 'unlink';

export interface FileChangedInput extends HookInput {
  file_path: string;
  event: FileChangeEvent;
}

/**
 * Base hook output - common fields for all events
 */
export interface HookOutput {
  continue?: boolean;
  stopReason?: string;
  suppressOutput?: boolean;
  systemMessage?: string;
  terminalSequence?: string;
  decision?: HookDecision;
  reason?: string;
  hookSpecificOutput?: Record<string, unknown>;
}

export function isToolArtifactLike(value: unknown): value is ToolArtifact {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const artifact = value as Record<string, unknown>;
  return (
    typeof artifact['title'] === 'string' &&
    isOptionalString(artifact, 'kind') &&
    isOptionalString(artifact, 'storage') &&
    isOptionalString(artifact, 'description') &&
    isOptionalString(artifact, 'workspacePath') &&
    isOptionalString(artifact, 'managedId') &&
    isOptionalString(artifact, 'url') &&
    isOptionalString(artifact, 'mimeType') &&
    (artifact['sizeBytes'] === undefined ||
      (typeof artifact['sizeBytes'] === 'number' &&
        Number.isSafeInteger(artifact['sizeBytes']) &&
        artifact['sizeBytes'] >= 0)) &&
    (artifact['metadata'] === undefined ||
      isToolArtifactMetadataLike(artifact['metadata']))
  );
}

function isToolArtifactMetadataLike(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  return Object.values(value).every(
    (item) =>
      item === null ||
      typeof item === 'string' ||
      typeof item === 'boolean' ||
      (typeof item === 'number' && Number.isFinite(item)),
  );
}

function isOptionalString(
  value: Record<string, unknown>,
  key: string,
): boolean {
  return value[key] === undefined || typeof value[key] === 'string';
}

export const MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH = 10_000;

export function sanitizeUserPromptExpansionAdditionalContext(
  raw: string,
): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .slice(0, MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH)
    .replace(/&(?:a(?:mp?)?|lt?|gt?)?$/, '');
}

/**
 * Factory function to create the appropriate hook output class based on event name
 * Returns specialized HookOutput subclasses for events with specific methods
 */
export function createHookOutput(
  eventName: string,
  data: Partial<HookOutput>,
): DefaultHookOutput {
  switch (eventName) {
    case HookEventName.PreToolUse:
      return new PreToolUseHookOutput(data);
    case HookEventName.PostToolUse:
      return new PostToolUseHookOutput(data);
    case HookEventName.PostToolUseFailure:
      return new PostToolUseFailureHookOutput(data);
    case HookEventName.UserPromptExpansion:
      return new UserPromptExpansionHookOutput(data);
    case HookEventName.PostToolBatch:
      return new PostToolBatchHookOutput(data);
    case HookEventName.Stop:
    case HookEventName.SubagentStop:
      return new StopHookOutput(data);
    case HookEventName.PermissionRequest:
      return new PermissionRequestHookOutput(data);
    default:
      return new DefaultHookOutput(data);
  }
}

/**
 * Whether a hook's output is a blocking decision on this event: for PreToolUse
 * the permission decision wins over the generic `decision` field. The HTTP
 * runner and the progress reporting both use this one test, so they report
 * such a decision the same way.
 *
 * It covers decisions only. Output that stops the turn with `continue: false`,
 * or a PreToolUse `ask`, also keeps a tool call from proceeding but is not a
 * blocking decision here, and the function runner applies its own test that
 * counts `continue: false`. Reporting a stop is left to the progress display.
 */
export function isBlockingHookOutput(
  eventName: string,
  data: Partial<HookOutput>,
): boolean {
  const output = createHookOutput(eventName, data);
  if (output instanceof PreToolUseHookOutput) {
    return output.isDenied();
  }
  if (output instanceof PermissionRequestHookOutput) {
    const decision = output.getPermissionDecision();
    return decision
      ? decision.behavior !== 'allow'
      : output.isBlockingDecision();
  }
  return output.isBlockingDecision();
}

/**
 * Default implementation of HookOutput with utility methods
 */
export class DefaultHookOutput implements HookOutput {
  continue?: boolean;
  stopReason?: string;
  suppressOutput?: boolean;
  systemMessage?: string;
  terminalSequence?: string;
  decision?: HookDecision;
  reason?: string;
  hookSpecificOutput?: Record<string, unknown>;

  constructor(data: Partial<HookOutput> = {}) {
    this.continue = data.continue;
    this.stopReason = data.stopReason;
    this.suppressOutput = data.suppressOutput;
    this.systemMessage = data.systemMessage;
    this.terminalSequence = data.terminalSequence;
    this.decision = data.decision;
    this.reason = data.reason;
    this.hookSpecificOutput = data.hookSpecificOutput;
  }

  /**
   * Check if this output represents a blocking decision
   */
  isBlockingDecision(): boolean {
    return this.decision === 'block' || this.decision === 'deny';
  }

  /**
   * Check if this output requests to stop execution
   */
  shouldStopExecution(): boolean {
    return this.continue === false;
  }

  /**
   * Get the effective reason for blocking or stopping
   */
  getEffectiveReason(): string {
    for (const reason of [this.stopReason, this.reason]) {
      if (typeof reason === 'string' && reason.trim()) return reason;
    }
    return 'No reason provided';
  }

  protected getRawAdditionalContext(): string | undefined {
    const context = this.hookSpecificOutput?.['additionalContext'];
    return typeof context === 'string' ? context : undefined;
  }

  /**
   * Get sanitized additional context for adding to responses.
   */
  getAdditionalContext(): string | undefined {
    const context = this.getRawAdditionalContext();
    if (context !== undefined) {
      // Sanitize by escaping < and > to prevent tag injection
      return context.replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }
    return undefined;
  }

  getArtifacts(): ToolArtifact[] {
    const artifacts = this.hookSpecificOutput?.['artifacts'];
    if (!Array.isArray(artifacts)) {
      return [];
    }
    return artifacts.filter(isToolArtifactLike);
  }

  /**
   * Check if execution should be blocked and return error info
   */
  getBlockingError(): { blocked: boolean; reason: string } {
    if (this.isBlockingDecision()) {
      return {
        blocked: true,
        reason: this.getEffectiveReason(),
      };
    }
    return { blocked: false, reason: '' };
  }

  /**
   * Check if context clearing was requested by hook.
   */
  shouldClearContext(): boolean {
    return false;
  }
}

/**
 * Specific hook output class for PreToolUse events.
 */
export class PreToolUseHookOutput extends DefaultHookOutput {
  /**
   * Get permission decision from hook output
   * @returns 'allow' | 'deny' | 'ask' | undefined
   */
  getPermissionDecision(): 'allow' | 'deny' | 'ask' | undefined {
    if (
      typeof this.hookSpecificOutput === 'object' &&
      this.hookSpecificOutput !== null &&
      'permissionDecision' in this.hookSpecificOutput
    ) {
      const decision = this.hookSpecificOutput['permissionDecision'];
      if (decision === 'allow' || decision === 'deny' || decision === 'ask') {
        return decision;
      }
    }
    // Fall back to base decision field
    if (this.decision === 'allow' || this.decision === 'approve') {
      return 'allow';
    }
    if (this.decision === 'deny' || this.decision === 'block') {
      return 'deny';
    }
    if (this.decision === 'ask') {
      return 'ask';
    }
    return undefined;
  }

  /**
   * Get permission decision reason
   */
  getPermissionDecisionReason(): string | undefined {
    if (
      typeof this.hookSpecificOutput === 'object' &&
      this.hookSpecificOutput !== null &&
      'permissionDecisionReason' in this.hookSpecificOutput
    ) {
      const reason = this.hookSpecificOutput['permissionDecisionReason'];
      if (typeof reason === 'string') {
        return reason;
      }
    }
    return this.reason;
  }

  /**
   * Check if permission was denied
   */
  isDenied(): boolean {
    return this.getPermissionDecision() === 'deny';
  }

  /**
   * Check if user confirmation is required
   */
  isAsk(): boolean {
    return this.getPermissionDecision() === 'ask';
  }

  /**
   * Check if permission was allowed
   */
  isAllowed(): boolean {
    return this.getPermissionDecision() === 'allow';
  }

  /**
   * The canonical `updatedInput` as a detached copy that replaces the whole
   * tool input: `undefined` when absent, `null` when present but not a plain
   * object of transferable values.
   */
  getUpdatedInput(): Record<string, unknown> | null | undefined {
    return toUpdatedToolInput(this.hookSpecificOutput?.['updatedInput']);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * A hook's replacement tool input as a detached copy: `undefined` when
 * absent, `null` when present but not a plain object of transferable values.
 */
export function toUpdatedToolInput(
  value: unknown,
): Record<string, unknown> | null | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) return null;
  try {
    return structuredClone(value);
  } catch {
    return null;
  }
}

function toReplacementPart(value: unknown): Part | null {
  if (typeof value === 'string') return { text: value };
  if (!isPlainObject(value)) return null;
  if (typeof value['text'] === 'string') return { text: value['text'] };
  const media = value['inlineData'];
  return isPlainObject(media) &&
    typeof media['mimeType'] === 'string' &&
    typeof media['data'] === 'string'
    ? { inlineData: { mimeType: media['mimeType'], data: media['data'] } }
    : null;
}

/**
 * A hook's replacement for the output the model sees, in the shape of
 * `tool_response.llmContent`: `undefined` when absent, `null` when present but
 * not an object whose `llmContent` is a string or text and inline-data parts.
 */
export function toUpdatedToolOutput(
  value: unknown,
): PartListUnion | null | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) return null;
  const content = value['llmContent'];
  if (typeof content === 'string') return content;
  const parts = (Array.isArray(content) ? content : [content]).map(
    toReplacementPart,
  );
  return parts.includes(null) ? null : (parts as Part[]);
}

/**
 * Specific hook output class for PostToolUse events.
 * Default behavior is to allow tool usage if the hook does not explicitly set a decision.
 * This follows the security model of allowing by default unless explicitly blocked.
 */
export class PostToolUseHookOutput extends DefaultHookOutput {
  override decision: HookDecision;
  override reason: string;

  constructor(data: Partial<HookOutput> = {}) {
    super(data);
    // Default to allowing tool usage if hook does not provide explicit decision
    // This maintains backward compatibility and follows security model of allowing by default
    this.decision = data.decision ?? 'allow';
    this.reason = data.reason ?? 'No reason provided';

    // Log when default values are used to help with debugging
    if (data.decision === undefined) {
      debugLogger.debug(
        'PostToolUseHookOutput: No explicit decision set, defaulting to "allow"',
      );
    }
    if (data.reason === undefined) {
      debugLogger.debug(
        'PostToolUseHookOutput: No explicit reason set, defaulting to "No reason provided"',
      );
    }
  }

  /** See {@link toUpdatedToolOutput}. */
  getUpdatedToolOutput(): PartListUnion | null | undefined {
    return toUpdatedToolOutput(this.hookSpecificOutput?.['updatedToolOutput']);
  }
}

/**
 * Specific hook output class for PostToolUseFailure events.
 */
export class PostToolUseFailureHookOutput extends DefaultHookOutput {
  /**
   * Get additional context to provide error handling information
   */
  override getAdditionalContext(): string | undefined {
    return super.getAdditionalContext();
  }
}

/**
 * Specific hook output class for UserPromptExpansion events.
 */
export class UserPromptExpansionHookOutput extends DefaultHookOutput {
  override getAdditionalContext(): string | undefined {
    const raw = this.getRawAdditionalContext();
    if (raw === undefined) {
      return undefined;
    }
    return sanitizeUserPromptExpansionAdditionalContext(raw);
  }
}

/**
 * Specific hook output class for PostToolBatch events.
 */
export class PostToolBatchHookOutput extends DefaultHookOutput {
  /**
   * Check if batch processing should stop after the resolved tool calls.
   */
  override shouldStopExecution(): boolean {
    return super.shouldStopExecution() || this.isBlockingDecision();
  }
}

/**
 * Specific hook output class for Stop events.
 */
export class StopHookOutput extends DefaultHookOutput {
  override stopReason?: string;

  constructor(data: Partial<HookOutput> = {}) {
    super(data);
    this.stopReason = data.stopReason;
  }

  /**
   * Get the stop reason if provided
   */
  getStopReason(): string | undefined {
    if (!this.stopReason) {
      return undefined;
    }
    return `Stop hook feedback:\n${this.stopReason}`;
  }

  /**
   * The instruction that keeps the agent working, if any: the reason of a
   * block, or else `additionalContext` unless `continue: false` ends the turn.
   */
  getContinuationReason(): string | undefined {
    if (this.isBlockingDecision()) {
      return this.getEffectiveReason();
    }
    if (this.shouldStopExecution()) {
      return undefined;
    }
    return this.getAdditionalContext()?.trim() || undefined;
  }
}

/**
 * Permission suggestion type
 */
export interface PermissionSuggestion {
  type: string;
  tool?: string;
}

/**
 * Input for PermissionRequest hook events
 */
export interface PermissionRequestInput extends HookInput {
  permission_mode: PermissionMode;
  tool_name: string;
  tool_input: Record<string, unknown>;
  permission_suggestions?: PermissionSuggestion[];
}

export type PermissionDeniedReason =
  /** AUTO classifier evaluated the request and actively blocked it. */
  | 'classifier_blocked'
  /** AUTO classifier could not return a verdict, so AUTO mode denied it. */
  | 'classifier_unavailable';

/**
 * Input for PermissionDenied hook events
 */
export interface PermissionDeniedInput extends HookInput {
  tool_name: string;
  tool_input: Record<string, unknown>;
  tool_use_id: string;
  tool_call_id?: string; // Original API call ID from the LLM provider (e.g., call_xxx for OpenAI/Qwen)
  reason: PermissionDeniedReason;
}

/**
 * Decision object for PermissionRequest hooks
 */
export interface PermissionRequestDecision {
  behavior: 'allow' | 'deny';
  updatedInput?: Record<string, unknown>;
  updatedPermissions?: unknown[];
  message?: string;
  interrupt?: boolean;
}

/**
 * Specific hook output class for PermissionRequest events.
 */
export class PermissionRequestHookOutput extends DefaultHookOutput {
  /**
   * Get the permission decision if provided by hook
   */
  getPermissionDecision(): PermissionRequestDecision | undefined {
    if (
      typeof this.hookSpecificOutput === 'object' &&
      this.hookSpecificOutput !== null &&
      'decision' in this.hookSpecificOutput
    ) {
      const decision = this.hookSpecificOutput['decision'];
      if (
        typeof decision === 'object' &&
        decision !== null &&
        !Array.isArray(decision)
      ) {
        return decision as PermissionRequestDecision;
      }
    }
    return undefined;
  }

  /**
   * Check if the permission was denied
   */
  isPermissionDenied(): boolean {
    const decision = this.getPermissionDecision();
    return decision?.behavior === 'deny';
  }

  /**
   * Get the deny message if permission was denied
   */
  getDenyMessage(): string | undefined {
    const decision = this.getPermissionDecision();
    return decision?.message;
  }

  /**
   * Check if execution should be interrupted after denial
   */
  shouldInterrupt(): boolean {
    const decision = this.getPermissionDecision();
    return decision?.interrupt === true;
  }

  /**
   * Get updated tool input if permission was allowed with modifications;
   * `null` when it is present but not a plain object.
   */
  getUpdatedToolInput(): Record<string, unknown> | null | undefined {
    return toUpdatedToolInput(this.getPermissionDecision()?.updatedInput);
  }

  /**
   * Get updated permissions if permission was allowed with permission updates
   */
  getUpdatedPermissions(): unknown[] | undefined {
    const updates = this.getPermissionDecision()?.updatedPermissions;
    return Array.isArray(updates) ? updates : undefined;
  }
}

/**
 * PreToolUse hook input
 */
export interface PreToolUseInput extends HookInput {
  permission_mode: PermissionMode;
  tool_name: string;
  tool_input: Record<string, unknown>;
  tool_use_id: string; // Unique identifier for this tool use instance (internal format, e.g., toolu_xxx)
  tool_call_id?: string; // Original API call ID from the LLM provider (e.g., call_xxx for OpenAI/Qwen)
}

/**
 * PreToolUse hook output
 */
export interface PreToolUseOutput extends HookOutput {
  hookSpecificOutput: {
    hookEventName: 'PreToolUse';
    permissionDecision: 'allow' | 'deny' | 'ask';
    permissionDecisionReason: string;
    /** Replaces the whole tool input; it is not merged with the original. */
    updatedInput?: Record<string, unknown>;
  };
}

/**
 * PostToolUse hook input
 */
export interface PostToolUseInput extends HookInput {
  permission_mode: PermissionMode;
  tool_name: string;
  tool_input: Record<string, unknown>;
  tool_response: Record<string, unknown>;
  tool_use_id: string; // Unique identifier for this tool use instance (internal format, e.g., toolu_xxx)
  tool_call_id?: string; // Original API call ID from the LLM provider (e.g., call_xxx for OpenAI/Qwen)
  duration_ms?: number; // Tool execution time in milliseconds, when execution started
}

/**
 * PostToolUse hook output
 */
export interface PostToolUseOutput extends HookOutput {
  decision: HookDecision;
  reason: string;
  hookSpecificOutput?: {
    hookEventName: 'PostToolUse';
    additionalContext?: string;
    artifacts?: ToolArtifact[];
    updatedToolOutput?: { llmContent: PartListUnion };
  };
}

/**
 * PostToolUseFailure hook input
 * Fired when a tool execution fails
 */
export interface PostToolUseFailureInput extends HookInput {
  permission_mode: PermissionMode;
  tool_use_id: string; // Unique identifier for the tool use (internal format, e.g., toolu_xxx)
  tool_call_id?: string; // Original API call ID from the LLM provider (e.g., call_xxx for OpenAI/Qwen)
  tool_name: string;
  tool_input: Record<string, unknown>;
  error: string; // Error message describing the failure
  is_interrupt?: boolean; // Whether the failure was caused by user interruption
  duration_ms?: number; // Tool execution time in milliseconds, when execution started
}

/**
 * PostToolUseFailure hook output
 * Supports all three hook types: command, prompt, and agent
 */
export interface PostToolUseFailureOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'PostToolUseFailure';
    additionalContext?: string;
    artifacts?: ToolArtifact[];
  };
}

/**
 * Tool call summary for PostToolBatch hook input
 */
export interface PostToolBatchToolCall {
  tool_name: string;
  tool_input: Record<string, unknown>;
  tool_use_id: string;
  tool_call_id?: string; // Original API call ID from the LLM provider (e.g., call_xxx for OpenAI/Qwen)
  status: 'success' | 'error' | 'cancelled';
  /**
   * Serialized ToolCallResponseInfo fields for the resolved call:
   * response_parts, result_display, error, error_type, execution_status,
   * content_length, and vision_bridge_notice when applicable.
   */
  tool_response?: Record<string, unknown>;
}

/**
 * PostToolBatch hook input
 * Fired once after all tool calls in a batch have resolved.
 */
export interface PostToolBatchInput extends HookInput {
  permission_mode: PermissionMode;
  tool_calls: PostToolBatchToolCall[];
}

/**
 * PostToolBatch hook output
 */
export interface PostToolBatchOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'PostToolBatch';
    additionalContext?: string;
    artifacts?: ToolArtifact[];
  };
}

/**
 * UserPromptSubmit hook input
 */
export interface UserPromptSubmitInput extends HookInput {
  prompt: string;
  submitted_prompt?: string;
  /** The session that sent this prompt from another session. */
  source?: UserPromptSource;
}

export interface UserPromptSource {
  session_id: string;
  cwd: string;
}

/**
 * UserPromptSubmit hook output
 */
export interface UserPromptSubmitOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'UserPromptSubmit';
    additionalContext?: string;
  };
}

/**
 * UserPromptExpansion hook input
 *
 * Field names intentionally follow the JSON hook payload convention rather
 * than TypeScript camelCase, matching UserPromptSubmit and other hook inputs.
 */
export interface UserPromptExpansionInput extends HookInput {
  command_name: string;
  command_args: string;
  prompt: string;
}

/**
 * UserPromptExpansion hook output
 */
export interface UserPromptExpansionOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'UserPromptExpansion';
    additionalContext?: string;
  };
}

/**
 * Notification types
 */
export enum NotificationType {
  PermissionPrompt = 'permission_prompt',
  IdlePrompt = 'idle_prompt',
  AuthSuccess = 'auth_success',
  ElicitationDialog = 'elicitation_dialog',
}

/**
 * Notification hook input
 */
export interface NotificationInput extends HookInput {
  message: string;
  title?: string;
  notification_type: NotificationType;
}

/**
 * Notification hook output
 */
export interface NotificationOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'Notification';
    additionalContext?: string;
  };
}

/**
 * Context usage data included in Stop hook stdin payload
 */
export interface ContextUsageData {
  context_usage: number;
  context_limit: number;
  input_tokens: number;
}

/**
 * Background task info for hook payloads
 */
export interface BackgroundTaskInfo {
  id: string;
  status: TaskStatus;
  agent_type: string;
  started_at: string;
  description?: string;
}

/**
 * Cron job info for hook payloads
 */
export interface CronJobInfo {
  id: string;
  schedule: string;
  prompt: string;
  recurring: boolean;
  next_run?: string;
  last_run?: string;
  enabled: boolean;
}

/**
 * Stop hook input
 */
export interface StopInput extends HookInput, Partial<ContextUsageData> {
  stop_hook_active: boolean;
  last_assistant_message: string;
  background_tasks: BackgroundTaskInfo[];
  crons: CronJobInfo[];
}

/**
 * Stop hook output
 */
export interface StopOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'Stop';
    additionalContext?: string;
  };
}

/**
 * MessageDisplay hook input
 *
 * Fires repeatedly as the assistant's reply streams (before `Stop`, which fires
 * once at the end of the turn). `message_id` is stable for the whole streamed
 * message; `displayed_text` is CUMULATIVE (the full text so far, not a delta),
 * so hook authors never need to reassemble chunks themselves. `is_final` is
 * true on the last firing for this message, so a hook script knows to flush
 * (e.g. speak the tail of a buffered reply) rather than wait for more text
 * that will never arrive.
 */
export interface MessageDisplayInput extends HookInput {
  message_id: string;
  displayed_text: string;
  is_final: boolean;
}

/**
 * MessageDisplay hook output
 *
 * Fire-and-forget, no control effects (no blocking/permission semantics) —
 * purely observational, like `Notification`/`PostCompact`.
 */
export interface MessageDisplayOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'MessageDisplay';
  };
}

/**
 * SessionStart source types
 */
export enum SessionStartSource {
  Startup = 'startup',
  Resume = 'resume',
  Clear = 'clear',
  Compact = 'compact',
  Branch = 'branch',
}

export enum PermissionMode {
  Default = 'default',
  Plan = 'plan',
  AutoEdit = 'auto_edit',
  Auto = 'auto',
  Yolo = 'yolo',
}

/**
 * SessionStart hook input
 */
export interface SessionStartInput extends HookInput {
  permission_mode: PermissionMode;
  source: SessionStartSource;
  model: string;
  agent_type?: AgentType;
  session_title?: string;
}

/**
 * SessionStart hook output
 */
export interface SessionStartOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'SessionStart';
    additionalContext?: string;
    watchPaths?: string[];
    sessionTitle?: string;
    reloadSkills?: boolean;
    initialUserMessage?: string;
  };
}

/**
 * SessionEnd reason types
 */
export enum SessionEndReason {
  Clear = 'clear',
  Logout = 'logout',
  PromptInputExit = 'prompt_input_exit',
  Bypass_permissions_disabled = 'bypass_permissions_disabled',
  Other = 'other',
}

/**
 * SessionEnd hook input
 */
export interface SessionEndInput extends HookInput {
  reason: SessionEndReason;
}

/**
 * SessionEnd hook output
 */
export interface SessionEndOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'SessionEnd';
    additionalContext?: string;
  };
}

/**
 * SessionDelete hook input
 */
export interface SessionDeleteInput extends HookInput {
  deleted_session_id: string;
}

/**
 * PreCompress trigger types
 */
export enum PreCompactTrigger {
  Manual = 'manual',
  Auto = 'auto',
}

/**
 * PreCompress hook input
 */
export interface PreCompactInput extends HookInput {
  trigger: PreCompactTrigger;
  custom_instructions: string;
}

/**
 * PreCompress hook output
 */
export interface PreCompactOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'PreCompact';
    additionalContext: string;
  };
}

/**
 * PostCompact trigger types
 */
export enum PostCompactTrigger {
  Manual = 'manual',
  Auto = 'auto',
}

/**
 * PostCompact hook input
 * Fired after conversation compaction completes
 */
export interface PostCompactInput extends HookInput {
  trigger: PostCompactTrigger;
  compact_summary: string;
}

/**
 * PostCompact hook output
 * Note: PostCompact is not in the official decision mode supported events list,
 * so hookSpecificOutput / additionalContext do not produce any control effects
 */
export interface PostCompactOutput extends HookOutput {
  // All returned JSON is ignored for control purposes
  hookSpecificOutput?: {
    hookEventName: 'PostCompact';
    additionalContext?: string;
  };
}

export enum AgentType {
  Bash = 'Bash',
  Explorer = 'Explorer',
  Plan = 'Plan',
  Custom = 'Custom',
}

/**
 * SubagentStart hook input
 * Fired when a subagent (Agent tool call) is spawned
 */
export interface SubagentStartInput extends HookInput {
  permission_mode: PermissionMode;
  agent_id: string;
  agent_type: AgentType | string;
}

/**
 * SubagentStart hook output
 */
export interface SubagentStartOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'SubagentStart';
    additionalContext?: string;
  };
}

/**
 * SubagentStop hook input
 * Fired when a subagent has finished responding
 */
export interface SubagentStopInput extends HookInput {
  permission_mode: PermissionMode;
  stop_hook_active: boolean;
  agent_id: string;
  agent_type: AgentType | string;
  agent_transcript_path: string;
  last_assistant_message: string;
  background_tasks: BackgroundTaskInfo[];
  crons: CronJobInfo[];
}

/**
 * SubagentStop hook output
 * Supports all three hook types: command, prompt, and agent
 */
export interface SubagentStopOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'SubagentStop';
    additionalContext?: string;
  };
}

/**
 * StopFailure error types
 * Fires instead of Stop when an API error or loop detection ended the turn
 */
export type StopFailureErrorType =
  | 'rate_limit'
  | 'authentication_failed'
  | 'billing_error'
  | 'invalid_request'
  | 'server_error'
  | 'max_output_tokens'
  | 'loop_detected'
  | 'unknown';

/**
 * StopFailure hook input
 * Fired when the turn ends due to an API error (instead of Stop)
 */
export interface StopFailureInput extends HookInput {
  error: StopFailureErrorType;
  error_details?: string;
  last_assistant_message?: string;
}

/**
 * StopFailure hook output
 * Fire-and-forget: hook output and exit codes are ignored
 * This type alias is used instead of an empty interface to satisfy ESLint rules
 */
export type StopFailureOutput = HookOutput;

/**
 * Todo item status types
 */
export type TodoStatus = 'pending' | 'in_progress' | 'completed';

/**
 * TodoCreated hook input
 * Fired when a new todo item is added to the list
 */
export interface TodoCreatedInput extends HookInput {
  hook_event_name: 'TodoCreated';
  todo_id: string;
  todo_content: string;
  todo_status: TodoStatus;
  all_todos: TodoItem[];
  /** Execution phase: validation (no side effects) or postWrite (side effects allowed) */
  phase: HookPhase;
}

/**
 * TodoCreated hook output
 */
export interface TodoCreatedOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'TodoCreated';
    additionalContext?: string;
  };
}

/**
 * TodoCompleted hook input
 * Fired when a todo item's status changes to 'completed'
 */
export interface TodoCompletedInput extends HookInput {
  hook_event_name: 'TodoCompleted';
  todo_id: string;
  todo_content: string;
  previous_status: 'pending' | 'in_progress';
  all_todos: TodoItem[];
  /** Execution phase: validation (no side effects) or postWrite (side effects allowed) */
  phase: HookPhase;
}

/**
 * TodoCompleted hook output
 */
export interface TodoCompletedOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'TodoCompleted';
    additionalContext?: string;
  };
}

/**
 * Todo item structure (mirrors the one in todoWrite.ts)
 */
export interface TodoItem {
  id: string;
  content: string;
  status: TodoStatus;
  blockedBy?: string[];
}

/**
 * Changes detected when comparing old and new todo lists
 */
export interface TodoChanges {
  created: TodoItem[];
  completed: TodoItem[];
}

/**
 * Compare old and new todo lists to detect changes
 * @param oldTodos The previous todo list
 * @param newTodos The new todo list
 * @returns TodoChanges containing created and completed items
 */
export function detectTodoChanges(
  oldTodos: TodoItem[],
  newTodos: TodoItem[],
): TodoChanges {
  const oldTodosMap = new Map(oldTodos.map((t) => [t.id, t]));

  const changes: TodoChanges = {
    created: [],
    completed: [],
  };

  for (const newTodo of newTodos) {
    const oldTodo = oldTodosMap.get(newTodo.id);

    if (!oldTodo) {
      // New todo created (ID not found in old todos)
      changes.created.push(newTodo);
    } else if (
      oldTodo.status !== 'completed' &&
      newTodo.status === 'completed'
    ) {
      // Todo completed (status changed to 'completed')
      changes.completed.push(newTodo);
    }
  }

  return changes;
}

/**
 * Hook execution result
 */
export interface HookExecutionResult {
  errorType?: HookErrorType;
  processReceipt?: {
    readonly ownerId: string;
    readonly scope: 'process_tree' | 'process_group';
    readonly state: 'stopped' | 'outcome_unknown';
  };
  /** True only if a managed command never starts or its owned cgroup is empty. */
  processTreeDrained?: boolean;
  httpRequestState?: 'not_started' | 'response_received' | 'outcome_unknown';
  hookConfig: HookConfig;
  eventName: HookEventName;
  success: boolean;
  /** Execution outcome for finer-grained result handling */
  outcome?: HookExecutionOutcome;
  output?: HookOutput;
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  duration: number;
  error?: Error;
  isAsync?: boolean; // Indicates if this was an async hook execution
}

/**
 * Hook execution plan for an event
 */
export interface HookExecutionPlan {
  eventName: HookEventName;
  hookConfigs: HookConfig[];
  hookSources?: HooksConfigSource[];
  sequential: boolean;
  /**
   * Optional per-hook sequential group identifier aligned 1:1 with
   * `hookConfigs`. Hooks sharing a non-undefined group id run serially with
   * input chaining; hooks with `undefined` or distinct group ids run
   * concurrently.
   */
  sequentialGroupIds?: ReadonlyArray<string | undefined>;
}

/**
 * Pending async hook information
 */
export interface PendingAsyncHook {
  hookId: string;
  hookName: string;
  /**
   * Optional per-hook identity for deduplicating repeated failure notices
   * (for example exec-form hooks that share an executable like `node` but
   * differ in `args`). Falls back to `hookName` when omitted.
   */
  dedupKey?: string;
  hookEvent: HookEventName;
  sessionId: string;
  startTime: number;
  timeout: number;
  stdout: string;
  stderr: string;
  status: 'running' | 'completed' | 'failed' | 'timeout';
  output?: HookOutput;
  error?: Error;
  /**
   * Reference to the child process for async command hooks.
   * Used to terminate the process on timeout or cancellation.
   */
  process?: ChildProcess;
}

/**
 * Async hook output message
 */
export interface AsyncHookOutputMessage {
  type: 'system' | 'info' | 'warning' | 'error';
  message: string;
  hookName: string;
  hookId: string;
  timestamp: number;
}

/**
 * Pending async output collection
 */
export interface PendingAsyncOutput {
  messages: AsyncHookOutputMessage[];
  contexts: string[];
}
