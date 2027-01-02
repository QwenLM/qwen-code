// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonGitHubPullRequest,
  DaemonGitHubPullRequestsResult,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { cleanupReact } from '../../test/reactHarness';
import {
  BindSessionPrDialog,
  useSessionPrBindController,
} from './BindSessionPrDialogContent';
import { GitHubPrsContent } from './GitHubPrsDialogContent';
import { useWorkspacePrSessionLinks } from './github-prs-session-links-daemon';

const daemonMocks = vi.hoisted(() => ({
  useWorkspace: vi.fn(),
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: daemonMocks.useWorkspace,
}));

if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}
if (!Element.prototype.setPointerCapture) {
  Element.prototype.setPointerCapture = () => {};
}
if (!Element.prototype.releasePointerCapture) {
  Element.prototype.releasePointerCapture = () => {};
}
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

const samplePr: DaemonGitHubPullRequest = {
  number: 77,
  url: 'https://github.com/org/repo/pull/77',
  title: 'Shared GitHub PR support',
  state: 'open',
  isDraft: false,
  headRefName: 'feat/shared-pr',
  baseRefName: 'main',
  createdAt: Date.parse('2026-12-20T00:00:00Z'),
  updatedAt: Date.parse('2026-12-20T01:00:00Z'),
  author: 'alice',
};

describe('GitHubPrsContent read-only & shared dialog behaviors', () => {
  let root: Root | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    cleanupReact();
  });

  it('hides daemon row actions and panel button in read-only mode and opens multi-session picker', async () => {
    const onOpenSession = vi.fn();
    const listPullRequests = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: 'ws-1',
      available: true,
      pullRequests: [samplePr],
      truncated: false,
      fetchedAt: Date.now(),
      limit: 30,
    } satisfies DaemonGitHubPullRequestsResult);
    const listPullRequestFiles = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: 'ws-1',
      number: 77,
      files: [{ path: 'README.md', additions: 1, deletions: 0 }],
      totalFiles: 1,
      truncated: false,
      fetchedAt: Date.now(),
    });
    const linked = new Map([
      [
        'https://github.com/org/repo/pull/77',
        [
          { sessionId: 'sess-alpha', label: 'Alpha task' },
          { sessionId: 'sess-beta', label: 'Beta task' },
        ],
      ],
    ]);

    const container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <I18nProvider>
          <GitHubPrsContent
            workspaceCwd="ws-1"
            onOpenSession={onOpenSession}
            adapter={{
              listPullRequests,
              listPullRequestFiles,
              readOnly: true,
              linkedSessionsByPrUrl: linked,
            }}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Multi-session badge opens picker and jumps to Beta task.
    const pickerTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="github-pr-linked-session-77"]',
    );
    expect(pickerTrigger).not.toBeNull();
    await act(async () => {
      pickerTrigger!.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    const betaBtn = Array.from(
      document.querySelectorAll('[role="menuitem"]'),
    ).find((el) => el.textContent?.includes('Beta task'));
    expect(betaBtn).not.toBeUndefined();
    await act(async () => {
      (betaBtn as HTMLElement).click();
    });
    expect(onOpenSession).toHaveBeenCalledWith('sess-beta');

    // Opening PR detail suppresses panel-open and daemon decision console in read-only mode.
    const prRow = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Shared GitHub PR support'),
    );
    expect(prRow).not.toBeUndefined();
    await act(async () => {
      prRow!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="pr-detail-open-in-panel"]'),
    ).toBeNull();
    expect(listPullRequestFiles).toHaveBeenCalledWith(77, undefined);
  });

  it('resolves bare #42 via adapter.resolvePullRequest without calling listPullRequests', async () => {
    const onSubmit = vi.fn();
    const resolvePullRequest = vi.fn().mockResolvedValue({
      status: 'pr',
      number: 42,
      url: 'https://github.com/org/repo/pull/42',
      state: 'open',
    });
    const listPullRequests = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <I18nProvider>
          <BindSessionPrDialog
            workspaceCwd="ws-1"
            busy={false}
            onSubmit={onSubmit}
            onClose={vi.fn()}
            adapter={{ resolvePullRequest, listPullRequests }}
          />
        </I18nProvider>,
      );
    });

    const input = document.body.querySelector<HTMLInputElement>('input');
    expect(input).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    await act(async () => {
      setter?.call(input, '#42');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const form = document.body.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });

    expect(resolvePullRequest).toHaveBeenCalledWith('42');
    expect(listPullRequests).not.toHaveBeenCalled();
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        number: 42,
        url: 'https://github.com/org/repo/pull/42',
        state: 'open',
      }),
    );
  });

  it('does not misreport a successful bind as failed when onSuccessRefresh rejects', async () => {
    const onSuccessRefresh = vi
      .fn()
      .mockRejectedValue(new Error('transient refresh outage'));
    const onErrorRefresh = vi.fn();
    const updateSessionMetadata = vi.fn().mockResolvedValue({
      prs: [
        {
          number: 77,
          url: 'https://github.com/org/repo/pull/77',
          state: 'open',
        },
      ],
    });
    const { result } = renderHook(() =>
      useSessionPrBindController({
        client: {
          workspaceByCwd: () => ({ updateSessionMetadata }),
        } as unknown as Parameters<
          typeof useSessionPrBindController
        >[0]['client'],
        actions: undefined,
        getWorkspaceCwd: (target) => target.workspaceCwd,
        isCurrentSession: () => false,
        onSuccessRefresh,
        onErrorRefresh,
        t: (key) => key,
      }),
    );

    act(() => {
      result.current.open({
        sessionId: 'sess-1',
        workspaceCwd: '/repo',
        prs: [],
      });
    });
    await act(async () => {
      await result.current.submitBind({
        number: 77,
        url: 'https://github.com/org/repo/pull/77',
        state: 'open',
      });
    });

    expect(updateSessionMetadata).toHaveBeenCalledOnce();
    expect(onSuccessRefresh).toHaveBeenCalledWith('/repo');
    expect(onErrorRefresh).not.toHaveBeenCalled();
    expect(result.current.error).toBeUndefined();
    expect(result.current.candidate).toBeNull();
  });

  it('contains a synchronous throw from onSuccessRefresh after a successful bind', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const onSuccessRefresh = vi.fn(() => {
        throw new Error('sync refresh outage');
      });
      const onErrorRefresh = vi.fn();
      const updateSessionMetadata = vi.fn().mockResolvedValue({
        prs: [
          {
            number: 77,
            url: 'https://github.com/org/repo/pull/77',
            state: 'open',
          },
        ],
      });
      const { result } = renderHook(() =>
        useSessionPrBindController({
          client: {
            workspaceByCwd: () => ({ updateSessionMetadata }),
          } as unknown as Parameters<
            typeof useSessionPrBindController
          >[0]['client'],
          actions: undefined,
          getWorkspaceCwd: (target) => target.workspaceCwd,
          isCurrentSession: () => false,
          onSuccessRefresh,
          onErrorRefresh,
          t: (key) => key,
        }),
      );

      act(() => {
        result.current.open({
          sessionId: 'sess-1',
          workspaceCwd: '/repo',
          prs: [],
        });
      });
      await act(async () => {
        result.current.submitBind({
          number: 77,
          url: 'https://github.com/org/repo/pull/77',
          state: 'open',
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(updateSessionMetadata).toHaveBeenCalledOnce();
      expect(onSuccessRefresh).toHaveBeenCalledWith('/repo');
      expect(onErrorRefresh).not.toHaveBeenCalled();
      expect(unhandled).toEqual([]);
      expect(result.current.error).toBeUndefined();
      expect(result.current.candidate).toBeNull();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('keeps first-page session links and conflict activity while omitting incomplete stack sessions', async () => {
    const prUrl = 'https://github.com/org/repo/pull/77';
    daemonMocks.useWorkspace.mockReturnValue({
      client: {
        workspaceByCwd: () => ({
          listWorkspaceSessionsPage: vi.fn().mockResolvedValue({
            sessions: [
              {
                sessionId: 'sess-1',
                workspaceCwd: '/repo',
                displayName: 'Primary task',
                prs: [
                  {
                    number: 77,
                    url: prUrl,
                    state: 'open',
                    activity: {
                      observedAt: '2026-12-29T00:00:00.000Z',
                      mergeable: 'conflicting',
                    },
                  },
                ],
              },
            ],
            nextCursor: 'next-page',
          }),
        }),
      },
      actions: {
        listPrLinks: vi.fn().mockResolvedValue({
          links: [{ url: prUrl, sessionId: 'sess-1' }],
        }),
      },
    });

    const { result } = renderHook(() => useWorkspacePrSessionLinks('/repo'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.linksByPrUrl.get(prUrl)).toEqual([
      { sessionId: 'sess-1', label: 'Primary task' },
    ]);
    expect(result.current.activityByPrUrl.get(prUrl)).toMatchObject({
      mergeable: 'conflicting',
    });
    expect(result.current.stackSessions).toBeUndefined();
  });

  it('drops optimistic bound sessions after authoritative refresh no longer returns them', async () => {
    const prUrl = 'https://github.com/org/repo/pull/77';
    const listWorkspaceSessionsPage = vi.fn().mockResolvedValue({
      sessions: [{ sessionId: 'sess-1', displayName: 'Primary task', prs: [] }],
    });
    daemonMocks.useWorkspace.mockReturnValue({
      client: {
        workspaceByCwd: () => ({ listWorkspaceSessionsPage }),
      },
      actions: {
        listPrLinks: vi.fn().mockResolvedValue({ links: [] }),
      },
    });

    const { result, rerender } = renderHook(
      ({ refreshNonce }) => useWorkspacePrSessionLinks('/repo', refreshNonce),
      { initialProps: { refreshNonce: 0 } },
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => {
      result.current.recordBoundSession(prUrl, 'sess-1');
    });
    expect(result.current.linksByPrUrl.get(prUrl)).toEqual([
      { sessionId: 'sess-1', label: 'Primary task' },
    ]);

    rerender({ refreshNonce: 1 });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.linksByPrUrl.get(prUrl)).toEqual([
      { sessionId: 'sess-1', label: 'Primary task' },
    ]);

    rerender({ refreshNonce: 2 });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.linksByPrUrl.get(prUrl)).toBeUndefined();
  });

  it('keeps previous links, activity and stack sessions when refresh fails', async () => {
    const prUrl = 'https://github.com/org/repo/pull/77';
    const listPrLinks = vi
      .fn()
      .mockResolvedValueOnce({
        links: [{ url: prUrl, sessionId: 'sess-1' }],
      })
      .mockRejectedValueOnce(new Error('offline'));
    const listWorkspaceSessionsPage = vi
      .fn()
      .mockResolvedValueOnce({
        sessions: [
          {
            sessionId: 'sess-1',
            workspaceCwd: '/repo',
            displayName: 'Primary task',
            prs: [
              {
                number: 77,
                url: prUrl,
                state: 'open',
                activity: {
                  observedAt: '2026-12-29T00:00:00.000Z',
                  mergeable: 'conflicting',
                },
              },
            ],
          },
        ],
      })
      .mockRejectedValueOnce(new Error('offline'));
    daemonMocks.useWorkspace.mockReturnValue({
      client: {
        workspaceByCwd: () => ({ listWorkspaceSessionsPage }),
      },
      actions: { listPrLinks },
    });

    const { result, rerender } = renderHook(
      ({ refreshNonce }) => useWorkspacePrSessionLinks('/repo', refreshNonce),
      { initialProps: { refreshNonce: 0 } },
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.stackSessions).toBeDefined();
    expect(result.current.linksByPrUrl.get(prUrl)).toEqual([
      { sessionId: 'sess-1', label: 'Primary task' },
    ]);
    expect(result.current.activityByPrUrl.get(prUrl)).toMatchObject({
      mergeable: 'conflicting',
    });

    rerender({ refreshNonce: 1 });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.stackSessions).toBeDefined();
    expect(result.current.linksByPrUrl.get(prUrl)).toEqual([
      { sessionId: 'sess-1', label: 'Primary task' },
    ]);
    expect(result.current.activityByPrUrl.get(prUrl)).toMatchObject({
      mergeable: 'conflicting',
    });
  });

  it('clears previous workspace links and activity when a switched workspace refresh fails', async () => {
    const prUrl = 'https://github.com/org/repo/pull/77';
    const listWorkspaceSessionsPage = vi
      .fn()
      .mockResolvedValueOnce({
        sessions: [
          {
            sessionId: 'old-sess',
            workspaceCwd: '/old',
            displayName: 'Old task',
            prs: [
              {
                number: 77,
                url: prUrl,
                state: 'open',
                activity: {
                  observedAt: '2026-12-29T00:00:00.000Z',
                  mergeable: 'conflicting',
                },
              },
            ],
          },
        ],
      })
      .mockRejectedValueOnce(new Error('offline'));
    daemonMocks.useWorkspace.mockReturnValue({
      client: {
        workspaceByCwd: () => ({ listWorkspaceSessionsPage }),
      },
      actions: {
        listPrLinks: vi
          .fn()
          .mockResolvedValueOnce({
            links: [{ url: prUrl, sessionId: 'old-sess' }],
          })
          .mockRejectedValueOnce(new Error('offline')),
      },
    });

    const { result, rerender } = renderHook(
      ({ workspaceCwd }) => useWorkspacePrSessionLinks(workspaceCwd),
      { initialProps: { workspaceCwd: '/old' } },
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.linksByPrUrl.get(prUrl)).toBeDefined();
    expect(result.current.activityByPrUrl.get(prUrl)).toBeDefined();

    rerender({ workspaceCwd: '/new' });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
    expect(result.current.linksByPrUrl.size).toBe(0);
    expect(result.current.activityByPrUrl.size).toBe(0);
    expect(result.current.stackSessions).toBeUndefined();
  });

  it('publishes the session half when only journal activity is partial', async () => {
    const prUrl = 'https://github.com/org/repo/pull/77';
    const journalOnlyUrl = 'https://github.com/org/repo/pull/78';
    daemonMocks.useWorkspace.mockReturnValue({
      client: {
        workspaceByCwd: () => ({
          listWorkspaceSessionsPage: vi.fn().mockResolvedValue({
            sessions: [
              {
                sessionId: 'sess-1',
                workspaceCwd: '/repo',
                displayName: 'Primary task',
                prs: [
                  {
                    number: 77,
                    url: prUrl,
                    state: 'open',
                    activity: {
                      observedAt: '2026-12-29T00:00:00.000Z',
                      mergeable: 'conflicting',
                    },
                  },
                ],
              },
            ],
          }),
        }),
      },
      actions: {
        listPrLinks: vi.fn().mockResolvedValue({
          links: [{ url: journalOnlyUrl, sessionId: 'jsess' }],
          partial: true,
          bindingsPartial: false,
        }),
      },
    });

    const { result } = renderHook(() => useWorkspacePrSessionLinks('/repo'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.linksByPrUrl.get(prUrl)).toEqual([
      { sessionId: 'sess-1', label: 'Primary task' },
    ]);
    expect(result.current.linksByPrUrl.get(journalOnlyUrl)).toEqual([
      { sessionId: 'jsess', label: 'jsess' },
    ]);
    expect(result.current.activityByPrUrl.get(prUrl)).toMatchObject({
      mergeable: 'conflicting',
    });
    expect(result.current.stackSessions).toBeDefined();
  });

  it('preserves previous state when listPrLinks reports a partial scan', async () => {
    const prUrl = 'https://github.com/org/repo/pull/77';
    const listPrLinks = vi
      .fn()
      .mockResolvedValueOnce({
        links: [
          {
            url: prUrl,
            sessionId: 'jsess',
            activity: {
              observedAt: '2026-12-29T00:00:00.000Z',
              mergeable: 'conflicting',
            },
          },
        ],
        partial: false,
      })
      .mockResolvedValueOnce({ links: [], partial: true });
    daemonMocks.useWorkspace.mockReturnValue({
      client: {
        workspaceByCwd: () => ({
          listWorkspaceSessionsPage: vi
            .fn()
            .mockResolvedValue({ sessions: [] }),
        }),
      },
      actions: { listPrLinks },
    });

    const { result, rerender } = renderHook(
      ({ refreshNonce }) => useWorkspacePrSessionLinks('/repo', refreshNonce),
      { initialProps: { refreshNonce: 0 } },
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.linksByPrUrl.get(prUrl)).toEqual([
      { sessionId: 'jsess', label: 'jsess' },
    ]);

    rerender({ refreshNonce: 1 });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.linksByPrUrl.get(prUrl)).toEqual([
      { sessionId: 'jsess', label: 'jsess' },
    ]);
    expect(result.current.activityByPrUrl.get(prUrl)).toMatchObject({
      mergeable: 'conflicting',
    });
  });

  it('follows session page cursors and publishes the complete stack catalog', async () => {
    const listWorkspaceSessionsPage = vi
      .fn()
      .mockResolvedValueOnce({
        sessions: [
          {
            sessionId: 'sess-1',
            workspaceCwd: '/repo',
            displayName: 'Lower task',
            prs: [],
          },
        ],
        nextCursor: 'cursor-2',
      })
      .mockResolvedValueOnce({
        sessions: [
          {
            sessionId: 'sess-1',
            workspaceCwd: '/repo',
            displayName: 'Lower task refreshed',
            prs: [],
          },
          {
            sessionId: 'sess-2',
            workspaceCwd: '/repo',
            displayName: 'Upper task',
            prs: [],
          },
        ],
      });
    daemonMocks.useWorkspace.mockReturnValue({
      client: {
        workspaceByCwd: () => ({ listWorkspaceSessionsPage }),
      },
      actions: {
        listPrLinks: vi.fn().mockResolvedValue({ links: [] }),
      },
    });

    const { result } = renderHook(() => useWorkspacePrSessionLinks('/repo'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(listWorkspaceSessionsPage).toHaveBeenNthCalledWith(
      1,
      { pageSize: 100 },
      { signal: expect.objectContaining({ aborted: false }) },
    );
    expect(listWorkspaceSessionsPage).toHaveBeenNthCalledWith(
      2,
      { pageSize: 100, cursor: 'cursor-2' },
      { signal: expect.objectContaining({ aborted: false }) },
    );
    expect(
      result.current.stackSessions?.map((session) => session.sessionId),
    ).toEqual(['sess-1', 'sess-2']);
    expect(result.current.stackSessions?.[0]?.displayName).toBe(
      'Lower task refreshed',
    );
  });

  it('keeps the previous complete session catalog when a later page fails', async () => {
    const firstPage = {
      sessionId: 'sess-1',
      workspaceCwd: '/repo',
      displayName: 'Lower task',
      prs: [],
    };
    const listWorkspaceSessionsPage = vi
      .fn()
      .mockResolvedValueOnce({ sessions: [firstPage] })
      .mockResolvedValueOnce({
        sessions: [firstPage],
        nextCursor: 'cursor-2',
      })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({
        sessions: [firstPage],
        nextCursor: 'cursor-2',
      })
      .mockResolvedValueOnce({
        sessions: [firstPage],
        nextCursor: 'cursor-2',
      })
      .mockResolvedValueOnce({
        sessions: [firstPage],
        truncated: true,
      });
    daemonMocks.useWorkspace.mockReturnValue({
      client: {
        workspaceByCwd: () => ({ listWorkspaceSessionsPage }),
      },
      actions: {
        listPrLinks: vi.fn().mockResolvedValue({ links: [] }),
      },
    });

    const { result, rerender } = renderHook(
      ({ refreshNonce }) => useWorkspacePrSessionLinks('/repo', refreshNonce),
      { initialProps: { refreshNonce: 0 } },
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(
      result.current.stackSessions?.map((session) => session.sessionId),
    ).toEqual(['sess-1']);

    rerender({ refreshNonce: 1 });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(
      result.current.stackSessions?.map((session) => session.sessionId),
    ).toEqual(['sess-1']);

    rerender({ refreshNonce: 2 });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(
      result.current.stackSessions?.map((session) => session.sessionId),
    ).toEqual(['sess-1']);

    rerender({ refreshNonce: 3 });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(
      result.current.stackSessions?.map((session) => session.sessionId),
    ).toEqual(['sess-1']);
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(6);
  });

  it('keeps optimistic bindings across interrupted refreshes', async () => {
    const prUrl = 'https://github.com/org/repo/pull/88';
    const existing = {
      sessionId: 'sess-1',
      workspaceCwd: '/repo',
      displayName: 'Primary',
      prs: [],
    };
    const listWorkspaceSessionsPage = vi
      .fn()
      .mockResolvedValueOnce({ sessions: [existing] })
      .mockResolvedValueOnce({
        sessions: [existing],
        nextCursor: 'cursor-2',
      })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({
        sessions: [existing],
        nextCursor: 'cursor-2',
      })
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('offline'));
    daemonMocks.useWorkspace.mockReturnValue({
      client: {
        workspaceByCwd: () => ({ listWorkspaceSessionsPage }),
      },
      actions: {
        listPrLinks: vi.fn().mockResolvedValue({ links: [] }),
      },
    });
    const { result, rerender } = renderHook(
      ({ refreshNonce }) => useWorkspacePrSessionLinks('/repo', refreshNonce),
      { initialProps: { refreshNonce: 0 } },
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    act(() => {
      result.current.recordBoundSession(prUrl, 'sess-9');
    });
    expect(result.current.linksByPrUrl.get(prUrl)).toEqual([
      { sessionId: 'sess-9', label: 'sess-9' },
    ]);
    for (const refreshNonce of [1, 2, 3, 4]) {
      rerender({ refreshNonce });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(result.current.linksByPrUrl.get(prUrl)).toEqual([
        { sessionId: 'sess-9', label: 'sess-9' },
      ]);
    }
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(7);
  });

  it('aborts an in-flight session page request on unmount', async () => {
    let signal: AbortSignal | undefined;
    const listWorkspaceSessionsPage = vi.fn(
      (_options?: unknown, request?: { signal?: AbortSignal }) => {
        signal = request?.signal;
        return new Promise(() => {});
      },
    );
    daemonMocks.useWorkspace.mockReturnValue({
      client: {
        workspaceByCwd: () => ({ listWorkspaceSessionsPage }),
      },
      actions: {
        listPrLinks: vi.fn().mockResolvedValue({ links: [] }),
      },
    });

    const { unmount } = renderHook(() => useWorkspacePrSessionLinks('/repo'));
    unmount();
    expect(signal?.aborted).toBe(true);
  });

  it('ignores malformed session page entries while publishing journal links', async () => {
    const prUrl = 'https://github.com/org/repo/pull/77';
    const listPrLinks = vi.fn().mockResolvedValue({
      links: [{ url: prUrl, sessionId: 'sess-j' }],
      partial: false,
      bindingsPartial: false,
    });
    const listWorkspaceSessionsPage = vi.fn().mockResolvedValue({
      sessions: [
        null,
        {
          sessionId: 'ok',
          workspaceCwd: '/repo',
          displayName: 42,
          prs: [null, { url: 42 }],
        },
      ],
    });
    daemonMocks.useWorkspace.mockReturnValue({
      client: {
        workspaceByCwd: () => ({ listWorkspaceSessionsPage }),
      },
      actions: { listPrLinks },
    });

    const { result } = renderHook(() => useWorkspacePrSessionLinks('/repo'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.linksByPrUrl.get(prUrl)).toEqual([
      { sessionId: 'sess-j', label: 'sess-j' },
    ]);
    expect(result.current.stackSessions).toBeUndefined();
  });

  it('prunes an observed unbound session during an incomplete rescan', async () => {
    const prUrl = 'https://github.com/org/repo/pull/77';
    const bound = {
      sessionId: 's',
      workspaceCwd: '/repo',
      displayName: 'Bound task',
      prs: [{ number: 77, url: prUrl, source: 'create', state: 'open' }],
    };
    const listWorkspaceSessionsPage = vi
      .fn()
      .mockResolvedValueOnce({ sessions: [bound] })
      .mockResolvedValueOnce({
        sessions: [
          {
            sessionId: 's',
            workspaceCwd: '/repo',
            displayName: 'Bound task',
            prs: [],
          },
        ],
        truncated: true,
      });
    daemonMocks.useWorkspace.mockReturnValue({
      client: {
        workspaceByCwd: () => ({ listWorkspaceSessionsPage }),
      },
      actions: {
        listPrLinks: vi.fn().mockResolvedValue({ links: [] }),
      },
    });

    const { result, rerender } = renderHook(
      ({ refreshNonce }) => useWorkspacePrSessionLinks('/repo', refreshNonce),
      { initialProps: { refreshNonce: 0 } },
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.linksByPrUrl.get(prUrl)).toEqual([
      { sessionId: 's', label: 'Bound task' },
    ]);
    expect(result.current.stackSessions?.[0]?.prs).toHaveLength(1);

    rerender({ refreshNonce: 1 });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.linksByPrUrl.get(prUrl)).toBeUndefined();
    expect(result.current.stackSessions?.[0]?.prs).toEqual([]);
  });

  it('preserves prior bindings when an incomplete session row omits prs', async () => {
    const prUrl = 'https://github.com/org/repo/pull/77';
    const bound = {
      sessionId: 's',
      workspaceCwd: '/repo',
      displayName: 'Bound task',
      prs: [
        {
          number: 77,
          url: prUrl,
          source: 'create',
          state: 'open',
          activity: {
            observedAt: '2026-12-29T00:00:00.000Z',
            mergeable: 'conflicting',
          },
        },
      ],
    };
    const listWorkspaceSessionsPage = vi
      .fn()
      .mockResolvedValueOnce({ sessions: [bound] })
      .mockResolvedValueOnce({
        sessions: [
          {
            sessionId: 's',
            workspaceCwd: '/repo',
            displayName: 'Bound task',
          },
        ],
        truncated: true,
      });
    daemonMocks.useWorkspace.mockReturnValue({
      client: {
        workspaceByCwd: () => ({ listWorkspaceSessionsPage }),
      },
      actions: {
        listPrLinks: vi.fn().mockResolvedValue({ links: [] }),
      },
    });

    const { result, rerender } = renderHook(
      ({ refreshNonce }) => useWorkspacePrSessionLinks('/repo', refreshNonce),
      { initialProps: { refreshNonce: 0 } },
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    rerender({ refreshNonce: 1 });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.linksByPrUrl.get(prUrl)).toEqual([
      { sessionId: 's', label: 'Bound task' },
    ]);
    expect(result.current.activityByPrUrl.get(prUrl)).toMatchObject({
      mergeable: 'conflicting',
    });
    expect(result.current.stackSessions?.[0]?.prs).toHaveLength(1);
  });

  it('prunes deleted sessions when the session page is complete despite partial bindings', async () => {
    const prUrl = 'https://github.com/org/repo/pull/77';
    const sessionA = {
      sessionId: 'a',
      workspaceCwd: '/repo',
      displayName: 'A',
      prs: [{ number: 77, url: prUrl, source: 'create', state: 'open' }],
    };
    const listWorkspaceSessionsPage = vi
      .fn()
      .mockResolvedValueOnce({ sessions: [sessionA] })
      .mockResolvedValueOnce({ sessions: [] });
    daemonMocks.useWorkspace.mockReturnValue({
      client: {
        workspaceByCwd: () => ({ listWorkspaceSessionsPage }),
      },
      actions: {
        listPrLinks: vi.fn().mockResolvedValue({
          links: [],
          partial: true,
          bindingsPartial: true,
        }),
      },
    });

    const { result, rerender } = renderHook(
      ({ refreshNonce }) => useWorkspacePrSessionLinks('/repo', refreshNonce),
      { initialProps: { refreshNonce: 0 } },
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.linksByPrUrl.get(prUrl)).toEqual([
      { sessionId: 'a', label: 'A' },
    ]);

    rerender({ refreshNonce: 1 });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.linksByPrUrl.get(prUrl)).toBeUndefined();
  });

  it('retains journal-only verify state and drops removed binding links on a partial response', async () => {
    const verifyUrl = 'https://github.com/org/repo/pull/78';
    const bindingUrl = 'https://github.com/org/repo/pull/79';
    const listPrLinks = vi
      .fn()
      .mockResolvedValueOnce({
        links: [
          {
            url: verifyUrl,
            sessionId: 'vs',
            kind: 'verify',
            activity: {
              observedAt: '2026-12-29T00:00:00.000Z',
              mergeable: 'conflicting',
            },
          },
          { url: bindingUrl, sessionId: 'bs', kind: 'binding' },
        ],
        partial: false,
        bindingsPartial: false,
        linksPartial: false,
      })
      .mockResolvedValueOnce({
        links: [],
        partial: true,
        bindingsPartial: false,
        linksPartial: true,
      });
    const listWorkspaceSessionsPage = vi
      .fn()
      .mockResolvedValue({ sessions: [] });
    daemonMocks.useWorkspace.mockReturnValue({
      client: {
        workspaceByCwd: () => ({ listWorkspaceSessionsPage }),
      },
      actions: { listPrLinks },
    });

    const { result, rerender } = renderHook(
      ({ refreshNonce }) => useWorkspacePrSessionLinks('/repo', refreshNonce),
      { initialProps: { refreshNonce: 0 } },
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.linksByPrUrl.get(verifyUrl)).toEqual([
      { sessionId: 'vs', label: 'vs' },
    ]);
    expect(result.current.linksByPrUrl.get(bindingUrl)).toEqual([
      { sessionId: 'bs', label: 'bs' },
    ]);

    rerender({ refreshNonce: 1 });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.linksByPrUrl.get(verifyUrl)).toEqual([
      { sessionId: 'vs', label: 'vs' },
    ]);
    expect(result.current.linksByPrUrl.get(bindingUrl)).toBeUndefined();
    expect(result.current.activityByPrUrl.get(verifyUrl)).toMatchObject({
      mergeable: 'conflicting',
    });
  });

  it('caps session page walks and keeps the stack catalog unavailable', async () => {
    let page = 0;
    const listWorkspaceSessionsPage = vi.fn().mockImplementation(async () => {
      page += 1;
      return {
        sessions: [
          {
            sessionId: `sess-${page}`,
            workspaceCwd: '/repo',
            displayName: `Task ${page}`,
            prs: [],
          },
        ],
        nextCursor: `cursor-${page + 1}`,
      };
    });
    daemonMocks.useWorkspace.mockReturnValue({
      client: {
        workspaceByCwd: () => ({ listWorkspaceSessionsPage }),
      },
      actions: {
        listPrLinks: vi.fn().mockResolvedValue({ links: [] }),
      },
    });

    const { result } = renderHook(() => useWorkspacePrSessionLinks('/repo'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(10);
    expect(result.current.stackSessions).toBeUndefined();
  });

  it('does not publish a complete stack snapshot when binding scan is partial', async () => {
    const prUrl = 'https://github.com/org/repo/pull/77';
    const listWorkspaceSessionsPage = vi.fn().mockResolvedValue({
      sessions: [
        {
          sessionId: 's',
          workspaceCwd: '/repo',
          displayName: 'S',
          prs: [{ number: 77, url: prUrl, source: 'create', state: 'open' }],
        },
      ],
    });
    daemonMocks.useWorkspace.mockReturnValue({
      client: {
        workspaceByCwd: () => ({ listWorkspaceSessionsPage }),
      },
      actions: {
        listPrLinks: vi.fn().mockResolvedValue({
          links: [],
          partial: true,
        }),
      },
    });

    const { result } = renderHook(() => useWorkspacePrSessionLinks('/repo'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.linksByPrUrl.get(prUrl)).toEqual([
      { sessionId: 's', label: 'S' },
    ]);
    expect(result.current.stackSessions).toBeUndefined();
  });

  it('clears removed stack fields on an authoritative rescan', async () => {
    const upstream = {
      sessionId: 'up',
      workspaceCwd: '/repo',
      displayName: 'Up',
      prs: [
        {
          number: 1,
          url: 'https://github.com/org/repo/pull/1',
          source: 'create',
          state: 'open',
          headRefName: 'lower',
          baseRefName: 'main',
        },
      ],
    };
    const downstreamBefore = {
      sessionId: 'down',
      workspaceCwd: '/repo',
      displayName: 'Down',
      dependsOnSessionIds: ['up'],
      worktree: {
        slug: 'down',
        path: '/wt/down',
        branch: 'upper',
        baseBranch: 'lower',
        baseCommit: 'abcdef1234567890',
      },
    };
    const downstreamAfter = {
      sessionId: 'down',
      workspaceCwd: '/repo',
      displayName: 'Down',
    };
    const listWorkspaceSessionsPage = vi
      .fn()
      .mockResolvedValueOnce({
        sessions: [upstream, downstreamBefore],
      })
      .mockResolvedValueOnce({
        sessions: [upstream, downstreamAfter],
      });
    daemonMocks.useWorkspace.mockReturnValue({
      client: {
        workspaceByCwd: () => ({ listWorkspaceSessionsPage }),
      },
      actions: {
        listPrLinks: vi.fn().mockResolvedValue({ links: [] }),
      },
    });

    const { result, rerender } = renderHook(
      ({ refreshNonce }) => useWorkspacePrSessionLinks('/repo', refreshNonce),
      { initialProps: { refreshNonce: 0 } },
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const before = result.current.stackSessions?.find(
      (session) => session.sessionId === 'down',
    );
    expect(before?.worktree).toBeDefined();
    expect(before?.dependsOnSessionIds).toEqual(['up']);

    rerender({ refreshNonce: 1 });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const after = result.current.stackSessions?.find(
      (session) => session.sessionId === 'down',
    );
    expect(after?.worktree).toBeUndefined();
    expect(after?.dependsOnSessionIds).toBeUndefined();
  });

  it('drops authoritative journal state when only an incomplete session page remains', async () => {
    const prUrl = 'https://github.com/org/repo/pull/77';
    const listPrLinks = vi
      .fn()
      .mockResolvedValueOnce({
        links: [
          {
            url: prUrl,
            sessionId: 'sess-1',
            activity: {
              observedAt: '2026-12-29T00:00:00.000Z',
              mergeable: 'conflicting',
            },
          },
        ],
        partial: false,
        bindingsPartial: false,
      })
      .mockResolvedValueOnce({
        links: [],
        partial: false,
        bindingsPartial: false,
      });
    const listWorkspaceSessionsPage = vi.fn().mockResolvedValue({
      sessions: [],
      nextCursor: 'cursor-repeat',
    });
    daemonMocks.useWorkspace.mockReturnValue({
      client: {
        workspaceByCwd: () => ({ listWorkspaceSessionsPage }),
      },
      actions: { listPrLinks },
    });

    const { result, rerender } = renderHook(
      ({ refreshNonce }) => useWorkspacePrSessionLinks('/repo', refreshNonce),
      { initialProps: { refreshNonce: 0 } },
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.linksByPrUrl.get(prUrl)).toEqual([
      { sessionId: 'sess-1', label: 'sess-1' },
    ]);
    expect(result.current.activityByPrUrl.get(prUrl)).toMatchObject({
      mergeable: 'conflicting',
    });

    rerender({ refreshNonce: 1 });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.linksByPrUrl.get(prUrl)).toBeUndefined();
    expect(result.current.activityByPrUrl.get(prUrl)).toBeUndefined();
  });

  it('preserves journal-only link and activity state when a later journal scan fails', async () => {
    const prUrl = 'https://github.com/org/repo/pull/77';
    const listPrLinks = vi
      .fn()
      .mockResolvedValueOnce({
        links: [
          {
            url: prUrl,
            sessionId: 'sess-j',
            activity: {
              observedAt: '2026-12-29T00:00:00.000Z',
              mergeable: 'conflicting',
            },
          },
        ],
        partial: false,
        bindingsPartial: false,
      })
      .mockRejectedValueOnce(new Error('offline'));
    const listWorkspaceSessionsPage = vi
      .fn()
      .mockResolvedValue({ sessions: [] });
    daemonMocks.useWorkspace.mockReturnValue({
      client: {
        workspaceByCwd: () => ({ listWorkspaceSessionsPage }),
      },
      actions: { listPrLinks },
    });

    const { result, rerender } = renderHook(
      ({ refreshNonce }) => useWorkspacePrSessionLinks('/repo', refreshNonce),
      { initialProps: { refreshNonce: 0 } },
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.linksByPrUrl.get(prUrl)).toEqual([
      { sessionId: 'sess-j', label: 'sess-j' },
    ]);
    expect(result.current.activityByPrUrl.get(prUrl)).toMatchObject({
      mergeable: 'conflicting',
    });

    rerender({ refreshNonce: 1 });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.linksByPrUrl.get(prUrl)).toEqual([
      { sessionId: 'sess-j', label: 'sess-j' },
    ]);
    expect(result.current.activityByPrUrl.get(prUrl)).toMatchObject({
      mergeable: 'conflicting',
    });
  });

  it('useWorkspacePrSessionLinks optimistically records and deduplicates bound sessions', async () => {
    daemonMocks.useWorkspace.mockReturnValue({
      client: {
        workspaceByCwd: () => ({
          listWorkspaceSessions: vi
            .fn()
            .mockResolvedValue([
              { sessionId: 'sess-1', displayName: 'Primary task', prs: [] },
            ]),
        }),
      },
      actions: {
        listPrLinks: vi.fn().mockResolvedValue({ links: [] }),
      },
    });

    const { result } = renderHook(() => useWorkspacePrSessionLinks('/repo'));
    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      result.current.recordBoundSession(
        'https://github.com/org/repo/pull/77',
        'sess-1',
      );
      result.current.recordBoundSession(
        'https://GitHub.com/org/repo/pull/77/',
        'sess-1',
      );
    });

    expect(result.current.linksByPrUrl.size).toBe(1);
    expect(
      result.current.linksByPrUrl.get('https://github.com/org/repo/pull/77'),
    ).toEqual([{ sessionId: 'sess-1', label: 'Primary task' }]);
  });
});
