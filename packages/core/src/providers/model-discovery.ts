/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { AuthType } from '../utils/auth-type.js';
import type { ContentGeneratorConfig } from '../core/contentGenerator.js';
import type { ConfigSources } from '../utils/configResolver.js';
import {
  fetchWithPolicy,
  isConnectionLevelError,
  isPrivateHost,
  type FetchPolicyResult,
} from '../utils/fetch.js';
import { isQwenCommercialBaseUrl, normalize } from '../core/tokenLimits.js';
import type { ModelSpec } from './types.js';

const DISCOVERY_TIMEOUT_MS = 5000;
const PROBE_TIMEOUT_MS = 1500;
const DISCOVERY_MAX_BYTES = 1024 * 1024;
const MAX_MODEL_ID_LENGTH = 256;
// Accept server-reported windows down to 1K (small local `-c` runs) and cap
// above any plausible context length to filter out bogus or sentinel numbers.
const MIN_SERVER_CONTEXT_WINDOW = 1_024;
const MAX_SERVER_CONTEXT_WINDOW = 10_000_000;
// The wizard joins ids with commas and renders them raw, so a served id with
// a comma or a code point in the Unicode C (other) category would split into
// bogus models or poison the TUI.
const UNSAFE_MODEL_ID_CHARS = /[,\p{C}\p{Zl}\p{Zp}]/u;

// Link-local (including cloud metadata 169.254.169.254), CGNAT, and
// unspecified addresses are private per `isPrivateHost` but must never receive
// active startup probes.
const NON_PROBEABLE_HOST_PATTERNS = [
  /^169\.254\./,
  /^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./,
  /^0\.0\.0\.0$/,
  /^::$/,
  /^fe[89ab][0-9a-f]:/i,
  /^::ffff:(?:169\.254\.|a9fe:)/i,
  /^::ffff:(?:100\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.|64(?:4[0-9a-f]|[5-7][0-9a-f]):)/i,
  /^::ffff:(?:0\.0\.0\.0|0:0)$/i,
  /^fd00:ec2::254$/i,
  /^metadata(?:\.google\.internal)?$/,
  /^instance-data$/,
];

const SHORT_CIRCUIT_PROBE_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
]);

interface DiscoverProviderModelsOptions {
  baseUrl: string;
  apiKey: string;
  staticModels: readonly ModelSpec[];
  signal?: AbortSignal;
  protocol?: 'openai' | 'openai-responses' | 'anthropic';
  maxRedirects?: number;
}

export interface ProbeServerContextWindowOptions {
  baseUrl: string;
  apiKey?: string;
  modelId: string;
  protocol?: 'openai' | 'openai-responses';
}

interface DiscoveredModel {
  id: string;
  created?: number;
  contextWindowSize?: number;
  trainingContextWindowSize?: number;
}

function parseServerContextWindow(value: unknown): number | undefined {
  if (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= MIN_SERVER_CONTEXT_WINDOW &&
    value <= MAX_SERVER_CONTEXT_WINDOW
  ) {
    return value;
  }
  return undefined;
}

/**
 * Extract a server-configured context window from a `/v1/models` item.
 * Covers vLLM/SGLang (`max_model_len`), OpenRouter/LM Studio/Together
 * (`context_length`), generic OpenAI-compatible gateways (`max_context_length`,
 * `context_window`), and direct `n_ctx`. Deliberately excludes llama.cpp's
 * `meta.n_ctx_train` (model training length, not runtime `-c`) so wizard
 * persistence does not freeze a stale training ceiling over the server's
 * configured `-c`.
 */
function extractServedContextWindow(
  item: Record<string, unknown>,
): number | undefined {
  for (const key of [
    'max_model_len',
    'context_length',
    'max_context_length',
    'context_window',
    'n_ctx',
  ] as const) {
    const parsed = parseServerContextWindow(item[key]);
    if (parsed !== undefined) {
      return parsed;
    }
  }
  return undefined;
}

/**
 * Fallback training context length from llama.cpp's `/v1/models` `meta.n_ctx_train`.
 * Used only at runtime when `/props` is unavailable.
 */
function extractTrainingContextWindow(
  item: Record<string, unknown>,
): number | undefined {
  const meta = item['meta'];
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    return undefined;
  }
  return parseServerContextWindow(
    (meta as Record<string, unknown>)['n_ctx_train'],
  );
}

function extractPropsContextWindow(value: unknown): number | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  const defaults = obj['default_generation_settings'];
  if (defaults && typeof defaults === 'object' && !Array.isArray(defaults)) {
    const fromDefaults = parseServerContextWindow(
      (defaults as Record<string, unknown>)['n_ctx'],
    );
    if (fromDefaults !== undefined) {
      return fromDefaults;
    }
  }
  return parseServerContextWindow(obj['n_ctx']);
}

function readModels(value: unknown): DiscoveredModel[] | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const listing = value as { data?: unknown; models?: unknown };
  const data =
    listing.data ??
    (listing.models &&
    typeof listing.models === 'object' &&
    !Array.isArray(listing.models)
      ? Object.entries(listing.models)
          .filter(
            ([, model]) =>
              model !== null &&
              typeof model === 'object' &&
              !Array.isArray(model),
          )
          .map(([id, model]) => ({ ...(model as Record<string, unknown>), id }))
      : undefined);
  if (!Array.isArray(data)) {
    return null;
  }

  const models: DiscoveredModel[] = [];
  const seen = new Set<string>();
  for (const item of data) {
    if (!item || typeof item !== 'object' || !('id' in item)) {
      return null;
    }
    const record = item as Record<string, unknown>;
    const id = record['id'];
    if (typeof id !== 'string') {
      return null;
    }
    const trimmedId = id.trim();
    if (
      trimmedId &&
      trimmedId.length <= MAX_MODEL_ID_LENGTH &&
      !UNSAFE_MODEL_ID_CHARS.test(trimmedId) &&
      !seen.has(trimmedId)
    ) {
      seen.add(trimmedId);
      const created = record['created'];
      const creationTime =
        typeof created === 'number' && Number.isFinite(created) && created >= 0
          ? created
          : undefined;
      const contextWindowSize = extractServedContextWindow(record);
      const trainingContextWindowSize = extractTrainingContextWindow(record);
      models.push({
        id: trimmedId,
        ...(creationTime === undefined ? {} : { created: creationTime }),
        ...(contextWindowSize === undefined ? {} : { contextWindowSize }),
        ...(trainingContextWindowSize === undefined
          ? {}
          : { trainingContextWindowSize }),
      });
    }
  }
  return models.length > 0 ? models : null;
}

function mergeModelSpecs(
  discoveredModels: DiscoveredModel[],
  staticModels: readonly ModelSpec[],
): ModelSpec[] {
  const staticModelsById = new Map(
    staticModels.map((model) => [model.id, model]),
  );
  const orderedModels = [...discoveredModels];
  if (orderedModels.every((model) => model.created !== undefined)) {
    orderedModels.sort(
      (left, right) => (right.created ?? 0) - (left.created ?? 0),
    );
  }
  return orderedModels.map(({ id, contextWindowSize }) => {
    const staticSpec = staticModelsById.get(id);
    if (staticSpec) {
      return staticSpec.contextWindowSize === undefined &&
        contextWindowSize !== undefined
        ? { ...staticSpec, contextWindowSize }
        : staticSpec;
    }
    return contextWindowSize !== undefined ? { id, contextWindowSize } : { id };
  });
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47 /* / */) {
    end--;
  }
  return value.slice(0, end);
}

/**
 * Whether `baseUrl` targets a local / LAN OpenAI-compatible server that is
 * safe to actively probe for its runtime context window on startup. Excludes
 * public cloud APIs, DashScope/Qwen commercial hosts, and link-local / cloud
 * metadata ranges.
 */
export function isProbeableLocalBaseUrl(baseUrl: string): boolean {
  const trimmed = baseUrl.trim();
  if (!trimmed || isQwenCommercialBaseUrl(trimmed)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  if (parsed.username || parsed.password) {
    return false;
  }
  if (!isPrivateHost(trimmed)) {
    return false;
  }
  const bareHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return !NON_PROBEABLE_HOST_PATTERNS.some((pattern) => pattern.test(bareHost));
}

/**
 * `normalize` strips provider prefixes, so distinct served ids can collapse
 * onto one key while advertising different windows (`team-a/x` vs `team-b/x`).
 * Only an unambiguous tier may match, so an unqualified request never inherits
 * whichever window the server happened to list first.
 */
function findUnambiguous(
  models: readonly DiscoveredModel[],
  matches: (entry: DiscoveredModel) => boolean,
): DiscoveredModel | undefined {
  const found = models.filter(matches);
  return found.length === 1 ? found[0] : undefined;
}

/**
 * A sole served model is adopted only when no id was requested. Otherwise an
 * unrelated single-model gateway would lend its window to a model it does not
 * serve; the caller then falls through to `/props` and the static limit.
 */
function matchDiscoveredModel(
  models: readonly DiscoveredModel[],
  modelId: string,
): DiscoveredModel | undefined {
  const trimmed = modelId.trim();
  if (!trimmed) {
    return models.length === 1 ? models[0] : undefined;
  }
  const lower = trimmed.toLowerCase();
  const normalizedTarget = normalize(trimmed);
  const targetQualified = trimmed.includes('/');
  return (
    findUnambiguous(models, (entry) => entry.id === trimmed) ??
    findUnambiguous(models, (entry) => entry.id.toLowerCase() === lower) ??
    // Prefix-insensitive matching needs one unqualified side: `team-a/x` and
    // `team-b/x` name two different models, so neither lends its window.
    findUnambiguous(
      models,
      (entry) =>
        (!targetQualified || !entry.id.includes('/')) &&
        normalize(entry.id) === normalizedTarget,
    )
  );
}

/**
 * Best-effort runtime probe for the active context window of a local
 * OpenAI-compatible server (vLLM, SGLang, llama.cpp, LM Studio, etc.).
 *
 * Resolution order:
 * 1. Served/runtime context fields on `GET /models` (`max_model_len`,
 *    `context_length`, `max_context_length`, `context_window`, `n_ctx`).
 * 2. llama.cpp `GET /props` (`default_generation_settings.n_ctx` / `n_ctx`),
 *    which reflects the live `-c` limit rather than training length.
 * 3. `meta.n_ctx_train` from `GET /models` when `/props` is unavailable.
 *
 * Returns `undefined` on non-local endpoints, errors, or missing metadata.
 */
export async function probeServerContextWindow(
  options: ProbeServerContextWindowOptions,
): Promise<number | undefined> {
  return (await probeContextWindow(options)).contextWindow;
}

/** A rate limit, a server error or an unfollowed redirect may clear up soon. */
function isTransientProbeResult(result: FetchPolicyResult): boolean {
  return (
    result.kind !== 'response' || result.status === 429 || result.status >= 500
  );
}

/**
 * `reusable`: no request failed or got a transient answer, and every body
 * read parsed.
 */
async function probeContextWindow({
  baseUrl,
  apiKey,
  modelId,
  protocol = 'openai',
}: ProbeServerContextWindowOptions): Promise<{
  contextWindow: number | undefined;
  reusable: boolean;
}> {
  if (!isProbeableLocalBaseUrl(baseUrl)) {
    return { contextWindow: undefined, reusable: false };
  }

  const parsed = new URL(baseUrl.trim());
  let base = `${parsed.origin}${stripTrailingSlashes(parsed.pathname)}`;
  if (protocol === 'openai-responses') {
    base = base.replace(/\/v1$/i, '') + '/v1';
  }
  const modelsUrl = `${base}/models`;
  const propsBase = base.replace(/\/v1$/i, '');
  const propsUrl = `${propsBase}/props`;

  const trimmedKey = apiKey?.trim();
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(trimmedKey ? { Authorization: `Bearer ${trimmedKey}` } : {}),
  };

  let trainingFallback: number | undefined;
  let reusable = true;
  try {
    const modelsResult = await fetchWithPolicy(modelsUrl, {
      timeoutMs: PROBE_TIMEOUT_MS,
      maxBytes: DISCOVERY_MAX_BYTES,
      maxRedirects: 0,
      retryTransient: false,
      headers,
    });
    if (isTransientProbeResult(modelsResult)) reusable = false;
    if (
      modelsResult.kind === 'response' &&
      modelsResult.status >= 200 &&
      modelsResult.status < 300
    ) {
      const models = readModels(JSON.parse(modelsResult.body.toString('utf8')));
      const matched = models
        ? matchDiscoveredModel(models, modelId)
        : undefined;
      if (matched?.contextWindowSize !== undefined) {
        return { contextWindow: matched.contextWindowSize, reusable };
      }
      trainingFallback = matched?.trainingContextWindowSize;
    }
  } catch (error) {
    reusable = false;
    // If the host is unreachable or timed out, skip the follow-up /props
    // request instead of doubling the wait on a dead local port.
    if (
      isConnectionLevelError(error) ||
      (error instanceof Error &&
        'code' in error &&
        typeof (error as { code?: unknown }).code === 'string' &&
        SHORT_CIRCUIT_PROBE_ERROR_CODES.has((error as { code: string }).code))
    ) {
      return { contextWindow: undefined, reusable };
    }
  }

  try {
    const propsResult = await fetchWithPolicy(propsUrl, {
      timeoutMs: PROBE_TIMEOUT_MS,
      maxBytes: DISCOVERY_MAX_BYTES,
      maxRedirects: 0,
      retryTransient: false,
      headers,
    });
    if (isTransientProbeResult(propsResult)) reusable = false;
    if (
      propsResult.kind === 'response' &&
      propsResult.status >= 200 &&
      propsResult.status < 300
    ) {
      const fromProps = extractPropsContextWindow(
        JSON.parse(propsResult.body.toString('utf8')),
      );
      if (fromProps !== undefined) {
        return { contextWindow: fromProps, reusable };
      }
    }
  } catch {
    // Best-effort probe; fall back to training metadata or static table.
    reusable = false;
  }

  return { contextWindow: trainingFallback, reusable };
}

// Every auth refresh probes, and a Hosted Harness refreshes once per Turn,
// while a local server's window changes only when it restarts. An answer is
// reused for a minute; a probe that hit an error is not kept.
const PROBE_CACHE_TTL_MS = 60_000;
const PROBE_CACHE_MAX_ENTRIES = 64;
const probeCache = new Map<
  string,
  { expires: number; contextWindow: Promise<number | undefined> }
>();

function probeServerContextWindowCached(
  options: ProbeServerContextWindowOptions,
): Promise<number | undefined> {
  const key = JSON.stringify([
    options.protocol ?? 'openai',
    options.baseUrl.trim(),
    options.modelId,
    createHash('sha256')
      .update(options.apiKey?.trim() ?? '')
      .digest('hex'),
  ]);
  const now = Date.now();
  const cached = probeCache.get(key);
  if (cached && cached.expires > now) {
    return cached.contextWindow;
  }
  if (probeCache.size >= PROBE_CACHE_MAX_ENTRIES) {
    for (const [entryKey, entry] of probeCache) {
      if (entry.expires <= now) probeCache.delete(entryKey);
    }
    if (probeCache.size >= PROBE_CACHE_MAX_ENTRIES) {
      probeCache.delete(probeCache.keys().next().value!);
    }
  }
  const probe = probeContextWindow(options);
  const entry = {
    expires: now + PROBE_CACHE_TTL_MS,
    contextWindow: probe.then((outcome) => outcome.contextWindow),
  };
  probeCache.set(key, entry);
  const forget = () => {
    if (probeCache.get(key) === entry) probeCache.delete(key);
  };
  probe.then((outcome) => {
    if (!outcome.reusable) forget();
  }, forget);
  return entry.contextWindow;
}

export function resetServerContextWindowProbeCacheForTesting(): void {
  probeCache.clear();
}

/**
 * Probe a local OpenAI-compatible server for its live context window and
 * stamp the result onto `config` / `sources` when the caller did not set an
 * explicit `contextWindowSize` override.
 */
export async function applyLocalServerContextWindowProbe(
  config: ContentGeneratorConfig,
  sources: ConfigSources,
  authMethod: AuthType,
  requestModel: string,
): Promise<void> {
  if (
    (authMethod !== AuthType.USE_OPENAI &&
      authMethod !== AuthType.USE_OPENAI_RESPONSES) ||
    !config.baseUrl
  ) {
    return;
  }
  const source = sources['contextWindowSize'];
  // Only a value whose source proves it was inferred or defaulted may be
  // replaced; any other provenance stays authoritative.
  const canProbe =
    config.contextWindowSize === undefined ||
    source?.kind === 'computed' ||
    source?.kind === 'default';
  if (!canProbe || !isProbeableLocalBaseUrl(config.baseUrl)) {
    return;
  }
  const probedContextWindow = await probeServerContextWindowCached({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    modelId: requestModel,
    protocol:
      authMethod === AuthType.USE_OPENAI_RESPONSES
        ? 'openai-responses'
        : 'openai',
  });
  if (probedContextWindow !== undefined) {
    config.contextWindowSize = probedContextWindow;
    sources['contextWindowSize'] = {
      kind: 'computed',
      detail: 'probed from server',
    };
  }
}

export async function discoverProviderModels({
  baseUrl,
  apiKey,
  staticModels,
  signal,
  protocol = 'openai',
  maxRedirects = 2,
}: DiscoverProviderModelsOptions): Promise<ModelSpec[] | null> {
  const normalizedBaseUrl = baseUrl.trim();
  const normalizedApiKey = apiKey.trim();
  if (!normalizedBaseUrl || !normalizedApiKey) {
    return null;
  }

  try {
    let base = stripTrailingSlashes(normalizedBaseUrl);
    if (protocol !== 'openai') base = base.replace(/\/v1$/, '') + '/v1';
    const modelsUrl = `${base}/models${protocol === 'anthropic' ? '?limit=1000' : ''}`;
    const hostname = new URL(base).hostname.toLowerCase();
    const useAnthropicApiKey =
      protocol === 'anthropic' &&
      (hostname === 'api.anthropic.com' || hostname.endsWith('.anthropic.com'));
    const result = await fetchWithPolicy(modelsUrl, {
      timeoutMs: DISCOVERY_TIMEOUT_MS,
      maxBytes: DISCOVERY_MAX_BYTES,
      maxRedirects,
      headers: {
        Accept: 'application/json',
        ...(protocol === 'anthropic'
          ? { 'anthropic-version': '2023-06-01' }
          : {}),
        ...(useAnthropicApiKey
          ? { 'x-api-key': normalizedApiKey }
          : { Authorization: `Bearer ${normalizedApiKey}` }),
      },
      signal,
    });
    if (
      result.kind !== 'response' ||
      result.status < 200 ||
      result.status >= 300
    ) {
      return null;
    }

    const models = readModels(JSON.parse(result.body.toString('utf8')));
    return models ? mergeModelSpecs(models, staticModels) : null;
  } catch {
    return null;
  }
}
