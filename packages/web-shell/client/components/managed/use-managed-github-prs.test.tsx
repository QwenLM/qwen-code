// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { useState } from 'react';
import { ManagedGitHubPrsDialogs } from './ManagedGitHubPrsDialogs';
import { ManagedSessionActions } from './ManagedSessionActions';
import { getTranslator, I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { TOAST_REQUEST_EVENT, WindowToastHost } from '../ToastHost';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
  afterEach(cleanup);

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

  const pr = { number: 42, url: 'https://github.com/org/app/pull/42' };
  const added = { number: 73, url: 'https://github.com/org/app/pull/73' };
  const alpha = { ...session('sess-a'), prs: [pr] };
  const beta = {
    ...session('sess-b'),
    workspace: { workspaceId: 'pw_example', cwdRelative: '.' },
    prs: [{ number: 9, url: 'https://github.com/org/tests/pull/9' }],
  };
  type PrSnapshot = { sessionId: string; prs: typeof alpha.prs };

  function renderPrs(api: ReturnType<typeof makeGitHubPrs>) {
    const applyOpenSessionPrs = vi.fn();
    const initialProps = {
      provider: makeProvider(api),
      clientId: 'client-1',
      workspaceId: 'ws-1',
      interactive: true,
    };
    const scope = document.createElement('div');
    const hook = renderHook(
      (props) => {
        const [sessions, setSessions] = useState<ManagedAgentSessionSummary[]>([
          alpha,
          beta,
        ]);
        const [listRevision, setListRevision] = useState(0);
        const controller = useManagedGitHubPrs({
          ...props,
          t: getTranslator('en'),
          setSessions,
          setListRevision,
          applyOpenSessionPrs,
        });
        return { ...controller, sessions, listRevision };
      },
      {
        initialProps,
        wrapper: ({ children }) => (
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={scope}>
              {children}
              <WindowToastHost scope={scope} />
            </WebShellPortalRootContext.Provider>
          </I18nProvider>
        ),
      },
    );
    return { ...hook, initialProps, applyOpenSessionPrs, scope };
  }

  it('clears the target row badges when a refresh returns no pull requests', async () => {
    const refreshSessionPrs = vi
      .fn()
      .mockResolvedValue({ sessionId: 'sess-a', prs: [] });
    const { result, applyOpenSessionPrs } = renderPrs(
      makeGitHubPrs({ refreshSessionPrs }),
    );
    await act(async () => result.current.sessionActions(alpha).onRefreshPrs!());
    expect(refreshSessionPrs).toHaveBeenCalledWith('sess-a', {
      clientId: 'client-1',
    });
    expect(applyOpenSessionPrs).toHaveBeenCalledWith('sess-a', []);
    expect(result.current.sessions[0]?.prs).toBeUndefined();
    expect(result.current.sessions[1]?.prs).toEqual(beta.prs);
    expect(result.current.listRevision).toBe(1);
  });

  it.each([beta, { prs: [] }, { sessionId: alpha.sessionId }])(
    'rejects an invalid refresh snapshot without touching either session (%#)',
    async (snapshot) => {
      const { result, applyOpenSessionPrs } = renderPrs(
        makeGitHubPrs({
          refreshSessionPrs: vi.fn().mockResolvedValue(snapshot),
        }),
      );
      await act(async () =>
        result.current.sessionActions(alpha).onRefreshPrs!(),
      );
      expect(result.current.sessions).toEqual([alpha, beta]);
      expect(result.current.listRevision).toBe(0);
      expect(applyOpenSessionPrs).not.toHaveBeenCalled();
      expect(screen.getByRole('status').textContent).toMatch(/failed/i);
    },
  );

  it('never revives an unbound PR when a pre-unbind refresh arrives late', async () => {
    const refresh = Promise.withResolvers<PrSnapshot>();
    const { result, applyOpenSessionPrs } = renderPrs(
      makeGitHubPrs({
        refreshSessionPrs: vi.fn(() => refresh.promise),
        unbindSessionPr: vi
          .fn()
          .mockResolvedValue({ sessionId: 'sess-a', prs: [] }),
      }),
    );
    const actions = result.current.sessionActions(alpha);
    act(() => {
      actions.onRefreshPrs!();
      actions.onBindPr!();
    });
    await act(() => result.current.unbind(pr));
    expect(result.current.sessions[0]?.prs).toBeUndefined();
    await act(async () => refresh.resolve(alpha));
    expect(result.current.sessions[0]?.prs).toBeUndefined();
    expect(result.current.bindPrTarget).toMatchObject({
      sessionId: 'sess-a',
      prs: undefined,
    });
    expect(applyOpenSessionPrs.mock.calls).toEqual([['sess-a', []]]);
    expect(result.current.listRevision).toBe(1);
  });

  it('protects a bind from overlapping refreshes but accepts a subsequent refresh', async () => {
    const bind = Promise.withResolvers<PrSnapshot>();
    const stale = Promise.withResolvers<PrSnapshot>();
    const bound = { sessionId: 'sess-a', prs: [pr, added] };
    const merged = { ...added, state: 'merged' };
    const refreshSessionPrs = vi.fn(() => stale.promise);
    const { result, applyOpenSessionPrs } = renderPrs(
      makeGitHubPrs({
        bindSessionPr: vi.fn(() => bind.promise),
        refreshSessionPrs,
      }),
    );
    const actions = result.current.sessionActions(alpha);
    act(() => {
      actions.onRefreshPrs!();
      actions.onBindPr!();
    });
    act(() => {
      void result.current.bind(added);
    });
    act(() => {
      result.current.closeBind();
      actions.onRefreshPrs!();
    });
    expect(screen.getByRole('status').textContent).toContain(
      'bindings are changing',
    );
    expect(refreshSessionPrs).toHaveBeenCalledTimes(1);
    await act(async () => bind.resolve(bound));
    await act(async () => stale.resolve(alpha));
    expect(result.current.sessions[0]?.prs).toEqual(bound.prs);
    expect(applyOpenSessionPrs.mock.calls).toEqual([['sess-a', bound.prs]]);
    refreshSessionPrs.mockResolvedValue({
      sessionId: 'sess-a',
      prs: [pr, merged],
    });
    await act(async () => actions.onRefreshPrs!());
    expect(result.current.sessions[0]?.prs).toEqual([pr, merged]);
    expect(result.current.listRevision).toBe(2);
  });

  it.each(['bind', 'unbind'] as const)(
    'ignores a late %s after a newer write in the same session',
    async (first) => {
      const pending = Promise.withResolvers<PrSnapshot>();
      const bound = { sessionId: 'sess-a', prs: [pr, added] };
      const unbound = { sessionId: 'sess-a', prs: [] };
      const { result, applyOpenSessionPrs } = renderPrs(
        makeGitHubPrs({
          bindSessionPr: vi
            .fn()
            .mockReturnValue(
              first === 'bind' ? pending.promise : Promise.resolve(bound),
            ),
          unbindSessionPr: vi
            .fn()
            .mockReturnValue(
              first === 'unbind' ? pending.promise : Promise.resolve(unbound),
            ),
        }),
      );
      const open = result.current.sessionActions(alpha).onBindPr!;
      act(open);
      act(() => {
        void (first === 'bind'
          ? result.current.bind(added)
          : result.current.unbind(pr));
      });
      act(() => {
        result.current.closeBind();
        open();
      });
      await act(() =>
        first === 'bind'
          ? result.current.unbind(pr)
          : result.current.bind(added),
      );
      await act(async () =>
        pending.resolve(first === 'bind' ? bound : unbound),
      );
      const expected = first === 'bind' ? [] : bound.prs;
      expect(result.current.sessions[0]?.prs ?? []).toEqual(expected);
      expect(applyOpenSessionPrs.mock.calls).toEqual([['sess-a', expected]]);
      expect(result.current.listRevision).toBe(1);
      expect(result.current.bindPrTarget?.sessionId).toBe(
        first === 'bind' ? 'sess-a' : undefined,
      );
      expect(result.current.bindPrTarget?.prs).toBeUndefined();
    },
  );

  it.each([
    ['bind', 'success'],
    ['bind', 'failure'],
    ['unbind', 'success'],
    ['unbind', 'failure'],
  ] as const)(
    'keeps a successful %s when the next bind fails (%s first)',
    async (operation, first) => {
      const write = Promise.withResolvers<PrSnapshot>();
      const failed = Promise.withResolvers<never>();
      const bindSessionPr = vi.fn();
      if (operation === 'bind')
        bindSessionPr.mockReturnValueOnce(write.promise);
      bindSessionPr.mockReturnValueOnce(failed.promise);
      const { result, applyOpenSessionPrs } = renderPrs(
        makeGitHubPrs({
          bindSessionPr,
          unbindSessionPr: vi.fn(() => write.promise),
        }),
      );
      const open = result.current.sessionActions(alpha).onBindPr!;
      act(open);
      act(() => {
        if (operation === 'bind') void result.current.bind(added);
        else void result.current.unbind(pr);
      });
      act(() => {
        result.current.closeBind();
        open();
      });
      act(() => {
        void result.current.bind({ ref: '99' });
      });
      const prs = operation === 'bind' ? [pr, added] : [];
      const succeed = () => write.resolve({ sessionId: alpha.sessionId, prs });
      const fail = () => failed.reject(new Error('missing #99'));
      await act(async () => (first === 'success' ? succeed() : fail()));
      expect(result.current.bindPrBusy).toBe(first === 'success');
      await act(async () => (first === 'success' ? fail() : succeed()));
      expect(result.current.bindPrError).toContain('missing #99');
      expect(result.current.bindPrTarget?.sessionId).toBe(alpha.sessionId);
      expect(result.current.bindPrTarget?.prs ?? []).toEqual(prs);
      expect(result.current.sessions[0]?.prs ?? []).toEqual(prs);
      expect(applyOpenSessionPrs.mock.calls).toEqual([[alpha.sessionId, prs]]);
      expect(result.current.listRevision).toBe(1);
    },
  );

  it('keeps a newer bind busy through an old failure and releases it for retry', async () => {
    const old = Promise.withResolvers<PrSnapshot>();
    const latest = Promise.withResolvers<PrSnapshot>();
    const api = makeGitHubPrs({
      unbindSessionPr: vi.fn(() => old.promise),
      bindSessionPr: vi
        .fn()
        .mockReturnValueOnce(latest.promise)
        .mockResolvedValue({ sessionId: 'sess-a', prs: [pr, added] }),
    });
    const { result } = renderPrs(api);
    const open = result.current.sessionActions(alpha).onBindPr!;
    act(open);
    act(() => {
      void result.current.unbind(pr);
    });
    act(() => {
      result.current.closeBind();
      open();
    });
    act(() => {
      void result.current.bind({ ref: '73' });
    });
    await act(async () => old.reject(new Error('outdated')));
    expect(result.current.bindPrBusy).toBe(true);
    expect(result.current.bindPrError).toBeUndefined();
    await act(async () => latest.reject(new Error('current')));
    expect(result.current.bindPrBusy).toBe(false);
    expect(result.current.bindPrError).toContain('current');
    expect(result.current.listRevision).toBe(0);
    await act(() => result.current.bind(added));
    expect(result.current.sessions[0]?.prs).toEqual([pr, added]);
    expect(result.current.bindPrError).toBeUndefined();
    expect(result.current.bindPrTarget).toBeUndefined();
  });

  it('accepts both workspaces’ writes without closing the other session’s dialog', async () => {
    const bind = Promise.withResolvers<PrSnapshot>();
    const unbind = Promise.withResolvers<PrSnapshot>();
    const api = makeGitHubPrs({
      bindSessionPr: vi.fn(() => bind.promise),
      unbindSessionPr: vi.fn(() => unbind.promise),
    });
    const { result, initialProps, rerender, applyOpenSessionPrs } =
      renderPrs(api);
    const toBind = { ...added, state: 'open' as const, role: 'review' };
    const toRemove = { ...beta.prs[0]!, state: 'closed' };
    act(() => result.current.sessionActions(alpha).onBindPr!());
    act(() => {
      void result.current.bind(toBind);
    });
    rerender({ ...initialProps, workspaceId: beta.workspace.workspaceId });
    act(() => result.current.sessionActions(beta).onBindPr!());
    act(() => {
      void result.current.unbind(toRemove);
    });
    expect(api.bindSessionPr).toHaveBeenCalledWith(
      { sessionId: 'sess-a', ...added, state: 'open' },
      { clientId: 'client-1' },
    );
    expect(api.unbindSessionPr).toHaveBeenCalledWith(
      { sessionId: 'sess-b', ...beta.prs[0] },
      { clientId: 'client-1' },
    );
    await act(async () =>
      bind.resolve({ sessionId: 'sess-a', prs: [pr, added] }),
    );
    expect(result.current.bindPrTarget).toEqual(beta);
    expect(result.current.unbindingPrNumber).toBe(9);
    await act(async () => unbind.resolve({ sessionId: 'sess-b', prs: [] }));
    expect(result.current.sessions.map((s) => s.prs)).toEqual([
      [pr, added],
      undefined,
    ]);
    expect(result.current.unbindingPrNumber).toBeNull();
    expect(result.current.listRevision).toBe(2);
    expect(applyOpenSessionPrs.mock.calls).toEqual([
      ['sess-a', [pr, added]],
      ['sess-b', []],
    ]);
  });

  it('orders refreshes independently and ignores superseded failures', async () => {
    const first = Promise.withResolvers<PrSnapshot>();
    const second = Promise.withResolvers<PrSnapshot>();
    const api = makeGitHubPrs({
      refreshSessionPrs: vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise)
        .mockResolvedValueOnce({ sessionId: 'sess-b', prs: [] })
        .mockResolvedValueOnce({ sessionId: 'sess-a', prs: [added] }),
    });
    const { result, applyOpenSessionPrs } = renderPrs(api);
    const refresh = result.current.sessionActions(alpha).onRefreshPrs!;
    await act(async () => {
      refresh();
      refresh();
      result.current.sessionActions(beta).onRefreshPrs!();
      refresh();
    });
    await act(async () => {
      first.resolve(alpha);
      second.reject(new Error('outdated'));
    });
    expect(result.current.sessions.map((s) => s.prs)).toEqual([
      [added],
      undefined,
    ]);
    expect(result.current.listRevision).toBe(2);
    expect(applyOpenSessionPrs).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it.each(['provider', 'client', 'interactive'] as const)(
    'invalidates pending and captured actions when %s changes and returns',
    async (change) => {
      const write = Promise.withResolvers<PrSnapshot>();
      const read = Promise.withResolvers<PrSnapshot>();
      const reload = Promise.withResolvers<PrSnapshot>();
      const api = makeGitHubPrs({
        unbindSessionPr: vi.fn(() => write.promise),
        refreshSessionPrs: vi
          .fn()
          .mockReturnValueOnce(read.promise)
          .mockReturnValueOnce(reload.promise),
      });
      const { result, initialProps, rerender, applyOpenSessionPrs } =
        renderPrs(api);
      const captured = result.current.sessionActions(beta);
      act(() => result.current.sessionActions(alpha).onBindPr!());
      act(() => {
        void result.current.unbind(pr);
        captured.onRefreshPrs!();
      });
      rerender({
        ...initialProps,
        ...{
          provider: { provider: makeProvider(api) },
          client: { clientId: 'client-2' },
          interactive: { interactive: false },
        }[change],
      });
      rerender(initialProps);
      act(() => {
        captured.onBindPr!();
        captured.onRefreshPrs!();
      });
      expect(api.refreshSessionPrs).toHaveBeenCalledTimes(1);
      expect(result.current.bindPrTarget).toBeUndefined();
      expect(result.current.unbindingPrNumber).toBeNull();
      act(() => result.current.sessionActions(beta).onRefreshPrs!());
      await act(async () => {
        write.resolve({ sessionId: 'sess-a', prs: [] });
        read.resolve({ sessionId: 'sess-b', prs: [] });
      });
      expect(result.current.sessions).toEqual([alpha, beta]);
      expect(result.current.listRevision).toBe(0);
      expect(applyOpenSessionPrs).not.toHaveBeenCalled();
      await act(async () =>
        reload.resolve({ sessionId: 'sess-b', prs: [added] }),
      );
      expect(result.current.sessions[1]?.prs).toEqual([added]);
      expect(result.current.listRevision).toBe(1);
    },
  );

  it('ignores a bind and refresh failure after unmount', async () => {
    const bind = Promise.withResolvers<PrSnapshot>();
    const refresh = Promise.withResolvers<PrSnapshot>();
    const { result, unmount, applyOpenSessionPrs, scope } = renderPrs(
      makeGitHubPrs({
        bindSessionPr: vi.fn(() => bind.promise),
        refreshSessionPrs: vi.fn(() => refresh.promise),
      }),
    );
    const notice = vi.fn();
    scope.addEventListener(TOAST_REQUEST_EVENT, notice);
    act(() => result.current.sessionActions(alpha).onBindPr!());
    act(() => {
      void result.current.bind(added);
      result.current.sessionActions(beta).onRefreshPrs!();
    });
    unmount();
    await act(async () => {
      bind.resolve({ sessionId: 'sess-a', prs: [pr, added] });
      refresh.reject(new Error('outdated'));
    });
    expect(applyOpenSessionPrs).not.toHaveBeenCalled();
    expect(notice).not.toHaveBeenCalled();
  });

  it.each([
    ['workspace_github_unsupported', /not support/i],
    ['github_credential_required', /credentials/i],
    ['other', /failed/i],
  ] as const)(
    'keeps bindings and reports %s in the requesting shell',
    async (code, message) => {
      const failure = Object.assign(new Error('private error detail'), {
        status: 409,
        code,
      });
      const api = makeGitHubPrs({
        refreshSessionPrs: vi.fn().mockRejectedValue(failure),
      });
      const { result, applyOpenSessionPrs } = renderPrs(api);
      await act(async () =>
        result.current.sessionActions(beta).onRefreshPrs!(),
      );
      expect(api.refreshSessionPrs).toHaveBeenCalledWith('sess-b', {
        clientId: 'client-1',
      });
      expect(api.getCredentialStatus).not.toHaveBeenCalled();
      expect(result.current.sessions[1]?.prs).toEqual(beta.prs);
      expect(result.current.listRevision).toBe(0);
      expect(applyOpenSessionPrs).not.toHaveBeenCalled();
      const toast = screen.getByRole('status').textContent;
      expect(toast).toContain(beta.title);
      expect(toast).toMatch(message);
      expect(toast).not.toContain(failure.message);
    },
  );
});
