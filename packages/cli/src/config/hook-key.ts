/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { computeHookKey as coreComputeHookKey } from '@qwen-code/qwen-code-core/hooks/hook-key.js';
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

/**
 * The shared v1 persistent identity, delegating to core's `computeHookKey`.
 * When callers have the raw unexpanded settings block alongside a resolved
 * HookConfig, its literal command/args spelling is forwarded via
 * `commandForDisplay` / `argsForDisplay` so identities match across machines.
 */
export function computeHookKey(
  config: HookConfig,
  eventName: string,
  matcher?: string,
  rawConfig?: RawCommandSpelling,
): string {
  if (config.type === HookType.Command && rawConfig !== undefined) {
    const rawCommand =
      config.commandForDisplay ??
      (typeof rawConfig.commandForDisplay === 'string'
        ? rawConfig.commandForDisplay
        : typeof rawConfig.command === 'string'
          ? rawConfig.command
          : undefined);
    const rawArgs =
      config.argsForDisplay ??
      (Array.isArray(rawConfig.argsForDisplay)
        ? (rawConfig.argsForDisplay as string[])
        : Array.isArray(rawConfig.args)
          ? (rawConfig.args as string[])
          : undefined);
    const withRaw: HookConfig = {
      ...config,
      ...(rawCommand !== undefined ? { commandForDisplay: rawCommand } : {}),
      ...(rawArgs !== undefined ? { argsForDisplay: rawArgs } : {}),
    };
    return coreComputeHookKey(withRaw, eventName, matcher);
  }
  return coreComputeHookKey(config, eventName, matcher);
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

/**
 * The entries that disable this exact row, mirroring core's
 * `isHookDisabledByList`: its own key or its own non-empty name. A same-key
 * sibling's name does not disable this row at runtime, so reading or clearing
 * it here would report a state the registry never applies and re-enable
 * another definition.
 */
export function ownDisabledHookEntries(target: HookIdentityTarget): string[] {
  return [
    ...new Set([
      target.key,
      ...(target.name !== undefined && target.name !== '' ? [target.name] : []),
    ]),
  ];
}

/**
 * Preserve aliases that would otherwise re-enable a distinct-key sibling.
 * `pruneNameAliases` is false when the caller cannot enumerate the runtime
 * extension/session hooks: a name entry may be the only thing keeping one of
 * them disabled, so only the key form is safe to delete.
 */
export function removableDisabledHookEntries(
  hooks: readonly HookIdentityTarget[],
  target: HookIdentityTarget,
  pruneNameAliases = true,
): string[] {
  return ownDisabledHookEntries(target).filter(
    (entry) =>
      entry === target.key ||
      (pruneNameAliases &&
        !hooks.some(
          (hook) =>
            hook.key !== target.key &&
            (hook.name === entry || hook.key === entry),
        )),
  );
}
