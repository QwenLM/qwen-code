/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ContentGeneratorConfig } from '../contentGenerator.js';
import type { ResolvedReasoning } from '../reasoning-overrides.js';
import { isDeepSeekOfficialBaseUrl } from '../deepseek-reasoning.js';

/**
 * Hostname-only DeepSeek anthropic-compatible detector. Returns true ONLY
 * when the resolved baseURL hostname is `api.deepseek.com` or one of its
 * subdomains (e.g. `us.api.deepseek.com`). Use this for decisions where a
 * false positive would route DeepSeek-only behavior to a stricter backend
 * — e.g. clamping `reasoning.effort: 'max'`, where matching by model name
 * could send `'max'` to real `api.anthropic.com` and trigger HTTP 400.
 */
export function isDeepSeekAnthropicHostname(
  contentGeneratorConfig: Pick<ContentGeneratorConfig, 'baseUrl'>,
): boolean {
  return isDeepSeekOfficialBaseUrl(
    resolveEffectiveBaseUrl(contentGeneratorConfig),
  );
}

/**
 * DeepSeek's anthropic-compatible API rejects requests in thinking mode when
 * a prior assistant turn carrying `tool_use` omits a thinking block.
 * Plain-text assistant turns without thinking are accepted unchanged. Detect
 * the provider by base URL hostname or model name so the converter can inject
 * empty thinking blocks on the affected turns. The model-name fallback is
 * intentional — it covers self-hosted DeepSeek deployments behind generic
 * anthropic-compatible endpoints (sglang/vllm). For decisions where a model-
 * name false positive is dangerous (e.g. `reasoning.effort: 'max'` clamping),
 * use `isDeepSeekAnthropicHostname` instead.
 * https://github.com/QwenLM/qwen-code/issues/3786
 */
export function isDeepSeekAnthropicProvider(
  contentGeneratorConfig: Pick<ContentGeneratorConfig, 'model' | 'baseUrl'>,
): boolean {
  if (isDeepSeekAnthropicHostname(contentGeneratorConfig)) return true;
  const model = (contentGeneratorConfig.model ?? '').toLowerCase();
  return model.includes('deepseek');
}

/**
 * Whether this Anthropic request is routed to DeepSeek. A resolved reasoning
 * profile is authoritative; when none resolves, fall back to the same
 * hostname-or-model-name detection the request converter uses.
 */
export function isDeepSeekAnthropicRoute(
  contentGeneratorConfig: Pick<ContentGeneratorConfig, 'model' | 'baseUrl'>,
  profile: ResolvedReasoning['profile'],
): boolean {
  return (
    isDeepSeekAnthropicHostname(contentGeneratorConfig) ||
    (profile
      ? profile === 'deepseek-anthropic'
      : isDeepSeekAnthropicProvider(contentGeneratorConfig))
  );
}

/**
 * Resolve the baseURL the Anthropic SDK will actually use, mirroring the
 * SDK's own destructuring-default order: explicit config first, then
 * `ANTHROPIC_BASE_URL` env, then the SDK default. Returns the SDK default
 * literal when nothing is configured so callers can do hostname matching
 * without a special case for the empty path.
 *
 * Both inputs get the SDK's `readEnv`-style normalization
 * (whitespace-trim + empty-as-missing). Trimming the config side too
 * prevents a copy-pasted baseURL with stray whitespace from tripping
 * `new URL(...)` in `isAnthropicNativeBaseUrl`, which would otherwise fall
 * through the catch branch to proxy identity and ship Bearer auth against
 * the real Anthropic API.
 */
export function resolveEffectiveBaseUrl(
  contentGeneratorConfig: Pick<ContentGeneratorConfig, 'baseUrl'>,
): string {
  const fromConfig = contentGeneratorConfig.baseUrl?.trim();
  if (fromConfig) return fromConfig;
  const fromEnv = process.env['ANTHROPIC_BASE_URL']?.trim();
  if (fromEnv) return fromEnv;
  return 'https://api.anthropic.com';
}

/**
 * Whether the resolved baseURL is Anthropic's native API (or the SDK default
 * when no baseURL is set). Used to gate IdeaLab-style proxy workarounds —
 * `Authorization: Bearer` auth and the `claude-cli` User-Agent — so that
 * users hitting `api.anthropic.com` directly keep the SDK-default
 * `x-api-key` auth and a truthful `QwenCode` User-Agent (avoids identity
 * misattribution in Anthropic-side logs/quotas).
 */
export function isAnthropicNativeBaseUrl(
  contentGeneratorConfig: Pick<ContentGeneratorConfig, 'baseUrl'>,
): boolean {
  try {
    const hostname = new URL(
      resolveEffectiveBaseUrl(contentGeneratorConfig),
    ).hostname
      .toLowerCase()
      .replace(/\.+$/, '');
    return hostname === 'anthropic.com' || hostname.endsWith('.anthropic.com');
  } catch {
    return false;
  }
}
