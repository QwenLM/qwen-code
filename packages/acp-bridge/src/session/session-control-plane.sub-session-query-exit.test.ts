/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SubSessionQueryResult } from '@qwen-code/acp-protocol/child/families/sub-sessions.js';
import { describe, expect, it, vi } from 'vitest';
import { makeBridge, makeChannel, WS_A } from '../internal/testUtils.js';
import { SERVE_CONTROL_EXT_METHODS } from '../status.js';

const ABORTED: SubSessionQueryResult = { tasks: [], timedOut: false };

describe('channel exit aborts in-flight sub-session waits', () => {
  it('releases the launcher waiters and timers for both query forms', async () => {
    const handle = makeChannel();
    // Launcher-side park state: one waiter + one timer per in-flight query.
    // The fallback timer keeps a missed abort from hanging the suite and
    // discriminates it (`timedOut` is true).
    const parked = new Map<object, ReturnType<typeof setTimeout>>();
    const releases = new Map<object, 'abort' | 'timeout'>();
    const signals: AbortSignal[] = [];
    const query = vi.fn(
      (info: { callerSessionId: string }, signal: AbortSignal) => {
        signals.push(signal);
        return new Promise<SubSessionQueryResult>((resolve) => {
          const timer = setTimeout(() => {
            parked.delete(info);
            releases.set(info, 'timeout');
            resolve({ tasks: [], timedOut: true });
          }, 250);
          parked.set(info, timer);
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            parked.delete(info);
            releases.set(info, 'abort');
            resolve(ABORTED);
          });
        });
      },
    );
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      onQuerySubSessions: query,
    });
    const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const filtered = handle.agentConnection.extMethod(
      SERVE_CONTROL_EXT_METHODS.querySubSessions,
      {
        callerSessionId: sessionId,
        requestId: 'r-filtered',
        taskIds: ['t'],
        mode: 'any',
        timeoutMs: 0,
      },
    );
    const filterless = handle.agentConnection.extMethod(
      SERVE_CONTROL_EXT_METHODS.querySubSessions,
      { callerSessionId: sessionId, requestId: 'r-list' },
    );
    await vi.waitFor(() => {
      expect(parked.size).toBe(2);
    });

    handle.crash({ exitCode: null, signalCode: 'SIGKILL' });

    await expect(filtered).resolves.toEqual(ABORTED);
    await expect(filterless).resolves.toEqual(ABORTED);
    expect(query).toHaveBeenCalledTimes(2);
    expect(signals).toHaveLength(2);
    for (const signal of signals) expect(signal.aborted).toBe(true);
    expect(parked.size).toBe(0);
    expect([...releases.values()]).toEqual(['abort', 'abort']);
    // Past the fallback window: a leaked timer would still fire and overwrite
    // its release reason, so re-assert once it could have fired.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect([...releases.values()]).toEqual(['abort', 'abort']);
    expect(parked.size).toBe(0);
    await bridge.shutdown();
  });
});
