/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { buildAnthropicUsageMetadata } from '@qwen-code/qwen-code-core/core/anthropicContentGenerator/usage.js';
import { resolveModelConfig } from '@qwen-code/qwen-code-core/models/modelConfigResolver.js';
import {
  INBOX_HTTP_MODEL_ID_PREFIX,
  isInboxHttpModelId,
} from '@qwen-code/qwen-code-core/utils/inbox-http-model-id.js';
import { getModelPreferenceKey } from '@qwen-code/qwen-code-core/models/model-preferences.js';
import {
  ModelRegistry,
  resolveModelProtocol,
} from '@qwen-code/qwen-code-core/models/modelRegistry.js';
import { createHash } from 'node:crypto';
import type {
  ModelProvidersConfig,
  ProviderProtocolConfig,
} from '@qwen-code/qwen-code-core/models/types.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { getServeHost } from '../host.js';
import { buildAcpModelOptions } from '../support/utils/acpModelUtils.js';
import { z } from 'zod';

export type InboxModelProtocol = 'openai' | 'anthropic' | 'gemini';

export interface InboxModelConfig {
  modelProviders?: ModelProvidersConfig;
  providerProtocol?: ProviderProtocolConfig;
  env: NodeJS.ProcessEnv;
  fastModel?: string;
  inboxHttpModelBaseUrls?: readonly string[];
  restrictedModelFingerprint?: string;
}

export interface InboxModelRoute {
  id: string;
  label: string;
  model: string;
  protocol: InboxModelProtocol;
  registryRouteKey: string;
  endpoint: string;
  apiKey: string;
}

type InboxCompletionRoute = Omit<
  InboxModelRoute,
  'protocol' | 'registryRouteKey'
> & {
  protocol?: InboxModelProtocol;
};

const AUTH_TYPE_PROTOCOLS: ReadonlyArray<
  readonly [AuthType, InboxModelProtocol]
> = [
  [AuthType.USE_OPENAI, 'openai'],
  [AuthType.USE_ANTHROPIC, 'anthropic'],
  [AuthType.USE_GEMINI, 'gemini'],
];

const PROTOCOL_BY_AUTH_TYPE = new Map<AuthType, InboxModelProtocol>(
  AUTH_TYPE_PROTOCOLS,
);

const INBOX_PROTOCOLS: ReadonlySet<string> = new Set<InboxModelProtocol>([
  'openai',
  'anthropic',
  'gemini',
]);

const MAX_TOKENS = 4096;
const SUPERVISOR_MAX_TOKENS = 8192;
const MAX_RESPONSE_BYTES = 256 * 1024;
const ANTHROPIC_VERSION = '2023-06-01';

type CompletionErrorCode =
  | 'rateLimited'
  | 'timeout'
  | 'unavailable'
  | 'invalid';

export class CompletionError extends Error {
  constructor(
    readonly code: CompletionErrorCode,
    message = 'Inbox model failed',
    readonly httpStatus?: number,
  ) {
    super(message);
    this.name = 'CompletionError';
  }
}

interface CompletionOptions {
  maxTokens?: number;
  allowSystemMessages?: boolean;
  allowAnthropicThinking?: boolean;
  requireAnthropicEndTurn?: boolean;
  requireGeminiStop?: boolean;
  requireExplicitStop?: boolean;
}

const SUPERVISOR_COMPLETION: CompletionOptions = {
  maxTokens: SUPERVISOR_MAX_TOKENS,
  allowSystemMessages: true,
  allowAnthropicThinking: true,
  requireAnthropicEndTurn: true,
  requireGeminiStop: true,
};

function isAnthropicNativeEndpoint(endpoint: string): boolean {
  const hostname = new URL(endpoint).hostname.toLowerCase().replace(/\.+$/, '');
  return hostname === 'anthropic.com' || hostname.endsWith('.anthropic.com');
}

function isInboxModelProtocol(value: string): value is InboxModelProtocol {
  return INBOX_PROTOCOLS.has(value);
}

export function buildInboxEndpoint(
  url: URL,
  protocol: InboxModelProtocol,
  modelId: string,
): string {
  const base = url.pathname.replace(/\/+$/, '');
  switch (protocol) {
    case 'openai':
      url.pathname = `${base}/chat/completions`;
      return url.href;
    case 'anthropic':
      url.pathname = base.endsWith('/v1')
        ? `${base}/messages`
        : `${base}/v1/messages`;
      return url.href;
    case 'gemini': {
      const suffix = `/models/${encodeURIComponent(modelId)}:generateContent`;
      url.pathname = base.endsWith('/v1beta')
        ? `${base}${suffix}`
        : `${base}/v1beta${suffix}`;
      return url.href;
    }
    default: {
      const unreachable: never = protocol;
      void unreachable;
      throw new Error('Inbox model failed');
    }
  }
}

// Aligned with isGenerationModelId: intentionally fail-closed on audio/image/video
// multimodal chat variants (e.g. gpt-4o-audio-preview) because inbox triage only
// exchanges text-only structured JSON.
const NON_CHAT_MODEL_ID_PATTERN =
  /(?:^|[-_/.:])(?:dall-e|gpt-image|imagen|flux|sdxl|stable-diffusion|midjourney|cogview|cogvideo|seedream|seedance|kolors|sora|veo|kling|hailuo|pika|runway|image|video|audio|voice|realtime|tts|asr|ocr|speech|transcribe|embedding|embeddings|rerank|reranker|moderation|whisper|sambert|gummy|t2v|i2v|t2i|i2i)(?:$|[-_/.:])|(?:^|[-_/.:])(?:sensevoice|cosyvoice|paraformer)|realtime$/i;

export function isInboxChatModelId(modelId: string): boolean {
  return !NON_CHAT_MODEL_ID_PATTERN.test(modelId);
}

export function inboxRoutes({
  modelProviders,
  providerProtocol,
  inboxHttpModelBaseUrls,
  env,
}: InboxModelConfig): InboxModelRoute[] {
  const registry = new ModelRegistry(modelProviders, providerProtocol);
  const models = AUTH_TYPE_PROTOCOLS.flatMap(([authType]) =>
    registry.getModelsForAuthType(authType),
  );
  return buildAcpModelOptions(models).flatMap(({ model, modelId }) => {
    const protocol = PROTOCOL_BY_AUTH_TYPE.get(model.authType);
    const { id, envKey, registryBaseUrl: baseUrl } = model;
    if (
      !protocol ||
      model.visionOnly ||
      NON_CHAT_MODEL_ID_PATTERN.test(id) ||
      !baseUrl ||
      !envKey ||
      !Object.hasOwn(env, envKey) ||
      !URL.canParse(baseUrl)
    )
      return [];
    const url = new URL(baseUrl);
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (url.protocol !== 'https:' && url.protocol !== 'http:')
    )
      return [];
    let label = model.label;
    if (
      url.protocol === 'http:' &&
      !['127.0.0.1', '[::1]'].includes(url.hostname)
    ) {
      if (
        !Array.isArray(inboxHttpModelBaseUrls) ||
        !inboxHttpModelBaseUrls.includes(baseUrl) ||
        !/^http:\/\/[^/@]+(?:\/|$)/i.test(baseUrl) ||
        /[\p{Cc}\s*?#\\]/u.test(baseUrl) ||
        url.hostname.includes('*')
      )
        return [];
      // The registry keeps the first duplicate. Never authorize by order.
      const channels = Object.entries(modelProviders ?? {}).flatMap(
        ([channel, entries]) =>
          Array.isArray(entries)
            ? entries
                .filter(
                  (entry) =>
                    entry.id === id &&
                    entry.baseUrl === baseUrl &&
                    resolveModelProtocol(channel, entry, providerProtocol) ===
                      model.authType,
                )
                .map(() => channel)
            : [],
      );
      if (channels.length !== 1) return [];
      modelId = `${INBOX_HTTP_MODEL_ID_PREFIX}${createHash('sha256')
        .update(JSON.stringify([protocol, id, channels[0], baseUrl]))
        .digest('base64url')}`;
      const endpointPath = url.pathname.replace(/\/+$/, '');
      label = `${label} (HTTP · ${channels[0]} · ${url.host}${endpointPath} · ${modelId.slice(-8)})`;
    }
    const {
      config: { apiKey },
    } = resolveModelConfig({
      authType: model.authType,
      modelProvider: { id, envKey, baseUrl },
      env: { [envKey]: env[envKey] },
    });
    if (!apiKey?.trim()) return [];
    return [
      {
        id: modelId,
        label,
        model: id,
        protocol,
        registryRouteKey: getModelPreferenceKey(model.authType, id, baseUrl),
        endpoint: buildInboxEndpoint(url, protocol, id),
        apiKey,
      },
    ];
  });
}

export function resolveDefaultInboxModelId(
  routes: readonly InboxModelRoute[],
  fastModel?: string,
): string | undefined {
  const target = fastModel?.trim();
  if (!target) return undefined;

  const eligible = routes.filter((route) => !isInboxHttpModelId(route.id));
  const uniqueDefault = (matches: InboxModelRoute[]) =>
    matches.length === 1 ? matches[0].id : undefined;
  const exact = eligible.filter((route) => route.id === target);
  if (exact.length) return uniqueDefault(exact);

  const colon = target.indexOf(':');
  if (colon > 0) {
    const protocol = target.slice(0, colon);
    const model = target.slice(colon + 1);
    if (isInboxModelProtocol(protocol)) {
      if (!model) return undefined;
      const prefixed = eligible.filter(
        (route) => route.protocol === protocol && route.model === model,
      );
      return uniqueDefault(prefixed);
    }
  }

  return uniqueDefault(eligible.filter((route) => route.model === target));
}

export const INBOX_PROMPT_MAX_BYTES = 96 * 1024;

export const text = z
  .string()
  .refine((value) => !!value.trim() && Buffer.byteLength(value) <= 32 * 1024);

export const promptText = z
  .string()
  .refine(
    (value) =>
      !!value.trim() && Buffer.byteLength(value) <= INBOX_PROMPT_MAX_BYTES,
  );

const openaiReply = z.object({
  choices: z.tuple([
    z.object({
      finish_reason: z.literal('stop').optional(),
      message: z.object({
        role: z.literal('assistant'),
        content: text,
        tool_calls: z.null().optional(),
        function_call: z.null().optional(),
      }),
    }),
  ]),
});

const anthropicBlocks = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('thinking') }),
  z.object({ type: z.literal('redacted_thinking') }),
]);

function anthropicReplySchema(options: CompletionOptions) {
  return z.object({
    type: z.literal('message').optional(),
    role: z.literal('assistant'),
    stop_reason: options.requireAnthropicEndTurn
      ? z.literal('end_turn')
      : z
          .string()
          .nullable()
          .optional()
          .refine((value) => value !== 'tool_use'),
    content: z
      .array(anthropicBlocks)
      .min(1)
      .refine(
        (blocks) =>
          blocks.some((block) => block.type === 'text') &&
          (options.allowAnthropicThinking ||
            blocks.every((block) => block.type === 'text')),
      ),
  });
}

const geminiPart = z
  .looseObject({
    text: z.string(),
  })
  .refine(
    (part) =>
      !Object.hasOwn(part, 'functionCall') &&
      !Object.hasOwn(part, 'functionResponse'),
  );

const geminiCandidate = z.object({
  content: z.object({
    role: z.literal('model').optional(),
    parts: z.array(geminiPart).min(1),
  }),
});

function geminiReplySchema(options: CompletionOptions) {
  return z.object({
    candidates: z.tuple([
      options.requireGeminiStop || options.requireExplicitStop
        ? geminiCandidate.extend({
            finishReason: options.requireExplicitStop
              ? z.literal('STOP')
              : z.literal('STOP').optional(),
          })
        : geminiCandidate,
    ]),
  });
}

async function anthropicHeaders(
  route: InboxCompletionRoute,
): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'anthropic-version': ANTHROPIC_VERSION,
  };
  const version = await getServeHost().getVersion();
  if (isAnthropicNativeEndpoint(route.endpoint)) {
    headers['x-api-key'] = route.apiKey;
    headers['User-Agent'] =
      `QwenCode/${version} (${process.platform}; ${process.arch})`;
  } else {
    headers['Authorization'] = `Bearer ${route.apiKey}`;
    headers['x-app'] = 'cli';
    headers['User-Agent'] = `claude-cli/${version} (external, cli)`;
  }
  return headers;
}

async function buildRequest(
  route: InboxCompletionRoute,
  protocol: InboxModelProtocol,
  messages: ReadonlyArray<{ role: string; content: string }>,
  options: CompletionOptions,
): Promise<{ headers: Record<string, string>; body: string }> {
  const parsed = z
    .array(
      z.object({
        role: z.enum(['user', 'assistant', 'system']),
        content: z.string(),
      }),
    )
    .min(1)
    .refine((value) =>
      options.allowSystemMessages
        ? value.some((message) => message.role !== 'system')
        : value.every((message) => message.role !== 'system'),
    )
    .safeParse(messages);
  if (!parsed.success)
    throw new CompletionError('invalid', 'Invalid inbox messages');
  const maxTokens = options.maxTokens ?? MAX_TOKENS;
  const system = options.allowSystemMessages
    ? parsed.data
        .filter((message) => message.role === 'system')
        .map((message) => message.content)
        .join('\n\n')
    : '';
  const turns = options.allowSystemMessages
    ? parsed.data.filter((message) => message.role !== 'system')
    : parsed.data;
  switch (protocol) {
    case 'openai':
      return {
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${route.apiKey}`,
        },
        body: JSON.stringify({
          model: route.model,
          messages: parsed.data,
          max_tokens: maxTokens,
        }),
      };
    case 'anthropic':
      return {
        headers: await anthropicHeaders(route),
        body: JSON.stringify({
          model: route.model,
          ...(system ? { system } : {}),
          max_tokens: maxTokens,
          messages: turns,
        }),
      };
    case 'gemini':
      return {
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': route.apiKey,
        },
        body: JSON.stringify({
          ...(system
            ? { systemInstruction: { parts: [{ text: system }] } }
            : {}),
          contents: turns.map((m) => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.content }],
          })),
          generationConfig: { maxOutputTokens: maxTokens },
        }),
      };
    default:
      throw new CompletionError('unavailable', 'Inbox model failed');
  }
}

function parseResponse(
  protocol: InboxModelProtocol,
  payload: unknown,
  options: CompletionOptions,
): string {
  switch (protocol) {
    case 'openai': {
      const parsed = openaiReply.safeParse(payload);
      if (
        !parsed.success ||
        (options.requireExplicitStop && !parsed.data.choices[0].finish_reason)
      )
        throw new CompletionError('invalid', 'Invalid inbox response');
      return parsed.data.choices[0].message.content;
    }
    case 'anthropic': {
      const parsed = anthropicReplySchema(options).safeParse(payload);
      if (!parsed.success)
        throw new CompletionError('invalid', 'Invalid inbox response');
      const joined = parsed.data.content
        .filter(
          (block): block is { type: 'text'; text: string } =>
            block.type === 'text',
        )
        .map((block) => block.text)
        .join('');
      const validated = text.safeParse(joined);
      if (!validated.success)
        throw new CompletionError('invalid', 'Invalid inbox response');
      return validated.data;
    }
    case 'gemini': {
      const parsed = geminiReplySchema(options).safeParse(payload);
      if (!parsed.success)
        throw new CompletionError('invalid', 'Invalid inbox response');
      const joined = parsed.data.candidates[0].content.parts
        .map((part) => part.text)
        .join('');
      const validated = text.safeParse(joined);
      if (!validated.success)
        throw new CompletionError('invalid', 'Invalid inbox response');
      return validated.data;
    }
    default:
      throw new CompletionError('unavailable', 'Inbox model failed');
  }
}

interface DecisionTokens {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

const count = z
  .int()
  .nonnegative()
  .nullable()
  .transform((value) => value ?? undefined)
  .optional();
const safeModelId = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/)
  .refine((value) => !value.includes('://') && !isInboxHttpModelId(value));

function validTokenBudget(tokens: DecisionTokens): boolean {
  if (tokens.inputTokens === undefined)
    return (
      tokens.cacheReadTokens === undefined &&
      tokens.cacheCreationTokens === undefined
    );
  const read = tokens.cacheReadTokens ?? 0;
  const creation = tokens.cacheCreationTokens ?? 0;
  return (
    Number.isSafeInteger(tokens.inputTokens) &&
    read <= tokens.inputTokens &&
    creation <= tokens.inputTokens - read
  );
}

const tokenFields = {
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  cacheCreationTokens: count,
};

const decisionTokensSchema = z.object(tokenFields).refine(validTokenBudget);

export const inboxDecisionUsageSchema = z
  .object({
    configuredModel: safeModelId.optional(),
    responseModel: safeModelId.optional(),
    ...tokenFields,
  })
  .refine(validTokenBudget);

export type InboxDecisionUsageMetadata = z.infer<
  typeof inboxDecisionUsageSchema
>;

function compactTokens(tokens: DecisionTokens): DecisionTokens {
  return {
    ...(tokens.inputTokens !== undefined && {
      inputTokens: tokens.inputTokens,
    }),
    ...(tokens.outputTokens !== undefined && {
      outputTokens: tokens.outputTokens,
    }),
    ...(tokens.cacheReadTokens !== undefined && {
      cacheReadTokens: tokens.cacheReadTokens,
    }),
    ...(tokens.cacheCreationTokens !== undefined && {
      cacheCreationTokens: tokens.cacheCreationTokens,
    }),
  };
}

export function sanitizeInboxDecisionUsage(
  usage: unknown,
  secret?: string,
): InboxDecisionUsageMetadata | undefined {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage))
    return undefined;
  const record = usage as Record<string, unknown>;
  const safeModel = (value: unknown): value is string =>
    safeModelId.safeParse(value).success &&
    (!secret || !(value as string).includes(secret));
  const tokens = decisionTokensSchema.safeParse(record);
  const sanitized: InboxDecisionUsageMetadata = {
    ...(safeModel(record['configuredModel']) && {
      configuredModel: record['configuredModel'],
    }),
    ...(safeModel(record['responseModel']) && {
      responseModel: record['responseModel'],
    }),
    ...(tokens.success ? compactTokens(tokens.data) : {}),
  };
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

const usageSchemas = {
  openai: z
    .object({
      prompt_tokens: count,
      completion_tokens: count,
      prompt_tokens_details: z
        .object({ cached_tokens: count })
        .nullish()
        .transform((value) => value ?? undefined),
    })
    .transform((u) => ({
      inputTokens: u.prompt_tokens,
      outputTokens: u.completion_tokens,
      cacheReadTokens: u.prompt_tokens_details?.cached_tokens,
    })),
  gemini: z
    .object({
      promptTokenCount: count,
      candidatesTokenCount: count,
      cachedContentTokenCount: count,
      thoughtsTokenCount: count,
      totalTokenCount: count,
    })
    .transform((u) => {
      const candidates = u.candidatesTokenCount ?? 0;
      const thoughts = u.thoughtsTokenCount ?? 0;
      const hasCounts =
        u.candidatesTokenCount !== undefined ||
        u.thoughtsTokenCount !== undefined;
      const derived =
        u.totalTokenCount !== undefined && u.promptTokenCount !== undefined
          ? u.totalTokenCount - u.promptTokenCount
          : undefined;
      const outputTokens =
        derived !== undefined &&
        u.totalTokenCount !== undefined &&
        u.totalTokenCount > 0 &&
        u.promptTokenCount !== undefined &&
        u.promptTokenCount > 0 &&
        derived >= 0 &&
        (!hasCounts ||
          (derived >= candidates && derived <= candidates + thoughts))
          ? derived
          : hasCounts
            ? candidates + thoughts
            : undefined;
      return {
        inputTokens: u.promptTokenCount,
        outputTokens,
        cacheReadTokens: u.cachedContentTokenCount,
      };
    }),
  anthropic: z
    .object({
      input_tokens: count,
      output_tokens: count,
      cache_read_input_tokens: count,
      cache_creation_input_tokens: count,
    })
    .transform((u) => ({
      inputTokens:
        u.input_tokens === undefined
          ? undefined
          : buildAnthropicUsageMetadata({
              inputTokens: u.input_tokens,
              cacheReadTokens: u.cache_read_input_tokens ?? 0,
              cacheCreationTokens: u.cache_creation_input_tokens ?? 0,
              cacheCreationTokensReported:
                u.cache_creation_input_tokens !== undefined,
            }).promptTokenCount,
      outputTokens: u.output_tokens,
      cacheReadTokens: u.cache_read_input_tokens,
      cacheCreationTokens: u.cache_creation_input_tokens,
    })),
};

function decisionTokens(
  protocol: InboxModelProtocol,
  usage: unknown,
): DecisionTokens {
  const parsed = usageSchemas[protocol].safeParse(usage);
  if (!parsed.success || !validTokenBudget(parsed.data)) return {};
  return compactTokens(parsed.data);
}

async function completeWithOptions(
  route: InboxCompletionRoute,
  messages: ReadonlyArray<{ role: string; content: string }>,
  signal: AbortSignal,
  options: CompletionOptions,
) {
  signal.throwIfAborted();
  const protocol = route.protocol ?? 'openai';
  const { headers, body } = await buildRequest(
    route,
    protocol,
    messages,
    options,
  );
  let response: Response;
  try {
    response = await fetch(route.endpoint, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers,
      body,
    });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new CompletionError('unavailable', 'Inbox model failed');
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 429) throw new CompletionError('rateLimited');
    if (response.status === 408 || response.status === 504)
      throw new CompletionError('timeout');
    throw new CompletionError(
      response.ok ? 'invalid' : 'unavailable',
      'Inbox model failed',
      response.status,
    );
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new CompletionError('invalid', 'Oversized inbox response');
      }
      chunks.push(value);
    }
  } catch (error) {
    if (signal.aborted || error instanceof CompletionError) throw error;
    await reader.cancel().catch(() => {});
    throw new CompletionError('unavailable', 'Inbox model failed');
  } finally {
    reader.releaseLock();
  }
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new CompletionError('invalid', 'Invalid inbox response');
  }
  return { text: parseResponse(protocol, payload, options), payload };
}

export async function complete(
  route: InboxCompletionRoute,
  messages: ReadonlyArray<{ role: string; content: string }>,
  signal: AbortSignal,
): Promise<string> {
  return (await completeWithOptions(route, messages, signal, {})).text;
}

export async function completeInboxDecision(
  route: InboxModelRoute,
  prompt: string,
  signal: AbortSignal,
): Promise<string> {
  return (await completeInboxDecisionWithUsage(route, prompt, signal)).text;
}

export async function completeInboxDecisionWithUsage(
  route: InboxModelRoute,
  prompt: string,
  signal: AbortSignal,
): Promise<{ text: string; metadata: InboxDecisionUsageMetadata }> {
  const { protocol, model, apiKey } = route;
  const { text, payload } = await completeWithOptions(
    route,
    [{ role: 'user', content: prompt }],
    signal,
    {
      allowAnthropicThinking: true,
      requireAnthropicEndTurn: true,
      requireExplicitStop: true,
    },
  );
  const reply = payload as Record<string, unknown>;
  const gemini = protocol === 'gemini';
  const responseModel = gemini ? reply['modelVersion'] : reply['model'];
  return {
    text,
    metadata:
      sanitizeInboxDecisionUsage(
        {
          configuredModel: model,
          responseModel,
          ...decisionTokens(
            protocol,
            gemini ? reply['usageMetadata'] : reply['usage'],
          ),
        },
        apiKey,
      ) ?? {},
  };
}

export async function completeSupervisor(
  route: InboxCompletionRoute,
  messages: ReadonlyArray<{ role: string; content: string }>,
  signal: AbortSignal,
): Promise<string> {
  if (isInboxHttpModelId(route.id)) throw new CompletionError('unavailable');
  return (
    await completeWithOptions(route, messages, signal, SUPERVISOR_COMPLETION)
  ).text;
}
