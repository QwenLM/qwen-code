// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { cleanupReact } from '../../test/reactHarness';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import { ManagedGitHubPrsDialogs } from './ManagedGitHubPrsDialogs';
import { useManagedGitHubPrs } from './use-managed-github-prs';
import { useManagedSession } from './use-managed-session';

describe('useManagedGitHubPrs + useManagedSession applyPrs wiring', () => {
  let root: Root | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    cleanupReact();
  });

  it('updates the open session detail summary when binding a PR through ManagedGitHubPrsDialogs', async () => {
    const initialSummary: ManagedAgentSessionSummary = {
      sessionId: 'sess-1',
      title: 'Session 1',
      workspace: { workspaceId: 'ws-1', cwdRelative: '.' },
      phase: 'completed',
      createdAt: 1,
      admittedAt: 1,
      updatedAt: 1,
      runtimeReady: true,
      runtimeState: 'ready',
      capabilities: { canSend: true, canCancel: false },
      prs: [],
    };
    const boundPrs = [
      {
        number: 55,
        url: 'https://github.com/org/repo/pull/55',
        state: 'open' as const,
      },
    ];
    const provider = {
      storageKey: 'storage',
      getSession: vi.fn().mockResolvedValue(initialSummary),
      getTranscript: vi.fn().mockResolvedValue({ events: [], lastEventId: 0 }),
      async *subscribeEvents(_id: string, opts: { signal: AbortSignal }) {
        await new Promise((done) =>
          opts.signal.addEventListener('abort', done),
        );
        yield* [];
      },
      githubPrs: {
        bindSessionPr: vi
          .fn()
          .mockResolvedValue({ sessionId: 'sess-1', prs: boundPrs }),
        unbindSessionPr: vi.fn(),
        refreshSessionPrs: vi.fn(),
        listWorkspacePrs: vi.fn(),
        listWorkspacePrFiles: vi.fn(),
        getCredentialStatus: vi.fn(),
        setCredential: vi.fn(),
      },
    } as unknown as ManagedAgentProvider;

    let latestDetail: ReturnType<typeof useManagedSession> | undefined;
    let latestPrs: ReturnType<typeof useManagedGitHubPrs> | undefined;

    function Harness() {
      const detail = useManagedSession(provider, 'client-1', 'sess-1');
      const githubPrs = useManagedGitHubPrs({
        provider,
        interactive: true,
        clientId: 'client-1',
        t: (key) => key,
        setSessions: vi.fn(),
        setListRevision: vi.fn(),
        applyOpenSessionPrs: detail.applyPrs,
      });
      latestDetail = detail;
      latestPrs = githubPrs;
      return (
        <ManagedGitHubPrsDialogs
          controller={githubPrs}
          sessions={[detail.summary ?? initialSummary]}
          onOpenSession={vi.fn()}
        />
      );
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <I18nProvider>
          <Harness />
        </I18nProvider>,
      );
    });

    expect(latestDetail?.summary?.prs).toEqual([]);
    act(() => {
      latestPrs!.sessionActions(latestDetail!.summary!).onBindPr?.();
    });
    await act(async () => {
      await latestPrs!.bind({
        number: 55,
        url: 'https://github.com/org/repo/pull/55',
        state: 'open',
      });
    });

    expect(latestDetail?.summary?.prs).toEqual(boundPrs);
  });
});
