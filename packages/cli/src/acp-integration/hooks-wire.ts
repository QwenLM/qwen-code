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
  getHookOriginalStringArray,
  getHookOriginalText,
} from '@qwen-code/qwen-code-core/utils/envVarResolver.js';
import {
  formatCommandHook,
  type HookConfig,
} from '@qwen-code/qwen-code-core/hooks/types.js';

// Matches the text, not a parsed URL: placeholders can make it unparsable.
const URL_CREDENTIALS = /^((?:[^:\\/?#]*:)?[\\/]*)([^\\/?#]*)@/;
const PLACEHOLDERS = /^\$\{\w+\}(?::\$\{\w+\})?$/;

export function hasUrlCredentials(url: string): boolean {
  return URL_CREDENTIALS.test(url);
}

function redactHookUrl(url: string): string {
  return url.replace(URL_CREDENTIALS, (text, start: string, value: string) =>
    PLACEHOLDERS.test(value) ? text : `${start}${REDACTED_URL_CREDENTIAL}@`,
  );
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
