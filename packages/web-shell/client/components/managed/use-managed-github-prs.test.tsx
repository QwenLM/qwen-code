// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { useState } from 'react';
import { ManagedGitHubPrsDialogs } from './ManagedGitHubPrsDialogs';
import { ManagedSessionActions } from './ManagedSessionActions';
import { I18nProvider } from '../../i18n';
import { describe, expect, it, vi } from 'vitest';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import { useManagedGitHubPrs } from './use-managed-github-prs';

const session = (sessionId: string): ManagedAgentSessionSummary =>
  ({
    sessionId,
    title: sessionId,
    workspace: { workspaceId: 'ws-1', cwdRelative: '.' },
    phase: 'completed',
    createdAt: 1,
    admittedAt: 1,
    updatedAt: 1,
    runtimeReady: true,
    runtimeState: 'ready',
    capabilities: { canSend: true, canCancel: false },
  }) as ManagedAgentSessionSummary;

function makeProvider(
  githubPrs: NonNullable<ManagedAgentProvider['githubPrs']>,
): ManagedAgentProvider {
  return {
    storageKey: 'storage',
    githubPrs,
  } as unknown as ManagedAgentProvider;
}

function makeGitHubPrs(
  overrides: Partial<NonNullable<ManagedAgentProvider['githubPrs']>> = {},
): NonNullable<ManagedAgentProvider['githubPrs']> {
  return {
    bindSessionPr: vi.fn(),
    unbindSessionPr: vi.fn(),
    refreshSessionPrs: vi.fn(),
    listWorkspacePrs: vi.fn(),
    listWorkspacePrFiles: vi.fn(),
    getCredentialStatus: vi.fn(),
    setCredential: vi.fn(),
    ...overrides,
  };
}

describe('useManagedGitHubPrs', () => {
  it.each([true, false])(
    'restores the preview trigger after closing (switch to full: %s)',
    (openFull) => {
      const preview = {
        list: vi.fn(
          (_request: unknown, _signal: AbortSignal) =>
            new Promise<never>(() => {}),
        ),
        checks: vi.fn(),
      };
      const githubPrs = makeGitHubPrs({
        preview,
        listWorkspacePrs: vi.fn(() => new Promise<never>(() => {})),
        getCredentialStatus: vi.fn(() => new Promise<never>(() => {})),
      });
      const provider = makeProvider(githubPrs);
      function Host() {
        const controller = useManagedGitHubPrs({
          provider,
          interactive: true,
          clientId: 'client',
          t: (key) => key,
          setSessions: vi.fn(),
          setListRevision: vi.fn(),
        });
        return (
          <>
            <button
              onClick={(event) =>
                controller.openWorkspace?.(
                  'ws',
                  'Project',
                  undefined,
                  event.currentTarget,
                )
              }
            >
              Preview
            </button>
            <ManagedGitHubPrsDialogs controller={controller} sessions={[]} />
          </>
        );
      }
      const view = render(
        <I18nProvider language="en">
          <Host />
        </I18nProvider>,
      );
      const launcher = screen.getByText('Preview');
      expect(document.activeElement === launcher).toBe(false);
      fireEvent.click(launcher);
      expect(preview.list).toHaveBeenCalledOnce();
      expect(preview.list).toHaveBeenCalledWith(
        { clientId: 'client', workspaceId: 'ws', cwdRelative: '.', version: 1 },
        expect.any(AbortSignal),
      );
      expect(preview.checks).not.toHaveBeenCalled();
      expect(githubPrs.listWorkspacePrs).not.toHaveBeenCalled();
      expect(githubPrs.getCredentialStatus).not.toHaveBeenCalled();
      const full = screen.getByRole('button', { name: 'Open full list' });
      full.focus();
      if (openFull) {
        fireEvent.click(full);
        expect(preview.list.mock.calls[0]![1].aborted).toBe(true);
        expect(screen.queryByText('Open full list')).toBeNull();
        expect(githubPrs.listWorkspacePrs).toHaveBeenCalledOnce();
        expect(preview.list).toHaveBeenCalledOnce();
      }
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(document.activeElement === launcher).toBe(true);
      view.unmount();
    },
  );

  it('discards preview when the context changes, even if it changes back', () => {
    const provider = makeProvider(
      makeGitHubPrs({
        preview: { list: vi.fn(), checks: vi.fn() },
      }),
    );
    const initialProps = { provider, clientId: 'client', workspaceId: 'ws' };
    const { result, rerender } = renderHook(
      (props) =>
        useManagedGitHubPrs({
          ...props,
          interactive: true,
          t: (key) => key,
          setSessions: vi.fn(),
          setListRevision: vi.fn(),
        }),
      { initialProps },
    );
    for (const change of [
      { provider: { ...provider } },
      { clientId: 'other' },
      { workspaceId: 'other' },
    ]) {
      act(() =>
        result.current.openWorkspace?.(
          'ws',
          'Project',
          '.',
          document.createElement('button'),
        ),
      );
      expect(result.current.githubPrsWorkspace?.preview).toBe(true);
      rerender({ ...initialProps, ...change });
      expect(result.current.githubPrsWorkspace).toBeUndefined();
      rerender(initialProps);
      expect(result.current.githubPrsWorkspace).toBeUndefined();
    }
    act(() =>
      result.current.openWorkspace?.(
        'ws',
        'Project',
        '.',
        document.createElement('button'),
      ),
    );
    act(() => result.current.invalidatePreview());
    expect(result.current.githubPrsWorkspace).toBeUndefined();
    act(() => result.current.openWorkspace?.('ws', 'Project'));
    act(() => result.current.invalidatePreview());
    expect(result.current.githubPrsWorkspace?.preview).toBe(false);
  });

  it('returns keyboard focus to the menu that opened Bind PR', async () => {
    const provider = makeProvider(makeGitHubPrs());
    const sessions = [session('alpha'), session('beta')];
    function Host() {
      const controller = useManagedGitHubPrs({
        provider,
        interactive: true,
        clientId: 'client-1',
        t: (key) => key,
        setSessions: vi.fn(),
        setListRevision: vi.fn(),
        applyOpenSessionPrs: vi.fn(),
      });
      return (
        <>
          {sessions.map((s) => (
            <ManagedSessionActions
              key={s.sessionId}
              session={s}
              lifecycle={false}
              onConfirm={vi.fn()}
              onAction={vi.fn()}
              {...controller.sessionActions(s)}
            />
          ))}
          <ManagedGitHubPrsDialogs
            controller={controller}
            sessions={sessions}
          />
        </>
      );
    }
    const view = render(
      <I18nProvider language="en">
        <Host />
      </I18nProvider>,
    );
    const trigger = screen.getByRole('button', {
      name: 'Session actions: alpha',
    });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    const item = await screen.findByRole('menuitem', { name: 'Bind PR' });
    item.focus();
    fireEvent.keyDown(item, { key: 'Enter' });
    const input = await screen.findByRole('textbox');
    await waitFor(() => expect(document.activeElement === input).toBe(true));
    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement === trigger).toBe(true);
    view.unmount();
  });

  it('ignores late bind outcomes after close or switching sessions', async () => {
    let resolveFirst!: (value: { sessionId: string; prs: [] }) => void;
    let rejectThird!: (error: Error) => void;
    const bindSessionPr = vi
      .fn()
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          rejectThird = reject;
        }),
      );
    const applyOpenSessionPrs = vi.fn();
    const provider = makeProvider(makeGitHubPrs({ bindSessionPr }));
    const { result } = renderHook(() =>
      useManagedGitHubPrs({
        provider,
        interactive: true,
        clientId: 'client-1',
        t: (key) => key,
        setSessions: vi.fn(),
        setListRevision: vi.fn(),
        applyOpenSessionPrs,
      }),
    );

    const alpha = session('sess-a');
    act(() => {
      result.current.sessionActions(alpha).onBindPr?.();
    });
    let first!: Promise<void>;
    act(() => {
      first = result.current.bind({ ref: '42' });
    });
    act(() => {
      result.current.closeBind();
    });
    await act(async () => {
      resolveFirst({ sessionId: 'sess-a', prs: [] });
      await first;
    });
    expect(applyOpenSessionPrs).toHaveBeenCalledWith('sess-a', []);
    expect(result.current.bindPrTarget).toBeUndefined();
    expect(result.current.bindPrBusy).toBe(false);
    expect(result.current.bindPrError).toBeUndefined();

    act(() => {
      result.current.sessionActions(alpha).onBindPr?.();
    });
    let third!: Promise<void>;
    act(() => {
      third = result.current.bind({ ref: '43' });
    });
    const beta = session('sess-b');
    act(() => {
      result.current.sessionActions(beta).onBindPr?.();
    });
    await act(async () => {
      rejectThird(new Error('stale failure'));
      await third;
    });
    expect(result.current.bindPrTarget?.sessionId).toBe('sess-b');
    expect(result.current.bindPrError).toBeUndefined();
    expect(result.current.bindPrBusy).toBe(false);
  });

  it('ignores stale unbind failures after the dialog closes', async () => {
    let rejectUnbind!: (error: Error) => void;
    const unbindSessionPr = vi.fn().mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectUnbind = reject;
      }),
    );
    const provider = makeProvider(makeGitHubPrs({ unbindSessionPr }));
    const { result } = renderHook(() =>
      useManagedGitHubPrs({
        provider,
        interactive: true,
        clientId: 'client-1',
        t: (key) => key,
        setSessions: vi.fn(),
        setListRevision: vi.fn(),
      }),
    );
    act(() => {
      result.current.sessionActions(session('sess-a')).onBindPr?.();
    });
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.unbind({ number: 42, url: 'https://x/pull/42' });
    });
    act(() => {
      result.current.closeBind();
    });
    await act(async () => {
      rejectUnbind(new Error('stale unbind failure'));
      await pending;
    });
    expect(result.current.bindPrError).toBeUndefined();
    expect(result.current.unbindingPrNumber).toBeNull();
  });

  it('refreshes session PRs, toggles workspace dialog, and gates sessionActions on mutability', async () => {
    const refreshedPrs = [
      {
        number: 88,
        url: 'https://github.com/org/repo/pull/88',
        state: 'merged' as const,
      },
    ];
    const refreshSessionPrs = vi
      .fn()
      .mockResolvedValue({ sessionId: 'sess-a', prs: refreshedPrs });
    const applyOpenSessionPrs = vi.fn();
    const setSessions = vi.fn();
    const setListRevision = vi.fn();
    const provider = makeProvider(makeGitHubPrs({ refreshSessionPrs }));

    const { result } = renderHook(() =>
      useManagedGitHubPrs({
        provider,
        interactive: true,
        clientId: 'client-1',
        t: (key) => key,
        setSessions,
        setListRevision,
        applyOpenSessionPrs,
      }),
    );

    // Mutable session with PRs gets both bind and refresh actions.
    const activeWithPrs: ManagedAgentSessionSummary = {
      ...session('sess-a'),
      prs: [
        {
          number: 88,
          url: 'https://github.com/org/repo/pull/88',
          state: 'open',
        },
      ],
    };
    const actions = result.current.sessionActions(activeWithPrs);
    expect(actions.onBindPr).toBeTypeOf('function');
    expect(actions.onRefreshPrs).toBeTypeOf('function');

    await act(async () => {
      actions.onRefreshPrs?.();
      await Promise.resolve();
    });
    expect(refreshSessionPrs).toHaveBeenCalledWith('sess-a', {
      clientId: 'client-1',
    });
    expect(applyOpenSessionPrs).toHaveBeenCalledWith('sess-a', refreshedPrs);
    expect(setSessions).toHaveBeenCalled();

    // Session without bound PRs gets onBindPr but omits onRefreshPrs.
    const withoutPrsActions = result.current.sessionActions(
      session('sess-empty'),
    );
    expect(withoutPrsActions.onBindPr).toBeTypeOf('function');
    expect(withoutPrsActions.onRefreshPrs).toBeUndefined();

    // Non-interactive mode hides sessionActions and openWorkspace.
    const { result: nonInteractive } = renderHook(() =>
      useManagedGitHubPrs({
        provider,
        interactive: false,
        clientId: 'client-1',
        t: (key) => key,
        setSessions: vi.fn(),
        setListRevision: vi.fn(),
      }),
    );
    expect(nonInteractive.current.sessionActions(activeWithPrs)).toEqual({});
    expect(nonInteractive.current.openWorkspace).toBeUndefined();

    // Workspace PRs dialog open/close state.
    act(() => {
      result.current.openWorkspace?.('ws-1', 'Workspace One', 'packages/core');
    });
    expect(result.current.githubPrsWorkspace).toEqual({
      workspaceId: 'ws-1',
      label: 'Workspace One',
      cwdRelative: 'packages/core',
      preview: false,
      previewTrigger: undefined,
      scope: expect.objectContaining({ provider, clientId: 'client-1' }),
    });
    act(() => {
      result.current.closeWorkspace();
    });
    expect(result.current.githubPrsWorkspace).toBeUndefined();
  });

  it('clears the target row badges when a refresh returns no pull requests', async () => {
    const refreshSessionPrs = vi
      .fn()
      .mockResolvedValue({ sessionId: 'sess-a', prs: [] });
    const provider = makeProvider(makeGitHubPrs({ refreshSessionPrs }));
    const applyOpenSessionPrs = vi.fn();
    const initialSessions: ManagedAgentSessionSummary[] = [
      {
        ...session('sess-a'),
        prs: [
          {
            number: 88,
            url: 'https://github.com/org/repo/pull/88',
            state: 'open',
          },
        ],
      },
      {
        ...session('sess-b'),
        prs: [
          {
            number: 9,
            url: 'https://github.com/org/repo/pull/9',
            state: 'open',
          },
        ],
      },
    ];

    const { result } = renderHook(() => {
      const [sessions, setSessions] = useState(initialSessions);
      const [listRevision, setListRevision] = useState(0);
      const controller = useManagedGitHubPrs({
        provider,
        interactive: true,
        clientId: 'client-1',
        t: (key) => key,
        setSessions,
        setListRevision,
        applyOpenSessionPrs,
      });
      return { controller, sessions, listRevision };
    });

    const actions = result.current.controller.sessionActions(
      initialSessions[0]!,
    );
    await act(async () => {
      actions.onRefreshPrs?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(refreshSessionPrs).toHaveBeenCalledWith('sess-a', {
      clientId: 'client-1',
    });
    expect(applyOpenSessionPrs).toHaveBeenCalledWith('sess-a', []);
    expect(result.current.sessions[0]?.prs).toBeUndefined();
    expect(result.current.sessions[1]?.prs).toEqual(initialSessions[1]!.prs);
    expect(result.current.listRevision).toBe(1);
  });

  it('keeps existing bound pull requests when a refresh rejects', async () => {
    const refreshSessionPrs = vi
      .fn()
      .mockRejectedValue(new Error('refresh failed'));
    const provider = makeProvider(makeGitHubPrs({ refreshSessionPrs }));
    const applyOpenSessionPrs = vi.fn();
    const initialSessions: ManagedAgentSessionSummary[] = [
      {
        ...session('sess-a'),
        prs: [
          {
            number: 88,
            url: 'https://github.com/org/repo/pull/88',
            state: 'open',
          },
        ],
      },
    ];

    const { result } = renderHook(() => {
      const [sessions, setSessions] = useState(initialSessions);
      const [listRevision, setListRevision] = useState(0);
      const controller = useManagedGitHubPrs({
        provider,
        interactive: true,
        clientId: 'client-1',
        t: (key) => key,
        setSessions,
        setListRevision,
        applyOpenSessionPrs,
      });
      return { controller, sessions, listRevision };
    });

    const actions = result.current.controller.sessionActions(
      initialSessions[0]!,
    );
    await act(async () => {
      actions.onRefreshPrs?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(refreshSessionPrs).toHaveBeenCalledWith('sess-a', {
      clientId: 'client-1',
    });
    expect(applyOpenSessionPrs).not.toHaveBeenCalled();
    expect(result.current.sessions[0]?.prs).toEqual(initialSessions[0]!.prs);
    expect(result.current.listRevision).toBe(0);
  });
});
