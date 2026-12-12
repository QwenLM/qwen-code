/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DEFAULT_QWEN_MODEL, MAINLINE_CODER_MODEL } from '../config/models.js';
import { QWEN_SUBSCRIPTION_MODEL } from '../qwen/oauth-config.js';

import type { ModelConfig } from './types.js';

type AuthType = import('../core/contentGenerator.js').AuthType;
type ContentGeneratorConfig =
  import('../core/contentGenerator.js').ContentGeneratorConfig;

/**
 * The Kimi K3 generation's 1M window, matched across every id shape it is
 * served under: Moonshot's `kimi-k3` / `kimi-k3.1-pro`, and Kimi Code's bare
 * aliases (`k3.1-pro`, `k3.1-pro-highspeed`). The curated window table and the
 * catalog correction both read this one pattern, so a new sub-version needs no
 * second entry in either place.
 *
 * `k3-256k` shares the prefix but not the window: it serves 262,144 tokens,
 * so it is excluded here and named by its own row in the curated table.
 */
export const KIMI_K3_GENERATION = /^(?:kimi-)?k3(?!-256k)/;

/**
 * Field keys for model-scoped generation config.
 *
 * Kept in a small standalone module to avoid circular deps. The `import('...')`
 * usage is type-only and does not emit runtime imports.
 */
export const MODEL_GENERATION_CONFIG_FIELDS = [
  'samplingParams',
  'timeout',
  'streamIdleTimeoutMs',
  'maxRetries',
  'retryInitialDelayMs',
  'retryMaxDelayMs',
  'retryErrorCodes',
  'enableCacheControl',
  'enableRequestMetadata',
  'forceGlobalCacheScope',
  'cacheRetention',
  'cacheRetentionByBlock',
  'schemaCompliance',
  'reasoning',
  'contextWindowSize',
  'customHeaders',
  'extra_body',
  'thinkingMandatory',
  'modalities',
  'imageDetail',
  'splitToolMedia',
  'toolResultContentFormat',
  'cumulativeStreamingDeltas',
] as const satisfies ReadonlyArray<keyof ContentGeneratorConfig>;

/**
 * Fields pinned into the prepared-provider fingerprint by
 * `llmPreparedProviderPin` (packages/core/src/core/llm-chat.ts). Kept here
 * with the other generation-config field lists so llm-chat.ts stays under
 * its TS file-size ratchet ceiling.
 */
export const LLM_PREPARED_PROVIDER_PIN_FIELDS = [
  'model',
  'baseUrl',
  'customHeaders',
  'proxy',
  'vertexai',
  'authType',
  'samplingParams',
  'reasoning',
  'reasoningSnapshot',
  'reasoningRouteBaseUrl',
  'thinkingMandatory',
  'extra_body',
  'modalities',
  'imageDetail',
  'schemaCompliance',
  'contextWindowSize',
  'splitToolMedia',
  'toolResultContentFormat',
  'cumulativeStreamingDeltas',
  'enableCacheControl',
  'enableRequestMetadata',
  'forceGlobalCacheScope',
  'cacheRetention',
  'cacheRetentionByBlock',
] satisfies Array<keyof ContentGeneratorConfig>;

/**
 * Credential-related fields that are part of ContentGeneratorConfig
 * but not ModelGenerationConfig.
 */
export const CREDENTIAL_FIELDS = [
  'model',
  'apiKey',
  'apiKeyEnvKey',
  'baseUrl',
] as const satisfies ReadonlyArray<keyof ContentGeneratorConfig>;

/**
 * All provider-sourced fields that need to be tracked for source attribution
 * and cleared when switching from provider to manual credentials.
 */
export const PROVIDER_SOURCED_FIELDS = [
  ...CREDENTIAL_FIELDS,
  ...MODEL_GENERATION_CONFIG_FIELDS,
] as const;

/**
 * Environment variable mappings per authType.
 */
export interface AuthEnvMapping {
  apiKey: string[];
  baseUrl: string[];
  model: string[];
}

export const AUTH_ENV_MAPPINGS = {
  openai: {
    apiKey: ['OPENAI_API_KEY'],
    baseUrl: ['OPENAI_BASE_URL'],
    model: ['OPENAI_MODEL', 'QWEN_MODEL'],
  },
  'openai-responses': {
    apiKey: ['OPENAI_API_KEY'],
    baseUrl: ['OPENAI_BASE_URL'],
    model: ['OPENAI_MODEL', 'QWEN_MODEL'],
  },
  anthropic: {
    apiKey: ['ANTHROPIC_API_KEY'],
    baseUrl: ['ANTHROPIC_BASE_URL'],
    model: ['ANTHROPIC_MODEL'],
  },
  gemini: {
    apiKey: ['GEMINI_API_KEY'],
    baseUrl: [],
    model: ['GEMINI_MODEL'],
  },
  'vertex-ai': {
    apiKey: ['GOOGLE_API_KEY'],
    baseUrl: [],
    model: ['GOOGLE_MODEL'],
  },
  'qwen-oauth': {
    apiKey: [],
    baseUrl: [],
    model: [],
  },
  'qwen-subscription': {
    apiKey: [],
    baseUrl: [],
    model: [],
  },
} as const satisfies Record<AuthType, AuthEnvMapping>;

export const DEFAULT_MODELS = {
  openai: MAINLINE_CODER_MODEL,
  'qwen-oauth': DEFAULT_QWEN_MODEL,
  'qwen-subscription': QWEN_SUBSCRIPTION_MODEL,
} as Partial<Record<AuthType, string>>;

/**
 * Hard-coded Qwen OAuth models that are always available.
 * These cannot be overridden by user configuration.
 */
export const QWEN_OAUTH_MODELS: ModelConfig[] = [
  {
    id: 'coder-model',
    name: 'coder-model',
    description:
      'Qwen 3.7 Max — efficient hybrid model with leading coding performance',
    capabilities: { vision: true },
  },
];

/**
 * Derive allowed models from QWEN_OAUTH_MODELS for authorization.
 * This ensures single source of truth (SSOT).
 */
export const QWEN_OAUTH_ALLOWED_MODELS = QWEN_OAUTH_MODELS.map(
  (model) => model.id,
) as readonly string[];
