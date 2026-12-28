/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { HookSystem } from '../hooks/hookSystem.js';
import type { AgentHeadless } from '../agents/runtime/agent-headless.js';
import { AgentTerminateMode } from '../agents/runtime/agent-types.js';
import type { BackgroundShellRegistry } from '../services/backgroundShellRegistry.js';

/** Deliver a terminal event through the owner route captured by a registry spy. */
function deliverShellResult(shells: BackgroundShellRegistry) {
  const calls = vi.mocked(shells.setAgentNotificationCallback).mock.calls;
  const callback = calls.at(-1)?.[1];
  if (!callback) throw new Error('No active shell owner');
  return callback('display', 'late', {
    shellId: 'late',
    status: 'completed',
    exitCode: 0,
  });
}

export function createShellStopProbe(shells: BackgroundShellRegistry) {
  const accepted = vi.fn();
  const onStop = async () => {
    accepted(deliverShellResult(shells));
    return undefined;
  };
  return { accepted, onStop };
}

export function expectShellOwnerLifecycle(shells: BackgroundShellRegistry) {
  const calls = vi.mocked(shells.setAgentNotificationCallback).mock.calls;
  expect(calls).toEqual([
    [expect.any(String), expect.any(Function)],
    [calls[0]?.[0], undefined],
  ]);
}

export const shellDeliveryCases = [true, false].flatMap((background) => [
  { background, phase: 'reasoning', accepted: true },
  { background, phase: 'aborted', accepted: false },
  { background, phase: 'goal', accepted: background },
  { background, phase: 'exhausted', accepted: false },
]);

export async function checkShellDelivery(
  config: Config,
  agent: AgentHeadless,
  hooks: HookSystem,
  { phase, accepted }: (typeof shellDeliveryCases)[number],
  launch: () => Promise<unknown>,
) {
  const registry = config.getBackgroundTaskRegistry();
  const queue = vi.mocked(registry.queueExternalInput).mockReturnValue(true);
  const probe = createShellStopProbe(config.getBackgroundShellRegistry());
  vi.mocked(agent.getTerminateMode).mockReturnValue(
    phase === 'goal' ? AgentTerminateMode.GOAL : AgentTerminateMode.MAX_TURNS,
  );
  if (phase === 'reasoning' || phase === 'aborted') {
    vi.mocked(agent.execute).mockImplementation(async () => {
      Object.assign(agent, { isReasoning: true });
      if (phase === 'aborted')
        vi.mocked(registry.register).mock.calls[0][0].abortController.abort();
      await probe.onStop();
      Object.assign(agent, { isReasoning: false });
    });
  } else {
    vi.mocked(hooks.fireSubagentStopEvent).mockImplementation(probe.onStop);
  }
  await launch();
  await vi.waitFor(() => expect(probe.accepted).toHaveBeenCalled());
  expect(probe.accepted).toHaveBeenCalledExactlyOnceWith(accepted);
  if (accepted) {
    const [{ agentId }] = vi.mocked(registry.register).mock.calls[0];
    expect(queue).toHaveBeenCalledExactlyOnceWith(agentId, {
      kind: 'notification',
      text: 'late',
    });
  } else expect(queue).not.toHaveBeenCalled();
}
