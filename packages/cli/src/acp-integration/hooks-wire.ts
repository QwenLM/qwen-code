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
  formatCommandHook,
  type HookConfig,
} from '@qwen-code/qwen-code-core/hooks/types.js';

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
        ...(config.name !== undefined ? { name: config.name } : {}),
        ...(config.description !== undefined
          ? { description: config.description }
          : {}),
        ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
        ...(config.async !== undefined ? { async: config.async } : {}),
        ...(config.shell ? { shell: config.shell } : {}),
        ...(config.statusMessage !== undefined
          ? { statusMessage: config.statusMessage }
          : {}),
      };
    }
    case 'http': {
      const { urlForDisplay } = config as typeof config & {
        urlForDisplay?: unknown;
      };
      return {
        type: 'http',
        url: typeof urlForDisplay === 'string' ? urlForDisplay : config.url,
        ...(config.name !== undefined ? { name: config.name } : {}),
        ...(config.description !== undefined
          ? { description: config.description }
          : {}),
        ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
        ...(config.allowedEnvVars
          ? { allowedEnvVars: config.allowedEnvVars }
          : {}),
        ...(config.if !== undefined ? { if: config.if } : {}),
        ...(config.statusMessage !== undefined
          ? { statusMessage: config.statusMessage }
          : {}),
        ...(config.once !== undefined ? { once: config.once } : {}),
      };
    }
    case 'function':
      return {
        type: 'function',
        ...(config.id !== undefined ? { id: config.id } : {}),
        ...(config.name !== undefined ? { name: config.name } : {}),
        ...(config.description !== undefined
          ? { description: config.description }
          : {}),
        ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
        ...(config.errorMessage !== undefined
          ? { errorMessage: config.errorMessage }
          : {}),
        ...(config.statusMessage !== undefined
          ? { statusMessage: config.statusMessage }
          : {}),
      };
    case 'prompt': {
      const { promptForDisplay } = config as typeof config & {
        promptForDisplay?: unknown;
      };
      return {
        type: 'prompt',
        prompt:
          typeof promptForDisplay === 'string'
            ? promptForDisplay
            : config.prompt,
        ...(config.name !== undefined ? { name: config.name } : {}),
        ...(config.description !== undefined
          ? { description: config.description }
          : {}),
        ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
        ...(config.model ? { model: config.model } : {}),
        ...(config.statusMessage !== undefined
          ? { statusMessage: config.statusMessage }
          : {}),
      };
    }
    default:
      return { type: (config as { type: string }).type };
  }
}
