/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  GenerateContentParameters,
  Part,
  Content,
  Tool,
  ToolListUnion,
  CallableTool,
  FunctionResponse,
  ContentUnion,
  PartUnion,
  Candidate,
} from '@google/genai';
import { GenerateContentResponse, FinishReason } from '../genai-compat.js';
import type OpenAI from 'openai';
import { safeJsonParse } from '../../utils/safeJsonParse.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { markToolCallArgumentsIncomplete } from '../incomplete-tool-call-args.js';
import { createOpenAIReasoningThoughtPart } from '../../utils/thoughtUtils.js';
import {
  normalizeMediaMimeType,
  resolveAudioMimeAndFormat,
  stripBase64DataUriPrefix,
} from '../../utils/media-mime.js';
import {
  estimateTextTokens,
  estimateTextTokenUnits,
  TOKEN_ESTIMATE_UNITS_PER_TOKEN,
} from '../../utils/request-tokenizer/textTokenizer.js';
import type { RequestContext, StreamingTextDeltaState } from './types.js';
import {
  parseTaggedThinkingText,
  TaggedThinkingParser,
} from './taggedThinkingParser.js';
import {
  convertSchema,
  relaxSchemaForFunctionCalling,
  type SchemaComplianceMode,
} from '../../utils/schemaConverter.js';
import {
  setToolCallPreparations,
  type ToolCallPreparation,
} from '../tool-call-preparation.js';
import { InvalidStreamError } from '../invalid-stream-error.js';
import { normalizeMcpToolName } from '../../utils/tool-name-utils.js';
import { isDisclosureText } from '../../omni/disclosure.js';
import { evictOldestImagesBeyondCap } from './image-budget.js';
import { setGenAiUsageProvenance } from '../../telemetry/gen-ai-usage.js';
import { SchemaValidator } from '../../utils/schemaValidator.js';
import {
  ToolSchemaCache,
  type CachedSchemaContext,
} from './tool-schema-cache.js';
import { TrailingThinkingTagFilter } from './trailing-thinking-tag-filter.js';

const debugLogger = createDebugLogger('CONVERTER');
const SPLIT_TOOL_MEDIA_TEXT = '(attached media from previous tool call)';

/**
 * Extended usage type that supports both OpenAI standard format and alternative
 * formats: some models return cached_tokens at the top level instead of in
 * prompt_tokens_details.
 *
 * `cache_write_tokens` is a standard OpenAI Chat Completions field, added to
 * the SDK's `PromptTokensDetails` in v7; this package pins v5, so the types
 * here predate it. Moonshot documents it under `prompt_tokens_details`; it is
 * absent from providers that only report cache reads, and stays `undefined`
 * there. The value reaches GenAI telemetry's
 * `gen_ai.usage.cache_creation.input_tokens` unchanged.
 */
interface ExtendedCompletionUsage extends OpenAI.CompletionUsage {
  cached_tokens?: number;
  // The pinned SDK declares `prompt_tokens_details` without this member; both
  // converters read it through this interface so there is one spelling. The
  // base member does not admit `null`, so the override must not either.
  prompt_tokens_details?: OpenAI.CompletionUsage.PromptTokensDetails & {
    cache_write_tokens?: number;
  };
}

export interface ExtendedChatCompletionAssistantMessageParam
  extends OpenAI.Chat.ChatCompletionAssistantMessageParam {
  reasoning_content?: string | null;
}

type ExtendedChatCompletionMessageParam =
  | OpenAI.Chat.ChatCompletionMessageParam
  | ExtendedChatCompletionAssistantMessageParam;

export interface ExtendedCompletionMessage
  extends OpenAI.Chat.ChatCompletionMessage {
  reasoning_content?: string | null;
  reasoning?: string | null;
}

export interface ExtendedCompletionChunkDelta
  extends OpenAI.Chat.ChatCompletionChunk.Choice.Delta {
  reasoning_content?: string | null;
  reasoning?: string | null;
}

type OpenAIToolCallWithThoughtSignature =
  OpenAI.Chat.ChatCompletionMessageToolCall & {
    thoughtSignature?: string;
    extra_content?: { google: { thought_signature: string } };
  };

function readThoughtSignature(toolCall: unknown): string | undefined {
  const asRecord = (value: unknown): Record<string, unknown> | undefined =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  const call = asRecord(toolCall);
  const direct = call?.['thoughtSignature'];
  const nested = asRecord(asRecord(call?.['extra_content'])?.['google'])?.[
    'thought_signature'
  ];
  const directSignature = typeof direct === 'string' ? direct : undefined;
  const nestedSignature = typeof nested === 'string' ? nested : undefined;
  if (
    directSignature !== undefined &&
    nestedSignature !== undefined &&
    directSignature !== nestedSignature
  ) {
    return undefined;
  }
  return directSignature ?? nestedSignature;
}

// Threshold for treating an exact-repeat chunk as a cumulative marker rather
// than legitimate repeated content. Cumulative providers replay the entire
// accumulated buffer (typically hundreds of bytes) on each re-send, while
// legitimate repeats in real output (duplicated import lines, repeated short
// boilerplate like "</div>\n</div>", repeated emoji sequences) are usually
// well under this threshold. 64 sits comfortably above realistic legit-repeat
// lengths while remaining far below any practical cumulative-buffer replay,
// so it preserves catch-rate without silently suppressing legitimate chunks.
const CUMULATIVE_DELTA_EXACT_REPEAT_MIN_LENGTH = 64;

// Once this many bytes have been emitted without entering cumulative mode the
// stream is almost certainly a standard incremental provider. Stop growing
// emittedText beyond this point to bound per-stream memory and CPU. The true
// emitted total is preserved separately in `state.emittedLength` so a late
// transition into cumulative mode still slices the correct suffix.
const CUMULATIVE_DETECTION_WINDOW_BYTES = 1024;

/**
 * Some OpenAI-compatible providers (e.g. DashScope) send the entire
 * accumulated content in each `delta.content` field instead of incremental
 * suffixes. Normalize that shape to incremental suffixes before the Gemini
 * stream layer appends it to the live transcript.
 *
 * State invariants and lifecycle:
 * - `state` is per-stream and per-channel — the content and reasoning
 *   channels are tracked independently to avoid cross-contamination. State
 *   MUST NOT be shared or reused across requests; stale state will silently
 *   corrupt text output.
 * - In cumulative mode `state.emittedText` retains the full accumulated text
 *   for the request lifetime (worst case: ~final response size, e.g. ~100KB
 *   for a long answer). This is single-request scoped and bounded by request
 *   completion. A future optimization could retain only the last N bytes once
 *   cumulative mode is firmly established, but is not required today.
 * - In non-cumulative mode `state.emittedText` is capped at
 *   CUMULATIVE_DETECTION_WINDOW_BYTES; `state.emittedLength` tracks the true
 *   user-visible total separately so a late transition into cumulative mode
 *   still produces the correct suffix.
 * - The "exit cumulative" path is a verbatim-emit path with no overlap
 *   reconciliation: the diverged chunk is assumed to be fully fresh content.
 *   Cumulative providers that emit a half-overlapping chunk on exit (not
 *   observed on DashScope-class providers) would produce visible duplication
 *   on the overlap.
 */
function normalizeStreamingTextDelta(
  rawDelta: string,
  state: StreamingTextDeltaState,
): string {
  if (rawDelta.length === 0) {
    return '';
  }

  if (state.emittedText.length === 0) {
    state.emittedText = rawDelta;
    state.emittedLength = rawDelta.length;
    return rawDelta;
  }

  if (state.cumulativeMode) {
    if (rawDelta.startsWith(state.emittedText)) {
      const suffix = rawDelta.slice(state.emittedText.length);
      state.emittedText = rawDelta;
      state.emittedLength = rawDelta.length;
      return suffix;
    }

    if (state.emittedText.startsWith(rawDelta)) {
      debugLogger.debug(
        `normalizeStreamingTextDelta: cumulative rewind suppression (emitted=${state.emittedText.length}b, chunk=${rawDelta.length}b)`,
      );
      return '';
    }

    debugLogger.debug(
      'normalizeStreamingTextDelta: exiting cumulative mode (chunk does not match prior accumulated text)',
    );
    state.cumulativeMode = false;
    // Reset baseline to current chunk so future prefix checks use fresh state.
    // Note: this is a verbatim-emit path with no overlap reconciliation — the
    // diverged chunk is assumed to be fully fresh content. If a cumulative
    // provider were to emit a half-overlapping chunk on exit (rare; not
    // observed on DashScope-class providers) the overlap would be visible.
    state.emittedText = rawDelta;
    state.emittedLength += rawDelta.length;
    return rawDelta;
  }

  if (
    rawDelta.length > state.emittedText.length &&
    rawDelta.startsWith(state.emittedText)
  ) {
    const baselineLen = state.emittedText.length;
    // The baseline may have been frozen at CUMULATIVE_DETECTION_WINDOW_BYTES
    // during a long incremental phase. If the cap actually kicked in and the
    // real emitted total exceeds the (frozen) baseline, slice the suffix from
    // the real total so an incremental-then-cumulative hybrid stream doesn't
    // re-emit bytes the user already saw between the cap and the true total.
    // Outside that hybrid-after-cap case, use the baseline so the historical
    // short-repeat-then-extend behaviour is preserved (the baseline is kept
    // unmodified across short exact repeats specifically to support that
    // case).
    const baselineFrozenAtCap =
      baselineLen >= CUMULATIVE_DETECTION_WINDOW_BYTES &&
      state.emittedLength > baselineLen;
    const sliceFrom = baselineFrozenAtCap ? state.emittedLength : baselineLen;
    if (rawDelta.length > sliceFrom) {
      const suffix = rawDelta.slice(sliceFrom);
      state.emittedText = rawDelta;
      state.emittedLength = rawDelta.length;
      state.cumulativeMode = true;
      debugLogger.debug(
        `normalizeStreamingTextDelta: entered cumulative mode (prefix overlap, baseline=${baselineLen}b sliceFrom=${sliceFrom}b -> curr=${rawDelta.length}b)`,
      );
      return suffix;
    }
    // rawDelta startsWith baseline but isn't strictly longer than sliceFrom.
    // Only reachable in the baselineFrozenAtCap branch when the cumulative
    // chunk is shorter than the real emitted total (a cumulative-rewind-like
    // shape during the transition). Treat as a no-op: don't enter cumulative
    // mode here, fall through to the rewind/passthrough branches below.
  }

  if (rawDelta === state.emittedText) {
    if (rawDelta.length >= CUMULATIVE_DELTA_EXACT_REPEAT_MIN_LENGTH) {
      state.cumulativeMode = true;
      debugLogger.debug(
        `normalizeStreamingTextDelta: entered cumulative mode (exact repeat, ${rawDelta.length}b)`,
      );
      return '';
    }
    // Short exact repeat: don't mutate emittedText so it remains a valid
    // prefix baseline for the next prefix-overlap check. The chunk is still
    // emitted verbatim, so bump emittedLength to track user-visible bytes.
    state.emittedLength += rawDelta.length;
    return rawDelta;
  }

  if (state.emittedText.length < CUMULATIVE_DETECTION_WINDOW_BYTES) {
    state.emittedText += rawDelta;
  }
  state.emittedLength += rawDelta.length;
  return rawDelta;
}

/**
 * Tool call accumulator for streaming responses
 */
export interface ToolCallAccumulator {
  id?: string;
  name?: string;
  arguments: string;
}

type OpenAIContentPartVideoUrl = {
  type: 'video_url';
  video_url: {
    url: string;
  };
};

type OpenAIContentPartFile = {
  type: 'file';
  file: {
    filename: string;
    file_data: string;
  };
};

type OpenAIContentPart =
  | OpenAI.Chat.ChatCompletionContentPartText
  | OpenAI.Chat.ChatCompletionContentPartImage
  | OpenAI.Chat.ChatCompletionContentPartInputAudio
  | OpenAIContentPartVideoUrl
  | OpenAIContentPartFile;

/**
 * Convert Gemini tool parameters to OpenAI JSON Schema format.
 */
export function convertLlmToolParametersToOpenAI(
  parameters: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!parameters || typeof parameters !== 'object') {
    return parameters;
  }

  const converted = JSON.parse(JSON.stringify(parameters));

  const convertTypes = (obj: unknown): unknown => {
    if (typeof obj !== 'object' || obj === null) {
      return obj;
    }

    if (Array.isArray(obj)) {
      return obj.map(convertTypes);
    }

    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      // A property can legitimately be NAMED after a JSON-Schema keyword —
      // `{ properties: { maximum: { type: 'INTEGER' } } }` declares a tool
      // parameter called "maximum". Recursing on any object value first keeps
      // such subschemas converted; the keyword branches below then only ever
      // see primitives, which is all they were meant to coerce.
      if (typeof value === 'object' && value !== null) {
        result[key] = convertTypes(value);
      } else if (key === 'type' && typeof value === 'string') {
        // Convert Gemini types to OpenAI JSON Schema types
        const lowerValue = value.toLowerCase();
        if (lowerValue === 'integer') {
          result[key] = 'integer';
        } else if (lowerValue === 'number') {
          result[key] = 'number';
        } else {
          result[key] = lowerValue;
        }
      } else if (
        key === 'minimum' ||
        key === 'maximum' ||
        key === 'multipleOf'
      ) {
        // Ensure numeric constraints are actual numbers, not strings
        if (typeof value === 'string' && !isNaN(Number(value))) {
          result[key] = Number(value);
        } else {
          result[key] = value;
        }
      } else if (
        key === 'minLength' ||
        key === 'maxLength' ||
        key === 'minItems' ||
        key === 'maxItems'
      ) {
        // Ensure length constraints are integers, not strings
        const numberValue = typeof value === 'string' ? Number(value) : NaN;
        if (
          typeof value === 'string' &&
          value.trim() !== '' &&
          Number.isInteger(numberValue)
        ) {
          result[key] = numberValue;
        } else {
          result[key] = value;
        }
      } else {
        result[key] = value;
      }
    }
    return result;
  };

  return convertTypes(converted) as Record<string, unknown> | undefined;
}

const openAIToolSchemaCache = new ToolSchemaCache<
  Record<string, unknown> | undefined
>();

export function resetToolSchemaCacheForTesting(): void {
  openAIToolSchemaCache.clear();
}

const PARAMETERLESS_SCHEMA_KEYS = new Set([
  '$comment',
  '$schema',
  'additionalProperties',
  'deprecated',
  'description',
  'examples',
  'properties',
  'readOnly',
  'title',
  'type',
  'writeOnly',
]);

function isRecordSchema(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function convertJsonSchemaParameters(
  sourceSchema: Record<string, unknown>,
  schemaCompliance: SchemaComplianceMode,
  openUndeclaredObjects: boolean,
  context: CachedSchemaContext,
): Record<string, unknown> | undefined {
  let canValidateLocally = false;
  if (!('$id' in sourceSchema)) {
    if (context.strictlyValid === undefined) {
      context.strictlyValid =
        SchemaValidator.compileStrict(sourceSchema) === null;
    }
    canValidateLocally = context.strictlyValid;
  }

  const sourceProperties = sourceSchema['properties'];
  const sourceAdditionalProperties = sourceSchema['additionalProperties'];
  const hasEmptyProperties =
    typeof sourceProperties === 'object' &&
    sourceProperties !== null &&
    !Array.isArray(sourceProperties) &&
    Object.keys(sourceProperties).length === 0;
  const declaresEmptyArgumentList =
    ((hasEmptyProperties &&
      (sourceAdditionalProperties === false ||
        sourceAdditionalProperties === undefined)) ||
      (sourceProperties === undefined &&
        sourceAdditionalProperties === false)) &&
    Object.keys(sourceSchema).every((key) =>
      PARAMETERLESS_SCHEMA_KEYS.has(key),
    );

  let parameters: Record<string, unknown> = { ...sourceSchema };
  parameters = convertSchema(parameters, schemaCompliance);
  // #7315: gateways enforcing OpenAI's structured-output contract
  // promote every property to required when an object level has
  // `additionalProperties: false` — forcing the model to emit
  // mutually exclusive optional fields (Agent working_dir vs
  // isolation). Relax the wire schema; client-side
  // validateToolParams still enforces the source schema.
  parameters = relaxSchemaForFunctionCalling(
    parameters,
    canValidateLocally,
    openUndeclaredObjects,
  );
  if (
    canValidateLocally &&
    declaresEmptyArgumentList &&
    parameters['type'] === 'object' &&
    Object.keys(parameters).every((key) => PARAMETERLESS_SCHEMA_KEYS.has(key))
  ) {
    return undefined;
  }
  return parameters;
}

function convertGeminiParameters(
  rawParameters: Record<string, unknown>,
  schemaCompliance: SchemaComplianceMode,
  openUndeclaredObjects: boolean,
): Record<string, unknown> | undefined {
  let parameters = convertLlmToolParametersToOpenAI(rawParameters);
  if (!parameters) {
    return undefined;
  }
  parameters = convertSchema(parameters, schemaCompliance);
  return relaxSchemaForFunctionCalling(
    parameters,
    false,
    openUndeclaredObjects,
  );
}

/**
 * Convert Gemini (`parameters`) and MCP (`parametersJsonSchema`) tool
 * declarations to OpenAI Chat format.
 *
 * Converted `function.parameters` objects are reused across turns via a
 * bounded content-addressed LRU cache (up to 512 distinct schemas, <=16 KiB
 * JSON each). Each cached entry retains the JSON key, its compiled snapshot
 * tree, and up to 8 mode-partitioned frozen outputs (`{json,gemini}` x
 * `{auto,openapi_30}` x `{0,1}`), so filling all 512 slots near the 16 KiB
 * cap retains roughly ~31 MB with one mode and ~89 MB with all eight (typical
 * sessions use far less). Cached parameter trees are deeply frozen
 * (`Object.freeze`) to prevent cross-turn cache pollution without per-turn
 * deep cloning. Callers and providers must copy rather than mutate
 * `tool.function.parameters` in place; the returned tools array and per-tool
 * `{ type, function }` wrapper objects are freshly created on every call.
 */
export async function convertLlmToolsToOpenAI(
  llmTools: ToolListUnion,
  schemaCompliance: SchemaComplianceMode = 'auto',
  openUndeclaredObjects = false,
): Promise<OpenAI.Chat.ChatCompletionTool[]> {
  const openAITools: OpenAI.Chat.ChatCompletionTool[] = [];
  const openFlag = openUndeclaredObjects ? 1 : 0;
  const jsonModeKey = `json:${schemaCompliance}:${openFlag}`;
  const geminiModeKey = `gemini:${schemaCompliance}:${openFlag}`;

  for (const tool of llmTools) {
    let actualTool: Tool;

    // Handle CallableTool vs Tool
    if ('tool' in tool) {
      // This is a CallableTool
      actualTool = await (tool as CallableTool).tool();
    } else {
      // This is already a Tool
      actualTool = tool as Tool;
    }

    if (actualTool.functionDeclarations) {
      for (const func of actualTool.functionDeclarations) {
        if (func.name) {
          let parameters: Record<string, unknown> | undefined;

          // Handle both Gemini tools (parameters) and MCP tools (parametersJsonSchema)
          if (func.parametersJsonSchema) {
            if (isRecordSchema(func.parametersJsonSchema)) {
              const sourceSchema = func.parametersJsonSchema;
              parameters = openAIToolSchemaCache.getOrCompute(
                sourceSchema,
                jsonModeKey,
                (context) =>
                  convertJsonSchemaParameters(
                    sourceSchema,
                    schemaCompliance,
                    openUndeclaredObjects,
                    context,
                  ),
              );
            } else {
              const paramsCopy = {
                ...(func.parametersJsonSchema as Record<string, unknown>),
              };
              parameters = relaxSchemaForFunctionCalling(
                convertSchema(paramsCopy, schemaCompliance),
                false,
                openUndeclaredObjects,
              );
            }
          } else if (func.parameters) {
            if (isRecordSchema(func.parameters)) {
              const rawParameters = func.parameters;
              parameters = openAIToolSchemaCache.getOrCompute(
                rawParameters,
                geminiModeKey,
                () =>
                  convertGeminiParameters(
                    rawParameters,
                    schemaCompliance,
                    openUndeclaredObjects,
                  ),
              );
            } else {
              parameters = convertGeminiParameters(
                func.parameters as Record<string, unknown>,
                schemaCompliance,
                openUndeclaredObjects,
              );
            }
          }

          openAITools.push({
            type: 'function',
            function: {
              name: func.name,
              description: func.description ?? '',
              parameters,
            },
          });
        }
      }
    }
  }

  return openAITools;
}

/**
 * Convert Gemini request to OpenAI message format.
 */
export function convertLlmRequestToOpenAI(
  request: GenerateContentParameters,
  requestContext: RequestContext,
  options: { cleanOrphanToolCalls: boolean } = { cleanOrphanToolCalls: true },
): OpenAI.Chat.ChatCompletionMessageParam[] {
  let messages: OpenAI.Chat.ChatCompletionMessageParam[] = [];

  // Handle system instruction from config
  addSystemInstructionMessage(request, messages);

  const attachments: SplitAttachments = new Map();
  const { contents } = request;
  if (Array.isArray(contents)) {
    for (const content of contents) {
      processContent(content, messages, requestContext, attachments);
    }
  } else if (contents) {
    processContent(contents, messages, requestContext, attachments);
  }

  messages = normalizeAssistantMessages(messages);
  if (options.cleanOrphanToolCalls) {
    messages = cleanOrphanedToolCalls(messages);
    messages = normalizeAssistantMessages(messages);
  }

  // Bound the number of images in the assembled request below the backing
  // API's hard per-request image cap (256 on qwen-omni). Omni keyframes
  // accumulate across turns; without this a long look-closer trajectory
  // eventually sends >256 image parts and the API rejects the whole request.
  evictOldestImagesBeyondCap(messages);
  // Orphan cleanup can discard a whole attachment while retaining some replies.
  if (attachments.size) labelSplitImages(messages, attachments);

  return messages;
}

/**
 * Convert Gemini response to OpenAI completion format (for logging).
 */
export function convertLlmResponseToOpenAI(
  response: GenerateContentResponse,
  requestContext: RequestContext,
): OpenAI.Chat.ChatCompletion {
  const candidate = response.candidates?.[0];
  const parts = (candidate?.content?.parts || []) as Part[];

  // Parse parts inline
  const thoughtParts: string[] = [];
  const contentParts: string[] = [];
  const toolCalls: OpenAI.Chat.ChatCompletionMessageToolCall[] = [];
  let toolCallIndex = 0;

  for (const part of parts) {
    if (typeof part === 'string') {
      contentParts.push(part);
    } else if ('text' in part && part.text) {
      if ('thought' in part && part.thought) {
        thoughtParts.push(part.text);
      } else {
        contentParts.push(part.text);
      }
    } else if ('functionCall' in part && part.functionCall) {
      toolCalls.push({
        id: part.functionCall.id || `call_${toolCallIndex}`,
        type: 'function' as const,
        function: {
          name: part.functionCall.name || '',
          arguments: JSON.stringify(part.functionCall.args || {}),
        },
      });
      toolCallIndex += 1;
    }
  }

  const message: ExtendedCompletionMessage = {
    role: 'assistant',
    content: contentParts.join('') || null,
    refusal: null,
  };

  const reasoningContent = thoughtParts.join('');
  if (reasoningContent) {
    message.reasoning_content = reasoningContent;
  }

  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls;
  }

  const finishReason = mapLlmFinishReasonToOpenAI(candidate?.finishReason);

  const usageMetadata = response.usageMetadata;
  const usage: OpenAI.CompletionUsage = {
    prompt_tokens: usageMetadata?.promptTokenCount || 0,
    completion_tokens: usageMetadata?.candidatesTokenCount || 0,
    total_tokens: usageMetadata?.totalTokenCount || 0,
  };

  if (usageMetadata?.cachedContentTokenCount !== undefined) {
    (
      usage as OpenAI.CompletionUsage & {
        prompt_tokens_details?: { cached_tokens?: number };
      }
    ).prompt_tokens_details = {
      cached_tokens: usageMetadata.cachedContentTokenCount,
    };
  }

  const createdMs = response.createTime
    ? Number(response.createTime)
    : Date.now();
  const createdSeconds = Number.isFinite(createdMs)
    ? Math.floor(createdMs / 1000)
    : Math.floor(Date.now() / 1000);

  return {
    id: response.responseId || `gemini-${Date.now()}`,
    object: 'chat.completion',
    created: createdSeconds,
    model: response.modelVersion || requestContext.model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: finishReason,
        logprobs: null,
      },
    ],
    usage,
  };
}

/**
 * Extract and add system instruction message from request config.
 */
function addSystemInstructionMessage(
  request: GenerateContentParameters,
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
): void {
  if (!request.config?.systemInstruction) return;

  const systemText = extractTextFromContentUnion(
    request.config.systemInstruction,
  );

  if (systemText) {
    messages.push({
      role: 'system' as const,
      content: systemText,
    });
  }
}

type SplitResult = {
  tool: OpenAI.Chat.ChatCompletionToolMessageParam;
  lastPart: number;
};
type SplitAttachments = Map<
  OpenAI.Chat.ChatCompletionUserMessageParam,
  SplitResult[]
>;

function labelSplitImages(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  attachments: SplitAttachments,
): void {
  for (const message of messages) {
    if (message.role !== 'user' || !Array.isArray(message.content)) continue;
    const results = attachments.get(message);
    if (!results) continue;

    // Eviction replaces images in place, so each result keeps its original span.
    let index = 1; // Skip the shared caption.
    let ordinal = 0;
    for (const { tool, lastPart } of results) {
      const start = ordinal;
      for (; index <= lastPart; index++) {
        if (message.content[index].type === 'image_url') ordinal++;
      }
      const count = ordinal - start;
      if (!count || typeof tool.content !== 'string') continue;
      const label =
        count > 3
          ? `${start + 1}-${ordinal}`
          : Array.from({ length: count }, (_, i) => start + i + 1).join(',');
      tool.content += `\n[images: ${label}]`;
    }
  }
}

/**
 * Process a single content item and convert to OpenAI message(s).
 */
function processContent(
  content: ContentUnion | PartUnion,
  messages: ExtendedChatCompletionMessageParam[],
  requestContext: RequestContext,
  attachments: SplitAttachments,
): void {
  if (typeof content === 'string') {
    messages.push({ role: 'user' as const, content });
    return;
  }

  if (!isContentObject(content)) return;
  const parts = content.parts || [];
  const role = content.role === 'model' ? 'assistant' : 'user';

  const contentParts: OpenAIContentPart[] = [];
  const reasoningParts: string[] = [];
  const toolCalls: OpenAIToolCallWithThoughtSignature[] = [];
  let toolCallIndex = 0;
  const emittedFunctionCallIds = new Set<string>();
  const emittedFunctionResponseIds = new Set<string>();
  // New history is normalized before reaching this converter. These local
  // guards only keep already-corrupted or programmatic duplicate parts from
  // leaking duplicate IDs into OpenAI payloads.
  // When `splitToolMedia` is enabled, media stripped from tool messages is
  // accumulated here and emitted as a single follow-up user message after
  // ALL tool messages in this group have been pushed. OpenAI Chat
  // Completions requires every `role: "tool"` response for a given assistant
  // turn to appear contiguously before any non-tool message; emitting the
  // user message inline (after each tool message) would interleave and
  // break that contract when multiple parallel tool calls return media.
  const accumulatedSplitMedia: OpenAIContentPart[] = [];
  const results: SplitResult[] = [];

  const flushAssistantMessage = () => {
    if (
      contentParts.length === 0 &&
      toolCalls.length === 0 &&
      reasoningParts.length === 0
    ) {
      return;
    }

    const assistantTextContent = contentParts
      .filter(
        (part): part is OpenAI.Chat.ChatCompletionContentPartText =>
          part.type === 'text',
      )
      .map((part) => part.text)
      .join('');
    const assistantMessage: ExtendedChatCompletionAssistantMessageParam = {
      role: 'assistant',
      // When there is reasoning content but no text, use "" instead of null.
      // Some OpenAI-compatible providers (e.g. Ollama) reject content: null
      // when reasoning_content is present, returning HTTP 400.
      // For tool-call-only messages we keep null to stay spec-compliant.
      content: assistantTextContent || (reasoningParts.length > 0 ? '' : null),
    };

    if (toolCalls.length > 0) {
      assistantMessage.tool_calls = [...toolCalls];
    }

    const reasoningContent = reasoningParts.join('');
    if (reasoningContent) {
      assistantMessage.reasoning_content = reasoningContent;
    }

    messages.push(assistantMessage);
    contentParts.length = 0;
    reasoningParts.length = 0;
    toolCalls.length = 0;
  };

  for (const part of parts) {
    if (typeof part === 'string') {
      contentParts.push({ type: 'text' as const, text: part });
      continue;
    }

    if ('text' in part && 'thought' in part && part.thought) {
      if (role === 'assistant' && part.text) {
        if (contentParts.length > 0 || toolCalls.length > 0) {
          flushAssistantMessage();
        }
        reasoningParts.push(part.text);
      }
    }

    if ('text' in part && part.text && !('thought' in part && part.thought)) {
      contentParts.push({ type: 'text' as const, text: part.text });
    }

    const mediaPart = createMediaContentPart(part, requestContext);
    if (mediaPart && role === 'user') {
      contentParts.push(mediaPart);
    }

    if ('functionCall' in part && part.functionCall && role === 'assistant') {
      const callId = part.functionCall.id;
      if (callId) {
        if (emittedFunctionCallIds.has(callId)) {
          debugLogger.debug(
            `Dropping duplicate functionCall id=${callId} while converting content`,
          );
          continue;
        }
        emittedFunctionCallIds.add(callId);
      }

      const thoughtSignature = part.thoughtSignature;
      toolCalls.push({
        id: callId || `call_${toolCallIndex}`,
        type: 'function' as const,
        function: {
          name: normalizeMcpToolName(part.functionCall.name || ''),
          arguments: JSON.stringify(part.functionCall.args || {}),
        },
        ...(typeof thoughtSignature === 'string'
          ? {
              thoughtSignature,
              extra_content: {
                google: { thought_signature: thoughtSignature },
              },
            }
          : {}),
      });
      toolCallIndex += 1;
    }

    if (part.functionResponse && role === 'user') {
      const responseId = part.functionResponse.id;
      if (responseId) {
        if (emittedFunctionResponseIds.has(responseId)) {
          continue;
        }
        emittedFunctionResponseIds.add(responseId);
      }

      // Create tool message for the function response (with embedded media)
      const toolMessage = createToolMessage(
        part.functionResponse,
        requestContext,
      );
      if (toolMessage) {
        // Controlled by ContentGeneratorConfig.splitToolMedia (default true;
        // resolved in pipeline.ts). OpenAI spec only permits string / text-part
        // content on `role: "tool"` messages. Strict OpenAI-compatible servers
        // (e.g. doubao / new-api / LM Studio) silently drop or reject tool
        // messages containing image_url / input_audio / video_url / file parts
        // (HTTP 400 "Invalid 'messages' in payload"), so an image read via
        // read_file never reaches the model. When the flag is set, strip
        // non-text media from this tool message and accumulate it; the combined
        // media is emitted as a single follow-up user message after the parts
        // loop completes — preserving the "all tool responses contiguous"
        // requirement for parallel tool calls. Opt out (flag false) to restore
        // the legacy behavior: media embedded in the tool message, which only
        // permissive providers accept. See #4876, #3616.
        if (
          requestContext.splitToolMedia &&
          Array.isArray(toolMessage.content)
        ) {
          const mediaParts: OpenAIContentPart[] = [];
          const textParts: OpenAI.Chat.ChatCompletionContentPartText[] = [];
          // Track the previous part so an omni media-degradation disclosure
          // (emitted immediately before its media part) moves WITH the media
          // into the follow-up user message instead of being stranded in the
          // text-only tool message, where the model could not attribute it.
          // The asymmetry with transcript text (§6.2) is deliberate:
          // transcripts FOLLOW their media part and read fine as plain text
          // in the tool message — only the disclosure carries the D8
          // adjacency requirement, so only the preceding disclosure migrates.
          let prev: OpenAIContentPart | undefined;
          for (const cp of toolMessage.content as OpenAIContentPart[]) {
            if (
              cp &&
              (cp.type === 'image_url' ||
                cp.type === 'input_audio' ||
                cp.type === 'video_url' ||
                cp.type === 'file')
            ) {
              if (prev?.type === 'text' && isDisclosureText(prev.text)) {
                textParts.pop();
                mediaParts.push(prev);
              }
              mediaParts.push(cp);
            } else if (cp && cp.type === 'text') {
              textParts.push(cp);
            }
            // Consecutive media parts after one disclosure must not each
            // claim it: only the part directly following the text does.
            prev = cp;
          }
          if (mediaParts.length > 0) {
            const textOnly = textParts.map((p) => p.text).join('\n');
            toolMessage.content =
              textOnly || '[media attached in following user message]';
            accumulatedSplitMedia.push(...mediaParts);
          }
        }
        if (
          requestContext.toolResultContentFormat === 'string' &&
          Array.isArray(toolMessage.content)
        ) {
          const toolContent = toolMessage.content as OpenAIContentPart[];
          if (
            toolContent.every(
              (cp): cp is OpenAI.Chat.ChatCompletionContentPartText =>
                cp?.type === 'text',
            )
          ) {
            toolMessage.content = toolContent.map((cp) => cp.text).join('\n');
          }
        }
        if (requestContext.splitToolMedia) {
          results.push({
            tool: toolMessage,
            lastPart: accumulatedSplitMedia.length,
          });
        }
        messages.push(toolMessage);
      }
    }
  }

  // Emit one combined user message containing all media stripped from the
  // tool messages in this group. Runs after the parts loop so all tool
  // messages remain contiguous (OpenAI requirement for parallel tool calls).
  if (accumulatedSplitMedia.length > 0) {
    const attachment: OpenAI.Chat.ChatCompletionUserMessageParam = {
      role: 'user',
      content: [
        { type: 'text', text: SPLIT_TOOL_MEDIA_TEXT },
        ...accumulatedSplitMedia,
      ] as OpenAI.Chat.ChatCompletionContentPart[],
    };
    if (results.length > 1) attachments.set(attachment, results);
    messages.push(attachment);
  }

  if (role === 'assistant') {
    flushAssistantMessage();
    return;
  }

  if (contentParts.length > 0) {
    messages.push({
      role: 'user',
      content:
        contentParts as unknown as OpenAI.Chat.ChatCompletionContentPart[],
    });
  }
}

function extractFunctionResponseContent(response: unknown): string {
  if (response === null || response === undefined) {
    return '';
  }

  if (typeof response === 'string') {
    return response;
  }

  if (typeof response === 'object') {
    const responseObject = response as Record<string, unknown>;
    const output = responseObject['output'];
    if (typeof output === 'string') {
      return output;
    }

    const error = responseObject['error'];
    if (typeof error === 'string') {
      return error;
    }
  }

  try {
    const serialized = JSON.stringify(response);
    return serialized ?? String(response);
  } catch {
    return String(response);
  }
}

/**
 * Create a tool message from function response (with embedded media parts).
 */
function createToolMessage(
  response: FunctionResponse,
  requestContext: RequestContext,
): OpenAI.Chat.ChatCompletionToolMessageParam | null {
  const textContent = extractFunctionResponseContent(response.response);
  const contentParts: OpenAIContentPart[] = [];

  // Add text content first if present
  if (textContent) {
    contentParts.push({ type: 'text' as const, text: textContent });
  }

  // Add nested parts from the function response. Most entries here are
  // media (image/document attachments) — but the compaction slimmer
  // replaces inlineData/fileData with text placeholders like
  // `[image: image/png]` so the summary side-query doesn't carry raw
  // base64. Pass those text placeholders through as text content;
  // otherwise they'd be silently dropped by createMediaContentPart
  // (which only knows image_url / file_url shapes), and the summary
  // model would receive an empty tool response with no indication that
  // an image was ever there.
  for (const part of response.parts || []) {
    if ('text' in part && typeof part.text === 'string') {
      if (part.text.length > 0) {
        contentParts.push({ type: 'text' as const, text: part.text });
      }
      continue;
    }
    const mediaPart = createMediaContentPart(part, requestContext);
    if (mediaPart) {
      contentParts.push(mediaPart);
    }
  }

  // IMPORTANT: Always return a tool message, even if content is empty
  // OpenAI API requires that every tool call has a corresponding tool response
  // Empty tool results are valid (e.g., reading an empty file, successful operations with no output)
  if (contentParts.length === 0) {
    // Return empty string for empty tool results
    return {
      role: 'tool' as const,
      tool_call_id: response.id || '',
      content: '',
    };
  }

  // Cast to OpenAI type - some OpenAI-compatible APIs support richer content in tool messages
  return {
    role: 'tool' as const,
    tool_call_id: response.id || '',
    content: contentParts as unknown as
      | string
      | OpenAI.Chat.ChatCompletionContentPartText[],
  };
}

/**
 * Create OpenAI media content part from Gemini part.
 * Checks modality support before building each media type.
 */
function createMediaContentPart(
  part: Part,
  requestContext: RequestContext,
): OpenAIContentPart | null {
  const { modalities, imageDetail } = requestContext;

  if (part.inlineData?.mimeType && part.inlineData?.data) {
    const rawMimeType = part.inlineData.mimeType;
    const mimeType = normalizeMediaMimeType(rawMimeType) ?? rawMimeType;
    const mediaType = getMediaType(mimeType);
    const displayName = part.inlineData.displayName || rawMimeType;

    if (mediaType === 'image') {
      const degraded = maybeDegradeMediaPart(
        'image',
        modalities.image,
        displayName,
        part,
        requestContext,
      );
      if (degraded) {
        return degraded;
      }
      const dataUrl = `data:${mimeType};base64,${part.inlineData.data}`;
      return {
        type: 'image_url' as const,
        image_url: {
          url: dataUrl,
          ...(imageDetail ? { detail: imageDetail } : {}),
        },
      };
    }

    if (mimeType === 'application/pdf') {
      const degraded = maybeDegradeMediaPart(
        'pdf',
        modalities.pdf,
        displayName,
        part,
        requestContext,
      );
      if (degraded) {
        return degraded;
      }
      const filename = part.inlineData.displayName || 'document.pdf';
      return {
        type: 'file' as const,
        file: {
          filename,
          file_data: `data:${mimeType};base64,${part.inlineData.data}`,
        },
      };
    }

    if (mediaType === 'audio') {
      if (!modalities.audio) {
        return unsupportedModalityPlaceholder(
          'audio',
          displayName,
          requestContext,
        );
      }
      const format = getAudioFormat(mimeType);
      if (format) {
        const rejected = maybeRejectMediaPart(
          'audio',
          displayName,
          part,
          requestContext,
        );
        if (rejected) {
          return rejected;
        }
        const rawData = part.inlineData.data;
        let data: string;
        if (requestContext.useAudioDataUri !== false) {
          data = rawData.startsWith('data:')
            ? rawData
            : `data:${mimeType};base64,${rawData}`;
        } else {
          data = stripBase64DataUriPrefix(rawData);
        }
        return {
          type: 'input_audio' as const,
          input_audio: {
            data,
            // DashScope accepts flac/ogg/m4a/aac beyond the OpenAI SDK's
            // wav|mp3 union; the request wire format is identical.
            format: format as 'wav' | 'mp3',
          },
        };
      }
    }

    if (mediaType === 'video') {
      const degraded = maybeDegradeMediaPart(
        'video',
        modalities.video,
        displayName,
        part,
        requestContext,
      );
      if (degraded) {
        return degraded;
      }
      return {
        type: 'video_url' as const,
        video_url: {
          url: `data:${mimeType};base64,${part.inlineData.data}`,
        },
      };
    }

    return {
      type: 'text' as const,
      text: `Unsupported inline media type: ${rawMimeType} (${displayName}).`,
    };
  }

  if (part.fileData?.mimeType && part.fileData?.fileUri) {
    const filename = part.fileData.displayName || 'file';
    const fileUri = part.fileData.fileUri;
    const rawMimeType = part.fileData.mimeType;
    const mimeType = normalizeMediaMimeType(rawMimeType) ?? rawMimeType;
    const mediaType = getMediaType(mimeType);

    if (mediaType === 'image') {
      const degraded = maybeDegradeMediaPart(
        'image',
        modalities.image,
        filename,
        part,
        requestContext,
      );
      if (degraded) {
        return degraded;
      }
      return {
        type: 'image_url' as const,
        image_url: {
          url: fileUri,
          ...(imageDetail ? { detail: imageDetail } : {}),
        },
      };
    }

    if (mimeType === 'application/pdf') {
      const degraded = maybeDegradeMediaPart(
        'pdf',
        modalities.pdf,
        filename,
        part,
        requestContext,
      );
      if (degraded) {
        return degraded;
      }
      return {
        type: 'file' as const,
        file: {
          filename,
          file_data: fileUri,
        },
      };
    }

    if (mediaType === 'video') {
      const degraded = maybeDegradeMediaPart(
        'video',
        modalities.video,
        filename,
        part,
        requestContext,
      );
      if (degraded) {
        return degraded;
      }
      return {
        type: 'video_url' as const,
        video_url: {
          url: fileUri,
        },
      };
    }

    if (mediaType === 'audio') {
      if (!modalities.audio) {
        return unsupportedModalityPlaceholder(
          'audio',
          filename,
          requestContext,
        );
      }
      const format = getAudioFormat(mimeType);
      if (format) {
        const rejected = maybeRejectMediaPart(
          'audio',
          filename,
          part,
          requestContext,
        );
        if (rejected) {
          return rejected;
        }
        // Unlike the inline branch (data: URI), the upload channel passes
        // the bare URL — DashScope's input_audio.data accepts either, and
        // oss:// references are resolved server-side via the
        // X-DashScope-OssResourceResolve header (verified live 2026-08-03
        // on qwen3.5-omni-plus).
        return {
          type: 'input_audio' as const,
          input_audio: {
            data: fileUri,
            // See inline branch: DashScope accepts a wider format set
            // than the OpenAI SDK union.
            format: format as 'wav' | 'mp3',
          },
        };
      }
    }

    const displayNameStr = part.fileData.displayName
      ? ` (${part.fileData.displayName})`
      : '';
    return {
      type: 'text' as const,
      text: `Unsupported file media type: ${mimeType}${displayNameStr}.`,
    };
  }

  return null;
}

function maybeRejectMediaPart(
  modality: string,
  displayName: string,
  part: Part,
  requestContext: RequestContext,
): OpenAIContentPart | null {
  const rejection = requestContext.mediaRejection;
  if (!rejection) return null;
  const reason =
    rejection.degradedParts && !rejection.degradedParts.has(part)
      ? rejection.fallbackReason
      : rejection.reason;
  return reason
    ? rejectedMediaPlaceholder(modality, displayName, reason, requestContext)
    : null;
}

function maybeDegradeMediaPart(
  modality: string,
  supported: boolean | undefined,
  displayName: string,
  part: Part,
  requestContext: RequestContext,
): OpenAIContentPart | null {
  if (!supported) {
    return unsupportedModalityPlaceholder(
      modality,
      displayName,
      requestContext,
    );
  }
  return maybeRejectMediaPart(modality, displayName, part, requestContext);
}

function rejectedMediaPlaceholder(
  modality: string,
  displayName: string,
  reason: string,
  requestContext: RequestContext,
): OpenAIContentPart {
  debugLogger.warn(
    `Provider rejected ${modality} input for model '${requestContext.model}' (400: ${reason}). ` +
      `Replacing with text placeholder: ${displayName}`,
  );
  const recoveryHint =
    modality === 'pdf'
      ? ' To extract text from the PDF file, try using skills if applicable, or guide user to install pdf skill by running this slash command:\n/extensions install https://github.com/anthropics/skills:document-skills'
      : '';
  return {
    type: 'text' as const,
    text:
      `[Omitted ${modality} file: "${displayName}". ` +
      `The model endpoint rejected the request with HTTP 400 (${reason}), ` +
      `so this ${modality} was omitted to let the request continue.${recoveryHint}]`,
  };
}

/**
 * Create a text placeholder for unsupported modalities.
 */
function unsupportedModalityPlaceholder(
  modality: string,
  displayName: string,
  requestContext: RequestContext,
): OpenAIContentPart {
  debugLogger.warn(
    `Model '${requestContext.model}' does not support ${modality} input. ` +
      `Replacing with text placeholder: ${displayName}`,
  );
  let hint: string;
  if (modality === 'pdf') {
    hint =
      'This model does not support PDF input directly. The read_file tool cannot extract PDF content either. To extract text from the PDF file, try using skills if applicable, or guide user to install pdf skill by running this slash command:\n/extensions install https://github.com/anthropics/skills:document-skills';
  } else {
    hint = `This model does not support ${modality} input. The read_file tool cannot process this type of file either. To handle this file, try using skills if applicable, or any tools installed at system wide, or let the user know you cannot process this type of file.`;
  }
  return {
    type: 'text' as const,
    text: `[Unsupported ${modality} file: "${displayName}". ${hint}]`,
  };
}

function getMediaType(mimeType: string): 'image' | 'audio' | 'video' | 'file' {
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('audio/')) return 'audio';
  if (mimeType.startsWith('video/')) return 'video';
  return 'file';
}

/**
 * Audio formats accepted on the Chat Completions `input_audio` channel. Kept in
 * lockstep with the omni recognizer's audio sniff set — an upload the
 * recognizer accepts must never textify here after paying for transfer.
 *
 * `flac`/`ogg`/`m4a`/`aac` extend beyond the OpenAI SDK's `wav|mp3` union and
 * remain accepted regardless of `RequestContext.useAudioDataUri`, because many
 * OpenAI-compatible servers (DashScope, SGLang, vLLM) support wider audio
 * codecs. The trade is deliberate: a stricter endpoint that rejects an extended
 * format returns an explicit 400, whereas textifying would silently drop the
 * user's audio.
 */
function getAudioFormat(
  mimeType: string,
): 'wav' | 'mp3' | 'flac' | 'ogg' | 'm4a' | 'aac' | null {
  const resolved = resolveAudioMimeAndFormat(mimeType);
  if (!resolved || resolved.format === 'webm') return null;
  return resolved.format;
}

function isContentObject(
  content: unknown,
): content is { role: string; parts: Part[] } {
  return (
    typeof content === 'object' &&
    content !== null &&
    'role' in content &&
    'parts' in content &&
    Array.isArray((content as Record<string, unknown>)['parts'])
  );
}

function extractTextFromContentUnion(contentUnion: unknown): string {
  if (typeof contentUnion === 'string') {
    return contentUnion;
  }

  if (Array.isArray(contentUnion)) {
    return contentUnion
      .map((item) => extractTextFromContentUnion(item))
      .filter(Boolean)
      .join('\n');
  }

  if (typeof contentUnion === 'object' && contentUnion !== null) {
    if ('parts' in contentUnion) {
      const content = contentUnion as Content;
      return (
        content.parts
          ?.map((part: Part) => {
            if (typeof part === 'string') return part;
            if ('text' in part) return part.text || '';
            return '';
          })
          .filter(Boolean)
          .join('\n') || ''
      );
    }
  }

  return '';
}

function convertOpenAITextToParts(
  text: string,
  requestContext: RequestContext,
  final: boolean,
  completed: boolean,
): Part[] {
  // Tagged-thinking streams are out of scope for the trailing-tag filter: once
  // a stream opens a literal thinking block, the parser below owns its tags.
  if (
    !requestContext.responseParsingOptions?.taggedThinkingTags &&
    !requestContext.taggedThinkingParser
  ) {
    if (requestContext.responseParsingOptions?.contentOnlyThinkingTagLeaks) {
      text = (requestContext.trailingThinkingTagFilter ??=
        new TrailingThinkingTagFilter()).parse(
        text,
        final || requestContext.hasThinkingTagInReasoning === true,
        completed && !requestContext.hasThinkingTagInReasoning,
      );
      const filter = requestContext.trailingThinkingTagFilter;
      if (filter.sanitizedTagName) {
        requestContext.protocolTagSanitized = {
          tagName: filter.sanitizedTagName,
          toolCallCount: 0,
        };
        filter.sanitizedTagName = undefined;
      }
    }
    return text ? [{ text }] : [];
  }

  if (requestContext.taggedThinkingParser) {
    return requestContext.taggedThinkingParser.parse(text, final);
  }

  return parseTaggedThinkingText(text);
}

function hasThoughtPart(parts: Part[]): boolean {
  return parts.some((part) => part.thought === true);
}

const THINKING_TAG_PATTERN = /<\/?think(?:ing)?\s*>/i;
const CLOSING_THINKING_TAG_PATTERN = /\n[^\S\r\n]*<\/think(?:ing)?[^\S\r\n]*>/i;
const LEADING_CLOSING_THINKING_TAG_PATTERN =
  /^[^\S\r\n]*<\/think(?:ing)?[^\S\r\n]*>/i;
const LEADING_THINKING_TAG_PATTERN = /^\s*<\/?think(?:ing)?\s*>/i;
const STANDALONE_CLOSING_THINKING_TAG_PATTERN =
  /^\s*<\/(think|thinking)\s*>\s*$/i;
const STANDALONE_OPENING_THINKING_TAG_PATTERN =
  /^\s*<(think|thinking)\s*>\s*$/i;
const MAX_THINKING_TAG_CANDIDATE_LENGTH = 128;

/**
 * "Finished normally" for the trailing-tag filter, spelled with the same
 * finish-reason mapper that stamps the candidate: `tool_calls`,
 * `function_call`, an absent reason, and any casing a gateway uses all report
 * `FinishReason.STOP` downstream, so all of them must suppress a trailing
 * orphan tag. Truncation, safety and unknown reasons stay incomplete and
 * release the tail verbatim instead.
 *
 * The `reasoningText` conjunct is the cross-channel guard, and it is not
 * redundant: `hasThinkingTagInReasoning` is only set inside
 * `convertOpenAIChunkToLlm`, so on the non-streaming path this is the only
 * thing stopping the content channel from being stripped while tagged
 * reasoning survives.
 */
function completedNormally(
  finishReason: string | null | undefined,
  reasoningText: string | null | undefined,
): boolean {
  return (
    mapOpenAIFinishReasonToLlm(finishReason || 'stop') === FinishReason.STOP &&
    !THINKING_TAG_PATTERN.test(reasoningText ?? '')
  );
}

function canBeStandaloneThinkingTagPrefix(text: string): boolean {
  const candidate = text.trimStart().toLowerCase();
  if (!candidate) return true;

  return ['<think', '<thinking', '</think', '</thinking'].some((tag) => {
    if (tag.startsWith(candidate)) return true;
    if (!candidate.startsWith(tag)) return false;
    return /^\s*(?:>\s*)?$/.test(candidate.slice(tag.length));
  });
}

function classifyContentOnlyThinkingTagPrefix(
  text: string,
  streamFinished: boolean,
): 'clean' | 'pending' | 'suspicious' | 'leaked' {
  const candidate = text.trimStart().toLowerCase();
  if (!candidate) return 'clean';

  const consumeTag = (
    value: string,
    closing: boolean,
  ): number | null | undefined => {
    const match = LEADING_THINKING_TAG_PATTERN.exec(value)?.[0];
    if (match) {
      return match.trimStart().startsWith('</') === closing
        ? match.length
        : undefined;
    }

    if (!canBeStandaloneThinkingTagPrefix(value)) return undefined;
    if (!value || value === '<') return null;
    return closing === value.startsWith('</') ? null : undefined;
  };

  let rest = candidate;
  for (const closing of [false, true, false]) {
    const tagLength = consumeTag(rest, closing);
    if (tagLength === null) return 'pending';
    if (tagLength === undefined) {
      if (!closing) return 'clean';
      break;
    }
    rest = rest.slice(tagLength).trimStart();
    if (closing && !rest) return 'clean';
    // An opening tag followed by ordinary text is only a legitimate literal
    // if a closing tag still balances it later. Without one, the turn is an
    // unclosed thinking block — the exact shape of the recorded production
    // leaks (issue #6666). Hold it mid-stream (a closing tag may still
    // arrive) and reject it once the stream finishes. Whitespace-only tails
    // stay undecided: they may still resolve into a closing tag.
    if (
      closing === false &&
      /\S/.test(rest) &&
      !/<\/think(?:ing)?\s*>/i.test(rest)
    ) {
      return streamFinished ? 'leaked' : 'pending';
    }
  }

  let depth = 1;
  let hasNestedOpening = false;
  for (;;) {
    const nextTag = THINKING_TAG_PATTERN.exec(rest);
    if (!nextTag) break;

    const closing = nextTag[0].startsWith('</');
    depth += closing ? -1 : 1;
    if (depth === 0) return 'clean';
    hasNestedOpening ||= !closing;
    rest = rest.slice(nextTag.index + nextTag[0].length);
  }

  if (!hasNestedOpening) return 'pending';
  return streamFinished ? 'leaked' : 'suspicious';
}

function throwProtocolTagLeak(requestContext: RequestContext): never {
  requestContext.pendingThinkingTagCandidate = undefined;
  requestContext.pendingUntrustedResponseParts = undefined;
  throw new InvalidStreamError(
    'Model response leaked thinking tags.',
    'PROTOCOL_TAG_LEAK',
  );
}

const TOOL_CALL_ARGS_PARSE_FAILED = Symbol('toolCallArgsParseFailed');

/**
 * Convert OpenAI response to Gemini format.
 */
export function convertOpenAIResponseToLlm(
  openaiResponse: OpenAI.Chat.ChatCompletion,
  requestContext: RequestContext,
): GenerateContentResponse {
  const rawChoices = openaiResponse.choices ?? [];
  const hasRawToolCallOutput = (rawChoice: (typeof rawChoices)[number]) => {
    const rawFinishReason = rawChoice.finish_reason;
    const rawMessage = rawChoice.message as
      | ExtendedCompletionMessage
      | undefined;
    return (
      (rawMessage?.function_call !== undefined &&
        rawMessage.function_call !== null) ||
      (Array.isArray(rawMessage?.tool_calls) &&
        rawMessage.tool_calls.length > 0) ||
      (typeof rawFinishReason === 'string' &&
        ['function_call', 'tool_calls'].includes(rawFinishReason.toLowerCase()))
    );
  };
  const toolCallOutput = rawChoices.some(hasRawToolCallOutput);
  const explicitFinishReason =
    rawChoices.length > 0 &&
    rawChoices.every((rawChoice) => {
      const reason = rawChoice.finish_reason;
      return (
        typeof reason === 'string' &&
        reason.trim().length > 0 &&
        mapOpenAIFinishReasonToLlm(reason) === FinishReason.STOP
      );
    });
  const choice = rawChoices[0];
  const message = choice?.message as ExtendedCompletionMessage | undefined;
  const reasoningText = message?.reasoning_content ?? message?.reasoning;
  const response = new GenerateContentResponse();

  if (choice) {
    const rawFinishReason = choice.finish_reason;
    const parts: Part[] = [];
    const textParts = choice.message.content
      ? convertOpenAITextToParts(
          choice.message.content,
          requestContext,
          true,
          completedNormally(choice.finish_reason, reasoningText),
        )
      : [];

    // Handle reasoning content (thoughts).
    // Tagged thinking providers may put thoughts in content, while other
    // responses still use reasoning_content. Preserve the separate reasoning
    // channel unless content parsing already produced thought parts.
    if (reasoningText && !hasThoughtPart(textParts)) {
      parts.push(createOpenAIReasoningThoughtPart(reasoningText));
    }

    // Handle text content
    parts.push(...textParts);

    // Handle tool calls
    let unparsedToolCallArguments = false;
    if (choice.message.tool_calls) {
      for (const toolCall of choice.message.tool_calls) {
        if (toolCall.function) {
          let args: Record<string, unknown> = {};
          if (toolCall.function.arguments) {
            const parsedArgs = safeJsonParse<
              Record<string, unknown> | typeof TOOL_CALL_ARGS_PARSE_FAILED
            >(toolCall.function.arguments, TOOL_CALL_ARGS_PARSE_FAILED);
            if (parsedArgs === TOOL_CALL_ARGS_PARSE_FAILED) {
              unparsedToolCallArguments = true;
            } else {
              args = parsedArgs;
            }
          }
          const thoughtSignature = readThoughtSignature(toolCall);

          parts.push({
            functionCall: {
              id: toolCall.id,
              name: toolCall.function.name,
              args,
            },
            ...(thoughtSignature !== undefined ? { thoughtSignature } : {}),
          });
        }
      }
    }

    const rawFirstToolCalls = Array.isArray(message?.tool_calls)
      ? message.tool_calls.length
      : 0;
    const convertedToolCalls = parts.filter(
      (part) => part.functionCall !== undefined,
    ).length;
    const firstChoiceToolFinishReason =
      typeof rawFinishReason === 'string' &&
      ['function_call', 'tool_calls'].includes(rawFinishReason.toLowerCase());
    const hiddenToolCallOutput =
      (message?.function_call !== undefined &&
        message.function_call !== null) ||
      convertedToolCalls < rawFirstToolCalls ||
      (convertedToolCalls === 0 && firstChoiceToolFinishReason) ||
      rawChoices.slice(1).some(hasRawToolCallOutput);
    response.providerCompletion = {
      explicitFinishReason,
      toolCallOutput,
      ...(hiddenToolCallOutput ? { hiddenToolCallOutput: true } : {}),
      ...(unparsedToolCallArguments ? { unparsedToolCallArguments: true } : {}),
    };

    response.candidates = [
      {
        content: {
          parts,
          role: 'model' as const,
        },
        finishReason: mapOpenAIFinishReasonToLlm(
          choice.finish_reason || 'stop',
        ),
        index: 0,
        safetyRatings: [],
      },
    ];
  } else {
    response.candidates = [];
  }

  response.responseId = openaiResponse.id;
  response.createTime = openaiResponse.created
    ? openaiResponse.created.toString()
    : new Date().getTime().toString();

  response.modelVersion = openaiResponse.model || undefined;
  response.promptFeedback = { safetyRatings: [] };

  // Add usage metadata if available
  if (openaiResponse.usage) {
    const usage = openaiResponse.usage;

    const promptTokens = usage.prompt_tokens || 0;
    const completionTokens = usage.completion_tokens || 0;
    const totalTokens = usage.total_tokens || 0;
    // Support both formats: prompt_tokens_details.cached_tokens (OpenAI standard)
    // and cached_tokens (some models return it at top level)
    const extendedUsage = usage as ExtendedCompletionUsage;
    const cachedTokens =
      usage.prompt_tokens_details?.cached_tokens ??
      extendedUsage.cached_tokens ??
      0;
    const cachedInputTokensReported =
      typeof usage.prompt_tokens_details?.cached_tokens === 'number' ||
      typeof extendedUsage.cached_tokens === 'number';
    const cacheWriteTokens =
      extendedUsage.prompt_tokens_details?.cache_write_tokens;
    const providerReasoningTokens =
      usage.completion_tokens_details?.reasoning_tokens;
    let thinkingTokens = providerReasoningTokens;
    if (thinkingTokens == null) {
      const estimatedThinkingTokens = estimateTextTokens(reasoningText ?? '');
      thinkingTokens =
        completionTokens > 0
          ? Math.min(estimatedThinkingTokens, completionTokens)
          : estimatedThinkingTokens;
      if (thinkingTokens > 0) {
        debugLogger.debug(
          `convertOpenAIResponseToLlm: reasoning_tokens absent; estimated ${thinkingTokens} from text`,
        );
      }
    }

    const hasTokenBreakdown =
      totalTokens === 0 || promptTokens !== 0 || completionTokens !== 0;

    response.usageMetadata = {
      ...(hasTokenBreakdown
        ? {
            promptTokenCount: promptTokens,
            candidatesTokenCount: completionTokens,
          }
        : {}),
      totalTokenCount: totalTokens,
      cachedContentTokenCount: cachedTokens,
      thoughtsTokenCount: thinkingTokens,
    };
    setGenAiUsageProvenance(response.usageMetadata, {
      cachedInputTokensReported,
      cacheCreationInputTokens:
        typeof cacheWriteTokens === 'number' ? cacheWriteTokens : undefined,
    });
  }

  return response;
}

function getVisibleText(part: Part): string {
  return part.thought !== true && typeof part.text === 'string'
    ? part.text
    : '';
}

/**
 * Convert OpenAI stream chunk to Gemini format.
 *
 * `requestContext.toolCallParser` carries the tool-call parser for this
 * stream. Callers MUST attach a fresh parser at stream start and pass the
 * same instance for every chunk of that stream. Concurrent streams MUST use
 * distinct parsers or their tool-call buffers will interleave (issue #3516).
 */
export function convertOpenAIChunkToLlm(
  chunk: OpenAI.Chat.ChatCompletionChunk,
  requestContext: RequestContext,
): GenerateContentResponse {
  const choice = chunk.choices?.[0];
  const response = new GenerateContentResponse();
  const preparations: ToolCallPreparation[] = [];
  const toolCallParser = requestContext.toolCallParser;
  if (!toolCallParser) {
    throw new Error(
      'convertOpenAIChunkToLlm requires requestContext.toolCallParser — attach a fresh StreamingToolCallParser at stream start.',
    );
  }

  if (choice) {
    let parts: Part[] = [];
    let contentParts: Part[] = [];

    // Handle reasoning content (thoughts).
    const reasoningText =
      (choice.delta as ExtendedCompletionChunkDelta)?.reasoning_content ??
      (choice.delta as ExtendedCompletionChunkDelta)?.reasoning;

    if (
      !requestContext.responseParsingOptions?.taggedThinkingTags &&
      THINKING_TAG_PATTERN.test(reasoningText ?? '')
    ) {
      requestContext.hasThinkingTagInReasoning = true;
    }

    // Handle text content
    if (typeof choice.delta?.content === 'string') {
      const rawContent = choice.delta.content;
      const replayState = requestContext.textDeltaState;
      const replayedTaggedThinkingSnapshot =
        requestContext.responseParsingOptions
          ?.taggedThinkingTagsAfterReasoning === true &&
        requestContext.taggedThinkingParser !== undefined &&
        replayState !== undefined &&
        (replayState.emittedText === rawContent ||
          (rawContent.length === replayState.emittedLength &&
            rawContent.startsWith(replayState.emittedText))) &&
        THINKING_TAG_PATTERN.test(rawContent);
      if (replayedTaggedThinkingSnapshot) {
        replayState.emittedText = rawContent;
        replayState.emittedLength = rawContent.length;
        replayState.cumulativeMode = true;
      }
      const normalizedContent = replayedTaggedThinkingSnapshot
        ? ''
        : normalizeStreamingTextDelta(
            rawContent,
            (requestContext.textDeltaState ??= {
              emittedText: '',
              emittedLength: 0,
              cumulativeMode: false,
            }),
          );
      const taggedThinkingCandidate =
        (requestContext.pendingThinkingTagCandidate?.text ?? '') +
        normalizedContent;
      if (
        requestContext.responseParsingOptions
          ?.taggedThinkingTagsAfterReasoning &&
        (requestContext.hasStructuredReasoningContent || reasoningText) &&
        LEADING_THINKING_TAG_PATTERN.test(taggedThinkingCandidate) &&
        !taggedThinkingCandidate.trimStart().startsWith('</')
      ) {
        requestContext.taggedThinkingParser ??= new TaggedThinkingParser();
        requestContext.pendingThinkingTagCandidate = undefined;
        // The takeover stops calling the trailing-tag filter for the rest of
        // the turn, so a whitespace hold it still has is handed over rather
        // than stranded between two prose runs.
        const drainedWhitespace =
          requestContext.trailingThinkingTagFilter?.drainWhitespace() ?? '';
        contentParts = requestContext.taggedThinkingParser.parse(
          drainedWhitespace + taggedThinkingCandidate,
          Boolean(choice.finish_reason),
        );
      } else if (normalizedContent || choice.finish_reason) {
        // Skip empty-string push mid-stream; still call on finish_reason to
        // flush any buffered tagged-thinking content.
        contentParts = convertOpenAITextToParts(
          normalizedContent,
          requestContext,
          Boolean(choice.finish_reason),
          completedNormally(choice.finish_reason, reasoningText),
        );
      }
    } else if (choice.finish_reason) {
      // Flush any buffered tagged-thinking content on stream end
      contentParts = convertOpenAITextToParts(
        '',
        requestContext,
        true,
        completedNormally(choice.finish_reason, reasoningText),
      );
    }

    if (
      choice.finish_reason &&
      requestContext.responseParsingOptions?.taggedThinkingTagsAfterReasoning &&
      requestContext.taggedThinkingParser?.hasUnclosedThought()
    ) {
      throwProtocolTagLeak(requestContext);
    }

    if (hasThoughtPart(contentParts)) {
      requestContext.hasTaggedThinkingThought = true;
      requestContext.pendingReasoningText = undefined;
      debugLogger.debug(
        'convertOpenAIChunkToLlm: tagged thinking content emitted a thought; dropping buffered reasoning',
      );
      if (requestContext.pendingContentParts?.length) {
        debugLogger.debug(
          `convertOpenAIChunkToLlm: flushing ${requestContext.pendingContentParts.length} buffered content part(s) before tagged content`,
        );
        parts.push(...requestContext.pendingContentParts);
        requestContext.pendingContentParts = undefined;
      }
    }

    if (
      reasoningText &&
      (!requestContext.responseParsingOptions?.taggedThinkingTags ||
        !requestContext.hasTaggedThinkingThought)
    ) {
      const reasoningDeltaState = (requestContext.reasoningDeltaState ??= {
        emittedText: '',
        emittedLength: 0,
        cumulativeMode: false,
      });
      const normalizedReasoningText = normalizeStreamingTextDelta(
        reasoningText,
        reasoningDeltaState,
      );
      if (normalizedReasoningText) {
        reasoningDeltaState.emittedTokenUnits =
          (reasoningDeltaState.emittedTokenUnits ?? 0) +
          estimateTextTokenUnits(normalizedReasoningText);
        requestContext.hasStructuredReasoningContent = true;
        if (THINKING_TAG_PATTERN.test(normalizedReasoningText)) {
          requestContext.hasThinkingTagInReasoning = true;
        }
      }
      if (
        normalizedReasoningText &&
        !requestContext.responseParsingOptions?.taggedThinkingTags
      ) {
        parts.push(createOpenAIReasoningThoughtPart(normalizedReasoningText));
      } else if (
        normalizedReasoningText &&
        !requestContext.hasTaggedThinkingThought
      ) {
        requestContext.pendingReasoningText =
          (requestContext.pendingReasoningText ?? '') + normalizedReasoningText;
        debugLogger.debug(
          `convertOpenAIChunkToLlm: buffered reasoning text (${requestContext.pendingReasoningText.length} chars) for tagged stream`,
        );
      }
    }

    if (
      requestContext.responseParsingOptions?.taggedThinkingTags &&
      !requestContext.hasTaggedThinkingThought &&
      requestContext.pendingReasoningText &&
      contentParts.length
    ) {
      requestContext.pendingContentParts = [
        ...(requestContext.pendingContentParts ?? []),
        ...contentParts,
      ];
      debugLogger.debug(
        `convertOpenAIChunkToLlm: buffered ${contentParts.length} content part(s) behind pending reasoning`,
      );
      contentParts = [];
    }

    if (
      choice.finish_reason &&
      requestContext.responseParsingOptions?.taggedThinkingTags &&
      !requestContext.hasTaggedThinkingThought &&
      requestContext.pendingReasoningText
    ) {
      debugLogger.debug(
        'convertOpenAIChunkToLlm: flushing buffered reasoning for tagged stream with no tagged thought',
      );
      parts.push(
        createOpenAIReasoningThoughtPart(requestContext.pendingReasoningText),
      );
      requestContext.pendingReasoningText = undefined;
    }
    if (choice.finish_reason && requestContext.pendingContentParts?.length) {
      debugLogger.debug(
        `convertOpenAIChunkToLlm: flushing ${requestContext.pendingContentParts.length} buffered content part(s) on stream finish`,
      );
      parts.push(...requestContext.pendingContentParts);
      requestContext.pendingContentParts = undefined;
    }
    parts.push(...contentParts);

    // Handle tool calls using the stream-local parser
    if (choice.delta?.tool_calls) {
      for (const toolCall of choice.delta.tool_calls) {
        const index = toolCall.index ?? 0;
        const thoughtSignature = readThoughtSignature(toolCall);

        // Process the tool call chunk through the streaming parser
        const parseResult = toolCall.function?.arguments
          ? toolCallParser.addChunk(
              index,
              toolCall.function.arguments,
              toolCall.id,
              toolCall.function.name,
              thoughtSignature,
            )
          : toolCallParser.addChunk(
              index,
              '', // Empty chunk for metadata-only updates
              toolCall.id,
              toolCall.function?.name,
              thoughtSignature,
            );

        const { id: callId, name: toolName } = toolCallParser.getToolCallMeta(
          parseResult.actualIndex ?? index,
        );
        if (callId && toolName) {
          const emitted = (requestContext.preparedToolCallIds ??= new Set());
          if (!emitted.has(callId)) {
            emitted.add(callId);
            preparations.push({ callId, toolName });
          }
        }
      }
    }

    let visibleText = parts.map(getVisibleText).join('');

    const pendingTagCandidate = requestContext.pendingThinkingTagCandidate;
    const replayedTagPrefix =
      !pendingTagCandidate?.closingTagName &&
      /\S/.test(pendingTagCandidate?.text ?? '') &&
      pendingTagCandidate?.text === visibleText;
    const replayedClosingTag =
      STANDALONE_CLOSING_THINKING_TAG_PATTERN.exec(
        visibleText,
      )?.[1]?.toLowerCase();
    if (
      replayedTagPrefix ||
      (pendingTagCandidate?.closingTagName &&
        pendingTagCandidate.closingTagName === replayedClosingTag)
    ) {
      parts = parts.filter((part) => !getVisibleText(part));
      visibleText = '';
    }
    const combinedCandidateText =
      (pendingTagCandidate?.text ?? '') + visibleText;
    const hasStructuredReasoning =
      requestContext.hasStructuredReasoningContent === true;
    const detectContentOnlyThinkingTagLeaks =
      requestContext.responseParsingOptions?.contentOnlyThinkingTagLeaks ===
      true;
    const contentOnlyThinkingState =
      hasStructuredReasoning ||
      requestContext.hasVisibleContent === true ||
      !detectContentOnlyThinkingTagLeaks
        ? 'clean'
        : classifyContentOnlyThinkingTagPrefix(
            combinedCandidateText,
            Boolean(choice.finish_reason),
          );
    const canStartTagCandidate =
      requestContext.hasVisibleContent !== true &&
      visibleText.length > 0 &&
      ((hasStructuredReasoning &&
        canBeStandaloneThinkingTagPrefix(combinedCandidateText)) ||
        contentOnlyThinkingState !== 'clean');

    if (pendingTagCandidate || canStartTagCandidate) {
      const closingTag = STANDALONE_CLOSING_THINKING_TAG_PATTERN.exec(
        combinedCandidateText,
      )?.[1]?.toLowerCase();
      const closingTagName =
        closingTag === 'think' || closingTag === 'thinking'
          ? closingTag
          : undefined;
      const openingTag = STANDALONE_OPENING_THINKING_TAG_PATTERN.test(
        combinedCandidateText,
      );
      const isPossibleTag =
        canBeStandaloneThinkingTagPrefix(combinedCandidateText) ||
        contentOnlyThinkingState === 'pending' ||
        contentOnlyThinkingState === 'suspicious';
      const finishedWhitespaceCandidate =
        Boolean(choice.finish_reason) &&
        !closingTagName &&
        !/\S/.test(combinedCandidateText);
      // The length cap releases undecided prefixes (e.g. a literal "<t" that
      // never resolves) so ordinary content is not buffered forever. Once the
      // candidate has committed to a complete opening tag, though, releasing
      // it can leak the whole block — production thinking-tag leaks are longer
      // than the cap (issue #6666). Keep those held until a closing tag arrives
      // or the finished-stream check rejects an unclosed block.
      const confirmedOpeningTagCandidate =
        LEADING_THINKING_TAG_PATTERN.test(combinedCandidateText) &&
        !combinedCandidateText.trimStart().startsWith('</');
      const releaseContentOnlyCandidate =
        contentOnlyThinkingState === 'pending' &&
        !confirmedOpeningTagCandidate &&
        (Boolean(choice.finish_reason) ||
          combinedCandidateText.trimStart().length >
            MAX_THINKING_TAG_CANDIDATE_LENGTH);

      if (contentOnlyThinkingState === 'leaked') {
        throwProtocolTagLeak(requestContext);
      }

      if (openingTag && hasStructuredReasoning) {
        throwProtocolTagLeak(requestContext);
      }

      if (pendingTagCandidate?.closingTagName && !closingTagName) {
        throwProtocolTagLeak(requestContext);
      }

      if (finishedWhitespaceCandidate || releaseContentOnlyCandidate) {
        parts = parts.filter((part) => !getVisibleText(part));
        if (combinedCandidateText) {
          parts.push({ text: combinedCandidateText });
        }
        visibleText = combinedCandidateText;
        requestContext.pendingThinkingTagCandidate = undefined;
      } else if (isPossibleTag) {
        if (
          !confirmedOpeningTagCandidate &&
          !closingTagName &&
          combinedCandidateText.trimStart().length >
            MAX_THINKING_TAG_CANDIDATE_LENGTH
        ) {
          throwProtocolTagLeak(requestContext);
        }
        requestContext.pendingThinkingTagCandidate = closingTagName
          ? { text: `</${closingTagName}>`, closingTagName }
          : { text: combinedCandidateText };
        parts = parts.filter((part) => !getVisibleText(part));
        visibleText = '';

        if (choice.finish_reason && !closingTagName) {
          throwProtocolTagLeak(requestContext);
        }
      } else if (pendingTagCandidate) {
        parts = parts.filter((part) => !getVisibleText(part));
        parts.push({ text: combinedCandidateText });
        visibleText = combinedCandidateText;
        requestContext.pendingThinkingTagCandidate = undefined;
      }
    }

    const leakedThinkingTag =
      requestContext.hasStructuredReasoningContent === true &&
      ((requestContext.hasVisibleContent !== true &&
        LEADING_THINKING_TAG_PATTERN.test(visibleText)) ||
        (requestContext.hasThinkingTagInReasoning === true &&
          (CLOSING_THINKING_TAG_PATTERN.test(visibleText) ||
            (requestContext.atVisibleLineStart === true &&
              LEADING_CLOSING_THINKING_TAG_PATTERN.test(visibleText)))));

    if (/\S/.test(visibleText)) {
      requestContext.hasVisibleContent = true;
    }
    if (visibleText && requestContext.hasThinkingTagInReasoning === true) {
      const lastLineBreak = visibleText.lastIndexOf('\n');
      const lineSuffix = visibleText.slice(lastLineBreak + 1);
      requestContext.atVisibleLineStart =
        (lastLineBreak >= 0 || requestContext.atVisibleLineStart === true) &&
        /^[^\S\r\n]*$/.test(lineSuffix);
    }
    if (leakedThinkingTag) {
      throwProtocolTagLeak(requestContext);
    }

    const toolCallWithoutName = toolCallParser.hasNamelessToolCall();
    const completedToolCalls = choice.finish_reason
      ? toolCallParser.getCompletedToolCalls()
      : [];
    // Some providers report "stop" or "tool_calls" for JSON cut off by the
    // token limit, so validate the parser state independently of finish_reason.
    const toolCallsTruncated = choice.finish_reason
      ? toolCallParser.hasIncompleteToolCalls()
      : false;
    // The trailing-tag filter stamps this from inside convertOpenAITextToParts,
    // which runs before tool calls are parsed, so it can only record the tag
    // name. Fill the count in here, where it exists, so the two writers of one
    // field agree on its meaning.
    if (choice.finish_reason && requestContext.protocolTagSanitized) {
      requestContext.protocolTagSanitized.toolCallCount =
        completedToolCalls.length;
    }
    if (
      choice.finish_reason &&
      requestContext.pendingThinkingTagCandidate?.closingTagName
    ) {
      if (
        requestContext.hasThinkingTagInReasoning === true ||
        choice.finish_reason !== 'tool_calls' ||
        completedToolCalls.length === 0 ||
        toolCallWithoutName ||
        toolCallParser.hasConflictingToolCallIdentity() ||
        toolCallsTruncated ||
        toolCallParser.hasInvalidToolCallArguments()
      ) {
        throwProtocolTagLeak(requestContext);
      }
      requestContext.protocolTagSanitized = {
        tagName: requestContext.pendingThinkingTagCandidate.closingTagName,
        toolCallCount: completedToolCalls.length,
      };
      requestContext.pendingThinkingTagCandidate = undefined;
    }

    const ignoreTrailingNamelessOnLength =
      choice.finish_reason === 'length' &&
      toolCallWithoutName &&
      toolCallParser.hasOnlyTrailingNamelessToolCall();

    if (
      choice.finish_reason &&
      (toolCallParser.hasInvalidToolCallIndex() ||
        (toolCallWithoutName && !ignoreTrailingNamelessOnLength) ||
        (choice.finish_reason === 'tool_calls' &&
          completedToolCalls.length === 0))
    ) {
      requestContext.pendingUntrustedResponseParts = undefined;
      throw new InvalidStreamError(
        'Model response contained a malformed tool call.',
        'MALFORMED_TOOL_CALL',
      );
    }

    const shouldHoldParts =
      !choice.finish_reason &&
      (toolCallWithoutName ||
        requestContext.hasThinkingTagInReasoning === true ||
        requestContext.pendingThinkingTagCandidate !== undefined);
    if (shouldHoldParts) {
      (requestContext.pendingUntrustedResponseParts ??= []).push(...parts);
      parts.length = 0;
    } else if (requestContext.pendingUntrustedResponseParts) {
      parts = requestContext.pendingUntrustedResponseParts.concat(parts);
      requestContext.pendingUntrustedResponseParts = undefined;
    }

    // Only emit function calls when streaming is complete (finish_reason is present)
    if (choice.finish_reason) {
      for (const toolCall of completedToolCalls) {
        if (toolCall.name) {
          parts.push({
            functionCall: {
              id:
                toolCall.id ||
                `call_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`,
              name: toolCall.name,
              args: toolCall.args,
            },
            ...(toolCall.thoughtSignature !== undefined
              ? { thoughtSignature: toolCall.thoughtSignature }
              : {}),
          });
        }
      }
    }

    // If tool call JSON was truncated, override to "length" so downstream
    // (turn.ts) correctly sets wasOutputTruncated=true. Brace depth alone
    // does not prove truncation: providers can emit malformed (e.g. fused)
    // tool-call arguments that end incomplete without any token-limit cut,
    // and the override then misdiagnoses the schema-validation failure as
    // max_tokens truncation (QwenLM/qwen-code#12970). Only apply it when
    // the reported usage cannot disprove truncation.
    const suspectTruncation =
      toolCallsTruncated && choice.finish_reason !== 'length';
    const usageVerdict = corroborateTruncationFromCompletionTokens(
      chunk.usage?.completion_tokens,
      requestContext.maxOutputTokens,
    );
    if (suspectTruncation) {
      // This rewrite decides whether a file-modifying call is rejected and
      // whether the max_tokens recovery loop runs, and the heuristic has been
      // wrong in both directions (#4964 missed a real cut, #12970 invented
      // one), so the two numbers it was decided from have to be recoverable
      // from a log rather than re-derived from source.
      debugLogger.debug('Truncated tool-call finish_reason override', {
        providerFinishReason: choice.finish_reason,
        completionTokens: chunk.usage?.completion_tokens ?? null,
        maxOutputTokens: requestContext.maxOutputTokens ?? null,
        verdict: usageVerdict,
        overrideApplied: usageVerdict !== 'disproved',
      });
    }
    const effectiveFinishReason =
      suspectTruncation && usageVerdict !== 'disproved'
        ? 'length'
        : choice.finish_reason;
    if (suspectTruncation && usageVerdict === 'unknown') {
      // This chunk carried no usable usage, which is the normal case rather
      // than an edge one: the pipeline requests `stream_options.include_usage`
      // (pipeline.ts) and under that convention the finish chunk reports
      // `usage: null` while the totals land on a later `choices: []` chunk.
      // Hand the provider's own reason to the pipeline so it can settle the
      // rewrite on the parked finish response, where the delayed evidence is
      // merged in before the response is ever yielded.
      requestContext.pendingTruncationOverride = {
        finishReason: mapOpenAIFinishReasonToLlm(choice.finish_reason),
      };
    }
    if (suspectTruncation && usageVerdict === 'disproved') {
      // The token-limit diagnosis is withdrawn, so `wasOutputTruncated` will
      // not be set downstream — but the arguments really did arrive
      // unterminated and were repaired into shape. Mark them so the
      // scheduler's reject-incomplete-file-writes guard stays armed and only
      // the wording follows the corrected diagnosis (#12970).
      markToolCallArgumentsIncomplete(parts);
    }

    // Only include finishReason key if finish_reason is present
    const candidate: Candidate = {
      content: {
        parts,
        role: 'model' as const,
      },
      index: 0,
      safetyRatings: [],
    };
    if (effectiveFinishReason) {
      candidate.finishReason = mapOpenAIFinishReasonToLlm(
        effectiveFinishReason,
      );
    }
    response.candidates = [candidate];
  } else {
    response.candidates = [];
  }

  response.responseId = chunk.id;
  response.createTime = chunk.created
    ? chunk.created.toString()
    : new Date().getTime().toString();

  response.modelVersion = chunk.model || undefined;
  response.promptFeedback = { safetyRatings: [] };

  // Add usage metadata if available in the chunk
  if (chunk.usage) {
    const usage = chunk.usage;

    const promptTokens = usage.prompt_tokens || 0;
    const completionTokens = usage.completion_tokens || 0;
    const totalTokens = usage.total_tokens || 0;
    const providerReasoningTokens =
      usage.completion_tokens_details?.reasoning_tokens;
    const estimatedThinkingTokens = Math.ceil(
      (requestContext.reasoningDeltaState?.emittedTokenUnits ?? 0) /
        TOKEN_ESTIMATE_UNITS_PER_TOKEN,
    );
    const thinkingTokens =
      providerReasoningTokens ??
      (completionTokens > 0
        ? Math.min(estimatedThinkingTokens, completionTokens)
        : estimatedThinkingTokens);
    if (providerReasoningTokens == null && estimatedThinkingTokens > 0) {
      debugLogger.debug(
        `convertOpenAIChunkToLlm: reasoning_tokens absent; estimated ${thinkingTokens} from streamed text`,
      );
    }
    // Support both formats: prompt_tokens_details.cached_tokens (OpenAI standard)
    // and cached_tokens (some models return it at top level)
    const extendedUsage = usage as ExtendedCompletionUsage;
    const cachedTokens =
      usage.prompt_tokens_details?.cached_tokens ??
      extendedUsage.cached_tokens ??
      0;
    const cachedInputTokensReported =
      typeof usage.prompt_tokens_details?.cached_tokens === 'number' ||
      typeof extendedUsage.cached_tokens === 'number';
    const cacheWriteTokens =
      extendedUsage.prompt_tokens_details?.cache_write_tokens;

    const hasTokenBreakdown =
      totalTokens === 0 || promptTokens !== 0 || completionTokens !== 0;

    response.usageMetadata = {
      ...(hasTokenBreakdown
        ? {
            promptTokenCount: promptTokens,
            candidatesTokenCount: completionTokens,
          }
        : {}),
      thoughtsTokenCount: thinkingTokens,
      totalTokenCount: totalTokens,
      cachedContentTokenCount: cachedTokens,
    };
    setGenAiUsageProvenance(response.usageMetadata, {
      cachedInputTokensReported,
      cacheCreationInputTokens:
        typeof cacheWriteTokens === 'number' ? cacheWriteTokens : undefined,
    });
  }

  if (preparations.length > 0) {
    setToolCallPreparations(response, preparations);
  }

  return response;
}

/**
 * Fraction of the output budget a response must have consumed before
 * incomplete tool-call JSON may be attributed to max_tokens truncation.
 * Deliberately conservative: genuine truncation lands at ~100% of the budget,
 * so 50% keeps the heuristic for plausible cuts while clearing it for
 * responses that ended far below the ceiling.
 */
const TRUNCATION_COMPLETION_TOKEN_RATIO_THRESHOLD = 0.5;

/** What reported usage says about a suspected token-limit cut. */
export type TruncationUsageVerdict =
  /** Consumption reached the threshold, so a real cut is plausible. */
  | 'corroborated'
  /** Consumption is decisively below the ceiling: not a token-limit cut. */
  | 'disproved'
  /** No usable evidence either way; the legacy brace-depth inference stands. */
  | 'unknown';

/**
 * The truncated-tool-call finish_reason override exists for providers that
 * report "stop"/"tool_calls" for output actually cut by the token limit
 * (QwenLM/qwen-code#4964). A genuine cut means the model generated (very
 * nearly) the full output budget, so usage reporting completion tokens well
 * below the ceiling disproves truncation — the incomplete tool-call JSON then
 * comes from malformed generation instead (QwenLM/qwen-code#12970). When
 * usage or the ceiling is unavailable the check is inconclusive and the
 * legacy inference stands.
 *
 * A count that is missing, non-numeric or non-positive is *not* a disproof.
 * Callers only consult this once the parser found incomplete tool-call JSON,
 * so output existed and merely went uncounted: providers that zero-fill usage
 * on the finish chunk and send the real totals on a trailing `choices: []`
 * chunk (ModelScope) would otherwise read as proof against truncation, which
 * suppresses the #4964 recovery and disarms the scheduler's
 * reject-file-writes-while-truncated guard on exactly the responses it exists
 * for. Such a count returns `unknown` so the delayed totals can still settle
 * it (see RequestContext.pendingTruncationOverride).
 */
export function corroborateTruncationFromCompletionTokens(
  completionTokens: number | null | undefined,
  maxOutputTokens: number | undefined,
): TruncationUsageVerdict {
  if (
    typeof completionTokens !== 'number' ||
    !Number.isFinite(completionTokens) ||
    completionTokens <= 0 ||
    maxOutputTokens === undefined ||
    maxOutputTokens <= 0
  ) {
    return 'unknown';
  }
  return completionTokens >=
    maxOutputTokens * TRUNCATION_COMPLETION_TOKEN_RATIO_THRESHOLD
    ? 'corroborated'
    : 'disproved';
}

function mapOpenAIFinishReasonToLlm(openaiReason: string | null): FinishReason {
  if (typeof openaiReason !== 'string') {
    return FinishReason.FINISH_REASON_UNSPECIFIED;
  }
  const mapping: Record<string, FinishReason> = {
    stop: FinishReason.STOP,
    length: FinishReason.MAX_TOKENS,
    max_tokens: FinishReason.MAX_TOKENS,
    content_filter: FinishReason.SAFETY,
    function_call: FinishReason.STOP,
    tool_calls: FinishReason.STOP,
  };
  return (
    mapping[openaiReason.toLowerCase()] ||
    FinishReason.FINISH_REASON_UNSPECIFIED
  );
}

function mapLlmFinishReasonToOpenAI(
  llmReason?: FinishReason,
): 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'function_call' {
  if (!llmReason) {
    return 'stop';
  }

  switch (llmReason) {
    case FinishReason.STOP:
      return 'stop';
    case FinishReason.MAX_TOKENS:
      return 'length';
    case FinishReason.SAFETY:
    case FinishReason.RECITATION:
    case FinishReason.BLOCKLIST:
    case FinishReason.PROHIBITED_CONTENT:
    case FinishReason.SPII:
    case FinishReason.IMAGE_SAFETY:
    case FinishReason.IMAGE_RECITATION:
    case FinishReason.IMAGE_PROHIBITED_CONTENT:
    case FinishReason.IMAGE_OTHER:
      return 'content_filter';
    case FinishReason.NO_IMAGE:
      return 'stop';
    default:
      return 'stop';
  }
}

/** Type guard: is this an assistant message with at least one tool call? */
function hasToolCalls(
  message: OpenAI.Chat.ChatCompletionMessageParam,
): message is OpenAI.Chat.ChatCompletionAssistantMessageParam & {
  tool_calls: OpenAI.Chat.ChatCompletionMessageToolCall[];
} {
  return (
    message.role === 'assistant' &&
    'tool_calls' in message &&
    Array.isArray(message.tool_calls) &&
    message.tool_calls.length > 0
  );
}

function isSplitToolMediaMessage(
  message: OpenAI.Chat.ChatCompletionMessageParam,
): boolean {
  if (
    message.role !== 'user' ||
    !('content' in message) ||
    !Array.isArray(message.content)
  ) {
    return false;
  }

  const firstPart = message.content[0] as
    | { type?: string; text?: string }
    | undefined;
  return firstPart?.type === 'text' && firstPart.text === SPLIT_TOOL_MEDIA_TEXT;
}

/**
 * Clean up orphaned tool calls from message history to prevent OpenAI API errors.
 *
 * Assumes each consecutive assistant run carries its tool batch on the last message.
 */
function cleanOrphanedToolCalls(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
): OpenAI.Chat.ChatCompletionMessageParam[] {
  const cleaned: OpenAI.Chat.ChatCompletionMessageParam[] = [];
  const validToolCallsByAssistant = new Map<
    number,
    OpenAI.Chat.ChatCompletionMessageToolCall[]
  >();
  const validToolResponseIndexesByAssistant = new Map<number, number[]>();
  const splitMediaIndexesByAssistant = new Map<number, number[]>();
  const emittedWithAssistant = new Set<number>();
  const survivingToolCallIds = new Set<string>();

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (hasToolCalls(message)) {
      const candidateToolCalls: OpenAI.Chat.ChatCompletionMessageToolCall[] =
        [];
      const candidateToolCallIds = new Set<string>();
      for (const toolCall of message.tool_calls) {
        const id = toolCall.id;
        if (!id || survivingToolCallIds.has(id)) {
          continue;
        }
        if (candidateToolCallIds.has(id)) {
          continue;
        }
        candidateToolCallIds.add(id);
        candidateToolCalls.push(toolCall);
      }

      const adjacentToolResponseIds = new Set<string>();
      const toolResponseIndexes: number[] = [];
      const splitMediaIndexes: number[] = [];
      let lastToolResponseMatchesAssistant = false;

      for (
        let nextIndex = index + 1;
        nextIndex < messages.length;
        nextIndex += 1
      ) {
        const nextMessage = messages[nextIndex];
        if (nextMessage.role === 'tool' && 'tool_call_id' in nextMessage) {
          if (!nextMessage.tool_call_id) {
            lastToolResponseMatchesAssistant = false;
            continue;
          }

          if (
            candidateToolCallIds.has(nextMessage.tool_call_id) &&
            !adjacentToolResponseIds.has(nextMessage.tool_call_id)
          ) {
            adjacentToolResponseIds.add(nextMessage.tool_call_id);
            toolResponseIndexes.push(nextIndex);
            lastToolResponseMatchesAssistant = true;
          } else {
            lastToolResponseMatchesAssistant = false;
          }

          // Other tool responses in this block may belong to another assistant.
          continue;
        }

        if (isSplitToolMediaMessage(nextMessage)) {
          if (lastToolResponseMatchesAssistant) {
            splitMediaIndexes.push(nextIndex);
          }
          continue;
        }

        break;
      }

      const validToolCalls = candidateToolCalls.filter((toolCall) =>
        adjacentToolResponseIds.has(toolCall.id),
      );
      for (const toolCall of validToolCalls) {
        survivingToolCallIds.add(toolCall.id);
      }
      validToolCallsByAssistant.set(index, validToolCalls);
      validToolResponseIndexesByAssistant.set(index, toolResponseIndexes);
      splitMediaIndexesByAssistant.set(index, splitMediaIndexes);
    }
  }

  for (let index = 0; index < messages.length; index += 1) {
    if (emittedWithAssistant.has(index)) {
      continue;
    }

    const message = messages[index];
    if (hasToolCalls(message)) {
      const reasoningContent = (
        message as ExtendedChatCompletionAssistantMessageParam
      ).reasoning_content;
      const validToolCalls = validToolCallsByAssistant.get(index) ?? [];

      if (validToolCalls.length > 0) {
        const cleanedMessage = { ...message };
        (
          cleanedMessage as OpenAI.Chat.ChatCompletionMessageParam & {
            tool_calls?: OpenAI.Chat.ChatCompletionMessageToolCall[];
          }
        ).tool_calls = validToolCalls;
        cleaned.push(cleanedMessage);

        for (const toolResponseIndex of validToolResponseIndexesByAssistant.get(
          index,
        ) ?? []) {
          const toolResponse = messages[toolResponseIndex];
          if (toolResponse) {
            cleaned.push(toolResponse);
            emittedWithAssistant.add(toolResponseIndex);
          }
        }

        for (const splitMediaIndex of splitMediaIndexesByAssistant.get(index) ??
          []) {
          const splitMediaMessage = messages[splitMediaIndex];
          if (splitMediaMessage) {
            cleaned.push(splitMediaMessage);
            emittedWithAssistant.add(splitMediaIndex);
          }
        }
      } else if (
        (typeof message.content === 'string' && message.content.trim()) ||
        reasoningContent
      ) {
        // Keep text/reasoning content, but remove orphaned tool calls.
        const cleanedMessage = { ...message };
        delete (
          cleanedMessage as OpenAI.Chat.ChatCompletionMessageParam & {
            tool_calls?: OpenAI.Chat.ChatCompletionMessageToolCall[];
          }
        ).tool_calls;
        cleaned.push(cleanedMessage);
      } else {
        debugLogger.debug(
          `cleanOrphanedToolCalls: dropping assistant with ${message.tool_calls.length} orphaned tool call(s) and no text/reasoning content`,
        );
      }
    } else if (message.role === 'tool' && 'tool_call_id' in message) {
      debugLogger.debug(
        `cleanOrphanedToolCalls: dropping orphaned tool response ${message.tool_call_id || '<empty>'}`,
      );
    } else if (isSplitToolMediaMessage(message)) {
      debugLogger.debug(
        'cleanOrphanedToolCalls: dropping orphaned split tool media message',
      );
    } else {
      cleaned.push(message);
    }
  }

  return cleaned;
}

/**
 * Preserve reasoning/text segments while keeping each tool batch adjacent to
 * its results. Chat cannot interleave assistant segments with unreturned calls.
 */
function normalizeAssistantMessages(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
): OpenAI.Chat.ChatCompletionMessageParam[] {
  const normalized: OpenAI.Chat.ChatCompletionMessageParam[] = [];
  let toolCalls: OpenAI.Chat.ChatCompletionMessageToolCall[] = [];
  const flushToolCalls = () => {
    if (toolCalls.length === 0) return;
    const last = normalized.at(-1);
    if (last?.role === 'assistant') {
      last.tool_calls = toolCalls;
    } else {
      normalized.push({
        role: 'assistant',
        content: null,
        tool_calls: toolCalls,
      });
    }
    toolCalls = [];
  };

  for (const message of messages) {
    if (message.role !== 'assistant') {
      flushToolCalls();
      normalized.push(message);
      continue;
    }

    const { tool_calls: calls = [], ...next } =
      message as ExtendedChatCompletionAssistantMessageParam;
    const last = normalized.at(-1) as
      | ExtendedChatCompletionMessageParam
      | undefined;
    const lastAssistant =
      last?.role === 'assistant'
        ? (last as ExtendedChatCompletionAssistantMessageParam)
        : undefined;
    const startsNewReasoning = Boolean(next.reasoning_content);
    toolCalls.push(...calls);

    if (!next.content && !next.reasoning_content && calls.length > 0) {
      continue;
    }
    if (!lastAssistant || startsNewReasoning) {
      normalized.push(next);
      continue;
    }

    const reasoning =
      (lastAssistant.reasoning_content || '') + (next.reasoning_content || '');
    if (reasoning) lastAssistant.reasoning_content = reasoning;
    if (Array.isArray(lastAssistant.content) || Array.isArray(next.content)) {
      const asParts = (
        content: OpenAI.Chat.ChatCompletionAssistantMessageParam['content'],
      ) =>
        Array.isArray(content)
          ? content
          : content
            ? [{ type: 'text' as const, text: content }]
            : [];
      lastAssistant.content = [
        ...asParts(lastAssistant.content),
        ...asParts(next.content),
      ];
    } else {
      const text = (lastAssistant.content || '') + (next.content || '');
      lastAssistant.content = text || (reasoning ? '' : null);
    }
  }

  flushToolCalls();
  return normalized;
}

export const OpenAIContentConverter = {
  convertLlmToolParametersToOpenAI,
  convertLlmToolsToOpenAI,
  convertLlmRequestToOpenAI,
  convertLlmResponseToOpenAI,
  convertOpenAIResponseToLlm,
  convertOpenAIChunkToLlm,
};
