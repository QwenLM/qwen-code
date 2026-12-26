/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import { matchesHookPattern } from '../hooks/hook-matcher.js';
import * as ht from '../hooks/types.js';
import { flushDeferredRecordingBarrier } from '../services/chat-recording-async-init.js';
import { FIRST_TURN_GIT_STATUS_MAX_WAIT_MS as GIT_MS } from '../utils/first-turn-yield-gate.js';

export const isAsyncCommandHook = (h: ht.HookConfig): boolean =>
  h.type === ht.HookType.Command && h.async === true;

export function canDeferSessionStartHooks(c: Config, s: ht.SessionStartSource) {
  const [hs, ev] = [c.getHookSystem(), ht.HookEventName.SessionStart];
  if (!c.isDeferMcpDiscoveryEnabled?.() || c.getDisableAllHooks()) return false;
  if (s !== ht.SessionStartSource.Startup || !hs || hs.isManaged?.())
    return false;
  if (
    typeof hs.getAllHooks !== 'function' ||
    hs.getSessionHooksManager?.()?.hasHooksForEvent(ev, c.getSessionId())
  )
    return false;
  return hs
    .getAllHooks()
    .every(
      (e) =>
        e.eventName !== ev ||
        !e.enabled ||
        (!!e.isSourceTrusted && !e.isSourceTrusted()) ||
        (!!e.matcher && !matchesHookPattern(e.matcher, s)) ||
        isAsyncCommandHook(e.config),
    );
}

export function runOrDeferSessionStartHooks(
  c: Config,
  s: ht.SessionStartSource,
  detached: () => Promise<unknown>,
  sync: () => Promise<string | undefined>,
) {
  const g = c.getFirstTurnYieldGate?.();
  if (!g || !canDeferSessionStartHooks(c, s)) return sync();
  g.runAfterDispatch(() => (c.isShutdownRequested?.() ? void 0 : detached()));
  return Promise.resolve(undefined);
}

export const armFirstTurnYield = (c: Config, side?: boolean): void => {
  if (!side && c.isDeferMcpDiscoveryEnabled?.())
    c.getFirstTurnYieldGate?.().arm();
};
export const firstTurnGitWaitOptions = (c: Config, n: number) =>
  c.isDeferMcpDiscoveryEnabled?.() && n <= 1 ? { maxWaitMs: GIT_MS } : void 0;
export const finishFirstTurnYield = async (c: Config, side?: boolean) => {
  if (side) return;
  c.getFirstTurnYieldGate?.().release();
  await flushDeferredRecordingBarrier(c.getChatRecordingService());
};
