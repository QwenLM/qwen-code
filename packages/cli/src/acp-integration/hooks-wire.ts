/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Hook config -> serve wire shape. Extracted from acpAgent.ts so the agent
 * file stays under its size ratchet.
 *
 * Secret-bearing fields never cross this wire: exec-form `args` are replaced
 * by the placeholder-preserving display text, and command `env` / http
 * `headers` are omitted entirely. The settings loader resolves `${VAR}`
 * inside both. Only the presence of a PATH override informs health checks.
 * The settings-facing hook listing in
 * acpAgent already masks the same two fields via `redactHookSecrets`
 * (restored on write), so omitting them here loses no consumer.
 * Credentials in an http `url` are replaced by a marker.
 */

import type { ServeHookConfig } from '@qwen-code/acp-bridge/status';
import {
  hookBoolean,
  hookFiniteNumber,
  hookShell,
} from '@qwen-code/serve/support/runtime/hook-wire-shape.js';
import { REDACTED_URL_CREDENTIAL } from '@qwen-code/qwen-code-core/extension/redaction.js';
import {
  hasEnvVarReferences,
  interpolateUrl,
  sanitizeHeaderValue,
} from '@qwen-code/qwen-code-core/hooks/envInterpolator.js';
import {
  getHookOriginalStringArray,
  getHookOriginalText,
  getHookResolvedUrlPrefixLength,
  getHookUrlTemplatePrefix,
} from '@qwen-code/qwen-code-core/utils/envVarResolver.js';
import {
  formatCommandHook,
  type HookConfig,
  type HttpHookConfig,
} from '@qwen-code/qwen-code-core/hooks/types.js';

// Locate the authority in the original text so redaction preserves its formatting.
const URL_AUTHORITY =
  // eslint-disable-next-line no-control-regex
  /^([\x00-\x20]*(?:(?:[a-z][a-z\d+.\x00\t\r\n-]*|\$(?:\{\w+\}|\w+)):|\$(?:\{\w+\}|\w+))?[\\/\x00\t\r\n]*)([^\\/?#]*)/i;
const PLACEHOLDERS = /^\$\{\w+\}(?::\$\{\w+\})?$/;
const HOST_PLACEHOLDERS = /^\$(?:\{\w+\}|\w+)(?::(?:\d+|\$(?:\{\w+\}|\w+)))?$/;

function parsedUrlHasCredentials(url: string): boolean | undefined {
  try {
    const { protocol, username, password } = new URL(sanitizeHeaderValue(url));
    if (username || password) return true;
    return protocol === 'http:' || protocol === 'https:' ? false : undefined;
  } catch {
    return undefined;
  }
}

export function hasUrlCredentials(url: string): boolean {
  return parsedUrlHasCredentials(url) === true;
}

function redactHookUrl(url: string, config: HttpHookConfig): string {
  const allowedEnvVars = Array.isArray(config.allowedEnvVars)
    ? config.allowedEnvVars
    : [];
  const runtimeUrl =
    typeof config.url === 'string' && hasEnvVarReferences(config.url)
      ? interpolateUrl(config.url, allowedEnvVars)
      : config.url;
  const configuredCredentials = parsedUrlHasCredentials(config.url);
  // Interpolation can move an apparent userinfo separator into the path.
  const hasCredentials =
    runtimeUrl === config.url ||
    (configuredCredentials === true &&
      URL_AUTHORITY.exec(runtimeUrl)?.[2]?.includes('@'))
      ? configuredCredentials
      : (parsedUrlHasCredentials(runtimeUrl) ?? configuredCredentials);
  if (hasCredentials === false) return url;

  const templatePrefix = getHookUrlTemplatePrefix(url);
  const resolvedPrefixLength = getHookResolvedUrlPrefixLength(config);
  const templateDelimiter = templatePrefix
    ? url.charAt(templatePrefix.length)
    : '';
  // A literal delimiter keeps the suffix outside a complete base URL's authority.
  if (hasCredentials && templatePrefix && /[/?#]/.test(templateDelimiter)) {
    const base =
      url === config.url
        ? templatePrefix
        : resolvedPrefixLength !== undefined &&
            config.url[resolvedPrefixLength] === templateDelimiter
          ? config.url.slice(0, resolvedPrefixLength)
          : undefined;
    if (base !== undefined) {
      const expandedBase = interpolateUrl(base, allowedEnvVars);
      if (
        /^https?:/i.test(expandedBase.trimStart()) &&
        hasUrlCredentials(expandedBase)
      ) {
        return url;
      }
    }
  }

  const [, prefix = '', authority = ''] = URL_AUTHORITY.exec(url) ?? [];
  const at = authority.lastIndexOf('@');
  const userinfo = at < 0 ? authority : authority.slice(0, at);
  const host = authority.slice(at + 1);
  const placeholderUserinfo = PLACEHOLDERS.test(userinfo);
  // A fully templated authority has no literal credentials to conceal.
  if (at >= 0 && placeholderUserinfo && HOST_PLACEHOLDERS.test(host)) {
    return url;
  }
  if (at < 0) {
    if (!hasCredentials) return url;
    const suffix = url.slice(prefix.length + authority.length);
    // Expansion can supply the separators, leaving no reliable userinfo span.
    if (suffix.includes('@') || hasEnvVarReferences(suffix)) {
      return REDACTED_URL_CREDENTIAL;
    }
  } else if (hasCredentials && hasEnvVarReferences(host)) {
    // Expansion after the last literal @ can extend the userinfo past it.
    const parts = authority.split('@').length;
    const hostParts = host.split(/\$(?:\{[^}]+\}|\w+)/);
    const hostPrefix = hostParts[0] ?? '';
    const [, configuredPrefix = '', configuredAuthority = ''] =
      URL_AUTHORITY.exec(config.url) ?? [];
    const configuredAt = configuredAuthority.lastIndexOf('@');
    // With a fixed scheme, the userinfo's literal colon precedes its separator.
    const searchStart =
      placeholderUserinfo &&
      userinfo.includes(':') &&
      /^https?:\/\//i.test(prefix)
        ? configuredAuthority.indexOf(':') + 1
        : 0;
    const originalAtInConfiguredAuthority =
      templatePrefix?.length === prefix.length + at + 1 &&
      resolvedPrefixLength !== undefined
        ? resolvedPrefixLength - configuredPrefix.length - 1
        : configuredAuthority.indexOf(`@${hostPrefix}`, searchStart);
    const configuredHost =
      url === config.url
        ? host
        : configuredAt >= 0 && originalAtInConfiguredAuthority === configuredAt
          ? config.url.slice(configuredPrefix.length + configuredAt + 1)
          : undefined;
    const runtimeHost =
      configuredHost === undefined
        ? undefined
        : interpolateUrl(configuredHost, allowedEnvVars).split(/[\\/?#]/, 1)[0];
    if (
      [config.url, runtimeUrl].some((expanded) => {
        const expandedAuthority =
          URL_AUTHORITY.exec(sanitizeHeaderValue(expanded))?.[2] ?? '';
        if (expandedAuthority.split('@').length <= parts) return false;
        if (!placeholderUserinfo) return true;
        if (runtimeHost !== undefined) return runtimeHost.includes('@');
        if (expanded !== config.url) return true;

        // Only literal pieces before the last host variable can turn into userinfo.
        const expandedUserinfo = expandedAuthority.slice(
          0,
          expandedAuthority.lastIndexOf('@'),
        );
        return hostParts
          .slice(0, -1)
          .map(sanitizeHeaderValue)
          .some((part) => part !== '' && expandedUserinfo.includes(part));
      })
    ) {
      return REDACTED_URL_CREDENTIAL;
    }
  }
  return !userinfo || placeholderUserinfo
    ? url
    : `${prefix}${REDACTED_URL_CREDENTIAL}${url.slice(prefix.length + userinfo.length)}`;
}

function displayHookText(
  config: HookConfig,
  field: string,
  fallback: unknown,
): string | undefined {
  const original = getHookOriginalText(config, field);
  if (original !== undefined) return original;
  return typeof fallback === 'string' ? fallback : undefined;
}

function literalStringArray(
  config: HookConfig,
  field: string,
  fallback: unknown,
): string[] | undefined {
  const original = getHookOriginalStringArray(config, field);
  if (original !== undefined) return original;
  if (!Array.isArray(fallback)) return undefined;
  const list: unknown[] = fallback;
  return list.every((item) => typeof item === 'string')
    ? (list as string[])
    : undefined;
}

// Keep optional fields absent: presence alone can signal exec-form to callers.
function definedFields<T extends Record<string, unknown>>(
  fields: T,
): Partial<T> {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  ) as Partial<T>;
}

export function serializeHookConfig(config: HookConfig): ServeHookConfig {
  switch (config.type) {
    case 'command': {
      const command = displayHookText(
        config,
        'command',
        'commandForDisplay' in config
          ? config.commandForDisplay
          : config.command,
      );
      const args = literalStringArray(
        config,
        'args',
        'argsForDisplay' in config ? config.argsForDisplay : config.args,
      );
      return {
        type: 'command',
        command: command ?? '',
        ...definedFields({
          commandText:
            command !== undefined && args !== undefined
              ? formatCommandHook({ ...config, command, args })
              : undefined,
          hasCustomPath:
            config.env &&
            typeof config.env === 'object' &&
            Object.keys(config.env).some((key) =>
              process.platform === 'win32'
                ? /^path$/i.test(key)
                : key === 'PATH',
            )
              ? true
              : undefined,
          name: displayHookText(config, 'name', config.name),
          description: displayHookText(
            config,
            'description',
            config.description,
          ),
          timeout: hookFiniteNumber(config.timeout),
          async: hookBoolean(config.async),
          shell: hookShell(config.shell),
          requiresCheckout: hookBoolean(config.requiresCheckout),
          statusMessage: displayHookText(
            config,
            'statusMessage',
            config.statusMessage,
          ),
        }),
      };
    }
    case 'http': {
      const { urlForDisplay } = config as typeof config & {
        urlForDisplay?: unknown;
      };
      return {
        type: 'http',
        url: redactHookUrl(
          displayHookText(
            config,
            'url',
            typeof urlForDisplay === 'string' ? urlForDisplay : config.url,
          ) ?? '',
          config,
        ),
        ...definedFields({
          name: displayHookText(config, 'name', config.name),
          description: displayHookText(
            config,
            'description',
            config.description,
          ),
          timeout: hookFiniteNumber(config.timeout),
          allowedEnvVars: literalStringArray(
            config,
            'allowedEnvVars',
            config.allowedEnvVars,
          ),
          if: displayHookText(config, 'if', config.if),
          statusMessage: displayHookText(
            config,
            'statusMessage',
            config.statusMessage,
          ),
          once: hookBoolean(config.once),
        }),
      };
    }
    case 'function':
      return {
        type: 'function',
        ...definedFields({
          id: displayHookText(config, 'id', config.id),
          name: displayHookText(config, 'name', config.name),
          description: displayHookText(
            config,
            'description',
            config.description,
          ),
          timeout: hookFiniteNumber(config.timeout),
          errorMessage: displayHookText(
            config,
            'errorMessage',
            config.errorMessage,
          ),
          statusMessage: displayHookText(
            config,
            'statusMessage',
            config.statusMessage,
          ),
        }),
      };
    case 'prompt': {
      const { promptForDisplay } = config as typeof config & {
        promptForDisplay?: unknown;
      };
      return {
        type: 'prompt',
        prompt:
          displayHookText(
            config,
            'prompt',
            typeof promptForDisplay === 'string'
              ? promptForDisplay
              : config.prompt,
          ) ?? '',
        ...definedFields({
          name: displayHookText(config, 'name', config.name),
          description: displayHookText(
            config,
            'description',
            config.description,
          ),
          timeout: hookFiniteNumber(config.timeout),
          model: displayHookText(config, 'model', config.model),
          statusMessage: displayHookText(
            config,
            'statusMessage',
            config.statusMessage,
          ),
        }),
      };
    }
    default:
      return { type: 'unknown' };
  }
}
