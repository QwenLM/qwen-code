/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MCPServerConfig } from '../config/mcp-server-config.js';
import { isInternalSecretEnvVar } from '../utils/sanitize-child-env.js';

const VALID_ENV_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function isBlockedMcpEnvVar(varName: string): boolean {
  const upper = varName.toUpperCase();
  return (
    upper === 'SESSION_ID' ||
    upper === 'QWEN_CODE_SESSION_ID' ||
    isInternalSecretEnvVar(varName)
  );
}

/**
 * Resolves one balanced `${...}` slice. `content` is the text between `${` and
 * its matching `}`; `whole` is the full `${...}` slice. Unsupported shapes
 * (nested placeholders, invalid/blocked names) are returned verbatim as `whole`
 * so they stay intact by construction rather than being truncated.
 */
function expandOnePlaceholder(
  content: string,
  whole: string,
  sourceEnv: NodeJS.ProcessEnv,
): string {
  // A default that opens another placeholder is unsupported: keep the whole
  // slice verbatim (single-pass, no recursion).
  if (content.includes('${')) {
    return whole;
  }

  const sepIdx = content.indexOf(':-');
  const hasDefault = sepIdx !== -1;
  const varName = hasDefault ? content.slice(0, sepIdx) : content;

  if (!VALID_ENV_VAR_NAME.test(varName) || isBlockedMcpEnvVar(varName)) {
    return whole;
  }

  const envValue = Object.prototype.hasOwnProperty.call(sourceEnv, varName)
    ? sourceEnv[varName]
    : undefined;

  if (hasDefault) {
    return typeof envValue === 'string' && envValue !== ''
      ? envValue
      : content.slice(sepIdx + 2);
  }

  return typeof envValue === 'string' ? envValue : whole;
}

/**
 * Expands `${VAR}` and `${VAR:-default}` placeholders in a single pass.
 *
 * Semantics:
 * - Only `${VAR}` and `${VAR:-default}` are recognized; bare `$VAR` and `%VAR%`
 *   are preserved verbatim.
 * - `${VAR:-default}` follows POSIX `:-` semantics: substitutes `default` when
 *   `VAR` is unset (`undefined`) OR empty (`""`), and uses `env[VAR]` when it
 *   is a non-empty string.
 * - `${VAR}` substitutes `env[VAR]` whenever `VAR` is defined (including `""`),
 *   and preserves the literal `${VAR}` placeholder when unset.
 * - Internal secret env vars (`isInternalSecretEnvVar`) and session identifiers
 *   (`SESSION_ID`, `QWEN_CODE_SESSION_ID`, case-insensitive) are never resolved
 *   or substituted even when `:-default` is supplied; their literal placeholder
 *   is preserved intact.
 * - Single-pass only: expanded values and defaults are never re-expanded.
 * - Placeholders are located by a brace-balanced scan (not a `[^}]+` regex), so
 *   a default containing literal braces (`${CFG:-{"mode":"strict"}}`) resolves
 *   cleanly and any unsupported shape (e.g. a nested `${...}` anywhere in the
 *   default) is preserved whole instead of leaking a stray brace.
 */
export function expandMcpEnvString(
  value: string,
  env?: NodeJS.ProcessEnv,
): string {
  if (!value || !value.includes('${')) {
    return value;
  }

  const sourceEnv = env ?? process.env;
  let result = '';
  let i = 0;
  while (i < value.length) {
    const start = value.indexOf('${', i);
    if (start === -1) {
      result += value.slice(i);
      break;
    }
    result += value.slice(i, start);

    // Walk from the opening `${` to its matching `}`, counting nested braces.
    let depth = 1;
    let j = start + 2;
    while (j < value.length && depth > 0) {
      const ch = value[j];
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      j++;
    }
    if (depth !== 0) {
      // Unclosed placeholder: preserve the remainder verbatim.
      result += value.slice(start);
      break;
    }

    const whole = value.slice(start, j);
    const content = value.slice(start + 2, j - 1);
    result += expandOnePlaceholder(content, whole, sourceEnv);
    i = j;
  }
  return result;
}

function expandStringRecord(
  record: Record<string, string>,
  env?: NodeJS.ProcessEnv,
): { value: Record<string, string>; changed: boolean } {
  let changed = false;
  const entries: Array<[string, string]> = [];
  for (const [key, rawValue] of Object.entries(record)) {
    const expanded =
      typeof rawValue === 'string'
        ? expandMcpEnvString(rawValue, env)
        : rawValue;
    if (expanded !== rawValue) {
      changed = true;
    }
    entries.push([key, expanded]);
  }
  return changed
    ? { value: Object.fromEntries(entries), changed: true }
    : { value: record, changed: false };
}

/**
 * Expands environment variable placeholders in allowlisted execution/connection
 * fields of an approved project-scoped (`.mcp.json`) MCP server config.
 *
 * Non-project configs are returned unchanged. This is NOT because every other
 * scope is fully resolved at load: `utils/envVarResolver.ts` only recognises
 * `$VAR` / `${VAR}`, so a workspace-scoped server keeps a literal
 * `${VAR:-default}` after load. That is a pre-existing limitation outside this
 * PR's project `.mcp.json` scope; `envVarResolver.ts` is deliberately left
 * unchanged because it also rewrites shell hook commands at load time.
 *
 * The allowlist covers command/args/env/cwd/url/httpUrl/tcp/headers. OAuth
 * credential/endpoint fields (`oauth.clientId`, `clientSecret`, `tokenUrl`, ...)
 * and `targetAudience`/`targetServiceAccount` are execution config too, but
 * their expansion is deliberately deferred to the separate oauth-* workstream;
 * they are NOT expanded here and are not "metadata".
 *
 * Callers MUST enforce the #4615 approval gate (and workspace trust / admission
 * lists) BEFORE invoking this function so unapproved or refused `.mcp.json`
 * entries never read host `process.env`.
 */
export function resolveProjectMcpServerEnvVars(
  config: MCPServerConfig,
  env?: NodeJS.ProcessEnv,
): MCPServerConfig {
  if (config.scope !== 'project') {
    return config;
  }

  let changed = false;

  const command =
    typeof config.command === 'string'
      ? expandMcpEnvString(config.command, env)
      : config.command;
  if (command !== config.command) changed = true;

  let args = config.args;
  if (Array.isArray(config.args)) {
    let argsChanged = false;
    const nextArgs = config.args.map((arg) => {
      if (typeof arg !== 'string') return arg;
      const expanded = expandMcpEnvString(arg, env);
      if (expanded !== arg) argsChanged = true;
      return expanded;
    });
    if (argsChanged) {
      args = nextArgs;
      changed = true;
    }
  }

  let serverEnv = config.env;
  if (config.env && typeof config.env === 'object') {
    const res = expandStringRecord(config.env, env);
    if (res.changed) {
      serverEnv = res.value;
      changed = true;
    }
  }

  const cwd =
    typeof config.cwd === 'string'
      ? expandMcpEnvString(config.cwd, env)
      : config.cwd;
  if (cwd !== config.cwd) changed = true;

  const url =
    typeof config.url === 'string'
      ? expandMcpEnvString(config.url, env)
      : config.url;
  if (url !== config.url) changed = true;

  const httpUrl =
    typeof config.httpUrl === 'string'
      ? expandMcpEnvString(config.httpUrl, env)
      : config.httpUrl;
  if (httpUrl !== config.httpUrl) changed = true;

  // `tcp` is the WebSocket connection URL field on MCPServerConfig.
  // createTransport does not yet construct a WS transport, but the field is
  // passed through normalizeClaudeMcpServer and mapped by mcpTransportOf, so
  // expand it alongside url/httpUrl to keep all connection URL fields consistent.
  const tcp =
    typeof config.tcp === 'string'
      ? expandMcpEnvString(config.tcp, env)
      : config.tcp;
  if (tcp !== config.tcp) changed = true;

  let headers = config.headers;
  if (config.headers && typeof config.headers === 'object') {
    const res = expandStringRecord(config.headers, env);
    if (res.changed) {
      headers = res.value;
      changed = true;
    }
  }

  if (!changed) {
    return config;
  }

  return {
    ...config,
    ...(command !== undefined && { command }),
    ...(args !== undefined && { args }),
    ...(serverEnv !== undefined && { env: serverEnv }),
    ...(cwd !== undefined && { cwd }),
    ...(url !== undefined && { url }),
    ...(httpUrl !== undefined && { httpUrl }),
    ...(tcp !== undefined && { tcp }),
    ...(headers !== undefined && { headers }),
  };
}
