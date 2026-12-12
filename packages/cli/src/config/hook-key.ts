/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { HookType } from '@qwen-code/qwen-code-core/hooks/types.js';
import type { HookConfig } from '@qwen-code/qwen-code-core/hooks/types.js';

export interface HookIdentityTarget {
  readonly key: string;
  readonly name?: string;
}

export type HookTargetResolution<
  T extends HookIdentityTarget = HookIdentityTarget,
> =
  | { ok: true; hook: T }
  | { ok: false; reason: 'not-found' | 'ambiguous'; candidates: T[] };

interface RawCommandSpelling {
  readonly command?: unknown;
  readonly args?: unknown;
  readonly commandForDisplay?: unknown;
  readonly argsForDisplay?: unknown;
}

function canonicalHookJson(
  config: HookConfig,
  rawConfig?: RawCommandSpelling,
): string {
  if (config.type === HookType.Command) {
    const rawCommand =
      (config as RawCommandSpelling).commandForDisplay ??
      rawConfig?.commandForDisplay;
    const command =
      typeof rawCommand === 'string'
        ? rawCommand
        : typeof rawConfig?.command === 'string'
          ? rawConfig.command
          : config.command;
    const rawArgs =
      config.argsForDisplay ?? rawConfig?.argsForDisplay ?? rawConfig?.args;
    const args = Array.isArray(rawArgs) ? rawArgs : config.args;
    return Array.isArray(args)
      ? JSON.stringify({ type: 'command', command, args })
      : JSON.stringify({ type: 'command', command });
  }
  if (config.type === HookType.Http) {
    return JSON.stringify({ type: 'http', url: config.url });
  }
  if (config.type === HookType.Prompt) {
    return JSON.stringify({ type: 'prompt', prompt: config.prompt });
  }
  if (config.type === HookType.Function) {
    return JSON.stringify({
      type: 'function',
      id: config.id ?? config.name ?? 'unknown',
    });
  }
  const exhaustive: never = config;
  return JSON.stringify({ type: (exhaustive as { type?: unknown }).type });
}

/**
 * The shared v1 persistent identity. Literal command arguments are preferred
 * over environment-expanded values. Cosmetic fields do not enter the digest;
 * conditional fields are deliberately excluded by the v1 alias contract.
 */
export function computeHookKey(
  config: HookConfig,
  eventName: string,
  matcher?: string,
  rawConfig?: RawCommandSpelling,
): string {
  const digest = createHash('sha256')
    .update(canonicalHookJson(config, rawConfig))
    .digest('hex')
    .slice(0, 16);
  return `v1:${eventName}:${matcher || '*'}:${digest}`;
}

/**
 * An exact key identifies all copies of it. Other tiers require one matching
 * definition, preserving the existing ambiguity behavior across scopes.
 */
export function resolveHookTarget<T extends HookIdentityTarget>(
  hooks: readonly T[],
  target: string,
): HookTargetResolution<T> {
  if (target === '') return { ok: false, reason: 'not-found', candidates: [] };
  const exact = hooks.filter((hook) => hook.key === target);
  if (exact.length > 0) return { ok: true, hook: exact[0]! };
  const tiers = [
    hooks.filter((hook) => hook.key.startsWith(target)),
    hooks.filter((hook) => hook.name === target),
  ];
  for (const tier of tiers) {
    if (tier.length === 1) return { ok: true, hook: tier[0]! };
    if (tier.length > 1) {
      return { ok: false, reason: 'ambiguous', candidates: tier };
    }
  }
  return { ok: false, reason: 'not-found', candidates: [] };
}

/** All key/name aliases that can disable definitions with the same key. */
export function disabledHookEntries(
  hooks: readonly HookIdentityTarget[],
  target: HookIdentityTarget,
): string[] {
  return [
    ...new Set([
      target.key,
      ...hooks
        .filter((hook) => hook.key === target.key)
        .map((hook) => hook.name)
        .filter((name): name is string => name !== undefined),
      ...(target.name !== undefined ? [target.name] : []),
    ]),
  ];
}

/** Preserve aliases that would otherwise re-enable a distinct-key sibling. */
export function removableDisabledHookEntries(
  hooks: readonly HookIdentityTarget[],
  target: HookIdentityTarget,
): string[] {
  return disabledHookEntries(hooks, target).filter(
    (entry) =>
      entry === target.key ||
      !hooks.some((hook) => hook.name === entry && hook.key !== target.key),
  );
}
