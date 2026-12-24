/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { AuthType } from '../../core/contentGenerator.js';
import type { ProviderConfig } from '../types.js';

export const CUSTOM_API_KEY_ENV_PREFIX = 'QWEN_CUSTOM_API_KEY_';

/**
 * Derive the env-var key that holds the API token for a custom provider.
 *
 * The readable part (`PROTOCOL_NORMALIZED_URL`) is kept for human eyeballing
 * of settings.json, but URL normalization is lossy — `api.example.com`,
 * `api-example.com`, and `api_example.com` all collapse to
 * `API_EXAMPLE_COM`. A 12-hex-char (48-bit) suffix derived from a SHA-256
 * of the canonicalized (protocol, baseUrl) pair disambiguates structurally
 * distinct endpoints so configuring one custom provider can't silently
 * overwrite another's API key. 48 bits gives ~280 trillion values — well
 * past the point where an attacker controlling a user-typed URL could
 * realistically collide an existing entry to redirect an API key write,
 * while still keeping the env var name pasteable into a dashboard.
 *
 * Existing explicit envKey references are preserved on reconnect. This
 * function chooses the credential reference for new model routes.
 */
/**
 * Normalize a string to a `[A-Z0-9_]+` env-var-safe segment without using any
 * `+`-quantified regex. CodeQL flags polynomial regex on user-controlled
 * input even though V8 handles these patterns linearly; a single-pass
 * character scan side-steps both the warning and the (theoretical) worst
 * case. Collapses runs of non-alphanumeric characters to a single `_` and
 * strips leading/trailing underscores.
 */
function normalizeEnvSegment(value: string): string {
  const upper = value.trim().toUpperCase();
  let result = '';
  let prevWasUnderscore = false;
  for (let i = 0; i < upper.length; i++) {
    const code = upper.charCodeAt(i);
    const isAlphaNum =
      (code >= 65 /* A */ && code <= 90) /* Z */ ||
      (code >= 48 /* 0 */ && code <= 57); /* 9 */
    if (isAlphaNum) {
      result += upper[i];
      prevWasUnderscore = false;
    } else if (!prevWasUnderscore) {
      result += '_';
      prevWasUnderscore = true;
    }
  }
  // Strip leading/trailing underscores.
  let start = 0;
  let end = result.length;
  while (start < end && result.charCodeAt(start) === 95 /* _ */) start++;
  while (end > start && result.charCodeAt(end - 1) === 95 /* _ */) end--;
  return result.slice(start, end);
}

/**
 * Strip trailing `/` characters from a URL without a `+`-quantified regex
 * (CodeQL flags `/\/+$/` as polynomial on uncontrolled input). Linear.
 */
function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47 /* / */) end--;
  return value.slice(0, end);
}

function customEnvKey(
  protocol: AuthType,
  baseUrl: string,
  legacy: boolean,
): string {
  // Strip trailing slashes before hashing so callers that differ only in
  // that (e.g. .../v1 vs .../v1/) still resolve to the same env-var bucket,
  // preserving the prior implementation's invariant.
  const canonicalBaseUrl = stripTrailingSlashes(baseUrl.trim());
  const suffix = createHash('sha256')
    .update(`${protocol}\0${canonicalBaseUrl}`)
    .digest('hex')
    .slice(0, 12)
    .toUpperCase();

  // Reserve space for the full endpoint hash and the longest purpose suffix.
  const prefix = `${CUSTOM_API_KEY_ENV_PREFIX}${normalizeEnvSegment(protocol)}_${normalizeEnvSegment(baseUrl)}`;
  const limit = 128 - '_AUXILIARY'.length - suffix.length - 1;
  return `${legacy ? prefix : prefix.slice(0, limit)}_${suffix}`;
}

export function generateCustomEnvKey(
  protocol: AuthType,
  baseUrl: string,
): string {
  return customEnvKey(protocol, baseUrl, false);
}

export function matchesCustomEnvKey(
  protocol: AuthType,
  baseUrl: string,
  derived: string,
  envKey: string,
): boolean {
  const key = envKey.replace(/_(IMAGE|VIDEO|VOICE|AUXILIARY)$/, '');
  // Older installations kept the full readable prefix.
  return (
    key === derived ||
    (key.length > derived.length &&
      key === customEnvKey(protocol, baseUrl, true))
  );
}

export const customProvider: ProviderConfig = {
  id: 'custom-openai-compatible',
  label: 'Custom Provider',
  description:
    'Manually connect a local server, proxy, or unsupported provider',
  protocol: AuthType.USE_OPENAI,
  protocolOptions: [
    AuthType.USE_OPENAI,
    AuthType.USE_ANTHROPIC,
    AuthType.USE_GEMINI,
  ],
  baseUrl: undefined,
  envKey: generateCustomEnvKey,
  models: undefined,
  modelNamePrefix: '',
  showAdvancedConfig: true,
  // Detect existing custom entries by our env-key namespace for UI/ACP flows,
  // but merge installs by id+baseUrl so /auth can add another custom model
  // without deleting models from other endpoints or different models on the
  // same endpoint.
  ownsModel: (model) =>
    typeof model.envKey === 'string' &&
    model.envKey.startsWith(CUSTOM_API_KEY_ENV_PREFIX),
  mergeModelsByIdentity: true,
  documentationUrl:
    'https://qwenlm.github.io/qwen-code-docs/en/users/configuration/model-providers/',
  uiGroup: 'custom',
};
