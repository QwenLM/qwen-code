/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';

describe('createAcpSessionBridge — shutdown termination reason', () => {
  it('requests daemon-shutdown termination when the bridge shuts down for daemon_shutdown', async () => {
    const kill = vi.fn(async () => {});
    const bridge = makeBridge({
      channelFactory: async () => {
        const handle = makeChannel();
        handle.channel.kill = kill;
        return handle.channel;
      },
    });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    await bridge.shutdown({ reason: 'daemon_shutdown' });

    expect(kill.mock.calls).toEqual([[true]]);
  });

  it('keeps ordinary termination for a workspace-removal shutdown', async () => {
    const kill = vi.fn(async () => {});
    const bridge = makeBridge({
      channelFactory: async () => {
        const handle = makeChannel();
        handle.channel.kill = kill;
        return handle.channel;
      },
    });
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });

    await bridge.shutdown({ reason: 'workspace_removed' });

    expect(kill.mock.calls).toEqual([[]]);
  });
});
