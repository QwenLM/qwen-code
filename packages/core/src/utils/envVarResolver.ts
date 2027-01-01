/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { isInternalSecretEnvVar } from './sanitize-child-env.js';
import {
  EXEC_FORM_PROJECT_DIR_PLACEHOLDER,
  isCommandHookArgs,
} from './exec-hook-config.js';

export interface ResolveEnvVarsOptions {
  /**
   * Whether a variable that `customEnv` does not define is taken from
   * `process.env`. Defaults to true.
   */
  readonly processEnvFallback?: boolean;
  /** Applies exec-form settings semantics to a hooks block. */
  readonly resolveCommandHooks?: boolean;
  /** @internal Leave Qoder command paths for the installed plugin to bind. */
  readonly preserveQoderPluginRoot?: boolean;
}

/**
 * Resolves environment variables in a string.
 * Replaces $VAR_NAME and ${VAR_NAME} with their corresponding environment variable values.
 * If the environment variable is not defined, the original placeholder is preserved.
 *
 * Qwen-internal secrets (see `INTERNAL_SECRET_ENV_VARS`) are never
 * substituted, from `process.env` or from `customEnv`: the settings and
 * extension files this resolves can come from a repository, and a resolved
 * value is baked into hook commands, URLs or MCP configs before child-env
 * sanitization ever applies. Their placeholders are preserved exactly like
 * an unset variable's.
 * Session-ID placeholders are also reserved for per-request custom header
 * expansion, including bare, braced, and case-insensitive spellings.
 *
 * @param value - The string that may contain environment variable placeholders
 * @param customEnv - Variables consulted before `process.env`
 * @param options - Whether `process.env` is consulted at all
 * @returns The string with environment variables resolved
 *
 * @example
 * resolveEnvVarsInString("Token: $API_KEY") // Returns "Token: secret-123"
 * resolveEnvVarsInString("URL: ${BASE_URL}/api") // Returns "URL: https://api.example.com/api"
 * resolveEnvVarsInString("Missing: $UNDEFINED_VAR") // Returns "Missing: $UNDEFINED_VAR"
 */
export function resolveEnvVarsInString(
  value: string,
  customEnv?: Record<string, string>,
  options: ResolveEnvVarsOptions = {},
  preserveHookProjectDir = false,
): string {
  const envVarRegex = /\$(?:(\w+)|{([^}]+)})/g; // Find $VAR_NAME or ${VAR_NAME}
  return value.replace(envVarRegex, (match, varName1, varName2) => {
    const varName = varName1 || varName2;
    const normalizedVarName = varName.toUpperCase();
    if (
      normalizedVarName === 'SESSION_ID' ||
      normalizedVarName === 'QWEN_CODE_SESSION_ID' ||
      isInternalSecretEnvVar(varName) ||
      (preserveHookProjectDir && match.match(EXEC_FORM_PROJECT_DIR_PLACEHOLDER))
    ) {
      return match;
    }
    if (customEnv && typeof customEnv[varName] === 'string') {
      return customEnv[varName];
    }
    if (
      options.processEnvFallback !== false &&
      process &&
      process.env &&
      typeof process.env[varName] === 'string'
    ) {
      return process.env[varName]!;
    }
    return match;
  });
}

export const HOOK_ORIGINAL_VALUES = '__qwenOriginalValues';

export function getHookUrlTemplatePrefix(url: string): string | undefined {
  return /^(?:https?:\/\/\$\{\w+\}(?::\$\{\w+\})?@|\$(?:\{\w+\}|\w+)(?=[/?#]))/i.exec(
    url,
  )?.[0];
}

export function getHookResolvedUrlPrefixLength(
  value: unknown,
): number | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const originals = (value as Record<string, unknown>)[HOOK_ORIGINAL_VALUES];
  if (typeof originals !== 'object' || originals === null) return undefined;
  const length = (originals as Record<string, unknown>)[
    'resolvedUrlPrefixLength'
  ];
  return typeof length === 'number' ? length : undefined;
}

/**
 * Internal, display-only metadata produced by the settings resolver. Callers
 * must not trust it until untrusted input has removed this field.
 */
export function getHookOriginalText(
  value: unknown,
  field: string,
): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const originals = (value as Record<string, unknown>)[HOOK_ORIGINAL_VALUES];
  if (typeof originals !== 'object' || originals === null) return undefined;
  const text = (originals as Record<string, unknown>)[field];
  return typeof text === 'string' ? text : undefined;
}

export function getHookOriginalStringArray(
  value: unknown,
  field: string,
): string[] | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const originals = (value as Record<string, unknown>)[HOOK_ORIGINAL_VALUES];
  if (typeof originals !== 'object' || originals === null) return undefined;
  const text = (originals as Record<string, unknown>)[field];
  return Array.isArray(text) && text.every((item) => typeof item === 'string')
    ? text
    : undefined;
}

/**
 * Recursively resolves environment variables in an object of any type.
 * Handles strings, arrays, nested objects, and preserves other primitive types.
 * Protected against circular references using a WeakSet to track visited objects.
 *
 * @param obj - The object to process for environment variable resolution
 * @returns A new object with environment variables resolved
 *
 * @example
 * const config = {
 *   server: {
 *     host: "$HOST",
 *     port: "${PORT}",
 *     enabled: true,
 *     tags: ["$ENV", "api"]
 *   }
 * };
 * const resolved = resolveEnvVarsInObject(config);
 */
export function resolveEnvVarsInObject<T>(
  obj: T,
  customEnv?: Record<string, string>,
  options: ResolveEnvVarsOptions = {},
): T {
  return resolveEnvVarsInObjectInternal(obj, new WeakSet(), customEnv, options);
}

export function resolveEnvVarsInObjectWithHooks<T extends { hooks?: unknown }>(
  settings: T,
  customEnv?: Record<string, string>,
  options?: ResolveEnvVarsOptions,
): T {
  const { hooks, ...rest } = settings;
  return {
    ...resolveEnvVarsInObject(rest, customEnv, options),
    ...(hooks !== undefined && {
      hooks: resolveEnvVarsInObject(hooks, customEnv, {
        ...options,
        resolveCommandHooks: true,
      }),
    }),
  } as T;
}

/**
 * Internal implementation of resolveEnvVarsInObject with circular reference protection.
 *
 * @param obj - The object to process
 * @param visited - WeakSet to track visited objects and prevent circular references
 * @returns A new object with environment variables resolved
 */
function resolveEnvVarsInObjectInternal<T>(
  obj: T,
  visited: WeakSet<object>,
  customEnv: Record<string, string> | undefined,
  options: ResolveEnvVarsOptions,
): T {
  if (
    obj === null ||
    obj === undefined ||
    typeof obj === 'boolean' ||
    typeof obj === 'number'
  ) {
    return obj;
  }

  if (typeof obj === 'string') {
    return resolveEnvVarsInString(obj, customEnv, options) as unknown as T;
  }

  if (Array.isArray(obj)) {
    // Check for circular reference
    if (visited.has(obj)) {
      // Return a shallow copy to break the cycle
      return [...obj] as unknown as T;
    }

    visited.add(obj);
    const result = obj.map((item) =>
      resolveEnvVarsInObjectInternal(item, visited, customEnv, options),
    ) as unknown as T;
    visited.delete(obj);
    return result;
  }

  if (typeof obj === 'object') {
    // Check for circular reference
    if (visited.has(obj as object)) {
      // Return a shallow copy to break the cycle
      return { ...obj } as T;
    }

    visited.add(obj as object);
    const newObj = { ...obj } as T;
    const raw = obj as Record<string, unknown>;
    if (options.resolveCommandHooks) {
      delete (newObj as Record<string, unknown>)[HOOK_ORIGINAL_VALUES];
    }
    const args = raw['args'];
    const isCommandHook =
      options.resolveCommandHooks &&
      typeof raw['type'] === 'string' &&
      resolveEnvVarsInString(raw['type'], customEnv, options) === 'command';
    const isExecHook = isCommandHook && isCommandHookArgs(args);
    for (const key in newObj) {
      if (Object.prototype.hasOwnProperty.call(newObj, key)) {
        newObj[key] = resolveEnvVarsInObjectInternal(
          newObj[key],
          visited,
          customEnv,
          options,
        );
      }
    }
    if (isCommandHook) {
      const hook = newObj as Record<string, unknown>;
      // Never trust caller-supplied display fields from settings.json; they
      // are synthesized only from the literal command/args below.
      delete hook['commandForDisplay'];
      delete hook['argsForDisplay'];
      const commandEnv = options.preserveQoderPluginRoot
        ? { ...customEnv, QODER_PLUGIN_ROOT: '${QODER_PLUGIN_ROOT}' }
        : customEnv;
      if (typeof raw['command'] === 'string') {
        const resolved = resolveEnvVarsInString(
          raw['command'],
          commandEnv,
          options,
          isExecHook,
        );
        hook['command'] = resolved;
        if (resolved !== raw['command']) {
          hook['commandForDisplay'] = raw['command'];
        }
      }
      if (isExecHook) {
        const expand = (value: string) =>
          resolveEnvVarsInString(value, commandEnv, options, true);
        hook['args'] = args.map(expand);
        hook['argsForDisplay'] = [...args];
      }
    }
    if (options.resolveCommandHooks) {
      const resolvedType =
        typeof raw['type'] === 'string'
          ? resolveEnvVarsInString(raw['type'], customEnv, options)
          : undefined;
      const originals: Record<string, string | string[] | number> = {};
      for (const [type, field, displayField] of [
        ['http', 'url', 'urlForDisplay'],
        ['prompt', 'prompt', 'promptForDisplay'],
      ] as const) {
        if (resolvedType !== type) continue;
        const hook = newObj as Record<string, unknown>;
        delete hook[displayField];
        const literal = raw[field];
        if (typeof literal !== 'string') continue;
        const resolved = resolveEnvVarsInString(literal, customEnv, options);
        hook[field] = resolved;
        if (resolved === literal) continue;
        hook[displayField] = literal;
        if (type === 'http') {
          const prefix = getHookUrlTemplatePrefix(literal);
          if (prefix !== undefined) {
            const expandedPrefix = resolveEnvVarsInString(
              prefix,
              customEnv,
              options,
            );
            originals['resolvedUrlPrefixLength'] = expandedPrefix.length;
          }
        }
      }
      const isHook = ['command', 'http', 'prompt', 'function'].includes(
        resolvedType ?? '',
      );
      // A definition may also carry a sibling `type` key: the loader treats any
      // object with a `hooks` array as a definition, so the matcher literal has
      // to reach the nested hooks regardless of that key.
      const isDefinition = Array.isArray(raw['hooks']);
      if (isHook || isDefinition) {
        for (const [field, resolved] of Object.entries(
          newObj as Record<string, unknown>,
        )) {
          if (
            field === 'type' ||
            field === 'hooks' ||
            field === HOOK_ORIGINAL_VALUES ||
            field.endsWith('ForDisplay')
          ) {
            continue;
          }
          const literal = raw[field];
          if (typeof literal === 'string' && resolved !== literal) {
            originals[field] = literal;
          } else if (
            Array.isArray(literal) &&
            literal.every((item) => typeof item === 'string') &&
            Array.isArray(resolved) &&
            (literal.length !== resolved.length ||
              literal.some((item, index) => item !== resolved[index]))
          ) {
            originals[field] = [...literal];
          }
        }
        if (Object.keys(originals).length > 0) {
          (newObj as Record<string, unknown>)[HOOK_ORIGINAL_VALUES] = originals;
        }
        const matcher = originals['matcher'];
        if (isDefinition && typeof matcher === 'string') {
          const hook = newObj as Record<string, unknown>;
          for (const entry of hook['hooks'] as unknown[]) {
            if (typeof entry !== 'object' || entry === null) continue;
            const config = entry as Record<string, unknown>;
            const existing = config[HOOK_ORIGINAL_VALUES];
            config[HOOK_ORIGINAL_VALUES] = {
              ...(typeof existing === 'object' && existing !== null
                ? existing
                : {}),
              matcher,
            };
          }
        }
      }
    }
    visited.delete(obj as object);
    return newObj;
  }

  return obj;
}
