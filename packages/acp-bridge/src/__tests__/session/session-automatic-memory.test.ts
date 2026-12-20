/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  SESSION_AUTOMATIC_MEMORY_META_KEY,
  SESSION_AUTOMATIC_MEMORY_OPT_OUT_META_KEY,
} from '@qwen-code/qwen-code-core/memory/automatic-memory-policy.js';
import { makeBridge, makeChannel, WS_A } from '../../internal/testUtils.js';
import {
  isSessionStartupConfigError,
  parseStartupOptions,
} from '../../session-startup-config.js';

describe('acp-bridge per-session automatic memory opt-out', () => {
  it('validates automaticMemory and forces thread scope when opted out', () => {
    expect(parseStartupOptions({ automaticMemory: 'off' }, 'single')).toEqual({
      startupConfig: undefined,
      effectiveScope: 'thread',
    });
    expect(
      parseStartupOptions({ automaticMemory: 'default' }, 'single'),
    ).toEqual({
      startupConfig: undefined,
      effectiveScope: 'single',
    });
    expect(() =>
      parseStartupOptions(
        { automaticMemory: 'off', sessionScope: 'single' },
        'single',
      ),
    ).toThrow(/sessionScope "single"/);
    expect(() =>
      parseStartupOptions({ automaticMemory: 'on' }, 'single'),
    ).toThrow(/must be "default" or "off"/);
  });

  it('passes _meta.automaticMemory on spawn, isolates from single-scope default, and acknowledges effective policy', async () => {
    const newSessionCalls: Array<Record<string, unknown>> = [];
    let counter = 0;
    const handle = makeChannel();
    vi.spyOn(handle.agent, 'newSession').mockImplementation(async (params) => {
      newSessionCalls.push(params as unknown as Record<string, unknown>);
      counter += 1;
      const requested = (params as { _meta?: Record<string, unknown> })._meta?.[
        SESSION_AUTOMATIC_MEMORY_META_KEY
      ];
      const optedOut = requested === 'off';
      return {
        sessionId: `sess-${counter}`,
        _meta: {
          [SESSION_AUTOMATIC_MEMORY_META_KEY]: optedOut ? 'off' : 'on',
          ...(optedOut
            ? { [SESSION_AUTOMATIC_MEMORY_OPT_OUT_META_KEY]: true }
            : {}),
        },
      };
    });
    const bridge = makeBridge({
      sessionScope: 'single',
      channelFactory: async () => handle.channel,
    });
    try {
      const ordinary = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(ordinary.sessionId).toBe('sess-1');
      expect(ordinary.automaticMemory).toBe('on');
      expect(
        bridge.getSessionExecutionSnapshot('sess-1').automaticMemoryOptOut,
      ).toBeUndefined();

      // Even under bridge default single scope, an opted-out session MUST NOT
      // coalesce onto the existing ordinary session.
      const optedOut = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        automaticMemory: 'off',
      });
      expect(optedOut.sessionId).toBe('sess-2');
      expect(optedOut.attached).toBe(false);
      expect(optedOut.automaticMemory).toBe('off');
      expect(
        bridge.getSessionExecutionSnapshot('sess-2').automaticMemoryOptOut,
      ).toBe(true);
      expect(
        (
          newSessionCalls[1]?.['_meta'] as Record<string, unknown> | undefined
        )?.[SESSION_AUTOMATIC_MEMORY_META_KEY],
      ).toBe('off');

      // Ordinary single-scope attach still reuses sess-1 unchanged.
      const ordinaryAttach = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(ordinaryAttach.sessionId).toBe('sess-1');
      expect(ordinaryAttach.attached).toBe(true);
      expect(ordinaryAttach.automaticMemory).toBe('on');
    } finally {
      await bridge.shutdown();
    }
  });

  it('registers the spawn owner before an idle snapshot can reclaim the session', async () => {
    const handle = makeChannel();
    let clientsAtFirstYield: number | undefined;
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionLifecycle: (event) => {
        if (event.type === 'registered') {
          queueMicrotask(() => {
            clientsAtFirstYield = bridge.getSessionSummary(
              event.sessionId,
            ).clientCount;
          });
        }
      },
    });
    try {
      await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionScope: 'thread',
      });
      expect(clientsAtFirstYield).toBe(1);
    } finally {
      await bridge.shutdown();
    }
  });

  it('fails closed when the ACP child does not acknowledge automaticMemory "off"', async () => {
    const handle = makeChannel();
    vi.spyOn(handle.agent, 'newSession').mockResolvedValue({
      sessionId: 'sess-unconfirmed',
      // Simulates an older ACP child that omits _meta.automaticMemory.
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
    });
    try {
      let caught: unknown;
      try {
        await bridge.spawnOrAttach({
          workspaceCwd: WS_A,
          automaticMemory: 'off',
        });
      } catch (error) {
        caught = error;
      }

      expect(isSessionStartupConfigError(caught)).toBe(true);
      expect((caught as { code: string; sessionId?: string }).code).toBe(
        'startup_config_rejected',
      );
      expect((caught as { sessionId?: string }).sessionId).toBe(
        'sess-unconfirmed',
      );
      expect(bridge.getLiveAndPendingSessionIds()).toEqual([]);
    } finally {
      await bridge.shutdown();
    }
  });

  it('restores automaticMemory and opt-out snapshot on load/resume while stripping internal opt-out marker from public state._meta', async () => {
    const handle = makeChannel();
    vi.spyOn(handle.agent, 'loadSession').mockResolvedValue({
      _meta: {
        [SESSION_AUTOMATIC_MEMORY_META_KEY]: 'off',
        [SESSION_AUTOMATIC_MEMORY_OPT_OUT_META_KEY]: true,
      },
    });
    vi.spyOn(handle.agent, 'resumeSession').mockResolvedValue({
      _meta: {
        [SESSION_AUTOMATIC_MEMORY_META_KEY]: 'off',
        [SESSION_AUTOMATIC_MEMORY_OPT_OUT_META_KEY]: true,
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
    });
    try {
      const loaded = await bridge.loadSession({
        sessionId: 'persisted-1',
        workspaceCwd: WS_A,
      });
      expect(loaded.automaticMemory).toBe('off');
      expect(
        bridge.getSessionExecutionSnapshot('persisted-1').automaticMemoryOptOut,
      ).toBe(true);
      expect(loaded.state._meta).toEqual({
        [SESSION_AUTOMATIC_MEMORY_META_KEY]: 'off',
      });

      const resumed = await bridge.resumeSession({
        sessionId: 'persisted-2',
        workspaceCwd: WS_A,
      });
      expect(resumed.automaticMemory).toBe('off');
      expect(
        bridge.getSessionExecutionSnapshot('persisted-2').automaticMemoryOptOut,
      ).toBe(true);
      expect(resumed.state._meta).toEqual({
        [SESSION_AUTOMATIC_MEMORY_META_KEY]: 'off',
      });
    } finally {
      await bridge.shutdown();
    }
  });
});
