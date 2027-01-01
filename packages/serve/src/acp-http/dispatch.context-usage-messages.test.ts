/**
 * @license
 * Copyright 2027 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { AcpDispatcher } from './dispatch.js';

describe('ACP HTTP context message window dispatch', () => {
  it('enforces ownership and parameters before replying with the bridge result', async () => {
    type Deps = ConstructorParameters<typeof AcpDispatcher>;
    const getSessionContextUsageMessages = vi
      .fn()
      .mockResolvedValue({ v: 1, sessionId: 's1', entries: [] });
    const dispatcher = new AcpDispatcher(
      { getSessionContextUsageMessages } as unknown as Deps[0],
      '/local/anchor',
      () => ({}),
      {} as Deps[3],
      {} as Deps[4],
      {} as Deps[5],
    );
    const send = vi.fn().mockResolvedValue('delivered');
    const connection = (owned: boolean) =>
      ({
        ownsSession: () => owned,
        sendConn: send,
        destroyed: false,
      }) as unknown as Parameters<AcpDispatcher['handle']>[0];
    const method = '_qwen/session/context_usage_messages';

    await dispatcher.handle(connection(false), {
      jsonrpc: '2.0',
      id: 1,
      method,
      params: { sessionId: 's1', filter: 'tool', limit: 10 },
    });
    expect(getSessionContextUsageMessages).not.toHaveBeenCalled();
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      error: { message: expect.stringContaining('not owned') },
    });

    await dispatcher.handle(connection(true), {
      jsonrpc: '2.0',
      id: 2,
      method,
      params: { sessionId: 's1', limit: '10' },
    });
    expect(getSessionContextUsageMessages).not.toHaveBeenCalled();
    expect(send.mock.calls[1]?.[0]).toMatchObject({
      error: { code: -32602 },
    });

    await dispatcher.handle(connection(true), {
      jsonrpc: '2.0',
      id: 3,
      method,
      params: { sessionId: 's1', filter: 'tool', limit: 10 },
    });
    expect(getSessionContextUsageMessages).toHaveBeenCalledWith('s1', {
      filter: 'tool',
      limit: 10,
    });
    expect(send.mock.calls[2]?.[0]).toMatchObject({
      id: 3,
      result: { v: 1, sessionId: 's1', entries: [] },
    });
  });
});
