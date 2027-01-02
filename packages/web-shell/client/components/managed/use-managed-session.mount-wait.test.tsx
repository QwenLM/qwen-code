/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanupReact, flushReact, mountReact } from '../../test/reactHarness';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
} from './managed-agent-provider';
import { useManagedSession } from './use-managed-session';

const flushFrame = () =>
  act(async () => {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve()),
    );
  });

function event(
  id: number,
  type: ManagedAgentSessionEvent['type'],
): ManagedAgentSessionEvent {
  return {
    id,
    at: id,
    type,
    sessionId: 'session-1',
    turnId: 'turn-1',
    data: { itemId: 'tool', toolCallId: 'call', status: 'in_progress' },
  };
}

describe('useManagedSession mount wait snapshots', () => {
  afterEach(cleanupReact);

  it('replaces a live mount wait when an Item page covers the tool', async () => {
    let latest: ReturnType<typeof useManagedSession> | undefined;
    function Probe({ provider }: { provider: ManagedAgentProvider }) {
      latest = useManagedSession(provider, 'client-1', 'session-1');
      return null;
    }
    const api = {
      getSession: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      getTranscript: vi.fn().mockImplementation(async (_session, options) =>
        options.before
          ? {
              events: [
                {
                  ...event(1, 'tool_completed'),
                  assembledFromItem: true,
                  data: { itemId: 'tool', status: 'completed' },
                },
              ],
              lastEventId: 12,
              history: 'items',
            }
          : {
              events: [
                {
                  ...event(10, 'tool_started'),
                  assembledFromItem: true,
                },
              ],
              lastEventId: 10,
              olderCursor: 'older',
              history: 'items',
            },
      ),
      async *subscribeEvents(
        _sessionId: string,
        options: { signal: AbortSignal },
      ) {
        yield event(11, 'workspace_wait');
        await new Promise((resolve) =>
          options.signal.addEventListener('abort', resolve),
        );
      },
    } as unknown as ManagedAgentProvider;
    mountReact(<Probe provider={api} />);
    await flushReact();
    await flushFrame();
    await vi.waitFor(() =>
      expect(latest!.events.map((row) => row.id)).toEqual([10, 11]),
    );
    await act(async () => {
      await latest!.loadOlder();
    });
    expect(latest!.events.map((row) => row.id)).toEqual([1]);
    expect(latest!.events.some((row) => row.type === 'workspace_wait')).toBe(
      false,
    );
  });
});
