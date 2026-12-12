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
 */

import type { ServeHookConfig } from '@qwen-code/acp-bridge/status';
import {
  getHookOriginalStringArray,
  getHookOriginalText,
} from '@qwen-code/qwen-code-core/utils/envVarResolver.js';
import {
  formatCommandHook,
  type HookConfig,
} from '@qwen-code/qwen-code-core/hooks/types.js';

function displayHookText(
  config: HookConfig,
  field: string,
  fallback: string | undefined,
): string | undefined {
  return getHookOriginalText(config, field) ?? fallback;
}

export function serializeHookConfig(config: HookConfig): ServeHookConfig {
  switch (config.type) {
    case 'command': {
      const command =
        'commandForDisplay' in config &&
        typeof config.commandForDisplay === 'string'
          ? config.commandForDisplay
          : config.command;
      return {
        type: 'command',
        command,
        ...(config.env &&
        Object.keys(config.env).some((key) =>
          process.platform === 'win32' ? /^path$/i.test(key) : key === 'PATH',
        )
          ? { hasCustomPath: true }
          : {}),
        // Raw exec-form args can carry resolved secrets; the wire carries
        // only the redacted display text (argsForDisplay preferred).
        ...(config.args !== undefined
          ? { commandText: formatCommandHook({ ...config, command }) }
          : {}),
        ...(displayHookText(config, 'name', config.name) !== undefined
          ? { name: displayHookText(config, 'name', config.name) }
          : {}),
        ...(displayHookText(config, 'description', config.description) !==
        undefined
          ? {
              description: displayHookText(
                config,
                'description',
                config.description,
              ),
            }
          : {}),
        ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
        ...(config.async !== undefined ? { async: config.async } : {}),
        ...(config.shell ? { shell: config.shell } : {}),
        ...(displayHookText(config, 'statusMessage', config.statusMessage) !==
        undefined
          ? {
              statusMessage: displayHookText(
                config,
                'statusMessage',
                config.statusMessage,
              ),
            }
          : {}),
      };
    }
    case 'http': {
      const { urlForDisplay } = config as typeof config & {
        urlForDisplay?: unknown;
      };
      return {
        type: 'http',
        url:
          getHookOriginalText(config, 'url') ??
          (typeof urlForDisplay === 'string' ? urlForDisplay : config.url),
        ...(displayHookText(config, 'name', config.name) !== undefined
          ? { name: displayHookText(config, 'name', config.name) }
          : {}),
        ...(displayHookText(config, 'description', config.description) !==
        undefined
          ? {
              description: displayHookText(
                config,
                'description',
                config.description,
              ),
            }
          : {}),
        ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
        ...(getHookOriginalStringArray(config, 'allowedEnvVars') !== undefined
          ? {
              allowedEnvVars: getHookOriginalStringArray(
                config,
                'allowedEnvVars',
              ),
            }
          : config.allowedEnvVars
            ? { allowedEnvVars: config.allowedEnvVars }
            : {}),
        ...(displayHookText(config, 'if', config.if) !== undefined
          ? { if: displayHookText(config, 'if', config.if) }
          : {}),
        ...(displayHookText(config, 'statusMessage', config.statusMessage) !==
        undefined
          ? {
              statusMessage: displayHookText(
                config,
                'statusMessage',
                config.statusMessage,
              ),
            }
          : {}),
        ...(config.once !== undefined ? { once: config.once } : {}),
      };
    }
    case 'function':
      return {
        type: 'function',
        ...(displayHookText(config, 'id', config.id) !== undefined
          ? { id: displayHookText(config, 'id', config.id) }
          : {}),
        ...(displayHookText(config, 'name', config.name) !== undefined
          ? { name: displayHookText(config, 'name', config.name) }
          : {}),
        ...(displayHookText(config, 'description', config.description) !==
        undefined
          ? {
              description: displayHookText(
                config,
                'description',
                config.description,
              ),
            }
          : {}),
        ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
        ...(displayHookText(config, 'errorMessage', config.errorMessage) !==
        undefined
          ? {
              errorMessage: displayHookText(
                config,
                'errorMessage',
                config.errorMessage,
              ),
            }
          : {}),
        ...(displayHookText(config, 'statusMessage', config.statusMessage) !==
        undefined
          ? {
              statusMessage: displayHookText(
                config,
                'statusMessage',
                config.statusMessage,
              ),
            }
          : {}),
      };
    case 'prompt': {
      const { promptForDisplay } = config as typeof config & {
        promptForDisplay?: unknown;
      };
      return {
        type: 'prompt',
        prompt:
          getHookOriginalText(config, 'prompt') ??
          (typeof promptForDisplay === 'string'
            ? promptForDisplay
            : config.prompt),
        ...(displayHookText(config, 'name', config.name) !== undefined
          ? { name: displayHookText(config, 'name', config.name) }
          : {}),
        ...(displayHookText(config, 'description', config.description) !==
        undefined
          ? {
              description: displayHookText(
                config,
                'description',
                config.description,
              ),
            }
          : {}),
        ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
        ...(displayHookText(config, 'model', config.model)
          ? { model: displayHookText(config, 'model', config.model) }
          : {}),
        ...(displayHookText(config, 'statusMessage', config.statusMessage) !==
        undefined
          ? {
              statusMessage: displayHookText(
                config,
                'statusMessage',
                config.statusMessage,
              ),
            }
          : {}),
      };
    }
    default:
      return { type: (config as { type: string }).type };
  }
}
