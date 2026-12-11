/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { HookType, type HookConfig, type HookEventName } from './types.js';

/**
 * Stable cross-restart identity of a configured hook, for persistent
 * per-hook disable entries (`hooks.disabled`). Unlike the in-memory registry
 * identity it does not depend on a `name` being present: unnamed hooks — the
 * common shape of externally injected settings — are addressed by a hash of
 * their execution-relevant configuration.
 *
 * Format: `v1:<eventName>:<matcher || '*'>:<sha256(canonicalJson)[0..16]>`.
 * The canonical JSON covers only the fields that decide what the hook does,
 * so cosmetic edits (description, statusMessage) keep the same key while a
 * changed command, args, url, prompt or function id produces a new one.
 */
export function computeHookKey(
  config: HookConfig,
  eventName: HookEventName | string,
  matcher?: string,
): string {
  const digest = createHash('sha256')
    .update(canonicalHookJson(config))
    .digest('hex')
    .slice(0, 16);
  return `v1:${eventName}:${matcher || '*'}:${digest}`;
}

/**
 * Whether a `hooks.disabled` entry addresses this hook: an entry matches
 * either the stable hook key or the hook's non-empty `name`.
 */
export function isHookDisabledByList(
  config: HookConfig,
  eventName: HookEventName | string,
  matcher: string | undefined,
  disabled: ReadonlySet<string>,
): boolean {
  if (disabled.size === 0) return false;
  if (config.name && disabled.has(config.name)) return true;
  return disabled.has(computeHookKey(config, eventName, matcher));
}

function canonicalHookJson(config: HookConfig): string {
  switch (config.type) {
    case HookType.Command:
      return JSON.stringify(
        Array.isArray(config.args)
          ? { type: 'command', command: config.command, args: config.args }
          : { type: 'command', command: config.command },
      );
    case HookType.Http:
      return JSON.stringify({ type: 'http', url: config.url });
    case HookType.Prompt:
      return JSON.stringify({ type: 'prompt', prompt: config.prompt });
    case HookType.Function:
      return JSON.stringify({
        type: 'function',
        id: config.id ?? config.name ?? 'unknown',
      });
    default: {
      const exhaustive: never = config;
      return JSON.stringify({ type: (exhaustive as { type?: unknown }).type });
    }
  }
}
