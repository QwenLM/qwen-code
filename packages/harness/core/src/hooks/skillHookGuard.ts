/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HookConfig, HookEventName } from './types.js';

interface SkillHookGuard {
  wait(event: HookEventName): Promise<void>;
  assert(): void;
  active: boolean;
}
const guards = new WeakMap<HookConfig, SkillHookGuard>();
export function setSkillHookGuard(
  config: HookConfig,
  guard: Omit<SkillHookGuard, 'active'>,
): void {
  guards.set(config, { ...guard, active: true });
}
export function invalidateSkillHook(config: HookConfig): void {
  const guard = guards.get(config);
  if (guard) guard.active = false;
}
export function assertSkillHookCurrent(config: HookConfig): void {
  const guard = guards.get(config);
  if (!guard) return;
  if (!guard.active)
    throw new Error('Skill hook registration has been removed.');
  guard.assert();
}
export async function waitForSkillHook(
  config: HookConfig,
  event: HookEventName,
): Promise<void> {
  const guard = guards.get(config);
  if (guard) await guard.wait(event);
  assertSkillHookCurrent(config);
}
