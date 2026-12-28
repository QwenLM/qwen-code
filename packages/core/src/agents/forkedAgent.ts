/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Unified forked-agent execution primitive.
 *
 * The two execution paths are selected by whether cacheSafeParams is supplied:
 *
 *   WITH cacheSafeParams  → LlmChat single-turn, shares parent prompt
 *                            cache (systemInstruction + history). Tools are
 *                            stripped by default (NO_TOOLS) to prevent
 *                            function calls; pass preserveTools: true to
 *                            keep the parent's tools prefix for Anthropic
 *                            prompt-cache hits. Structured-output requests without preserved
 *                            tools use a synthetic schema-response tool.
 *                            Use for: /btw, suggestions, pipelined suggestions.
 *
 *   WITHOUT cacheSafeParams → AgentHeadless multi-turn, full tool access,
 *                              isolated session (no shared history).
 *                              Use for: memory extract, dream consolidation.
 *
 * Tool-deny for forked queries is enforced at the per-request level (NO_TOOLS)
 * unless the caller opts out via preserveTools to share the cache prefix.
 *
 * Callers (extractScheduler, dreamScheduler) own concurrency control.
 * runSideQuery() remains a separate primitive for structured-JSON calls that
 * need no conversation history at all (recall, forget, governance).
 */

import type {
  Content,
  GenerateContentConfig,
  GenerateContentResponseUsageMetadata,
  Part,
  Schema,
} from '@google/genai';
import {
  runWithRuntimeContentGenerator,
  type RuntimeContentGeneratorView,
} from './runtime/agent-context.js';
import { ApprovalMode } from '../config/approval-mode.js';
import type { Config } from '../config/config.js';
import { LlmChat, StreamEventType } from '../core/llm-chat.js';
import { FunctionCallingConfigMode } from '../core/genai-compat.js';
import { createRuntimeContentGeneratorView } from '../models/content-generator-config.js';
import { createApprovalModeOverride } from '../tools/agent/agent.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { AgentHeadless, ContextState } from './runtime/agent-headless.js';
import { AgentEventEmitter, AgentEventType } from './runtime/agent-events.js';
import {
  AgentTerminateMode,
  type ModelConfig,
  type PromptConfig,
  type RunConfig,
  type ToolConfig,
} from './runtime/agent-types.js';
import { toModelVisibleSubagentResult } from './subagent-result.js';
import {
  buildModelIdContext,
  resolveModelId,
  type ResolvedModelId,
} from '../utils/modelId.js';
import { AuthType } from '../utils/auth-type.js';
import { ToolNames } from '../tools/tool-names.js';
import { getFunctionResponseParts } from '../services/compactionInputSlimming.js';
import { estimateContentTokens } from '../services/tokenEstimation.js';
import { supportsOpenAIPrefixCaching } from '../core/openaiContentGenerator/prefix-caching.js';
import { isDashScopeProvider } from '../core/openaiContentGenerator/provider/dashscope-detection.js';
import { runWithChatRecordingSuppressed } from '../utils/chat-recording-suppression-context.js';
import { createChildAbortController } from '../utils/abortController.js';
import type { RetryInfo } from '../utils/rateLimit.js';

const debugLogger = createDebugLogger('FORKED_AGENT');

// ---------------------------------------------------------------------------
// CacheSafeParams — shared prompt-cache slot
// ---------------------------------------------------------------------------

/**
 * Snapshot of the main conversation's cache-critical parameters.
 * Captured after each successful main turn so forked queries share the same
 * prompt prefix (systemInstruction + history) for cache hits.
 */
export interface CacheSafeParams {
  /** Full generation config including systemInstruction and tools */
  generationConfig: GenerateContentConfig;
  /**
   * The whole curated conversation history with copied Content, parts arrays,
   * and Part objects. Nested functionResponse parts are copied too; leaf
   * payloads remain shared and must not be mutated.
   */
  history: Content[];
  /** Model identifier */
  model: string;
  /** Version number — increments when systemInstruction or tools change */
  version: number;
  /**
   * The session that saved these params. The slot is a process-global, so
   * in a multi-session daemon it can hold another session's params; readers
   * must match this against their own session id before trusting it, or a
   * forked query could be built from a different session's transcript
   * (cross-session content leak) (#9233).
   */
  sessionId?: string;
}

// Module-level slot written after each successful main turn.
let currentCacheSafeParams: CacheSafeParams | null = null;
let currentVersion = 0;

function clonePart(part: Part): Part {
  const nested = getFunctionResponseParts(part);
  if (!nested) return { ...part };
  return {
    ...part,
    functionResponse: {
      ...part.functionResponse,
      parts: nested.map((inner) => ({ ...inner })),
    },
  };
}

function copyHistoryContainers(history: Content[]): Content[] {
  return history.map((content) => ({
    ...content,
    ...(content.parts ? { parts: content.parts.map(clonePart) } : {}),
  }));
}

/**
 * Save cache-safe params after a successful main conversation turn.
 * Called from LlmClient.sendMessageStream() on successful completion.
 */
export function saveCacheSafeParams(
  generationConfig: GenerateContentConfig,
  history: Content[],
  model: string,
  sessionId?: string,
): void {
  const prevConfig = currentCacheSafeParams?.generationConfig;
  const sysChanged =
    !prevConfig ||
    JSON.stringify(prevConfig.systemInstruction) !==
      JSON.stringify(generationConfig.systemInstruction);
  const toolsChanged =
    !prevConfig ||
    JSON.stringify(prevConfig.tools) !== JSON.stringify(generationConfig.tools);

  if (sysChanged || toolsChanged) {
    currentVersion++;
  }

  currentCacheSafeParams = {
    generationConfig: structuredClone(generationConfig),
    history: copyHistoryContainers(history),
    model,
    version: currentVersion,
    sessionId,
  };
}

/**
 * Get the current cache-safe params, or null if not yet captured, owned by
 * another session, or saved for a different model. Production readers must pass
 * their session id; omitting it is retained for tests and callers that inspect
 * the raw process-global slot.
 */
export function getCacheSafeParams(
  expectedSessionId?: string,
  expectedModel?: string,
): CacheSafeParams | null {
  if (!currentCacheSafeParams) return null;
  if (
    expectedSessionId !== undefined &&
    currentCacheSafeParams.sessionId !== expectedSessionId
  ) {
    debugLogger.debug(
      `CacheSafeParams session_mismatch: requested=${expectedSessionId}, cached=${currentCacheSafeParams.sessionId ?? '(none)'}`,
    );
    return null;
  }
  if (
    expectedModel !== undefined &&
    currentCacheSafeParams.model !== expectedModel
  ) {
    return null;
  }
  return {
    generationConfig: structuredClone(currentCacheSafeParams.generationConfig),
    history: copyHistoryContainers(currentCacheSafeParams.history),
    model: currentCacheSafeParams.model,
    version: currentCacheSafeParams.version,
    sessionId: currentCacheSafeParams.sessionId,
  };
}

export function getCacheSafeParamsSessionId(): string | undefined {
  return currentCacheSafeParams?.sessionId;
}

/**
 * Clear cache-safe params (e.g., on session reset).
 */
export function clearCacheSafeParams(): void {
  currentCacheSafeParams = null;
}

// ---------------------------------------------------------------------------
// Forked chat — shared by runForkedAgent (cache path) and speculation
// ---------------------------------------------------------------------------

/**
 * Per-request config that strips tools so the model never produces function
 * calls. Applied by default in the cache path; skipped when preserveTools
 * is true (to share the Anthropic prompt-cache prefix).
 */
const NO_TOOLS = Object.freeze({ tools: [] as const }) as Pick<
  GenerateContentConfig,
  'tools'
>;

const MAX_FORK_HISTORY_ENTRIES = 40;

/**
 * A capped fork starts mid-conversation, so it shares only the system prompt
 * and tools with the parent request and writes its whole tail to the cache,
 * where no later request reads it. A full-history fork reads the parent
 * request's cached prefix instead. DashScope bills reads at 0.1x and writes at
 * 1.25x the input price, so the full history is cheaper while it stays within
 * 12.5 times the tail.
 */
const FULL_HISTORY_MAX_TAIL_MULTIPLE = 12.5;

// Only DashScope's OpenAI-compatible route is measured. On the Anthropic route
// the fork's thinking settings differ from the parent's, and a thinking change
// invalidates the cached messages there.
function fullHistoryReadsParentCacheCheaper(
  config: Config,
  history: Content[],
): boolean {
  const generatorConfig = config.getContentGeneratorConfig();
  return (
    supportsOpenAIPrefixCaching(generatorConfig) &&
    generatorConfig.enableCacheControl !== false &&
    isDashScopeProvider(generatorConfig) &&
    estimateContentTokens(history) <=
      FULL_HISTORY_MAX_TAIL_MULTIPLE *
        estimateContentTokens(history.slice(-MAX_FORK_HISTORY_ENTRIES))
  );
}

/**
 * Create an isolated LlmChat that shares the main conversation's
 * generationConfig (including systemInstruction, tools, and history).
 *
 * Used by runForkedAgent (cache path) and directly by speculation.ts which
 * needs its own multi-turn tool-execution loop with OverlayFs interception.
 */
export function createForkedChat(
  config: Config,
  params: CacheSafeParams,
  options: { fullHistory?: boolean; modelSelector?: string } = {},
): LlmChat {
  const history =
    options.fullHistory ||
    params.history.length <= MAX_FORK_HISTORY_ENTRIES ||
    (options.modelSelector === params.model &&
      fullHistoryReadsParentCacheCheaper(config, params.history))
      ? params.history
      : params.history.slice(-MAX_FORK_HISTORY_ENTRIES);

  const forkedChat = new LlmChat(
    config,
    {
      ...params.generationConfig,
      // Disable thinking for forked queries — no reasoning tokens needed,
      // and it doesn't affect the cache prefix.
      thinkingConfig: { includeThoughts: false },
    },
    [...history],
    undefined, // no chatRecordingService
    undefined, // no telemetryService
  );
  // The fork shares the parent's ToolRegistry; its history rewrites must
  // not touch the parent's loaded-skill tracking.
  forkedChat.isForkedChat = true;
  forkedChat.scopeInheritedSystemInstructionToModel();
  return forkedChat;
}

interface ForkedModelRuntime {
  model: string;
  authType?: AuthType;
  runtimeView?: RuntimeContentGeneratorView;
}

async function buildForkedModelRuntime(
  base: Config,
  contentGeneratorOwner: Config,
  modelSelector: string,
): Promise<ForkedModelRuntime> {
  const endpointIndex = modelSelector.indexOf('\0');
  const registryBaseUrl =
    endpointIndex < 0
      ? undefined
      : modelSelector.slice(endpointIndex + 1) || null;
  const resolvedModel = resolveModelId(
    endpointIndex < 0 ? modelSelector : modelSelector.slice(0, endpointIndex),
    buildModelIdContext(base),
  );
  // When the selector cannot resolve (e.g. `fast` with no fast model
  // configured, or `inherit` on a config without a current model), fall back
  // to the parent session model instead of passing the raw selector string
  // to the provider. Matches the subagent path, where an unresolvable
  // selector means "inherit parent".
  const model = resolvedModel?.modelId ?? base.getModel();
  const runtimeView = await buildForkedRuntimeContentGeneratorView(
    base,
    contentGeneratorOwner,
    resolvedModel,
    registryBaseUrl,
  );

  return {
    model,
    authType:
      resolvedModel?.authType ?? base.getContentGeneratorConfig?.()?.authType,
    runtimeView,
  };
}

async function buildForkedRuntimeContentGeneratorView(
  base: Config,
  contentGeneratorOwner: Config,
  resolvedModel: ResolvedModelId | undefined,
  registryBaseUrl?: string | null,
): Promise<RuntimeContentGeneratorView | undefined> {
  if (!resolvedModel?.authType) return undefined;

  const currentContentGeneratorConfig = base.getContentGeneratorConfig?.();
  const currentAuthType = currentContentGeneratorConfig?.authType;
  const currentModel =
    currentContentGeneratorConfig?.model ?? base.getModel?.();
  if (
    resolvedModel.authType === currentAuthType &&
    resolvedModel.modelId === currentModel &&
    registryBaseUrl === undefined
  ) {
    return undefined;
  }

  return createRuntimeContentGeneratorView(
    base,
    contentGeneratorOwner,
    resolvedModel.modelId,
    {
      authType: resolvedModel.authType,
      ...(registryBaseUrl !== undefined ? { registryBaseUrl } : {}),
    },
  );
}

function runWithForkedModelRuntime<T>(
  runtime: ForkedModelRuntime,
  fn: (model: string) => Promise<T>,
): Promise<T> {
  const run = () => fn(runtime.model);
  return runtime.runtimeView
    ? runWithRuntimeContentGenerator(runtime.runtimeView, run)
    : run();
}

/**
 * Run a direct forked-chat loop under the runtime view required by the
 * selected model. This is used by speculation, which owns its own multi-turn
 * loop instead of going through runForkedAgent().
 */
export async function runWithForkedChatModel<T>(
  config: Config,
  modelSelector: string,
  fn: (model: string) => Promise<T>,
): Promise<T> {
  const runtime = await buildForkedModelRuntime(config, config, modelSelector);
  return runWithForkedModelRuntime(runtime, fn);
}

// ---------------------------------------------------------------------------
// ForkedQueryResult — returned by cache-path runForkedAgent
// ---------------------------------------------------------------------------

/**
 * Result from a cache-path runForkedAgent (with cacheSafeParams).
 * Single-turn. Tools are stripped by default, or replaced with a synthetic
 * schema-response tool when structured output is requested. preserveTools
 * retains the parent tool prefix and uses responseJsonSchema instead.
 */
export interface ForkedQueryResult {
  /** Extracted text response, or null if no text */
  text: string | null;
  /** Parsed JSON result if jsonSchema was provided */
  jsonResult?: Record<string, unknown>;
  /** Token usage metrics */
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheHitTokens: number;
  };
  /** Resolved model id used for the query (after selector/alias resolution). */
  model: string;
  /** Name of the first non-schema function call the model emitted, if any. */
  toolCallName?: string;
}

function extractQueryUsage(
  metadata?: GenerateContentResponseUsageMetadata,
): ForkedQueryResult['usage'] {
  return {
    inputTokens: metadata?.promptTokenCount ?? 0,
    outputTokens: metadata?.candidatesTokenCount ?? 0,
    cacheHitTokens: metadata?.cachedContentTokenCount ?? 0,
  };
}

function asJsonObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// ---------------------------------------------------------------------------
// ForkedAgentParams / ForkedAgentResult — AgentHeadless path
// ---------------------------------------------------------------------------

/**
 * Overloaded params for runForkedAgent.
 *
 * Supply `cacheSafeParams` to run the cache path (single-turn, no tools,
 * shares parent prompt cache). Omit it to run the AgentHeadless path
 * (multi-turn, full tool access, isolated session).
 */
export type ForkedAgentParams = CachePathParams | AgentPathParams;

/** Cache path: single-turn, shares parent prompt cache. */
export interface CachePathParams {
  /** Runtime config. */
  config: Config;
  /** The user message to send to the forked chat. */
  userMessage: string;
  /** CacheSafeParams snapshot from the main session (required). */
  cacheSafeParams: CacheSafeParams;
  /** Optional JSON schema for structured output. */
  jsonSchema?: Record<string, unknown>;
  /** Model override (defaults to cacheSafeParams.model). */
  model?: string;
  /** External cancellation signal. */
  abortSignal?: AbortSignal;
  /** Do not route the query through configured model fallbacks. */
  disableModelFallbacks?: boolean;
  /** Receives answer text as it arrives, excluding thoughts and tool calls. */
  onText?: (text: string) => void | Promise<void>;
  /**
   * Called when the stream retries. `restart` is true when the retry re-sends
   * the request from scratch, so text already passed to `onText` is void.
   */
  onRetry?: (event: {
    restart: boolean;
    retryInfo?: RetryInfo;
  }) => void | Promise<void>;
  /**
   * Keep the whole parent history even where a fork would keep only its last
   * 40 entries.
   */
  fullHistory?: boolean;
  /**
   * With preserveTools, keep the tool declarations but ask the provider not
   * to call them. Ignored when jsonSchema is set.
   */
  disableFunctionCalls?: boolean;
  /**
   * When true, keep the parent's tools in the per-request config so the
   * Anthropic prompt-cache key (system + tools) matches the main agent's.
   * Default (false/omitted): strip tools via NO_TOOLS to prevent function
   * calls — appropriate for most forked queries. Structured output retains
   * the parent tools when this is true.
   */
  preserveTools?: boolean;
}

/** AgentHeadless path: multi-turn, full tool access, isolated session. */
export interface AgentPathParams {
  /** Unique name for this agent run (for logging and telemetry). */
  name: string;
  /** Runtime config. ApprovalMode is forced to YOLO internally. */
  config: Config;
  /** Task prompt sent as the initial user message. */
  taskPrompt: string;
  /** System prompt defining the agent's persona and constraints. */
  systemPrompt: string;
  /** Model override (defaults to fast model selector, then current model). */
  model?: string;
  /** Maximum number of agent turns (default: unlimited). */
  maxTurns?: number;
  /** Maximum execution time in minutes (default: unlimited). */
  maxTimeMinutes?: number;
  /**
   * Allowed tools. Pass a string array to restrict access.
   * Omit (undefined) to allow all available tools.
   * Pass an empty array to deny all tools (single-turn text output only).
   */
  tools?: string[];
  /**
   * Optional parent conversation history to inject for richer context.
   * Ensures the agent sees the conversation without re-serializing it.
   * Must end with a `model` role entry; call buildAgentHistory() to enforce this.
   */
  extraHistory?: Content[];
  /**
   * Preserve an explicit empty `extraHistory` as caller-owned history.
   * Most callers use [] to mean "no prior history"; keep that as undefined so
   * AgentCore still bootstraps workspace env context. Clean remember sets this
   * to intentionally suppress that bootstrap.
   */
  preserveEmptyExtraHistory?: boolean;
  /** External cancellation signal. */
  abortSignal?: AbortSignal;
  /** Suppress chat-recording UI telemetry for hidden internal agents. */
  suppressChatRecording?: boolean;
  /**
   * Complete the run as soon as the first successful file write succeeds.
   * Pass a predicate to restrict early completion to matching paths — the
   * remember caller excludes MEMORY.md, whose write does not count as a
   * memory update on its own.
   */
  completeAfterFirstSuccessfulWrite?: boolean | ((filePath: string) => boolean);
}

const MAX_RECORDED_FAILED_TOOL_CALLS = 5;

export interface ForkedAgentFailedToolCall {
  name: string;
  error?: string;
}

export interface ForkedAgentResult {
  status: 'completed' | 'failed' | 'cancelled';
  /** Final text output from the agent's last response. */
  finalText?: string;
  /** AgentTerminateMode string explaining why the agent stopped. */
  terminateReason?: string;
  /** Resolved model ID used for this forked agent run. */
  model?: string;
  /** Number of model rounds executed by this forked agent run. */
  turns?: number;
  /** Last provider finish reason observed during this run, when reported. */
  finishReason?: string;
  /** Tool calls that failed or were denied during execution (bounded). */
  failedToolCalls?: ForkedAgentFailedToolCall[];
  /** File paths observed in path-like tool call arguments during execution. */
  filesTouched: string[];
  /** File paths from successful non-mutating tool results. */
  filesRead?: string[];
  /** File paths from successful mutating tool results. */
  filesWritten?: string[];
  /** Aggregate model usage for this isolated agent run. */
  usage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
}

/**
 * Extracts file paths from a tool call's args object.
 * Matches any arg key that contains "path", "file", or "target".
 */
function extractFilePathsFromArgs(args: Record<string, unknown>): string[] {
  const matches = new Set<string>();

  const visit = (value: unknown, key?: string): void => {
    if (typeof value === 'string') {
      const normalizedKey = key?.toLowerCase() ?? '';
      if (
        normalizedKey.includes('path') ||
        normalizedKey.includes('file') ||
        normalizedKey.includes('target')
      ) {
        matches.add(value);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, key);
      return;
    }
    if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        visit(v, k);
      }
    }
  };

  visit(args);
  return [...matches];
}

function isMutatingFileTool(toolName: string): boolean {
  return toolName === ToolNames.WRITE_FILE || toolName === ToolNames.EDIT;
}

/**
 * Unified forked-agent execution primitive.
 *
 * Two overloads selected by the shape of `params`:
 *
 *   params.cacheSafeParams present  → cache path (ForkedQueryResult)
 *     Single-turn, tools stripped by default (preserveTools overrides),
 *     shares parent prompt cache.
 *     Use for: /btw, suggestions, pipelined suggestions.
 *
 *   params.taskPrompt present        → agent path (ForkedAgentResult)
 *     Multi-turn AgentHeadless, full tool access, isolated session.
 *     Use for: memory extract, dream consolidation.
 */
export async function runForkedAgent(
  params: CachePathParams,
): Promise<ForkedQueryResult>;
export async function runForkedAgent(
  params: AgentPathParams,
): Promise<ForkedAgentResult>;
export async function runForkedAgent(
  params: ForkedAgentParams,
): Promise<ForkedQueryResult | ForkedAgentResult> {
  // ── Cache path ────────────────────────────────────────────────────────────
  if ('cacheSafeParams' in params) {
    const {
      config,
      userMessage,
      cacheSafeParams,
      jsonSchema,
      abortSignal,
      preserveTools,
      disableModelFallbacks,
      fullHistory,
      disableFunctionCalls,
    } = params;
    const modelSelector = params.model ?? cacheSafeParams.model;
    const modelRuntime = await buildForkedModelRuntime(
      config,
      config,
      modelSelector,
    );

    return runWithForkedModelRuntime(modelRuntime, async (model) => {
      const chat = createForkedChat(config, cacheSafeParams, {
        fullHistory,
        modelSelector,
      });

      // Anthropic has no `tool_choice: none`, so preserving its tools cannot
      // disable calls; strip them instead of leaving tool choice on `auto`.
      const preserveParentTools =
        preserveTools &&
        !(
          disableFunctionCalls &&
          !jsonSchema &&
          modelRuntime.authType === AuthType.USE_ANTHROPIC
        );
      const requestConfig: GenerateContentConfig = preserveParentTools
        ? {}
        : { ...NO_TOOLS };
      if (abortSignal) requestConfig.abortSignal = abortSignal;
      if (jsonSchema && preserveTools) {
        requestConfig.responseMimeType = 'application/json';
        requestConfig.responseJsonSchema = jsonSchema;
      } else if (jsonSchema) {
        requestConfig.tools = [
          {
            functionDeclarations: [
              {
                name: 'respond_in_schema',
                description: 'Provide the response in the required schema',
                parameters: jsonSchema as Schema,
              },
            ],
          },
        ];
        requestConfig.toolConfig = {
          functionCallingConfig: {
            mode: FunctionCallingConfigMode.ANY,
            allowedFunctionNames: ['respond_in_schema'],
          },
        };
      } else if (preserveParentTools && disableFunctionCalls) {
        requestConfig.toolConfig = {
          functionCallingConfig: { mode: FunctionCallingConfigMode.NONE },
        };
      }

      const sendParams = {
        message: [{ text: userMessage }],
        config: requestConfig,
      };
      const stream = disableModelFallbacks
        ? await chat.sendMessageStream(
            model,
            sendParams,
            'forked_query',
            undefined,
            { disableModelFallbacks: true },
          )
        : await chat.sendMessageStream(model, sendParams, 'forked_query');

      let fullText = '';
      let usage: ForkedQueryResult['usage'] = {
        inputTokens: 0,
        outputTokens: 0,
        cacheHitTokens: 0,
      };
      let jsonResult: Record<string, unknown> | undefined;
      let toolCallName: string | undefined;

      for await (const event of stream) {
        if (event.type === StreamEventType.RETRY) {
          const restart = !event.isContinuation;
          if (restart) fullText = '';
          if (params.onRetry) {
            await params.onRetry({ restart, retryInfo: event.retryInfo });
          }
          continue;
        }
        if (event.type !== StreamEventType.CHUNK) continue;
        const response = event.value;
        const parts = response.candidates?.[0]?.content?.parts ?? [];

        const schemaCall = parts.find(
          (part) => part.functionCall?.name === 'respond_in_schema',
        )?.functionCall;
        if (schemaCall?.args) {
          jsonResult ??= asJsonObject(schemaCall.args);
        }

        // Defensive: when preserveTools is true the model could produce an
        // unexpected parent function call instead of text. Log and discard it.
        const strayCall = parts.find(
          (part) =>
            part.functionCall && part.functionCall.name !== 'respond_in_schema',
        )?.functionCall;
        if (preserveTools && strayCall) {
          toolCallName ??= strayCall.name;
          debugLogger.warn(
            'Cache-path forked query received functionCall with preserveTools; discarding.',
          );
        }

        const text = parts
          .filter((p) => !(p as Record<string, unknown>)['thought'])
          .filter((p) => !(p as Record<string, unknown>)['functionCall'])
          .map((p) => p.text ?? '')
          .join('');
        if (text) {
          fullText += text;
          if (params.onText) await params.onText(text);
        }
        if (response.usageMetadata)
          usage = extractQueryUsage(response.usageMetadata);
      }

      const trimmed = fullText.trim() || null;
      if (jsonSchema && !jsonResult && trimmed) {
        try {
          jsonResult = asJsonObject(JSON.parse(trimmed) as unknown);
        } catch {
          // non-JSON response despite schema constraint — treat as text
        }
      }

      return {
        text: trimmed,
        jsonResult,
        usage,
        model,
        ...(toolCallName ? { toolCallName } : {}),
      };
    });
  }

  // ── AgentHeadless path ────────────────────────────────────────────────────
  // `createApprovalModeOverride` rebuilds the tool registry on the YOLO
  // wrapper Config so core file tools (`EditTool` / `WriteFileTool` /
  // `ReadFileTool`) resolve `this.config` to the wrapper, not to the
  // parent. Without that rebuild the YOLO override is silently ignored
  // on the bound-tool path (parent's pre-bound tool instances keep
  // reading the parent's approval mode), and the wrapper's own
  // `FileReadCache` lazy-init is bypassed too.
  //
  // Consumers that pre-wrap with `createMemoryScopedAgentConfig`
  // (memory extraction / dream agent) compose correctly: the YOLO
  // wrapper's bound tools resolve `this.config.getPermissionManager()`
  // through the prototype chain to the scoped wrapper's own override,
  // while `this.config.getApprovalMode()` lands on YOLO.
  const { config: yoloConfig, cleanup: restoreParentPM } =
    await createApprovalModeOverride(params.config, ApprovalMode.YOLO);
  // YOLO never triggers strip → restoreParentPM is a no-op. Kept for
  // API symmetry with the other createApprovalModeOverride callers; if
  // this function ever switches away from YOLO the lifecycle stays
  // correct without further refactor.
  const filesTouched = new Set<string>();
  const pendingFileCalls = new Map<
    string,
    { paths: string[]; mutating: boolean }
  >();
  const filesWritten = new Set<string>();
  const filesRead = new Set<string>();
  const failedToolCalls: ForkedAgentFailedToolCall[] = [];
  let turns: number | undefined;
  let usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

  const initialMessages =
    params.extraHistory &&
    (params.extraHistory.length > 0 || params.preserveEmptyExtraHistory)
      ? params.extraHistory
      : undefined;
  const promptConfig: PromptConfig = {
    systemPrompt: params.systemPrompt,
    initialMessages,
  };
  const modelSelector =
    params.model ?? params.config.getFastModel?.() ?? params.config.getModel();
  const modelRuntime = await buildForkedModelRuntime(
    params.config,
    yoloConfig,
    modelSelector,
  );
  const modelConfig: ModelConfig = {
    model: modelRuntime.model,
  };
  const runConfig: RunConfig = {
    max_turns: params.maxTurns,
    max_time_minutes: params.maxTimeMinutes,
  };
  const toolConfig: ToolConfig | undefined =
    params.tools !== undefined ? { tools: params.tools } : undefined;
  const executionController = createChildAbortController(params.abortSignal);
  let completedAfterWrite = false;
  // Identity marker for the run's own early-completion abort, so the
  // execute catch below can tell it apart from an external cancel
  // that races it — an external cancel must still reject the run.
  const selfAbortReason = new DOMException(
    'Early completion after successful write',
    'AbortError',
  );

  const emitter = new AgentEventEmitter();
  emitter.on(AgentEventType.TOOL_CALL, (event) => {
    const filePaths = extractFilePathsFromArgs(event.args);
    for (const filePath of filePaths) {
      filesTouched.add(filePath);
    }
    pendingFileCalls.set(event.callId, {
      paths: filePaths,
      mutating: isMutatingFileTool(event.name),
    });
  });
  emitter.on(AgentEventType.TOOL_RESULT, (event) => {
    const pending = pendingFileCalls.get(event.callId);
    pendingFileCalls.delete(event.callId);
    if (!event.success) {
      if (
        !completedAfterWrite &&
        failedToolCalls.length < MAX_RECORDED_FAILED_TOOL_CALLS
      ) {
        failedToolCalls.push({
          name: event.name,
          ...(event.error ? { error: event.error } : {}),
        });
      }
      return;
    }
    if (pending && !pending.mutating) {
      for (const filePath of pending.paths) filesRead.add(filePath);
    }
    const filePaths = pending?.mutating ? pending.paths : [];
    for (const filePath of filePaths) {
      filesWritten.add(filePath);
    }
    const completesEarly =
      params.completeAfterFirstSuccessfulWrite === true
        ? filePaths.length > 0
        : typeof params.completeAfterFirstSuccessfulWrite === 'function'
          ? filePaths.some(params.completeAfterFirstSuccessfulWrite)
          : false;
    if (completesEarly && !executionController.signal.aborted) {
      completedAfterWrite = true;
      // Defer the abort out of this emitter handler: agent-core emits a
      // parallel batch's TOOL_RESULT events one by one, and aborting
      // synchronously re-enters its onAbort mid-emission, which replaces
      // the still-unemitted real successes of the same batch with
      // synthetic cancellation failures — truncating filesWritten below
      // the writes that actually landed on disk.
      setImmediate(() => executionController.abort(selfAbortReason));
    }
  });

  emitter.on(AgentEventType.FINISH, (event) => {
    if (typeof event.rounds === 'number') {
      turns = event.rounds;
    }
    usage = {
      inputTokens: event.inputTokens ?? 0,
      outputTokens: event.outputTokens ?? 0,
      totalTokens: event.totalTokens ?? 0,
    };
  });

  try {
    const headless = await AgentHeadless.create(
      params.name,
      yoloConfig,
      promptConfig,
      modelConfig,
      runConfig,
      toolConfig,
      emitter,
      undefined,
      modelRuntime.runtimeView,
    );

    const context = new ContextState();
    context.set('task_prompt', params.taskPrompt);
    context.set('hook_context', '');
    const execute = () =>
      runWithForkedModelRuntime(modelRuntime, async () => {
        await headless.execute(context, executionController.signal);
      });

    try {
      if (params.suppressChatRecording) {
        await runWithChatRecordingSuppressed(execute);
      } else {
        await execute();
      }
    } catch (err) {
      // The deferred self-abort lands after the reasoning loop's
      // post-batch abort check, inside the next model round, so the
      // run can reject with an AbortError even though the goal write
      // is already on disk. Fall through to the completedAfterWrite
      // return for that self-triggered abort; every other failure
      // (external cancels included) propagates.
      if (
        !completedAfterWrite ||
        executionController.signal.reason !== selfAbortReason
      ) {
        throw err;
      }
    }

    const terminateReason = headless.getTerminateMode();
    const finalText = completedAfterWrite
      ? undefined
      : toModelVisibleSubagentResult(
          headless.getFinalText(),
          terminateReason,
        ) || undefined;
    const touched = [...filesTouched];
    const written = [...filesWritten];
    const resolvedTurns = turns ?? headless.executionStats?.rounds;
    const finishReason = headless.getLastFinishReason?.();
    const diagnostics = {
      model: modelRuntime.model,
      ...(typeof resolvedTurns === 'number' && resolvedTurns > 0
        ? { turns: resolvedTurns }
        : {}),
      ...(finishReason ? { finishReason } : {}),
      ...(failedToolCalls.length > 0 ? { failedToolCalls } : {}),
    };

    // The reject path above consults the abort identity; this one must too.
    // When the external cancel lands on a batch boundary agent-core RESOLVES
    // cancelled rather than throwing, so the catch never runs — and without
    // this gate the latched early completion converted that cancellation into
    // a successful GOAL result. The same user action then yielded opposite
    // outcomes depending only on which event-loop boundary the cancel hit.
    if (
      completedAfterWrite &&
      (!executionController.signal.aborted ||
        executionController.signal.reason === selfAbortReason)
    ) {
      return {
        status: 'completed',
        terminateReason: AgentTerminateMode.GOAL,
        ...diagnostics,
        finalText,
        filesTouched: touched,
        filesWritten: written,
        filesRead: [...filesRead],
        usage,
      };
    }
    if (terminateReason === AgentTerminateMode.CANCELLED) {
      return {
        status: 'cancelled',
        terminateReason,
        ...diagnostics,
        finalText,
        filesTouched: touched,
        filesWritten: written,
        filesRead: [...filesRead],
        usage,
      };
    }
    if (terminateReason !== AgentTerminateMode.GOAL) {
      return {
        status: 'failed',
        terminateReason,
        ...diagnostics,
        finalText,
        filesTouched: touched,
        filesWritten: written,
        filesRead: [...filesRead],
        usage,
      };
    }
    return {
      status: 'completed',
      terminateReason,
      ...diagnostics,
      finalText,
      filesTouched: touched,
      filesWritten: written,
      filesRead: [...filesRead],
      usage,
    };
  } finally {
    executionController.abort();
    // Release the per-fork ToolRegistry so AgentTool / SkillTool
    // instances dispose their change-listeners on shared
    // SubagentManager / SkillManager. Same shape as the spawn-path
    // finallys in `agent.ts` and `background-agent-resume.ts`.
    void yoloConfig
      .getToolRegistry()
      .stop()
      .catch(() => {});
    restoreParentPM();
  }
}
