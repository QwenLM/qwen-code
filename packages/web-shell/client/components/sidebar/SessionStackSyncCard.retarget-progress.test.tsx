// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type Root } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import type { StackPrInfo, StackSession } from './session-stack-lifecycle';

import type { DaemonPromptSettledListener } from '../../daemon/session/types';
import type { QueuedPrompt } from '../QueuedPromptDisplay';
import {
  consumePendingPromptEvents,
  getPendingPromptEvents,
  publishPendingPromptEvent,
} from '../../daemon/pendingPromptVersion';
import {
  clearSidechannelMidTurnInjected,
  publishSidechannelMidTurnInjected,
} from '../../daemon/midTurnInjectedSidechannel';

const settlement = vi.hoisted(() => ({
  listener: undefined as DaemonPromptSettledListener | undefined,
}));
vi.mock('../../daemon/session/DaemonSessionProvider', () => ({
  useOptionalDaemonPromptSettled: (listener: DaemonPromptSettledListener) => {
    settlement.listener = listener;
  },
}));

const catalog = vi.hoisted(() => ({
  sessions: [] as DaemonSessionSummary[],
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useSessionCatalogQuery: () => ({ sessions: catalog.sessions }),
  useSessionCatalogController: () => ({ refreshWorkspace: vi.fn() }),
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellPortalRootContext } = await import('../../portalRoot');
const { WorkspaceRuntimeContext } = await import(
  '../../utils/workspace-context'
);
const { dispatchRetarget, SessionStackSyncCard, SessionRetargetBar } =
  await import('./SessionStackSyncCard');

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.releasePointerCapture = () => {};
  Element.prototype.setPointerCapture = () => {};
}

const OTHER_SHA = 'fedcba0987654321fedcba0987654321fedcba09';
const THIRD_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OBSERVED_AT = '2026-12-13T00:00:00Z';

function pr(number: number, overrides: Partial<StackPrInfo> = {}): StackPrInfo {
  return {
    number,
    url: `https://github.com/acme/widgets/pull/${number}`,
    state: 'open',
    ...overrides,
  };
}

function makeStack(destination = 'main') {
  const upstream: StackSession = {
    sessionId: 'upstream-session',
    workspaceCwd: '/repo',
    displayName: 'Upstream slice',
    worktree: { slug: 'up', path: '/wt/up', branch: 'feat/up' },
    prs: [
      pr(11, {
        state: 'merged',
        headRefName: 'feat/up',
        baseRefName: destination,
      }),
    ],
  };
  const downstream: StackSession = {
    sessionId: 'downstream-session',
    workspaceCwd: '/repo',
    displayName: 'Downstream slice',
    worktree: {
      slug: 'down',
      path: '/wt/down',
      branch: 'feat/down',
      baseBranch: 'feat/up',
      baseCommit: OTHER_SHA,
    },
    prs: [pr(12, { headRefName: 'feat/down', baseRefName: 'feat/up' })],
  };
  catalog.sessions = [upstream, downstream];
  return { upstream, downstream };
}

const mountedRoots: Root[] = [];

function renderCard(
  session: DaemonSessionSummary,
  overrides: {
    compact?: boolean;
    onSendSyncFollowUp?: (
      id: string,
      prompt: string,
      onAdmitted?: () => void,
      onRemoved?: () => void,
    ) => Promise<
      | void
      | 'queued'
      | 'uncertain'
      | { promptId: string; completion: Promise<unknown> }
    >;
    withWorkspace?: boolean;
    retarget?: boolean;
    queuedPrompts?: QueuedPrompt[];
    workspaceClient?: unknown;
    capabilities?: unknown;
    connectionCapabilities?: unknown;
    connectionWorkspaceCwd?: string;
  } = {},
) {
  const container = document.createElement('div');
  const portalRoot = document.createElement('div');
  document.body.append(container, portalRoot);
  const root = createRoot(container);
  mountedRoots.push(root);
  const onSendSyncFollowUp =
    overrides.onSendSyncFollowUp ?? vi.fn().mockResolvedValue(undefined);
  const withWorkspace = overrides.withWorkspace ?? true;
  const render = (nextSession: DaemonSessionSummary) => {
    const tree = (
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          {overrides.retarget ? (
            <SessionRetargetBar
              session={nextSession}
              clientId="local"
              client={(overrides.workspaceClient ?? {}) as never}
              connectionCapabilities={overrides.connectionCapabilities as never}
              connectionWorkspaceCwd={overrides.connectionWorkspaceCwd}
              queuedPrompts={overrides.queuedPrompts}
              onSendSyncFollowUp={onSendSyncFollowUp}
            />
          ) : (
            <SessionStackSyncCard
              session={nextSession}
              compact={overrides.compact}
              onSendSyncFollowUp={onSendSyncFollowUp}
            />
          )}
        </WebShellPortalRootContext.Provider>
      </I18nProvider>
    );
    act(() => {
      root.render(
        withWorkspace ? (
          <WorkspaceRuntimeContext.Provider
            value={
              {
                client: overrides.workspaceClient ?? ({} as never),
                baseUrl: 'http://127.0.0.1:1',
                status: 'ready',
                actions: {} as never,
                capabilities: overrides.capabilities,
              } as never
            }
          >
            {tree}
          </WorkspaceRuntimeContext.Provider>
        ) : (
          tree
        ),
      );
    });
  };
  render(session);
  const button = (testId: string) =>
    portalRoot.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  return { container, portalRoot, button, rerender: render };
}

afterEach(() => {
  act(() => {
    while (mountedRoots.length > 0) mountedRoots.pop()?.unmount();
  });
  document.body.replaceChildren();
  consumePendingPromptEvents(getPendingPromptEvents());
  clearSidechannelMidTurnInjected();
  catalog.sessions = [];
  vi.restoreAllMocks();
});

describe('SessionRetargetBar', () => {
  it('retries refusal and does not trust a catalog change as remote confirmation', async () => {
    const { downstream } = makeStack('release/1');
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error('busy'))
      .mockResolvedValue(undefined);
    const { container, button, rerender, portalRoot } = renderCard(downstream, {
      retarget: true,
      onSendSyncFollowUp: send,
    });
    expect(container.textContent).toContain('Retarget to release/1');
    act(() => container.querySelector('button')!.click());
    expect(send).not.toHaveBeenCalled();
    await act(async () => button('session-stack-sync-confirm')!.click());
    expect(portalRoot.textContent).toContain('busy');
    await act(async () => button('session-stack-sync-confirm')!.click());
    expect(send).toHaveBeenLastCalledWith(
      downstream.sessionId,
      expect.stringContaining('PR #12'),
      expect.any(Function),
      expect.any(Function),
    );
    expect(send.mock.calls[1]![1]).toContain('onto origin/release/1');
    expect(button('session-stack-sync-confirm')).toBeNull();
    rerender({ ...downstream, prs: [pr(12, { baseRefName: 'release/1' })] });
    expect(container.textContent).toContain('Base unconfirmed');
    expect(portalRoot.textContent).toBe('');
    const close = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent === 'Close',
    );
    expect(close).toBeDefined();
    act(() => close!.click());
    expect(container.textContent).toBe('');
  });

  it('renders an uncertain delivery distinctly without retry', async () => {
    const { downstream } = makeStack();
    const { container, button } = renderCard(downstream, {
      retarget: true,
      onSendSyncFollowUp: vi.fn().mockResolvedValue('uncertain'),
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    expect(container.textContent).toContain('Delivery and base unconfirmed');
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (item) => item.textContent === 'Review retry',
      ),
    ).toBe(false);
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (item) => item.textContent === 'Close',
      ),
    ).toBe(true);
  });

  it('keeps a receipt when a queued row disappears without an admission event', async () => {
    const { downstream } = makeStack();
    const queuedPrompts: QueuedPrompt[] = [];
    const send = vi.fn().mockResolvedValue('queued');
    const { container, button, rerender } = renderCard(downstream, {
      retarget: true,
      queuedPrompts,
      onSendSyncFollowUp: send,
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    queuedPrompts.push({ id: 1, text: send.mock.calls[0]![1] });
    rerender(downstream);
    expect(container.textContent).toContain('Queued');
    expect(button('session-stack-sync-confirm')).toBeNull();
    queuedPrompts.pop();
    rerender(downstream);
    expect(container.textContent).toContain('Delivery and base unconfirmed');
    expect(button('session-stack-sync-confirm')).toBeNull();
    expect(
      container.querySelector('[data-testid="session-retarget-trigger"]'),
    ).toBeNull();
    const close = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent === 'Close',
    );
    act(() => close!.click());
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    act(() => {
      send.mock.calls[1]![2]();
    });
    expect(container.textContent).toContain('Sync request sent');
  });

  it('keeps the queued server id after admission and dismisses obsolete failures', async () => {
    const { downstream } = makeStack();
    const queuedPrompts: QueuedPrompt[] = [];
    const send = vi.fn().mockResolvedValue('queued');
    const { container, button, rerender } = renderCard(downstream, {
      retarget: true,
      queuedPrompts,
      onSendSyncFollowUp: send,
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    const item = { id: 2, text: send.mock.calls[0]![1] };
    queuedPrompts.push(item);
    rerender(downstream);
    act(() => send.mock.calls[0]![2]());
    queuedPrompts[0] = {
      ...item,
      serverPromptId: 'own',
      serverState: 'running',
    };
    rerender(downstream);
    expect(container.textContent).toContain('Retarget in progress');
    queuedPrompts.pop();
    rerender(downstream);
    const failed = {
      sessionId: downstream.sessionId,
      promptId: 'own',
      outcome: 'failed' as const,
    };
    act(() => {
      settlement.listener?.({ ...failed, promptId: 'other' });
      settlement.listener?.({ ...failed, sessionId: 'other' });
    });
    expect(container.textContent).toContain('Retarget in progress');
    act(() => settlement.listener?.(failed));
    expect(container.textContent).toContain('Request failed');
    rerender({
      ...downstream,
      prs: [pr(13, { headRefName: 'feat/down', baseRefName: 'feat/up' })],
    });
    expect(container.textContent).toContain('Close');
    act(() => container.querySelector('button')!.click());
    expect(container.textContent).toContain('#13');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('tracks a mid-turn queued request by message id and clears removed duplicates', async () => {
    const { downstream } = makeStack();
    const queuedPrompts: QueuedPrompt[] = [];
    const send = vi.fn().mockResolvedValue('queued');
    const { container, button, rerender } = renderCard(downstream, {
      retarget: true,
      queuedPrompts,
      onSendSyncFollowUp: send,
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    const text = send.mock.calls[0]![1] as string;
    queuedPrompts.push({
      id: 7,
      sessionId: downstream.sessionId,
      text,
      midTurnMessageId: 'webui-mid',
      midTurnState: 'queued',
    });
    rerender(downstream);
    act(() => send.mock.calls[0]![2]());
    queuedPrompts.pop();
    rerender(downstream);
    expect(container.textContent).toContain('Sync request sent');
    expect(container.textContent).toContain('Base unconfirmed');
    act(() =>
      settlement.listener?.({
        sessionId: downstream.sessionId,
        promptId: 'webui-mid',
        outcome: 'failed',
        queued: true,
      }),
    );
    expect(container.textContent).toContain('Request failed or cancelled');

    act(() => container.querySelector('button')!.click());
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    const duplicate = { id: 8, sessionId: downstream.sessionId, text };
    queuedPrompts.push(
      { ...duplicate, serverPromptId: 'one' },
      { ...duplicate, id: 9, serverPromptId: 'two' },
    );
    rerender(downstream);
    act(() => {
      publishPendingPromptEvent({
        type: 'pending_prompt_started',
        data: { sessionId: downstream.sessionId, promptId: 'two', text },
      });
      publishSidechannelMidTurnInjected({
        sessionId: downstream.sessionId,
        messages: [text],
        messageIds: ['two'],
      });
    });
    act(() =>
      settlement.listener?.({
        sessionId: downstream.sessionId,
        promptId: 'one',
        outcome: 'failed',
      }),
    );
    expect(container.textContent).toContain('Queued');
    queuedPrompts.pop();
    rerender(downstream);
    act(() =>
      settlement.listener?.({
        sessionId: downstream.sessionId,
        promptId: 'one',
        outcome: 'failed',
      }),
    );
    expect(container.textContent).toContain('Request failed or cancelled');
  });

  it('confirms only the matching refreshed repository and destination base', async () => {
    const { downstream } = makeStack();
    const refreshSessionPr = vi
      .fn()
      .mockResolvedValueOnce({
        number: 12,
        url: 'https://github.com/other/widgets/pull/12',
        state: 'open',
        baseRefName: 'main',
      })
      .mockResolvedValueOnce({
        number: 12,
        url: 'https://github.com/acme/widgets/pull/12',
        state: 'open',
        baseRefName: 'release/1',
      })
      .mockResolvedValueOnce({
        number: 12,
        url: 'https://github.com/acme/widgets/pull/12',
        state: 'open',
        baseRefName: 'main',
      });
    const workspaceClient = {
      workspaceByCwd: vi.fn(() => ({ refreshSessionPr })),
    };
    const send = vi.fn().mockResolvedValue({
      promptId: 'direct',
      completion: new Promise(() => {}),
    });
    const { container, button } = renderCard(downstream, {
      retarget: true,
      onSendSyncFollowUp: send,
      workspaceClient,
      capabilities: { features: ['session_pr_refresh'], workspaceCwd: '/repo' },
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    act(() =>
      settlement.listener?.({
        sessionId: downstream.sessionId,
        promptId: 'direct',
        outcome: 'completed',
      }),
    );
    const check = () =>
      Array.from(container.querySelectorAll('button')).find(
        (item) => item.textContent === 'Check base',
      )!;
    await act(async () => check().click());
    expect(container.textContent).toContain('Base unconfirmed');
    await act(async () => check().click());
    expect(container.textContent).toContain('Base unconfirmed');
    await act(async () => check().click());
    expect(container.textContent).toContain('Remote base confirmed');
    expect(refreshSessionPr).toHaveBeenCalledTimes(3);
    expect(refreshSessionPr).toHaveBeenCalledWith(downstream.sessionId, 12);
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (item) => item.textContent === 'Close',
      ),
    ).toBe(true);
  });

  it('coalesces duplicate refresh clicks while the first check is in flight', async () => {
    const { downstream } = makeStack();
    const viewed = Promise.withResolvers<unknown>();
    const refreshSessionPr = vi.fn(() => viewed.promise);
    const send = vi.fn().mockResolvedValue({
      promptId: 'direct',
      completion: new Promise(() => {}),
    });
    const { container, button } = renderCard(downstream, {
      retarget: true,
      onSendSyncFollowUp: send,
      workspaceClient: {
        workspaceByCwd: vi.fn(() => ({ refreshSessionPr })),
      },
      connectionCapabilities: {
        features: ['session_pr_refresh'],
        workspaceCwd: '/repo',
      },
      connectionWorkspaceCwd: '/repo',
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    act(() =>
      settlement.listener?.({
        sessionId: downstream.sessionId,
        promptId: 'direct',
        outcome: 'completed',
      }),
    );
    const check = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent === 'Check base',
    )!;
    act(() => {
      check.click();
      check.click();
    });
    expect(refreshSessionPr).toHaveBeenCalledTimes(1);
    await act(async () => {
      viewed.resolve({
        number: 12,
        url: 'https://github.com/acme/widgets/pull/12',
        state: 'open',
        baseRefName: 'main',
      });
      await viewed.promise;
    });
    expect(container.textContent).toContain('Remote base confirmed');
  });

  it.each(['mismatch', 'error'])(
    'invalidates an earlier base check if the turn ends during a second check (%s)',
    async (result) => {
      const { downstream } = makeStack();
      const turn = Promise.withResolvers<void>();
      const second = Promise.withResolvers<StackPrInfo>();
      const refreshSessionPr = vi
        .fn()
        .mockResolvedValue(pr(12, { baseRefName: 'main' }))
        .mockResolvedValueOnce(pr(12, { baseRefName: 'main' }))
        .mockReturnValueOnce(second.promise);
      const { container, button } = renderCard(downstream, {
        retarget: true,
        onSendSyncFollowUp: async () => ({
          promptId: 'direct',
          completion: turn.promise,
        }),
        workspaceClient: { workspaceByCwd: () => ({ refreshSessionPr }) },
        capabilities: {
          features: ['session_pr_refresh'],
          workspaceCwd: '/repo',
        },
      });
      act(() => container.querySelector('button')!.click());
      await act(async () => button('session-stack-sync-confirm')!.click());
      const check = () =>
        Array.from(container.querySelectorAll('button')).find(
          (item) => item.textContent === 'Check base',
        )!;
      await act(async () => check().click());
      expect(container.textContent).toContain('Retarget in progress');
      act(() => check().click());
      await act(async () => turn.resolve());
      expect(container.textContent).not.toContain('Remote base confirmed');
      await act(async () => {
        if (result === 'error') second.reject(new Error('offline'));
        else second.resolve(pr(12, { baseRefName: 'feat/up' }));
      });
      expect(container.textContent).toContain('Base unconfirmed');
      expect(container.textContent).not.toContain('Remote base confirmed');
      await act(async () => check().click());
      expect(container.textContent).toContain('Remote base confirmed');
    },
  );

  it('keeps a failed turn retryable when a confirming refresh finishes first', async () => {
    const { downstream } = makeStack();
    const turn = Promise.withResolvers<void>();
    const refreshSessionPr = vi.fn().mockResolvedValue({
      number: 12,
      url: 'https://github.com/acme/widgets/pull/12',
      state: 'open',
      baseRefName: 'main',
    });
    const send = vi.fn().mockImplementation(() =>
      dispatchRetarget({
        t: (key) => key,
        id: 's',
        workspaceCwd: '/repo',
        current: {
          status: 'connected',
          sessionId: 's',
          workspaceCwd: '/repo',
        },
        blocked: false,
        busy: false,
        queueBlocked: false,
        enqueue: vi.fn(() => true),
        send: (admit) => {
          admit({ promptId: 'direct' });
          return turn.promise;
        },
      }),
    );
    const { container, button } = renderCard(downstream, {
      retarget: true,
      onSendSyncFollowUp: send,
      workspaceClient: {
        workspaceByCwd: vi.fn(() => ({ refreshSessionPr })),
      },
      capabilities: { features: ['session_pr_refresh'], workspaceCwd: '/repo' },
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    const check = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent === 'Check base',
    )!;
    await act(async () => check.click());
    expect(container.textContent).toContain('Retarget in progress');
    await act(async () => {
      turn.reject({ _daemonTurnError: true });
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Request failed or cancelled');
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (item) => item.textContent === 'Review retry',
      ),
    ).toBe(true);
  });

  it('uses the removal callback to fail only the matching request', async () => {
    const { downstream } = makeStack();
    const queuedPrompts: QueuedPrompt[] = [];
    const send = vi.fn().mockResolvedValue('queued');
    const { container, button, rerender } = renderCard(downstream, {
      retarget: true,
      queuedPrompts,
      onSendSyncFollowUp: send,
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    queuedPrompts.push({
      id: 5,
      sessionId: downstream.sessionId,
      text: send.mock.calls[0]![1],
      midTurnMessageId: 'webui_remove',
      midTurnState: 'queued',
    });
    rerender(downstream);
    act(() => send.mock.calls[0]![2]());
    queuedPrompts.pop();
    act(() => send.mock.calls[0]![3]());
    rerender(downstream);
    expect(container.textContent).toContain('Request failed or cancelled');
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (item) => item.textContent === 'Review retry',
      ),
    ).toBe(true);
  });

  it('does not let a late admission overwrite started-then-removed failure', async () => {
    const { downstream } = makeStack();
    const admission = Promise.withResolvers<{
      promptId: string;
      completion: Promise<unknown>;
    }>();
    const send = vi.fn(() => admission.promise);
    const { container, button } = renderCard(downstream, {
      retarget: true,
      onSendSyncFollowUp: send,
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    const text = send.mock.calls[0]![1] as string;
    act(() => {
      publishPendingPromptEvent({
        type: 'pending_prompt_started',
        data: {
          sessionId: downstream.sessionId,
          promptId: 'late-id',
          text,
        },
      });
      publishPendingPromptEvent({
        type: 'pending_prompt_completed',
        data: {
          sessionId: downstream.sessionId,
          promptId: 'late-id',
          state: 'removed',
        },
      });
    });
    expect(container.textContent).toContain('Request failed or cancelled');
    await act(async () => {
      admission.resolve({
        promptId: 'late-id',
        completion: new Promise(() => {}),
      });
      await admission.promise;
    });
    expect(container.textContent).toContain('Request failed or cancelled');
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (item) => item.textContent === 'Review retry',
      ),
    ).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('keeps the sending panel mounted across a head refresh', async () => {
    const { upstream, downstream } = makeStack();
    const admission = Promise.withResolvers<void>();
    const send = vi.fn(() => admission.promise);
    const { container, button, rerender } = renderCard(downstream, {
      retarget: true,
      onSendSyncFollowUp: send,
    });
    act(() => container.querySelector('button')!.click());
    act(() => void button('session-stack-sync-confirm')!.click());
    expect(send).toHaveBeenCalledTimes(1);
    const changed = {
      ...downstream,
      prs: [
        pr(12, {
          headRefName: 'feat/down',
          baseRefName: 'feat/up',
          activity: { observedAt: OBSERVED_AT, headSha: THIRD_SHA },
        }),
      ],
    };
    catalog.sessions = [upstream, changed];
    rerender(changed);
    const confirm = button('session-stack-sync-confirm');
    expect(confirm).not.toBeNull();
    expect(confirm?.disabled).toBe(true);
    act(() => void confirm?.click());
    expect(send).toHaveBeenCalledTimes(1);
    await act(async () => {
      admission.resolve();
      await admission.promise;
    });
  });

  it('keeps the receipt when a started event beats the POST and a late admission', async () => {
    const { downstream } = makeStack();
    const queuedPrompts: QueuedPrompt[] = [];
    const send = vi.fn().mockResolvedValue('queued');
    const { container, button, rerender } = renderCard(downstream, {
      retarget: true,
      queuedPrompts,
      onSendSyncFollowUp: send,
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    const text = send.mock.calls[0]![1] as string;
    queuedPrompts.push({
      id: 1,
      sessionId: downstream.sessionId,
      text,
      midTurnMessageId: 'webui_local',
      midTurnState: 'submitting',
    });
    rerender(downstream);
    const { sessionId } = downstream;
    act(() => {
      publishPendingPromptEvent({
        type: 'pending_prompt_started',
        data: { sessionId, promptId: 'webui_other', text },
      });
      publishPendingPromptEvent({
        type: 'turn_error',
        data: { sessionId, promptId: 'webui_other' },
      });
    });
    expect(container.textContent).toContain('Queued');
    act(() => {
      queuedPrompts.pop();
      publishPendingPromptEvent({
        type: 'pending_prompt_started',
        data: {
          sessionId: downstream.sessionId,
          promptId: 'webui_local',
          text,
        },
      });
    });
    rerender(downstream);
    expect(container.textContent).toContain('Retarget in progress');
    expect(button('session-stack-sync-confirm')).toBeNull();
    expect(
      container.querySelector('[data-testid="session-retarget-trigger"]'),
    ).toBeNull();
    act(() => send.mock.calls[0]![2]());
    expect(container.textContent).toContain('Retarget in progress');
    act(() =>
      publishPendingPromptEvent({
        type: 'pending_prompt_completed',
        data: {
          sessionId: downstream.sessionId,
          promptId: 'webui_local',
          state: 'removed',
        },
      }),
    );
    expect(container.textContent).toContain('Request failed or cancelled');
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (item) => item.textContent === 'Review retry',
      ),
    ).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('correlates a promoted message by text when its row vanished first', async () => {
    const { downstream } = makeStack();
    const send = vi.fn().mockResolvedValue('queued');
    const { container, button } = renderCard(downstream, {
      retarget: true,
      onSendSyncFollowUp: send,
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    const text = send.mock.calls[0]![1] as string;
    act(() =>
      publishPendingPromptEvent({
        type: 'pending_prompt_started',
        originatorClientId: 'other',
        data: { sessionId: downstream.sessionId, promptId: 'foreign', text },
      }),
    );
    expect(container.textContent).toContain('Queued');
    act(() =>
      publishPendingPromptEvent({
        type: 'pending_prompt_started',
        originatorClientId: 'local',
        data: {
          sessionId: downstream.sessionId,
          promptId: 'promoted-id',
          text,
        },
      }),
    );
    expect(container.textContent).toContain('Retarget in progress');
    act(() =>
      publishPendingPromptEvent({
        type: 'turn_error',
        data: {
          sessionId: downstream.sessionId,
          promptId: 'promoted-id',
          message: 'failed',
        },
      }),
    );
    expect(container.textContent).toContain('Request failed or cancelled');
  });

  it('maps confirmed removal of an accepted queued message to manual retry', async () => {
    const { downstream } = makeStack();
    const queuedPrompts: QueuedPrompt[] = [];
    const send = vi.fn().mockResolvedValue('queued');
    const { container, button, rerender } = renderCard(downstream, {
      retarget: true,
      queuedPrompts,
      onSendSyncFollowUp: send,
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    const text = send.mock.calls[0]![1] as string;
    queuedPrompts.push({
      id: 2,
      sessionId: downstream.sessionId,
      text,
      midTurnMessageId: 'mid-remove',
      midTurnState: 'queued',
    });
    rerender(downstream);
    act(() => send.mock.calls[0]![2]());
    queuedPrompts.pop();
    rerender(downstream);
    expect(container.textContent).toContain('Base unconfirmed');
    act(() =>
      publishPendingPromptEvent({
        type: 'pending_prompt_completed',
        data: {
          sessionId: downstream.sessionId,
          promptId: 'mid-remove',
          state: 'removed',
        },
      }),
    );
    expect(container.textContent).toContain('Request failed or cancelled');
    const retry = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent === 'Review retry',
    )!;
    retry.focus();
    act(() => retry.click());
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="session-retarget-trigger"]',
    );
    expect(document.activeElement).toBe(trigger);
    act(() => trigger!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('keeps an injected mid-turn message pending without a standalone turn', async () => {
    const { downstream } = makeStack();
    const queuedPrompts: QueuedPrompt[] = [];
    const send = vi.fn().mockResolvedValue('queued');
    const { container, button, rerender } = renderCard(downstream, {
      retarget: true,
      queuedPrompts,
      onSendSyncFollowUp: send,
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    const text = send.mock.calls[0]![1] as string;
    queuedPrompts.push({
      id: 3,
      sessionId: downstream.sessionId,
      text,
      midTurnMessageId: 'webui_inject',
      midTurnState: 'queued',
    });
    rerender(downstream);
    act(() =>
      publishSidechannelMidTurnInjected({
        sessionId: downstream.sessionId,
        messages: [text],
        messageIds: ['webui_other'],
      }),
    );
    expect(container.textContent).toContain('Queued');
    act(() =>
      publishSidechannelMidTurnInjected({
        sessionId: downstream.sessionId,
        messages: [text],
        messageIds: ['webui_inject'],
      }),
    );
    expect(container.textContent).toContain('Sync request sent');
    expect(container.textContent).toContain('Base unconfirmed');
    expect(container.textContent).not.toContain('Retarget in progress');
    queuedPrompts.pop();
    rerender(downstream);
    act(() =>
      publishPendingPromptEvent({
        type: 'turn_error',
        data: {
          sessionId: downstream.sessionId,
          promptId: 'webui_inject',
          message: 'active turn failed',
        },
      }),
    );
    expect(container.textContent).toContain('Base unconfirmed');
    expect(container.textContent).not.toContain('Request failed');
  });

  it('moves focus to the primary action across confirmation states', async () => {
    const { downstream } = makeStack();
    const refreshSessionPr = vi.fn().mockResolvedValue({
      number: 12,
      url: 'https://github.com/acme/widgets/pull/12',
      state: 'open',
      baseRefName: 'main',
    });
    const send = vi.fn().mockResolvedValue({
      promptId: 'direct',
      completion: new Promise(() => {}),
    });
    const { container, button } = renderCard(downstream, {
      retarget: true,
      onSendSyncFollowUp: send,
      workspaceClient: {
        workspaceByCwd: vi.fn(() => ({ refreshSessionPr })),
      },
      capabilities: { features: ['session_pr_refresh'], workspaceCwd: '/repo' },
    });
    act(() => container.querySelector('button')!.click());
    const confirm = button('session-stack-sync-confirm')!;
    confirm.focus();
    await act(async () => confirm.click());
    expect(document.activeElement?.textContent).toBe('Check base');
    act(() =>
      publishPendingPromptEvent({
        type: 'turn_complete',
        data: {
          sessionId: downstream.sessionId,
          promptId: 'direct',
          stopReason: 'end_turn',
        },
      }),
    );
    const check = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent === 'Check base',
    )!;
    check.focus();
    await act(async () => check.click());
    expect(container.textContent).toContain('Remote base confirmed');
    expect(document.activeElement?.textContent).toBe('Close');
  });
});
