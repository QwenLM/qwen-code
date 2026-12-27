/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MCPServerConfig } from '../config/mcp-server-config.js';
import { isInternalSecretEnvVar } from '../utils/sanitize-child-env.js';

// Fail-closed placeholder grammar: a plain NAME, optionally followed by
// `:-default`. The default may not contain braces, brackets, or quotes — any
// such shape (nested `${...}`, brace-bearing JSON, quoted text that could hide
// a `}`) is unsupported and preserved verbatim rather than parsed. `$` alone is
// allowed (replacement metacharacters like `$&`/`$$`); because `{` is excluded,
// a nested `${` can never appear in an accepted default. Combined with the
// brace-balanced scan below, this keeps the matcher decidable and quote-safe.
const PLACEHOLDER_GRAMMAR = /^([A-Za-z_][A-Za-z0-9_]*)(?::-([^{}[\]"']*))?$/;

// Source provenance filter injected by the CLI (core cannot import the CLI
// environment module). When set, a variable whose value is file-sourced (repo
// `.env` / `settings.env`) is NOT expanded into an approved server config: the
// approval hash binds the raw template, so a repository must not be able to
// decide an approved server's effective command/url/headers by editing `.env`.
// Operator-exported variables keep their rotation-stability behaviour.
let envSourceAllowed: ((key: string) => boolean) | undefined;

/**
 * Registers the env-source provenance filter consulted during expansion. The
 * CLI wires this to `(key) => !isWorkspaceSourcedEnvKey(key)` so workspace-
 * sourced (repo `.env` / workspace `settings.env`) values stay literal (fail
 * closed, visibly) while operator-exported and home-level values expand.
 * Pass `undefined` to clear (tests).
 */
export function setMcpEnvSourceFilter(
  filter: ((key: string) => boolean) | undefined,
): void {
  envSourceAllowed = filter;
}

function isBlockedMcpEnvVar(varName: string): boolean {
  const upper = varName.toUpperCase();
  return (
    upper === 'SESSION_ID' ||
    upper === 'QWEN_CODE_SESSION_ID' ||
    isInternalSecretEnvVar(varName)
  );
}

/**
 * Resolves one `${...}` slice terminated at the first `}`. `content` is the text
 * between `${` and that `}`; `whole` is the full slice. Only slices matching the
 * fail-closed grammar are expanded; everything else (unsupported default,
 * invalid/blocked name, file-sourced variable) is returned verbatim as `whole`,
 * so unsupported shapes stay intact by construction instead of being truncated.
 */
function expandOnePlaceholder(
  content: string,
  whole: string,
  sourceEnv: NodeJS.ProcessEnv,
  onSubstitute?: (value: string) => void,
): string {
  const match = PLACEHOLDER_GRAMMAR.exec(content);
  if (!match) {
    return whole;
  }
  const varName = match[1];
  const hasDefault = match[2] !== undefined;

  // Blocked-name and source checks stay ahead of any env read.
  if (isBlockedMcpEnvVar(varName)) {
    return whole;
  }
  if (envSourceAllowed && !envSourceAllowed(varName)) {
    return whole;
  }

  const envValue = Object.prototype.hasOwnProperty.call(sourceEnv, varName)
    ? sourceEnv[varName]
    : undefined;

  const resolvedFromEnv =
    typeof envValue === 'string' && (!hasDefault || envValue !== '')
      ? envValue
      : undefined;
  if (resolvedFromEnv !== undefined) {
    if (resolvedFromEnv !== whole) {
      onSubstitute?.(resolvedFromEnv);
    }
    return resolvedFromEnv;
  }
  return hasDefault ? match[2] : whole;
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
 * - Fail-closed grammar over a brace-balanced scan: the scanner walks from `${`
 *   to its matching `}` (counting nested braces) so a nested default is captured
 *   whole, then expands the slice only if its content is a plain `NAME` or
 *   `NAME:-default` whose default contains no brace, bracket, or quote. Any other
 *   shape (nested `${...}`, brace-bearing JSON, quoted text) is preserved whole.
 *   A quoted `}` may end the scan early, but the truncated content then fails the
 *   grammar (it carries a quote/bracket) and that slice is kept verbatim; the
 *   scan resumes after its `}`, so a later independent `${...}` in the tail still
 *   expands while the truncated slice is never partially rewritten.
 */
export function expandMcpEnvString(
  value: string,
  env?: NodeJS.ProcessEnv,
  onSubstitute?: (value: string) => void,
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

    // Walk from the opening `${` to its matching `}`, counting nested braces so
    // a nested default (`${A:-${B}}`) is captured as one whole slice.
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
    result += expandOnePlaceholder(content, whole, sourceEnv, onSubstitute);
    i = j;
  }
  return result;
}

function expandStringRecord(
  record: Record<string, string>,
  env?: NodeJS.ProcessEnv,
  onSubstitute?: (value: string) => void,
): { value: Record<string, string>; changed: boolean } {
  let changed = false;
  const entries: Array<[string, string]> = [];
  for (const [key, rawValue] of Object.entries(record)) {
    const expanded =
      typeof rawValue === 'string'
        ? expandMcpEnvString(rawValue, env, onSubstitute)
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

// Substitution values captured at expansion time, keyed by the returned config
// so collectExpandedMcpSecretValues can recover embedded values (e.g. the token
// inside `Bearer ${TOKEN}`) without re-reading process.env later.
const expandedSubstitutionSecrets = new WeakMap<MCPServerConfig, string[]>();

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
  const substitutions = new Set<string>();
  const collect = (value: string): void => {
    if (value.length > 0) substitutions.add(value);
  };

  const command =
    typeof config.command === 'string'
      ? expandMcpEnvString(config.command, env, collect)
      : config.command;
  if (command !== config.command) changed = true;

  let args = config.args;
  if (Array.isArray(config.args)) {
    let argsChanged = false;
    const nextArgs = config.args.map((arg) => {
      if (typeof arg !== 'string') return arg;
      const expanded = expandMcpEnvString(arg, env, collect);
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
    const res = expandStringRecord(config.env, env, collect);
    if (res.changed) {
      serverEnv = res.value;
      changed = true;
    }
  }

  const cwd =
    typeof config.cwd === 'string'
      ? expandMcpEnvString(config.cwd, env, collect)
      : config.cwd;
  if (cwd !== config.cwd) changed = true;

  const url =
    typeof config.url === 'string'
      ? expandMcpEnvString(config.url, env, collect)
      : config.url;
  if (url !== config.url) changed = true;

  const httpUrl =
    typeof config.httpUrl === 'string'
      ? expandMcpEnvString(config.httpUrl, env, collect)
      : config.httpUrl;
  if (httpUrl !== config.httpUrl) changed = true;

  // `tcp` is the WebSocket connection URL field on MCPServerConfig.
  // createTransport does not yet construct a WS transport, but the field is
  // passed through normalizeClaudeMcpServer and mapped by mcpTransportOf, so
  // expand it alongside url/httpUrl to keep all connection URL fields consistent.
  const tcp =
    typeof config.tcp === 'string'
      ? expandMcpEnvString(config.tcp, env, collect)
      : config.tcp;
  if (tcp !== config.tcp) changed = true;

  let headers = config.headers;
  if (config.headers && typeof config.headers === 'object') {
    const res = expandStringRecord(config.headers, env, collect);
    if (res.changed) {
      headers = res.value;
      changed = true;
    }
  }

  if (!changed) {
    return config;
  }

  const result = {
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
  if (substitutions.size > 0) {
    expandedSubstitutionSecrets.set(result, [...substitutions]);
  }
  return result;
}

function isWholeSinglePlaceholder(value: unknown): boolean {
  if (typeof value !== 'string' || !value.startsWith('${')) return false;
  let depth = 1;
  let j = 2;
  while (j < value.length && depth > 0) {
    const ch = value[j];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    j++;
  }
  return depth === 0 && j === value.length;
}

/**
 * Values post-approval expansion resolved into a server's execution /
 * connection fields. Only values that changed from the authored template are
 * secrets: record them so a failure message echoing the child's argv/env can be
 * scrubbed before any surface reads it. `expanded` must be the object returned
 * by `resolveProjectMcpServerEnvVars` for `original` so the per-substitution
 * values (embedded placeholder tokens) captured at expansion time are included.
 */
export function collectExpandedMcpSecretValues(
  original: MCPServerConfig,
  expanded: MCPServerConfig,
): string[] {
  const secrets = new Set<string>();
  const addIfChanged = (before: unknown, after: unknown): void => {
    if (typeof after === 'string' && after.length > 0 && after !== before) {
      // A field that is exactly one placeholder falling back to its literal
      // default has no env-supplied secret to register (env substitutions are
      // captured separately); registering the default would over-redact.
      if (isWholeSinglePlaceholder(before)) return;
      secrets.add(after);
    }
  };
  for (const field of ['command', 'cwd', 'url', 'httpUrl', 'tcp'] as const) {
    addIfChanged(original[field], expanded[field]);
  }
  const originalArgs = Array.isArray(original.args) ? original.args : [];
  if (Array.isArray(expanded.args)) {
    expanded.args.forEach((arg, index) =>
      addIfChanged(originalArgs[index], arg),
    );
  }
  for (const field of ['env', 'headers'] as const) {
    const before = original[field];
    const after = expanded[field];
    if (after && typeof after === 'object') {
      for (const [key, value] of Object.entries(after)) {
        const beforeValue =
          before && typeof before === 'object'
            ? (before as Record<string, string>)[key]
            : undefined;
        addIfChanged(beforeValue, value);
      }
    }
  }
  // Embedded placeholders (e.g. `Bearer ${TOKEN}`) must also register the bare
  // substituted values so a child echoing only the token is still scrubbed.
  for (const value of expandedSubstitutionSecrets.get(expanded) ?? []) {
    secrets.add(value);
  }
  return [...secrets];
}
