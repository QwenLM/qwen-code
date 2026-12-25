/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  collectDisabledHookEntries,
  isHookDisabledByList,
} from '@qwen-code/qwen-code-core/hooks/hook-key.js';
import {
  HOOKS_CONFIG_FIELDS,
  HookType,
  type HookDefinition,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type { HookSettingsForConfig } from '@qwen-code/settings/config/hook-settings.js';
import type { MCPServerConfig } from '@qwen-code/qwen-code-core';

const EXTENSION_EMPTINESS_RETRY_DELAYS_MS = [20, 50, 100, 200] as const;

export async function needsExtensionCheckout(
  extensionsDir: string,
  storeDir: string,
): Promise<boolean> {
  const { ExtensionStore } = await import(
    '@qwen-code/qwen-code-core/extension/extension-store.js'
  );
  const store = new ExtensionStore({ extensionsDir, storeDir });
  for (let attempt = 0; ; attempt++) {
    const { status } = await store.inspectEmptiness();
    if (status !== 'unknown') return status !== 'empty';
    const delay = EXTENSION_EMPTINESS_RETRY_DELAYS_MS[attempt];
    if (delay === undefined) return true;
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

export function hasContextFileNameSetting(fileName: unknown): boolean {
  if (typeof fileName === 'string') return fileName.trim().length > 0;
  return (
    Array.isArray(fileName) &&
    fileName.some((name) => typeof name === 'string' && name.trim().length > 0)
  );
}

export function needsStartupHooks({
  systemHooks,
  userHooks,
  projectHooks,
  hooks,
}: HookSettingsForConfig): boolean {
  const operator = collectDisabledHookEntries([systemHooks, userHooks, hooks]);
  const project = collectDisabledHookEntries([projectHooks]);
  for (const [scope, isProject] of [
    [systemHooks, false],
    [userHooks, false],
    [projectHooks, true],
    [hooks, false],
  ] as const) {
    for (const [event, definitions] of Object.entries(scope ?? {})) {
      // ACP materializes before scheduling these hooks, including approval and failure paths.
      if (
        HOOKS_CONFIG_FIELDS.includes(event) ||
        [
          'PreToolUse',
          'PostToolUse',
          'PostToolUseFailure',
          'PostToolBatch',
        ].includes(event)
      )
        continue;
      if (!Array.isArray(definitions)) return true;
      for (const definition of definitions as HookDefinition[]) {
        if (!Array.isArray(definition?.hooks)) return true;
        for (const hook of definition.hooks) {
          if (!hook || typeof hook !== 'object') return true;
          if (hook.type === HookType.Command && hook.requiresCheckout === false)
            continue;
          if ('enabled' in hook && hook.enabled === false) continue;
          if (isHookDisabledByList(hook, event, definition.matcher, operator))
            continue;
          if (
            isProject &&
            isHookDisabledByList(hook, event, definition.matcher, project)
          )
            continue;
          return true;
        }
      }
    }
  }
  return false;
}

const remoteFields = new Set([
  'url',
  'httpUrl',
  'headers',
  'timeout',
  'discoveryTimeoutMs',
  'trust',
  'description',
  'includeTools',
  'excludeTools',
  'scope',
  'alwaysLoadTools',
]);

export function needsMcpCheckout(
  servers: Record<string, MCPServerConfig> | undefined,
): boolean {
  return Object.values(servers ?? {}).some((server) => {
    if (
      !server ||
      Object.entries(server).some(
        ([key, value]) => value !== undefined && !remoteFields.has(key),
      )
    )
      return true;
    const endpoint = server.httpUrl ?? server.url;
    return (
      (server.httpUrl !== undefined && server.url !== undefined) ||
      typeof endpoint !== 'string' ||
      !/^https?:\/\//.test(endpoint) ||
      !URL.canParse(endpoint)
    );
  });
}
