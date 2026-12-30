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
import { mcpServersNeedCheckout } from '@qwen-code/qwen-code-core/config/mcp-checkout.js';
import {
  matchesAnyServerPattern,
  type MCPServerConfig,
} from '@qwen-code/qwen-code-core/config/mcp-server-config.js';

const EXTENSION_EMPTINESS_RETRY_DELAYS_MS = [20, 50, 100, 200] as const;

function isTransientExtensionStoreUnknown(reason: string): boolean {
  return (
    reason === 'the extension store changed while it was read' ||
    reason.startsWith('the extension store could not be read (') ||
    reason === 'extension enablement exists without a store state' ||
    reason === 'the extension store state was replaced incompletely' ||
    reason === 'the extension store is locked' ||
    reason === 'the extension enablement projection needs reconciliation' ||
    reason ===
      'an extension store transaction is in progress or awaits recovery' ||
    reason ===
      'an extension install or removal is in progress or was interrupted'
  );
}

export async function needsExtensionCheckout(
  extensionsDir: string,
  storeDir: string,
): Promise<boolean> {
  const { ExtensionStore } = await import(
    '@qwen-code/qwen-code-core/extension/extension-store.js'
  );
  const store = new ExtensionStore({ extensionsDir, storeDir });
  for (let attempt = 0; ; attempt++) {
    const result = await store.inspectEmptiness();
    if (result.status !== 'unknown') return result.status !== 'empty';
    if (!isTransientExtensionStoreUnknown(result.reason)) return true;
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

export function needsStartupHooks(
  { systemHooks, userHooks, projectHooks, hooks }: HookSettingsForConfig,
  options?: { projectHooksWithheld?: boolean },
): boolean {
  const operator = collectDisabledHookEntries([systemHooks, userHooks, hooks]);
  const project = collectDisabledHookEntries([projectHooks]);
  for (const [scope, isProject] of [
    [systemHooks, false],
    [userHooks, false],
    [projectHooks, true],
    [hooks, false],
  ] as const) {
    if (isProject && options?.projectHooksWithheld) continue;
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
          if (hook.type !== HookType.Command || hook.requiresCheckout === false)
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

export const needsMcpCheckout = mcpServersNeedCheckout;

/**
 * Whether the servers discovery would actually connect require checkout.
 * Excluded, non-allowed and pending-approval entries are skipped by discovery
 * without spawning anything, so they must not force an eager checkout.
 */
export function needsStartupMcpCheckout({
  servers,
  allowed,
  excluded,
  pending,
}: {
  servers: Record<string, MCPServerConfig> | undefined;
  allowed?: ReadonlySet<string>;
  excluded?: ReadonlySet<string>;
  pending?: readonly string[];
}): boolean {
  const allowedPatterns = allowed ? Array.from(allowed) : undefined;
  const excludedPatterns = excluded ? Array.from(excluded) : undefined;
  const pendingNames = new Set(pending ?? []);
  const effective = Object.fromEntries(
    Object.entries(servers ?? {}).filter(([name]) => {
      if (pendingNames.has(name)) return false;
      if (allowedPatterns && !matchesAnyServerPattern(name, allowedPatterns))
        return false;
      if (excludedPatterns && matchesAnyServerPattern(name, excludedPatterns))
        return false;
      return true;
    }),
  );
  return mcpServersNeedCheckout(effective);
}
