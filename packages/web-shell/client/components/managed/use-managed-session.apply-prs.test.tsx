// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanupReact } from '../../test/reactHarness';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { useManagedSession } from './use-managed-session';

describe('useManagedSession applyPrs', () => {
  let root: Root | undefined;
  let latest: ReturnType<typeof useManagedSession> | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    cleanupReact();
  });

  function Probe({ provider }: { provider: ManagedAgentProvider }) {
    latest = useManagedSession(provider, 'client-1', 'session-1');
    return null;
  }

  it('applies PR updates to the selected summary only', async () => {
    const provider = {
      getSession: vi.fn().mockResolvedValue({
        sessionId: 'session-1',
        title: 'Original',
        prs: [],
      }),
      getTranscript: vi.fn().mockResolvedValue({ events: [], lastEventId: 0 }),
      async *subscribeEvents(_id: string, opts: { signal: AbortSignal }) {
        await new Promise((done) =>
          opts.signal.addEventListener('abort', done),
        );
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(<Probe provider={provider} />);
    });
    const prs = [
      {
        number: 42,
        url: 'https://github.com/org/repo/pull/42',
        state: 'open' as const,
      },
    ];
    act(() => latest!.applyPrs('session-1', prs));
    expect(latest!.summary?.prs).toEqual(prs);
    act(() =>
      latest!.applyPrs('another-session', [
        {
          number: 43,
          url: 'https://github.com/org/repo/pull/43',
          state: 'open' as const,
        },
      ]),
    );
    expect(latest!.summary?.prs).toEqual(prs);
  });
});
