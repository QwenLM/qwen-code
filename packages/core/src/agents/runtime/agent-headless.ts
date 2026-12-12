/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview AgentHeadless — sequential task execution wrapper around AgentCore.
 *
 * AgentHeadless runs one headless task at a time while retaining its chat
 * session for follow-up tasks.
 * It delegates all model reasoning and tool scheduling to AgentCore.
 *
 * For persistent interactive agents, see AgentInteractive (Phase 2).
 */

import type { Content, FunctionDeclaration } from '@google/genai';
import type { Config } from '../../config/config.js';
import type { LlmChat } from '../../core/llm-chat.js';
import { boundToolHookContext } from '../../core/tool-hook-context.js';
import type { RuntimeContentGeneratorView } from './agent-context.js';
import { createChildAbortController } from '../../utils/abortController.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { getErrorMessage } from '../../utils/errors.js';
import { stripAnsiAndControl } from '../../utils/textUtils.js';
import type {
  AgentEventEmitter,
  AgentStartEvent,
  AgentErrorEvent,
  AgentFinishEvent,
  AgentHooks,
} from './agent-events.js';
import { AgentEventType } from './agent-events.js';
import type { AgentStatsSummary } from './agent-statistics.js';
import type { SubagentExecutor } from './subagent-executor.js';
import type {
  PromptConfig,
  ModelConfig,
  RunConfig,
  ToolConfig,
  AgentExternalInput,
} from './agent-types.js';
import { AgentTerminateMode } from './agent-types.js';
import { logSubagentExecution } from '../../telemetry/loggers.js';
import { SubagentExecutionEvent } from '../../telemetry/types.js';
import { AgentCore, EXTERNAL_MESSAGE_PREFIX } from './agent-core.js';
import { DEFAULT_QWEN_MODEL } from '../../config/models.js';
import { MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH } from '../../hooks/types.js';

const debugLogger = createDebugLogger('SUBAGENT');

// `lastError` is spliced into the parent model's tool result, persisted into
// chat history and re-sent on every later turn, so it gets the same treatment
// as the sibling model-visible error text in workflow-orchestrator.ts: control
// characters stripped, then bounded. A provider SDK can pack a whole response
// body into `message` (#13597).
const MAX_MODEL_VISIBLE_ERROR_LENGTH = 500;
// `getErrorMessage` composes `<message> (cause: <detail>)`, so bounding that
// composed string head-first would cut off exactly the cause the fold adds —
// the half that tells the parent what to change. The message is therefore
// bounded short of the total, reserving room for the cause, and the outer bound
// above stays as the backstop for a long cause.
const MAX_MODEL_VISIBLE_MESSAGE_LENGTH = MAX_MODEL_VISIBLE_ERROR_LENGTH - 100;

/**
 * Whitespace runs collapse to a single space rather than being deleted, so a
 * multi-line provider body keeps its token boundaries — `stripAnsiAndControl`
 * removes `\n`/`\r`/`\t` outright, which would weld adjacent tokens into ones
 * that never existed. The result is still single-line, so it cannot forge the
 * blank-line separator this string is later spliced into.
 *
 * The Unicode format class is dropped on top of the escape/control strip:
 * `\p{Cf}` covers the characters that reorder a row (U+202E) or hide text
 * (zero-width), which `stripAnsiAndControl` leaves alone and which would
 * otherwise survive into text that is rendered for a human and grepped by
 * later consumers. Same clean step as `sanitizeForStderr`
 * (`packages/cli/src/utils/errors.ts`); it is *not* the same pass as
 * `sanitizeDescription`, which strips before it collapses whitespace and so
 * welds the token boundaries this step exists to keep.
 */
function collapseModelErrorText(text: string): string {
  return stripAnsiAndControl(text.replace(/\s+/g, ' '))
    .replace(/\p{Cf}/gu, '')
    .trim();
}

/**
 * Bound `text` at `max` characters, ending in `…` when it is cut. The cut is
 * snapped off a high surrogate: the result is persisted into chat history and
 * the JSONL transcript, where an unpaired surrogate serializes as a lone
 * `\udXXX` and renders as U+FFFD — mojibake in the one field #13597 added to
 * make a failure readable. `truncateWorkflowText` and
 * `truncateNotificationLabel` hold the same invariant.
 */
function boundModelErrorText(text: string, max: number): string {
  if (text.length <= max) return text;
  const before = text.charCodeAt(max - 1);
  const end = before >= 0xd800 && before <= 0xdbff ? max - 1 : max;
  return `${text.slice(0, end)}…`;
}

/**
 * Copy of `cause` with every `message` on the chain replaced by its
 * `collapseModelErrorText` copy. Cleaning only `message` left the fold itself
 * raw, and `getErrorMessage` head-caps the composed `<message> (cause: …)` at
 * 1 000 RAW characters before the collapse (#13717): escape bytes in the cause
 * then spent the cap on themselves and the 997-character slice landed
 * mid-sequence, evicting the reason a 9-character message had room for.
 *
 * Only what `describeErrorCause` reads is rebuilt: the cleaned `.message`, the
 * own enumerable properties `Object.assign` carries over (`.code` above all,
 * which `describeSingleError` prefixes), `.name` (its fallback when a subclass
 * sets one), `.cause`, and an `AggregateError`'s `.errors` — into a real
 * `AggregateError`, because the unwrap path tests `instanceof` and
 * `AggregateError instanceof Error` is already true, so an `instanceof Error`
 * guard does not keep one out. `.cause` and `.errors` recurse rather than
 * flatten, on `describeCodedCause`'s own limits (depth 8, `visited` set): that
 * walk prefers the *deepest* link carrying a `code`, so cleaning only the outer
 * link would leave the one actually reported raw. Anything that is not an
 * `Error` passes through untouched, like the rethrow below.
 */
function cleanModelErrorCause(
  cause: unknown,
  depth = 0,
  visited = new Set<object>(),
): unknown {
  if (!(cause instanceof Error) || depth >= 8 || visited.has(cause)) {
    return cause;
  }
  visited.add(cause);

  const message = collapseModelErrorText(cause.message);
  const isAggregate =
    cause instanceof AggregateError && Array.isArray(cause.errors);
  const cleaned = isAggregate
    ? new AggregateError([], message)
    : new Error(message);
  // Own enumerable properties only: `message`, `stack` and a spec-installed
  // `cause`/`errors` are non-enumerable, so the three below are the ones that
  // have to be re-set explicitly after this copy.
  Object.assign(cleaned, cause);
  cleaned.name = cause.name;
  if ('cause' in cause) {
    cleaned.cause = cleanModelErrorCause(cause.cause, depth + 1, visited);
  }
  if (isAggregate) {
    (cleaned as AggregateError).errors = (cause as AggregateError).errors.map(
      (error) => cleanModelErrorCause(error, depth + 1, visited),
    );
  }
  return cleaned;
}

// ─── Utilities (unchanged, re-exported for consumers) ────────

/**
 * Manages the runtime context state for the subagent.
 * This class provides a mechanism to store and retrieve key-value pairs
 * that represent the dynamic state and variables accessible to the subagent
 * during its execution.
 */
export class ContextState {
  private state: Record<string, unknown> = {};

  /**
   * Retrieves a value from the context state.
   *
   * @param key - The key of the value to retrieve.
   * @returns The value associated with the key, or undefined if the key is not found.
   */
  get(key: string): unknown {
    return this.state[key];
  }

  /**
   * Sets a value in the context state.
   *
   * @param key - The key to set the value under.
   * @param value - The value to set.
   */
  set(key: string, value: unknown): void {
    this.state[key] = value;
  }

  /**
   * Retrieves all keys in the context state.
   *
   * @returns An array of all keys in the context state.
   */
  get_keys(): string[] {
    return Object.keys(this.state);
  }
}

/**
 * Delivers a SubagentStart hook's `additionalContext` to the subagent through
 * both channels from one bounded copy: `hook_context` feeds the
 * `${hook_context}` system-prompt placeholder, and the initial user turn
 * carries the context too, because a continuation turn no longer re-renders
 * the system instruction.
 *
 * The context arrives pre-escaped from `getAdditionalContext()` and is bounded
 * by the shared hook-context rule: the cut never splits a surrogate pair and a
 * truncated context ends in the truncation notice. Nothing is written when
 * there is no context. A missing `task_prompt` keeps no prefix: the context is
 * stored on its own, not after the string `undefined`.
 */
export function deliverSubagentStartContext(
  contextState: ContextState,
  additionalContext: string | undefined,
): void {
  const bounded = boundToolHookContext(
    [additionalContext],
    MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH,
  );
  if (!bounded) return;
  contextState.set('hook_context', bounded);
  const taskPrompt = contextState.get('task_prompt');
  contextState.set(
    'task_prompt',
    taskPrompt ? `${String(taskPrompt)}\n\n${bounded}` : bounded,
  );
}

/**
 * Replaces `${...}` placeholders in a template string with values from a context.
 *
 * Only placeholders whose key exists in the provided `ContextState` are
 * substituted; every other `${identifier}` is left in the string verbatim.
 * Templates here are arbitrary markdown, so a subagent definition body that
 * documents a shell or JS template literal (for example `${baseUrl}` inside a
 * code fence) carries sequences that are text, not context keys.
 *
 * @param template The template string containing placeholders.
 * @param context The `ContextState` object providing placeholder values.
 * @returns The string with every known placeholder replaced and every unknown
 *     one preserved as literal text.
 */
export function templateString(
  template: string,
  context: ContextState,
): string {
  const placeholderRegex = /\$\{([a-zA-Z_]\w*)\}/g;
  const contextKeys = new Set(context.get_keys());

  // Substitute the keys the context actually provides and pass the rest
  // through unchanged.
  return template.replace(placeholderRegex, (match, key) =>
    contextKeys.has(key) ? String(context.get(key)) : match,
  );
}

// ─── AgentHeadless ──────────────────────────────────────────

/**
 * AgentHeadless — sequential task executor.
 *
 * Each execute() call runs one task through AgentCore's reasoning loop. Calls
 * must be sequential; later calls reuse the same chat and prepared tools.
 */
export class AgentHeadless implements SubagentExecutor {
  private readonly core: AgentCore;
  private finalText: string = '';
  private terminateMode: AgentTerminateMode = AgentTerminateMode.ERROR;
  // Best-effort cause behind an ERROR terminateMode, sanitized and bounded for
  // the parent model's tool result (#13597). Not guaranteed under ERROR: a
  // throw out of `createChat` escapes `execute()` before anything is recorded,
  // and a reasoning-loop ERROR that returns instead of throwing copies only the
  // mode. Consumers must treat `undefined` as a normal outcome.
  private lastError: string | undefined;
  // Which loop detector fired when terminateMode is LOOP_DETECTED (#9450).
  private loopType: string | null = null;
  private chat?: LlmChat;
  private toolsList?: FunctionDeclaration[];
  private executing = false;
  private hasStartedReasoning = false;
  private externalMessageProvider?: () => AgentExternalInput[];
  private externalMessageWaiter?: (
    signal: AbortSignal,
  ) => Promise<AgentExternalInput[]>;
  private externalMessageWaitPredicate?: () => boolean;

  private constructor(core: AgentCore) {
    this.core = core;
  }

  /**
   * Creates a new AgentHeadless instance.
   *
   * @param name - The name for the subagent, used for logging and identification.
   * @param runtimeContext - The shared runtime configuration and services.
   * @param promptConfig - Configuration for the subagent's prompt and behavior.
   * @param modelConfig - Configuration for the generative model parameters.
   * @param runConfig - Configuration for the subagent's execution environment.
   * @param toolConfig - Optional configuration for tools available to the subagent.
   * @param eventEmitter - Optional event emitter for streaming events to UI.
   * @param hooks - Optional lifecycle hooks.
   * @param runtimeView - Optional runtime view override.
   * @param taskName - Optional business/task name for local per-invocation
   *   usage labels.
   * @param subagentId - Optional stable invocation id.
   */
  static async create(
    name: string,
    runtimeContext: Config,
    promptConfig: PromptConfig,
    modelConfig: ModelConfig,
    runConfig: RunConfig,
    toolConfig?: ToolConfig,
    eventEmitter?: AgentEventEmitter,
    hooks?: AgentHooks,
    runtimeView?: RuntimeContentGeneratorView,
    taskName?: string,
    subagentId?: string,
  ): Promise<AgentHeadless> {
    if (
      runtimeContext.getAgentExecutionBackend?.() === 'container' &&
      !runtimeContext.getExecutionEnvironment?.()
    ) {
      throw new Error(
        'Container execution is required, but this agent has no execution environment. Start a supported regular subagent.',
      );
    }
    const core = new AgentCore(
      name,
      runtimeContext,
      promptConfig,
      modelConfig,
      runConfig,
      toolConfig,
      eventEmitter,
      hooks,
      runtimeView,
      taskName,
      subagentId,
    );
    return new AgentHeadless(core);
  }

  /**
   * Executes the task in headless mode.
   *
   * This method orchestrates the subagent's execution lifecycle:
   * 1. Creates a chat session
   * 2. Prepares tools
   * 3. Runs the reasoning loop until completion/termination
   * 4. Emits start/finish/error events
   * 5. Records telemetry
   *
   * @param context - The current context state containing variables for prompt templating.
   * @param externalSignal - Optional abort signal for external cancellation.
   */
  async execute(
    context: ContextState,
    externalSignal?: AbortSignal,
    options: {
      resetStats?: boolean;
      enforceTimeLimitDuringRetryWait?: boolean;
    } = {},
  ): Promise<void> {
    if (this.executing) {
      throw new Error(
        'AgentHeadless does not support concurrent execute() calls.',
      );
    }

    this.executing = true;
    this.finalText = '';
    this.terminateMode = AgentTerminateMode.ERROR;
    this.lastError = undefined;
    // A re-executed instance (stop-hook continuation, resident turns) must
    // not carry the previous run's loop attribution into an ERROR/FINISH
    // spread; the field is only meaningful for a LOOP_DETECTED stop.
    this.loopType = null;
    const resetStats = options.resetStats !== false;
    if (resetStats) {
      this.core.resetExecutionStats();
    }

    try {
      await this.core.runInHookFrame(() =>
        this.executeTurn(
          context,
          externalSignal,
          !resetStats,
          options.enforceTimeLimitDuringRetryWait,
        ),
      );
    } finally {
      this.executing = false;
    }
  }

  async executeExternalInputs(
    inputs: AgentExternalInput[],
    externalSignal?: AbortSignal,
    options: { resetStats?: boolean } = {},
  ): Promise<void> {
    if (inputs.length === 0) return;
    const context = new ContextState();
    context.set('external_inputs_override', inputs);
    await this.execute(context, externalSignal, options);
  }

  private async executeTurn(
    context: ContextState,
    externalSignal?: AbortSignal,
    preserveStats = false,
    enforceTimeLimitDuringRetryWait?: boolean,
  ): Promise<void> {
    const initialMessagesOverride = context.get('initial_messages_override') as
      | Content[]
      | undefined;
    const isContinuation = this.hasStartedReasoning;
    const externalInputsOverride = context.get('external_inputs_override') as
      | AgentExternalInput[]
      | undefined;
    // Record the initial user turn in the observable message log before
    // anything that can throw — createChat / prepareTools failures still
    // get a transcript showing the task that was asked, which is what
    // the background-agent detail view reads via AgentCore.getMessages().
    // Mirrors AgentInteractive's run loop.
    const initialTaskText = String(
      (context.get('task_prompt') as string) ?? 'Get Started!',
    );
    if (externalInputsOverride) {
      const transcriptInputs = externalInputsOverride;
      for (const input of transcriptInputs) {
        this.core.eventEmitter.emit(AgentEventType.EXTERNAL_MESSAGE, {
          subagentId: this.core.subagentId,
          kind: typeof input === 'string' ? 'message' : input.kind,
          text: typeof input === 'string' ? input : input.text,
          timestamp: Date.now(),
        });
      }
    } else if (isContinuation) {
      this.core.eventEmitter.emit(AgentEventType.EXTERNAL_MESSAGE, {
        subagentId: this.core.subagentId,
        kind: 'message',
        text: initialTaskText,
        timestamp: Date.now(),
      });
    } else if (
      !initialMessagesOverride ||
      initialMessagesOverride.length === 0
    ) {
      this.core.pushMessage('user', initialTaskText);
    }

    let chat = this.chat;
    if (!chat) {
      chat = await this.core.createChat(context);
      this.chat = chat;
    }

    if (!chat) {
      this.terminateMode = AgentTerminateMode.ERROR;
      this.lastError = 'Failed to create the agent chat session.';
      return;
    }

    // Child controller propagates from optional externalSignal and auto-cleans
    // its parent listener when aborted (see utils/abortController.ts).
    const abortController = createChildAbortController(externalSignal);

    try {
      if (!this.toolsList) {
        this.toolsList = await this.core.prepareTools();
      }
      const toolsList = this.toolsList;

      const initialMessages = externalInputsOverride
        ? [
            {
              role: 'user' as const,
              parts: externalInputsOverride.map((input) => ({
                text:
                  typeof input === 'string'
                    ? `${EXTERNAL_MESSAGE_PREFIX} ${input}`
                    : input.text,
              })),
            },
          ]
        : isContinuation
          ? [
              {
                role: 'user' as const,
                parts: [
                  { text: `${EXTERNAL_MESSAGE_PREFIX} ${initialTaskText}` },
                ],
              },
            ]
          : initialMessagesOverride && initialMessagesOverride.length > 0
            ? initialMessagesOverride
            : [{ role: 'user' as const, parts: [{ text: initialTaskText }] }];

      const startTime =
        preserveStats && this.core.executionStats.startTimeMs > 0
          ? this.core.executionStats.startTimeMs
          : Date.now();
      const roundOffset = preserveStats ? this.core.executionStats.rounds : 0;
      if (!preserveStats || this.core.executionStats.startTimeMs === 0) {
        this.core.executionStats.startTimeMs = startTime;
        this.core.stats.start(startTime);
      }

      try {
        // Emit start event
        this.core.eventEmitter?.emit(AgentEventType.START, {
          subagentId: this.core.subagentId,
          name: this.core.name,
          model:
            this.core.modelConfig.model ||
            this.core.runtimeContext.getModel() ||
            DEFAULT_QWEN_MODEL,
          tools: (this.core.toolConfig?.tools || ['*']).map((t) =>
            typeof t === 'string' ? t : t.name,
          ),
          timestamp: Date.now(),
        } as AgentStartEvent);

        // Log telemetry for subagent start
        const startEvent = new SubagentExecutionEvent(
          this.core.name,
          'started',
        );
        logSubagentExecution(this.core.runtimeContext, startEvent);

        // Delegate to AgentCore's reasoning loop
        this.hasStartedReasoning = true;
        const result = await this.core.runReasoningLoop(
          chat,
          initialMessages,
          toolsList,
          abortController,
          {
            maxTurns: this.core.runConfig.max_turns,
            maxTimeMinutes: this.core.runConfig.max_time_minutes,
            startTimeMs: startTime,
            roundOffset,
            getExternalMessages: this.externalMessageProvider,
            waitForExternalMessages: this.externalMessageWaiter,
            shouldWaitForExternalMessages: this.externalMessageWaitPredicate,
            enforceTimeLimitDuringRetryWait,
          },
        );

        this.finalText = result.text;
        this.terminateMode = result.terminateMode ?? AgentTerminateMode.GOAL;
        this.loopType = result.loopType ?? null;
      } catch (error) {
        debugLogger.error('Error during subagent execution:', error);
        this.terminateMode = AgentTerminateMode.ERROR;
        const message = error instanceof Error ? error.message : String(error);
        // Retained on the instance because the rethrow below is what the caller
        // sees; without this the reason is only ever emitted as an event. The
        // model-visible copy is sanitized and bounded and folds in `cause`,
        // which raw `error.message` drops; the event below keeps the full text
        // because it goes to the transcript, not to the model.
        //
        // Bound the message before `getErrorMessage` composes the cause onto
        // it, not after — see MAX_MODEL_VISIBLE_MESSAGE_LENGTH. Non-Error
        // rejections are passed through untouched and rely on the outer bound.
        //
        // Sanitize before bounding, not after: the budget has to be spent on the
        // text the parent actually reads. Bounding the raw message let an
        // ANSI-coloured failure fill it with escape bytes that
        // `stripAnsiAndControl` then deleted, leaving a stub of the reason.
        // Every Error goes through the cleaned copy, not only one long enough to
        // need the bound: `getErrorMessage` head-caps a composed
        // `<message> (cause: …)` at 1 000 RAW characters, so escape bytes in a
        // shorter message still evict the folded cause. A message that cleans
        // to nothing falls back to the name rather than to the raw Error, which
        // would spend that same cap on the very escape bytes the cleaning
        // removed and leave the parent the truthy stub `...`. The folded
        // `cause` is cleaned for the same reason (#13717): it is composed onto
        // the message *inside* that 1 000-RAW-character cap, so leaving it raw
        // let an ANSI-coloured cause evict itself.
        const cleanedMessage =
          error instanceof Error ? collapseModelErrorText(error.message) : '';
        const bounded =
          error instanceof Error
            ? {
                message: boundModelErrorText(
                  cleanedMessage || error.name || 'Error',
                  MAX_MODEL_VISIBLE_MESSAGE_LENGTH,
                ),
                cause: cleanModelErrorCause(error.cause),
              }
            : error;
        const clean = collapseModelErrorText(getErrorMessage(bounded));
        this.lastError = boundModelErrorText(
          clean,
          MAX_MODEL_VISIBLE_ERROR_LENGTH,
        );
        this.core.eventEmitter?.emit(AgentEventType.ERROR, {
          subagentId: this.core.subagentId,
          error: message,
          timestamp: Date.now(),
        } as AgentErrorEvent);

        throw error;
      } finally {
        this.core.executionStats.totalDurationMs =
          Date.now() - this.core.executionStats.startTimeMs;
        const summary = this.core.stats.getSummary(Date.now());
        this.core.eventEmitter?.emit(AgentEventType.FINISH, {
          subagentId: this.core.subagentId,
          terminateReason: this.terminateMode,
          ...(this.loopType ? { loopType: this.loopType } : {}),
          timestamp: Date.now(),
          rounds: summary.rounds,
          totalDurationMs: summary.totalDurationMs,
          totalToolCalls: summary.totalToolCalls,
          successfulToolCalls: summary.successfulToolCalls,
          failedToolCalls: summary.failedToolCalls,
          inputTokens: summary.inputTokens,
          outputTokens: summary.outputTokens,
          totalTokens: summary.totalTokens,
        } as AgentFinishEvent);

        const completionEvent = new SubagentExecutionEvent(
          this.core.name,
          this.terminateMode === AgentTerminateMode.GOAL
            ? 'completed'
            : 'failed',
          {
            terminate_reason: this.terminateMode,
            ...(this.loopType ? { loop_type: this.loopType } : {}),
            result: this.finalText,
            execution_summary: this.core.stats.formatCompact(
              'Subagent execution completed',
            ),
          },
        );
        logSubagentExecution(this.core.runtimeContext, completionEvent);

        await this.core.hooks?.onStop?.({
          subagentId: this.core.subagentId,
          name: this.core.name,
          terminateReason: this.terminateMode,
          summary: summary as unknown as Record<string, unknown>,
          timestamp: Date.now(),
        });
      }
    } finally {
      // Outer finally guarantees the child's parent-signal listener is
      // detached even if prepareTools or initialMessages prep throws before
      // the inner try runs.
      abortController.abort();
    }
  }

  // ─── Accessors ─────────────────────────────────────────────

  /**
   * Provides access to the underlying AgentCore for advanced use cases.
   * Used by AgentInteractive and InProcessBackend.
   */
  getCore(): AgentCore {
    return this.core;
  }

  get executionStats() {
    return this.core.executionStats;
  }

  set executionStats(value) {
    this.core.executionStats = value;
  }

  getEventEmitter() {
    return this.core.getEventEmitter();
  }

  getStatistics() {
    return this.core.getStatistics();
  }

  getExecutionSummary(): AgentStatsSummary {
    return this.core.getExecutionSummary();
  }

  getFinalText(): string {
    return this.finalText;
  }

  getTerminateMode(): AgentTerminateMode {
    return this.terminateMode;
  }

  getLastError(): string | undefined {
    return this.lastError;
  }

  /**
   * Sets a callback that the reasoning loop calls between tool rounds
   * to drain external messages (e.g. from SendMessage tool).
   */
  setExternalMessageProvider(provider: () => AgentExternalInput[]): void {
    this.externalMessageProvider = provider;
  }

  setExternalMessageWaiter(
    waiter: (signal: AbortSignal) => Promise<AgentExternalInput[]>,
  ): void {
    this.externalMessageWaiter = waiter;
  }

  setExternalMessageWaitPredicate(predicate: () => boolean): void {
    this.externalMessageWaitPredicate = predicate;
  }

  get name(): string {
    return this.core.name;
  }

  get runtimeContext(): Config {
    return this.core.runtimeContext;
  }
}
