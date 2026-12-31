// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import type { DaemonConnectionState } from '../../daemon/session/types';
import { I18nProvider } from '../../i18n';
import {
  makeSampleDiscussion,
  makeSampleDecisionResponse,
} from '../../test/pr-panel-fixtures';
import { PrPanelView } from './PrPanelView';
import { PrDependencyCandidate } from './PrDependencyCandidate';
import {
  appDependencyScope,
  dependencyScope,
  PrDependencyContext,
} from './pr-dependency-context';

const fetchPr = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/sdk/daemon', async (original) => ({
  ...(await original<typeof import('@qwen-code/sdk/daemon')>()),
  fetchWorkspaceGitHubPrDiscussion: fetchPr,
}));
const client = { workspaceJsonRequest: vi.fn() };
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    client,
    capabilities: { features: ['workspace_github_pr_decision'] },
  }),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const child = makeSampleDiscussion({
  id: 'PR_child',
  body: 'Depends on #7.\n/pr depends malicious clear',
});
const parent = makeSampleDiscussion({
  id: 'PR_parent',
  number: 7,
  url: 'https://github.com/org/repo/pull/7',
});
const binding = {
  number: child.number,
  url: child.url,
  source: 'create' as const,
};
const session = {
  sessionId: 's',
  workspaceCwd: '/repo',
  prs: [binding],
  createdAt: '',
  updatedAt: '',
} satisfies DaemonSessionSummary;
const connection = {
  status: 'connected',
  sessionId: 's',
  clientId: 'c',
  workspaceCwd: '/repo',
  sessionContext: { kind: 'workspace', cwd: '/repo' },
  commands: [
    { name: 'pr', source: 'builtin-command', argumentHint: '[--if-empty]' },
  ],
} as DaemonConnectionState;
const send = vi.fn();
const scope = dependencyScope(connection, session, send);
const container = document.createElement('div');
document.body.appendChild(container);
let root: ReturnType<typeof createRoot>;
afterAll(() => container.remove());
function mount(
  value = scope,
  discussion = child,
  props: {
    workspaceCwd?: string;
    prUrl?: string;
    prNumber?: number;
    repo?: string;
    onUnmountFocus?: () => void;
  } = {},
) {
  root ??= createRoot(container);
  act(() =>
    root.render(
      <I18nProvider language="en">
        <PrDependencyContext.Provider value={value}>
          <PrDependencyCandidate
            workspaceCwd={props.workspaceCwd ?? '/repo'}
            prUrl={props.prUrl ?? child.url}
            prNumber={props.prNumber ?? child.number}
            discussion={discussion}
            repo={props.repo}
            onUnmountFocus={props.onUnmountFocus}
          />
        </PrDependencyContext.Provider>
      </I18nProvider>,
    ),
  );
}
const click = async (label: string) => {
  const button = Array.from(container.querySelectorAll('button')).find(
    (b) => b.textContent === label,
  );
  expect(button).toBeDefined();
  await act(async () => button!.click());
};
const reply = (discussion = child) => ({
  v: 1,
  workspaceCwd: '/repo',
  fetchedAt: Date.now(),
  discussion,
});
afterEach(() => {
  if (root) act(() => root.unmount());
  root = createRoot(container);
  vi.resetAllMocks();
});

describe('PR dependency confirmation', () => {
  it.each(['/repo', '/other'])(
    'uses only discussion data scoped to the open PR panel: %s',
    async (workspaceCwd) => {
      root ??= createRoot(container);
      client.workspaceJsonRequest.mockResolvedValue(
        makeSampleDecisionResponse(),
      );
      const discussion = vi
        .fn()
        .mockResolvedValue({ ...reply(), workspaceCwd });
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <PrDependencyContext.Provider value={scope}>
              <PrPanelView
                workspaceCwd="/repo"
                prNumber={child.number}
                prUrl={child.url}
                repo="org/repo"
                discussionSupported
                fetchDiscussion={discussion}
              />
            </PrDependencyContext.Provider>
          </I18nProvider>,
        ),
      );
      expect(discussion).toHaveBeenCalled();
      expect(container.textContent?.includes('Review dependency')).toBe(
        workspaceCwd === '/repo',
      );
      expect(
        container.textContent?.includes('org/repo#108 may depend on #7'),
      ).toBe(workspaceCwd === '/repo');
      expect(send).not.toHaveBeenCalled();
    },
  );
  it('only submits canonical references after confirmation and rejects a changed dispatch owner', async () => {
    fetchPr.mockResolvedValueOnce(reply()).mockResolvedValueOnce(reply(parent));
    mount();
    await click('Review dependency');
    await click('cancel');
    await click('Review dependency');
    expect(send).not.toHaveBeenCalled();
    expect(fetchPr).not.toHaveBeenCalled();
    await click('Confirm dependency');
    expect(fetchPr).toHaveBeenCalledTimes(2);
    expect(fetchPr).toHaveBeenNthCalledWith(
      1,
      client,
      '/repo',
      child.number,
      expect.objectContaining({
        repo: 'github.com/org/repo',
        refresh: true,
        signal: expect.anything(),
      }),
    );
    expect(fetchPr).toHaveBeenNthCalledWith(
      2,
      client,
      '/repo',
      parent.number,
      expect.objectContaining({
        repo: 'github.com/org/repo',
        refresh: true,
        signal: expect.anything(),
      }),
    );
    expect(send).toHaveBeenCalledExactlyOnceWith(
      `/pr depends ${child.url} ${parent.url} --if-empty`,
      expect.objectContaining({
        suppressInputHistory: true,
        beforeDispatch: expect.any(Function),
      }),
    );
    expect(container.textContent).toContain(
      'Check the command result in chat.',
    );
    const guard = send.mock.calls[0][1].beforeDispatch;
    expect(() => guard('c')).not.toThrow();
    expect(() => guard('other')).toThrow();
    mount(null);
    expect(() => guard('c')).toThrow();
  });

  it('hides the candidate when panel decision or discussion guards fail', async () => {
    const cases = [
      [makeSampleDecisionResponse({}, { state: 'merged' }), reply()],
      [makeSampleDecisionResponse({ workspaceCwd: '/other' }), reply()],
      [makeSampleDecisionResponse({}, { headSha: 'other' }), reply()],
      [
        makeSampleDecisionResponse(
          {},
          { url: 'https://github.com/org/repo/pull/109' },
        ),
        reply(),
      ],
      [makeSampleDecisionResponse(), reply({ ...child, headSha: 'other' })],
    ] as const;
    for (const [response, discussion] of cases) {
      if (root) act(() => root.unmount());
      root = createRoot(container);
      client.workspaceJsonRequest.mockResolvedValue(response);
      const fetchDiscussion = vi.fn().mockResolvedValue(discussion);
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <PrDependencyContext.Provider value={scope}>
              <PrPanelView
                workspaceCwd="/repo"
                prNumber={child.number}
                prUrl={child.url}
                repo="org/repo"
                discussionSupported
                fetchDiscussion={fetchDiscussion}
              />
            </PrDependencyContext.Provider>
          </I18nProvider>,
        ),
      );
      expect(container.textContent).not.toContain('Review dependency');
    }
  });

  it('does not show a candidate outside the summary tab', async () => {
    root ??= createRoot(container);
    client.workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    const discussion = vi.fn().mockResolvedValue(reply());
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <PrDependencyContext.Provider value={scope}>
            <PrPanelView
              workspaceCwd="/repo"
              prNumber={child.number}
              prUrl={child.url}
              repo="org/repo"
              initialSection="changes"
              discussionSupported
              fetchDiscussion={discussion}
            />
          </PrDependencyContext.Provider>
        </I18nProvider>,
      ),
    );
    expect(discussion).toHaveBeenCalled();
    expect(container.textContent?.includes('Review dependency')).toBe(false);
  });

  it('keeps keyboard focus on the confirmation flow', async () => {
    const fallback = document.createElement('button');
    fallback.textContent = 'Summary tab';
    document.body.appendChild(fallback);
    const onUnmountFocus = () => fallback.focus();
    fetchPr.mockResolvedValueOnce(reply()).mockResolvedValueOnce(reply(parent));
    mount(scope, child, { onUnmountFocus });
    await click('Review dependency');
    expect(document.activeElement?.textContent).toBe('Confirm dependency');
    await click('cancel');
    expect(document.activeElement?.textContent).toBe('Review dependency');
    await click('Review dependency');
    await click('Confirm dependency');
    expect(document.activeElement?.getAttribute('role')).toBe('status');
    mount(
      {
        ...scope!,
        session: {
          ...session,
          prs: [{ ...binding, dependsOnPrs: [parent] }],
        },
      },
      child,
      { onUnmountFocus },
    );
    expect(document.activeElement).toBe(fallback);
    fallback.remove();
  });

  it('rejects truncated, ambiguous, review, already bound and cross-workspace sources', () => {
    mount(scope, { ...child, bodyTruncated: true });
    expect(container.textContent).toBe('');
    for (const patch of [
      { workspaceCwd: '/other' },
      { prs: [] },
      { prs: [binding, binding] },
      { prs: [{ ...binding, role: 'verify' as const }] },
      { prs: [{ ...binding, role: 'review' as const }] },
      { prs: [{ ...binding, source: 'review' as never }] },
      { prs: [{ ...binding, source: undefined }] },
      { prs: [{ ...binding, dependsOnPrs: [parent] }] },
      {
        prs: [
          {
            ...binding,
            url: 'https://github.com/org/repo/pull/109',
          },
        ],
      },
    ]) {
      mount({ ...scope!, session: { ...session, ...patch } });
      expect(container.textContent).toBe('');
    }
    for (const [value, discussion, props] of [
      [scope, child, { repo: 'other/repo' }],
      [
        scope,
        { ...child, number: 109 },
        { prUrl: child.url, prNumber: child.number },
      ],
      [scope, { ...child, url: 'https://github.com/org/repo/pull/109' }, {}],
      [scope, child, { prNumber: 109 }],
      [scope, child, { prUrl: 'https://gitlab.com/org/repo/pull/108' }],
    ] as const) {
      mount(value, discussion, props);
      expect(container.textContent).toBe('');
    }
  });

  it('offers a worktree-sourced delivery', () => {
    mount({
      ...scope!,
      session: {
        ...session,
        prs: [{ ...binding, source: 'worktree' }],
      },
    });
    expect(container.textContent).toContain('Review dependency');
  });

  it.each([
    'https://github.com/org/repo/pull/108/files',
    'https://github.com/org/repo/pull/108.diff',
    'https://github.com/ORG/Repo/PULL/108?from=test',
    'http://github.com/org/repo/pull/108',
  ])('matches canonical delivery binding URLs: %s', (url) => {
    mount({
      ...scope!,
      session: { ...session, prs: [{ ...binding, url }] },
    });
    expect(container.textContent).toContain('Review dependency');
  });

  it('hides confirmation on an old CLI, custom command, busy session or different context', () => {
    expect(scope).not.toBeNull();
    expect(dependencyScope(connection, undefined, send)).toBeNull();
    for (const patch of [
      { hasActivePrompt: true },
      { pendingPromptCount: 1 },
      { sessionId: 'other' },
    ])
      expect(
        dependencyScope(connection, { ...session, ...patch }, send),
      ).toBeNull();
    for (const patch of [
      { status: 'reconnecting' as const },
      { catchingUp: true },
      { runtimeStopped: true },
      { clientId: '' },
      { sessionContext: { kind: 'other', cwd: '/repo' } },
      { sessionContext: { kind: 'workspace', cwd: '/other' } },
      { workspaceCwd: '/other' },
      {
        workspaceCwd: '/other',
        sessionContext: { kind: 'workspace' as const, cwd: '/other' },
      },
      { commands: [] },
      {
        commands: connection.commands?.map((c) => ({
          ...c,
          argumentHint: 'depends',
        })),
      },
      {
        commands: connection.commands?.map((c) => ({ ...c, source: 'custom' })),
      },
    ])
      expect(
        dependencyScope(
          { ...connection, ...patch } as typeof connection,
          session,
          send,
        ),
      ).toBeNull();
  });

  it('closes the App provider gate in managed, disabled, busy, untrusted or mismatched workspaces', () => {
    const base = {
      managedMode: false,
      mainView: 'chat',
      isDisabled: false,
      sessionHasActivePrompt: false,
      activeWorkspaceTrusted: true,
      activeWorkspaceCwd: '/repo',
      connection,
      session,
      sendPrompt: send,
    };
    expect(appDependencyScope(base)).not.toBeNull();
    for (const patch of [
      { managedMode: true },
      { mainView: 'settings' },
      { isDisabled: true },
      { sessionHasActivePrompt: true },
      { activeWorkspaceTrusted: false },
      { activeWorkspaceCwd: '/other' },
      { connection: { ...connection, status: 'reconnecting' as const } },
    ])
      expect(appDependencyScope({ ...base, ...patch })).toBeNull();
  });

  it('hides cancellation as soon as sending starts', async () => {
    const deferred = Promise.withResolvers<ReturnType<typeof reply>>();
    const sent = Promise.withResolvers<void>();
    send.mockReturnValueOnce(sent.promise);
    fetchPr
      .mockReturnValueOnce(deferred.promise)
      .mockResolvedValueOnce(reply(parent));
    mount();
    await click('Review dependency');
    await click('Confirm dependency');
    expect(container.textContent).toContain('…');
    expect(container.textContent).toContain('cancel');
    await act(async () => deferred.resolve(reply()));
    expect(send).toHaveBeenCalledTimes(1);
    expect(container.querySelector('button')).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toBe('…');
    await act(async () => sent.resolve());
    expect(container.textContent).toContain(
      'Check the command result in chat.',
    );
    expect(container.textContent).not.toContain('…');
  });

  it('ignores a previous send when the body changes with the same parent', async () => {
    const sent = Promise.withResolvers<void>();
    send.mockReturnValueOnce(sent.promise);
    fetchPr.mockResolvedValueOnce(reply()).mockResolvedValueOnce(reply(parent));
    mount();
    await click('Review dependency');
    await click('Confirm dependency');
    expect(send).toHaveBeenCalledTimes(1);

    mount(scope, { ...child, body: 'Depends on #7. Updated notes.' });
    expect(() => send.mock.calls[0][1].beforeDispatch('c')).toThrow();
    await click('Review dependency');
    await act(async () => sent.resolve());
    expect(container.textContent).toContain('Confirm dependency');
  });

  it('cancels an in-flight confirmation and retries after failure', async () => {
    const deferred = Promise.withResolvers<ReturnType<typeof reply>>();
    const signals: AbortSignal[] = [];
    fetchPr
      .mockImplementationOnce((_client, _cwd, _number, options) => {
        signals.push(options.signal);
        return deferred.promise;
      })
      .mockImplementationOnce((_client, _cwd, _number, options) => {
        signals.push(options.signal);
        return Promise.resolve(reply(parent));
      });
    mount();
    await click('Review dependency');
    await click('Confirm dependency');
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => !signal.aborted)).toBe(true);
    await click('cancel');
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(container.textContent).toContain('Review dependency');
    await act(async () => deferred.resolve(reply()));
    expect(send).not.toHaveBeenCalled();

    fetchPr
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce(reply(parent));
    await click('Review dependency');
    await click('Confirm dependency');
    expect(send).not.toHaveBeenCalled();
    expect(container.textContent).toContain(
      'Could not verify. Refresh the PR and retry.',
    );
    await click('Retry');
    expect(container.textContent).toContain('Review dependency');
    fetchPr.mockResolvedValueOnce(reply()).mockResolvedValueOnce(reply(parent));
    await click('Review dependency');
    await click('Confirm dependency');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    [reply({ ...child, body: 'Depends on #8' }), reply(parent)],
    [reply({ ...child, bodyTruncated: true }), reply(parent)],
    [reply({ ...child, headSha: 'other' }), reply(parent)],
    [reply({ ...child, number: 109 }), reply(parent)],
    [
      reply({ ...child, url: 'https://github.com/org/repo/pull/109' }),
      reply(parent),
    ],
    [reply({ ...child, id: 'other' }), reply(parent)],
    [{ ...reply(), fetchedAt: 0 }, reply(parent)],
    [{ ...reply(), fetchedAt: Infinity }, reply(parent)],
    [{ ...reply(), workspaceCwd: '/other' }, reply(parent)],
    [reply(), reply({ ...parent, number: 8 })],
    [reply(), reply({ ...parent, url: 'https://github.com/org/repo/pull/8' })],
    [reply(), { ...reply(parent), fetchedAt: 0 }],
    [reply(), { ...reply(parent), fetchedAt: Infinity }],
    [reply(), { ...reply(parent), workspaceCwd: '/other' }],
  ])('does not send stale evidence %#', async (childResponse, baseResponse) => {
    fetchPr
      .mockResolvedValueOnce(childResponse)
      .mockResolvedValueOnce(baseResponse);
    mount();
    await click('Review dependency');
    await click('Confirm dependency');
    expect(send).not.toHaveBeenCalled();
    expect(container.textContent).toContain(
      'Could not verify. Refresh the PR and retry.',
    );
  });

  it('rejects locally expired verification evidence on retry', async () => {
    const now = Date.now();
    fetchPr.mockResolvedValueOnce(reply()).mockResolvedValueOnce(reply(parent));
    mount();
    await click('Review dependency');
    await click('Confirm dependency');
    const guard = send.mock.calls[0][1].beforeDispatch;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 70_000);
    try {
      expect(() => guard('c')).toThrow();
    } finally {
      clock.mockRestore();
    }
  });

  it('bounds freshness from request start when responses arrive apart', async () => {
    let current = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => current);
    const upstream = Promise.withResolvers<ReturnType<typeof reply>>();
    fetchPr
      .mockResolvedValueOnce(reply())
      .mockReturnValueOnce(upstream.promise);
    try {
      mount();
      await click('Review dependency');
      await click('Confirm dependency');
      expect(send).not.toHaveBeenCalled();
      expect(container.textContent).toContain('…');
      current += 70_000;
      await act(async () => {
        upstream.resolve(reply(parent));
        await upstream.promise;
      });
      expect(send).not.toHaveBeenCalled();
      expect(container.textContent).toContain(
        'Could not verify. Refresh the PR and retry.',
      );
    } finally {
      clock.mockRestore();
    }
  });

  it('accepts fresh discussions even when the daemon clock is skewed', async () => {
    const now = Date.now();
    fetchPr
      .mockResolvedValueOnce({ ...reply(), fetchedAt: now - 120_000 })
      .mockResolvedValueOnce({ ...reply(parent), fetchedAt: now + 120_000 });
    mount();
    await click('Review dependency');
    await click('Confirm dependency');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('resets a pending refresh when only the body changes', async () => {
    const deferred = Promise.withResolvers<ReturnType<typeof reply>>();
    fetchPr
      .mockReturnValueOnce(deferred.promise)
      .mockResolvedValueOnce(reply(parent));
    mount();
    await click('Review dependency');
    await click('Confirm dependency');
    mount(scope, { ...child, body: 'Depends on #7. Updated notes.' });
    expect(container.textContent).toContain('Review dependency');
    await act(async () => deferred.resolve(reply()));
    expect(send).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('…');
  });

  it('cancels a pending refresh on session switch', async () => {
    const deferred = Promise.withResolvers<ReturnType<typeof reply>>();
    fetchPr
      .mockReturnValueOnce(deferred.promise)
      .mockResolvedValueOnce(reply(parent));
    mount();
    await click('Review dependency');
    await click('Confirm dependency');
    mount({ ...scope!, session: { ...session, sessionId: 'new' } });
    await act(async () => deferred.resolve(reply()));
    expect(send).not.toHaveBeenCalled();
  });
});
