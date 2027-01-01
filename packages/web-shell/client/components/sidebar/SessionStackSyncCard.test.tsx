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
const {
  dispatchRetarget,
  SessionStackSyncCard,
  SessionRetargetBar,
  useStackSyncFollowUp,
} = await import('./SessionStackSyncCard');

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.releasePointerCapture = () => {};
  Element.prototype.setPointerCapture = () => {};
}

const UPSTREAM_SHA = '1234567890abcdef1234567890abcdef12345678';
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

function makeStack(downstreamBaseCommit = OTHER_SHA) {
  const upstream: StackSession = {
    sessionId: 'upstream-session',
    workspaceCwd: '/repo',
    displayName: 'Upstream slice',
    worktree: { slug: 'up', path: '/wt/up', branch: 'feat/up' },
    prs: [
      pr(11, {
        headRefName: 'feat/up',
        baseRefName: 'main',
        activity: { observedAt: OBSERVED_AT, headSha: UPSTREAM_SHA },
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
      baseCommit: downstreamBaseCommit,
    },
    prs: [pr(12, { headRefName: 'feat/down', baseRefName: 'feat/up' })],
  };
  return { upstream, downstream };
}

const mountedRoots: Root[] = [];

function renderCard(
  session: DaemonSessionSummary,
  overrides: {
    compact?: boolean;
    onSendSyncFollowUp?: (id: string, prompt: string) => Promise<void>;
    withWorkspace?: boolean;
    retarget?: boolean;
    queuedPrompts?: QueuedPrompt[];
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
              client={{} as never}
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
                client: {} as never,
                baseUrl: 'http://127.0.0.1:1',
                status: 'ready',
                actions: {} as never,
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
  const trigger = () =>
    container.querySelector<HTMLButtonElement>(
      '[data-testid="session-stack-sync-trigger"]',
    );
  const panel = () =>
    portalRoot.querySelector<HTMLElement>(
      '[data-testid="session-stack-sync-panel"]',
    );
  const button = (testId: string) =>
    portalRoot.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  return {
    container,
    portalRoot,
    onSendSyncFollowUp,
    trigger,
    panel,
    button,
    rerender: render,
  };
}

afterEach(() => {
  act(() => {
    while (mountedRoots.length > 0) mountedRoots.pop()?.unmount();
  });
  document.body.replaceChildren();
  catalog.sessions = [];
  vi.restoreAllMocks();
});

describe('SessionRetargetBar', () => {
  it('retries refusal and does not trust a catalog change as remote confirmation', async () => {
    const { upstream, downstream } = makeStack();
    upstream.prs = [
      pr(11, {
        state: 'merged',
        headRefName: 'feat/up',
        baseRefName: 'release/1',
      }),
    ];
    catalog.sessions = [upstream, downstream];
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
      expect.objectContaining({
        onAdmitted: expect.any(Function),
        onQueueEvent: expect.any(Function),
      }),
    );
    expect(send.mock.calls[1]![1]).toContain('onto origin/release/1');
    expect(button('session-stack-sync-confirm')).toBeNull();
    rerender({ ...downstream, prs: [pr(12, { baseRefName: 'release/1' })] });
    expect(container.textContent).toContain('Base unconfirmed');
    expect(portalRoot.textContent).toBe('');
  });

  it('tracks the admitted turn across head changes and retries only after confirmation', async () => {
    const { upstream, downstream } = makeStack();
    upstream.prs = [
      pr(11, { state: 'merged', headRefName: 'feat/up', baseRefName: 'main' }),
    ];
    catalog.sessions = [upstream, downstream];
    const turn = Promise.withResolvers<void>();
    const send = vi
      .fn()
      .mockImplementationOnce(() =>
        dispatchRetarget('refused', undefined, (admit) => {
          admit({ promptId: 'r4' });
          return turn.promise;
        }),
      )
      .mockResolvedValue(undefined);
    const { container, button, rerender } = renderCard(downstream, {
      retarget: true,
      onSendSyncFollowUp: send,
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    rerender({
      ...downstream,
      hasTurnError: true,
      prs: [
        pr(12, {
          baseRefName: 'feat/up',
          activity: { observedAt: OBSERVED_AT, headSha: THIRD_SHA },
        }),
      ],
    });
    expect(container.textContent).toContain('Retarget in progress');
    rerender({ ...downstream, isWaitingForPermission: true });
    expect(container.textContent).toContain('Session waiting for input');
    await act(async () => turn.reject({ _daemonTurnError: true }));
    expect(container.textContent).toContain('Request failed or cancelled');
    act(() => container.querySelector('button')!.click());
    expect(send).toHaveBeenCalledTimes(1);
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    expect(send).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Base unconfirmed');
    rerender({ ...downstream, sessionId: 'other' });
    expect(container.textContent).not.toContain('Base unconfirmed');
  });

  it('does not treat ambiguous admission as refusal', async () => {
    await expect(
      dispatchRetarget('busy', undefined, async () => {
        throw new Error('timeout');
      }),
    ).resolves.toBe('uncertain');
    await expect(
      dispatchRetarget('busy', () => false, vi.fn()),
    ).rejects.toThrow('busy');
  });

  it('distinguishes queued, removed and admitted requests', async () => {
    const { upstream, downstream } = makeStack();
    upstream.prs = [
      pr(11, { state: 'merged', headRefName: 'feat/up', baseRefName: 'main' }),
    ];
    catalog.sessions = [upstream, downstream];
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
      id: 1,
      text: send.mock.calls[0]![1],
      onQueueEvent: send.mock.calls[0]![2].onQueueEvent,
    });
    rerender(downstream);
    expect(container.textContent).toContain('Queued');
    expect(button('session-stack-sync-confirm')).toBeNull();
    queuedPrompts.pop();
    rerender(downstream);
    expect(container.textContent).toContain('Retarget to main');
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    act(() => {
      send.mock.calls[1]![2].onAdmitted();
    });
    expect(container.textContent).toContain('Sync request sent');
  });

  it.each(['start first', 'admit first', 'removed', 'injected'] as const)(
    'tracks a mid-turn message without a pending snapshot (%s)',
    async (order) => {
      const { upstream, downstream } = makeStack();
      upstream.prs = [
        pr(11, {
          state: 'merged',
          headRefName: 'feat/up',
          baseRefName: 'main',
        }),
      ];
      catalog.sessions = [upstream, downstream];
      const queuedPrompts: QueuedPrompt[] = [];
      const send = vi.fn().mockResolvedValue('queued');
      const { container, button, rerender } = renderCard(downstream, {
        retarget: true,
        queuedPrompts,
        onSendSyncFollowUp: send,
      });
      act(() => container.querySelector('button')!.click());
      await act(async () => button('session-stack-sync-confirm')!.click());
      const [, text, { onAdmitted: admit, onQueueEvent }] = send.mock.calls[0]!;
      queuedPrompts.push({
        id: 1,
        text,
        midTurnMessageId: 'own',
        onQueueEvent,
      });
      rerender(downstream);
      if (order !== 'start first') act(() => admit());
      expect(container.textContent).toContain('Queued');
      if (order !== 'injected') {
        act(() =>
          onQueueEvent(order === 'removed' ? 'removed' : 'started', 'own'),
        );
      }
      queuedPrompts.pop();
      rerender(downstream);
      if (order === 'start first') act(() => admit());
      expect(
        container.querySelector('[data-testid="session-retarget-trigger"]'),
      ).toBeNull();
      if (order === 'injected') {
        expect(container.textContent).toContain('Base unconfirmed');
        return;
      }
      if (order !== 'removed') {
        expect(container.textContent).toContain('Retarget in progress');
        act(() =>
          settlement.listener?.({
            sessionId: downstream.sessionId,
            promptId: 'own',
            outcome: 'failed',
          }),
        );
      }
      expect(container.textContent).toContain('Review retry');
      act(() => container.querySelector('button')!.click());
      expect(send).toHaveBeenCalledTimes(1);
      act(() => container.querySelector('button')!.click());
      await act(async () => button('session-stack-sync-confirm')!.click());
      act(() => onQueueEvent('removed', 'own'));
      expect(send).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain('Queued');
    },
  );

  it('keeps the queued server id after admission and dismisses obsolete failures', async () => {
    const { upstream, downstream } = makeStack();
    upstream.prs = [
      pr(11, { state: 'merged', headRefName: 'feat/up', baseRefName: 'main' }),
    ];
    catalog.sessions = [upstream, downstream];
    const queuedPrompts: QueuedPrompt[] = [];
    const send = vi.fn().mockResolvedValue('queued');
    const { container, button, rerender } = renderCard(downstream, {
      retarget: true,
      queuedPrompts,
      onSendSyncFollowUp: send,
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    const item = {
      id: 2,
      text: send.mock.calls[0]![1],
      onQueueEvent: send.mock.calls[0]![2].onQueueEvent,
    };
    queuedPrompts.push(item);
    rerender(downstream);
    act(() => send.mock.calls[0]![2].onAdmitted());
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

  it('requires merged upstream, known destination and an active PR still on its head', () => {
    const { upstream, downstream } = makeStack();
    catalog.sessions = [upstream, downstream];
    const { container, rerender } = renderCard(downstream, { retarget: true });
    expect(container.textContent).toBe('');
    upstream.prs = [pr(11, { state: 'merged', headRefName: 'feat/up' })];
    rerender({ ...downstream });
    expect(container.textContent).toBe('');
    upstream.prs = [
      pr(11, { state: 'merged', headRefName: 'feat/up', baseRefName: 'main' }),
    ];
    for (const prs of [
      [],
      [pr(12)],
      [pr(12, { state: 'closed', baseRefName: 'feat/up' })],
    ]) {
      rerender({ ...downstream, prs });
      expect(container.textContent).toBe('');
    }
  });
});

describe('SessionStackSyncCard visibility', () => {
  it('renders nothing without a workspace runtime', () => {
    const { upstream, downstream } = makeStack();
    catalog.sessions = [upstream, downstream];
    const { trigger } = renderCard(upstream, { withWorkspace: false });
    expect(trigger()).toBeNull();
  });

  it('renders nothing when the only child is up to date', () => {
    const { upstream, downstream } = makeStack(UPSTREAM_SHA);
    catalog.sessions = [upstream, downstream];
    const { container } = renderCard(upstream);
    expect(container.textContent).toBe('');
  });

  it('renders nothing when the base commit is missing (no fabricated stale)', () => {
    const { upstream, downstream } = makeStack();
    downstream.worktree = {
      slug: 'down',
      path: '/wt/down',
      branch: 'feat/down',
      baseBranch: 'feat/up',
    };
    catalog.sessions = [upstream, downstream];
    const { container } = renderCard(upstream);
    expect(container.textContent).toBe('');
  });

  it('renders nothing without any downstream session', () => {
    const { upstream } = makeStack();
    catalog.sessions = [upstream];
    const { container } = renderCard(upstream);
    expect(container.textContent).toBe('');
  });

  it('shows the stale signal and the overflow count', () => {
    const { upstream, downstream } = makeStack();
    const second: StackSession = {
      ...downstream,
      sessionId: 'another-downstream',
      displayName: 'Another slice',
    };
    catalog.sessions = [upstream, downstream, second];
    const { trigger, panel } = renderCard(upstream);
    expect(trigger()?.getAttribute('data-stack-state')).toBe(
      'upstream-updated-stale',
    );
    expect(trigger()?.textContent).toContain('Base differs');
    expect(trigger()?.textContent).toContain('+1');
    expect(trigger()?.getAttribute('aria-label')).toContain(
      'Sync with upstream',
    );
    act(() => trigger()!.click());
    expect(panel()?.textContent).toContain(
      'differs from the recorded creation base',
    );
    expect(panel()?.textContent).not.toContain('ahead of');
  });

  it('shows the retarget signal once the upstream PR merged', () => {
    const { upstream, downstream } = makeStack();
    upstream.prs = [
      pr(11, {
        state: 'merged',
        headRefName: 'feat/up',
        baseRefName: 'main',
        activity: { observedAt: OBSERVED_AT, headSha: UPSTREAM_SHA },
      }),
    ];
    catalog.sessions = [upstream, downstream];
    const { trigger, panel, button } = renderCard(upstream);
    expect(trigger()?.getAttribute('data-stack-state')).toBe(
      'upstream-merged-retarget',
    );
    act(() => trigger()!.click());
    expect(panel()?.textContent).toContain('PR #11 merged');
    expect(button('session-stack-sync-confirm')).not.toBeNull();
  });

  it('renders a compact icon trigger without a text label', () => {
    const { upstream, downstream } = makeStack();
    catalog.sessions = [upstream, downstream];
    const { trigger } = renderCard(upstream, { compact: true });
    expect(trigger()?.textContent).toBe('');
    expect(trigger()?.getAttribute('aria-label')).toContain('Base differs');
  });
});

describe('SessionStackSyncCard confirmation gate', () => {
  it('does not send when the panel is only opened', () => {
    const { upstream, downstream } = makeStack();
    catalog.sessions = [upstream, downstream];
    const { trigger, panel, onSendSyncFollowUp } = renderCard(upstream);
    act(() => trigger()!.click());
    expect(panel()).not.toBeNull();
    expect(panel()?.textContent).toContain('Downstream slice');
    expect(onSendSyncFollowUp).not.toHaveBeenCalled();
  });

  it('sends the structured prompt to the downstream only after confirming', async () => {
    const { upstream, downstream } = makeStack();
    catalog.sessions = [upstream, downstream];
    const { trigger, button, panel, onSendSyncFollowUp } = renderCard(upstream);
    act(() => trigger()!.click());
    await act(async () => {
      button('session-stack-sync-confirm')!.click();
    });
    expect(onSendSyncFollowUp).toHaveBeenCalledTimes(1);
    const [targetId, prompt] = vi.mocked(onSendSyncFollowUp).mock.calls[0]!;
    expect(targetId).toBe('downstream-session');
    expect(prompt).toContain('git fetch origin refs/heads/feat/up');
    expect(prompt).toContain('FETCH_HEAD');
    expect(prompt).toContain(UPSTREAM_SHA);
    expect(prompt).toContain('git status');
    expect(panel()?.textContent).toContain('Sync request sent');
    expect(button('session-stack-sync-confirm')).toBeNull();
  });

  it('ignores a second confirm while the first send is in flight', async () => {
    const { upstream, downstream } = makeStack();
    catalog.sessions = [upstream, downstream];
    let release: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const onSendSyncFollowUp = vi.fn().mockReturnValue(pending);
    const { trigger, button } = renderCard(upstream, { onSendSyncFollowUp });
    act(() => trigger()!.click());
    // Both clicks land in one task, before React commits the disabled state.
    act(() => {
      const confirmButton = button('session-stack-sync-confirm')!;
      confirmButton.click();
      confirmButton.click();
    });
    expect(onSendSyncFollowUp).toHaveBeenCalledTimes(1);
    expect(button('session-stack-sync-confirm')?.disabled).toBe(true);
    await act(async () => {
      release!();
      await pending;
    });
  });

  it('surfaces a failure and allows a retry', async () => {
    const { upstream, downstream } = makeStack();
    catalog.sessions = [upstream, downstream];
    const onSendSyncFollowUp = vi
      .fn()
      .mockRejectedValueOnce(new Error('daemon refused'))
      .mockResolvedValueOnce(undefined);
    const { trigger, button, panel } = renderCard(upstream, {
      onSendSyncFollowUp,
    });
    act(() => trigger()!.click());
    await act(async () => {
      button('session-stack-sync-confirm')!.click();
    });
    expect(panel()?.textContent).toContain('Send failed: daemon refused');
    expect(panel()?.textContent).not.toContain('Sync request sent');
    await act(async () => {
      button('session-stack-sync-confirm')!.click();
    });
    expect(onSendSyncFollowUp).toHaveBeenCalledTimes(2);
    expect(panel()?.textContent).toContain('Sync request sent');
  });

  it('closes without sending when cancelled', () => {
    const { upstream, downstream } = makeStack();
    catalog.sessions = [upstream, downstream];
    const { trigger, button, panel, onSendSyncFollowUp } = renderCard(upstream);
    act(() => trigger()!.click());
    act(() => button('session-stack-sync-cancel')!.click());
    expect(panel()).toBeNull();
    expect(onSendSyncFollowUp).not.toHaveBeenCalled();
  });

  it('offers the confirm again when the upstream head advances after a send', async () => {
    const { upstream, downstream } = makeStack();
    catalog.sessions = [upstream, downstream];
    const { trigger, button, panel, rerender } = renderCard(upstream);
    act(() => trigger()!.click());
    await act(async () => {
      button('session-stack-sync-confirm')!.click();
    });
    expect(panel()?.textContent).toContain('Sync request sent');
    upstream.prs = [
      pr(11, {
        headRefName: 'feat/up',
        baseRefName: 'main',
        activity: { observedAt: OBSERVED_AT, headSha: THIRD_SHA },
      }),
    ];
    rerender({ ...upstream });
    act(() => trigger()!.click());
    expect(panel()?.textContent).not.toContain('Sync request sent');
    expect(button('session-stack-sync-confirm')).not.toBeNull();
  });

  it('advances to the next stale downstream after a send, without a carried result', async () => {
    const { upstream, downstream } = makeStack();
    const second: StackSession = {
      ...downstream,
      sessionId: 'z-downstream',
      displayName: 'Second slice',
    };
    catalog.sessions = [upstream, downstream, second];
    const onSend = vi.fn().mockResolvedValue(undefined);
    const { trigger, button, panel, rerender } = renderCard(upstream, {
      onSendSyncFollowUp: onSend,
    });
    act(() => trigger()!.click());
    expect(panel()?.textContent).toContain('Downstream slice');
    await act(async () => {
      button('session-stack-sync-confirm')!.click();
    });

    // A confirmed sync does not rewrite the recorded creation base, so the
    // first downstream keeps its verdict. The queue must still advance, or the
    // second member is unreachable for the life of the mount.
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]?.[0]).toBe(downstream.sessionId);
    act(() => trigger()!.click());
    expect(panel()?.textContent).toContain('Second slice');
    expect(panel()?.textContent).not.toContain('Sync request sent');
    expect(button('session-stack-sync-confirm')).not.toBeNull();

    await act(async () => {
      button('session-stack-sync-confirm')!.click();
    });
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(onSend.mock.calls[1]?.[0]).toBe('z-downstream');

    // Every member is sent. Falling back to the first item would remount a
    // fresh panel for a target already synced and offer the same instruction
    // again, so the card must stay on the last send with no confirm button.
    // Close whatever is open first, so a remount cannot hide behind a stale
    // open panel.
    const cancel = button('session-stack-sync-cancel');
    if (cancel) act(() => cancel.click());
    act(() => trigger()!.click());
    expect(panel()?.textContent).toContain('Second slice');
    expect(panel()?.textContent).toContain('Sync request sent');
    expect(button('session-stack-sync-confirm')).toBeNull();
    expect(onSend).toHaveBeenCalledTimes(2);
    // Nothing is pending, so the badge must not advertise a member.
    expect(trigger()?.textContent).not.toContain('+1');
    expect(trigger()?.getAttribute('aria-label')).not.toContain('+1');

    // A later upstream head advance makes the same members actionable again:
    // the queue records decisions, not bare session ids.
    upstream.prs = [
      pr(11, {
        headRefName: 'feat/up',
        baseRefName: 'main',
        activity: { observedAt: OBSERVED_AT, headSha: THIRD_SHA },
      }),
    ];
    rerender({ ...upstream });
    expect(trigger()?.textContent).toContain('+1');
    expect(trigger()?.getAttribute('aria-label')).toContain('+1');
    act(() => trigger()!.click());
    expect(panel()?.textContent).toContain('Downstream slice');
    expect(button('session-stack-sync-confirm')).not.toBeNull();
  });

  it('offers no send for a blocked upstream and lists the blockers', () => {
    const { upstream, downstream } = makeStack(UPSTREAM_SHA);
    upstream.isWaitingForPermission = true;
    upstream.prs = [
      pr(11, {
        headRefName: 'feat/up',
        activity: {
          observedAt: OBSERVED_AT,
          headSha: UPSTREAM_SHA,
          checks: 'failing',
        },
      }),
    ];
    catalog.sessions = [upstream, downstream];
    const { trigger, panel, button } = renderCard(upstream);
    expect(trigger()?.getAttribute('data-stack-state')).toBe(
      'upstream-blocked',
    );
    act(() => trigger()!.click());
    expect(panel()?.textContent).toContain('Checks failing');
    expect(panel()?.textContent).toContain('Needs approval');
    expect(button('session-stack-sync-confirm')).toBeNull();
    expect(button('session-stack-sync-cancel')?.textContent).toBe('Close');
  });

  it('states dependency-only blockers without promising a sync', () => {
    const upstream: StackSession = {
      sessionId: 'upstream-session',
      workspaceCwd: '/repo',
      displayName: 'Upstream slice',
      worktree: { slug: 'up', path: '/wt/up', branch: 'feat/up' },
      prs: [
        pr(11, {
          headRefName: 'feat/up',
          baseRefName: 'main',
          activity: {
            observedAt: OBSERVED_AT,
            headSha: UPSTREAM_SHA,
            checks: 'failing',
          },
        }),
      ],
    };
    const downstream: StackSession = {
      sessionId: 'downstream-session',
      workspaceCwd: '/repo',
      displayName: 'Downstream slice',
      dependsOnSessionIds: ['upstream-session'],
      prs: [pr(12, { headRefName: 'feat/down', baseRefName: 'main' })],
    };
    catalog.sessions = [upstream, downstream];
    const { trigger, panel, button } = renderCard(upstream);
    expect(trigger()?.getAttribute('data-stack-state')).toBe(
      'upstream-blocked',
    );
    expect(trigger()?.getAttribute('aria-label')).toBe('Upstream blocked');
    act(() => trigger()!.click());
    expect(panel()?.getAttribute('aria-label')).toBe('Upstream blocked');
    expect(panel()?.textContent).toContain(
      'The upstream session is blocked. Resolve it before continuing.',
    );
    expect(panel()?.textContent).not.toContain('Sync with upstream');
    expect(panel()?.textContent).not.toContain('before syncing the downstream');
    expect(button('session-stack-sync-confirm')).toBeNull();
    expect(button('session-stack-sync-cancel')?.textContent).toBe('Close');
  });

  it('carries the downstream count in the accessible name, not only the text', () => {
    const { upstream, downstream } = makeStack();
    const second: StackSession = {
      ...downstream,
      sessionId: 'downstream-second',
      displayName: 'Second downstream',
      worktree: {
        slug: 'down2',
        path: '/wt/down2',
        branch: 'feat/down2',
        baseBranch: 'feat/up',
        baseCommit: OTHER_SHA,
      },
      prs: [pr(13, { headRefName: 'feat/down2', baseRefName: 'feat/up' })],
    };
    catalog.sessions = [upstream, downstream, second];
    const { trigger } = renderCard(upstream);

    expect(trigger()?.textContent).toContain('+1');
    expect(trigger()?.getAttribute('aria-label')).toContain('+1');
    expect(trigger()?.getAttribute('title')).toContain('+1');
    // Outside the ellipsized label, or a narrow header truncates the count first.
    expect(
      trigger()?.querySelector('[class*="triggerLabel"]')?.textContent,
    ).not.toContain('+1');
    expect(
      trigger()?.querySelector('[class*="triggerCount"]')?.textContent,
    ).toBe('+1');
  });

  it('keeps the count in the accessible name in compact mode, which renders no text', () => {
    const { upstream, downstream } = makeStack();
    const second: StackSession = {
      ...downstream,
      sessionId: 'downstream-second',
      worktree: {
        slug: 'down2',
        path: '/wt/down2',
        branch: 'feat/down2',
        baseBranch: 'feat/up',
        baseCommit: OTHER_SHA,
      },
      prs: [pr(13, { headRefName: 'feat/down2', baseRefName: 'feat/up' })],
    };
    catalog.sessions = [upstream, downstream, second];
    const { trigger } = renderCard(upstream, { compact: true });

    expect(trigger()?.textContent).not.toContain('+1');
    expect(trigger()?.getAttribute('aria-label')).toContain('+1');
  });
});

describe('useStackSyncFollowUp', () => {
  function mountSend(
    runSendCommand: (command: {
      ok: true;
      sessionId: string;
      message: string;
    }) => Promise<boolean>,
  ) {
    let send:
      | ((targetSessionId: string, prompt: string) => Promise<void>)
      | undefined;
    function Probe() {
      send = useStackSyncFollowUp(runSendCommand, (key) => `t:${key}`);
      return null;
    }
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    mountedRoots.push(root);
    act(() => root.render(<Probe />));
    return () => send!;
  }

  it('rejects with the translated refusal when the send does not leave', async () => {
    const runSendCommand = vi.fn().mockResolvedValue(false);
    const send = mountSend(runSendCommand);

    await expect(send()('downstream-session', 'rebase please')).rejects.toThrow(
      't:sidebar.stackSync.refused',
    );
    expect(runSendCommand).toHaveBeenCalledWith({
      ok: true,
      sessionId: 'downstream-session',
      message: 'rebase please',
    });
  });

  it('resolves when the send leaves', async () => {
    const runSendCommand = vi.fn().mockResolvedValue(true);
    const send = mountSend(runSendCommand);

    await expect(
      send()('downstream-session', 'rebase please'),
    ).resolves.toBeUndefined();
  });
});
