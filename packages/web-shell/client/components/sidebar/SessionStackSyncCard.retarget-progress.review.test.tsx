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
const { SessionRetargetBar, resetRetargetDeliveryStateForTests } = await import(
  './SessionStackSyncCard'
);

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.releasePointerCapture = () => {};
  Element.prototype.setPointerCapture = () => {};
}

const OTHER_SHA = 'fedcba0987654321fedcba0987654321fedcba09';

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

type RenderOverrides = {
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
  queuedPrompts?: QueuedPrompt[];
  workspaceClient?: unknown;
  capabilities?: unknown;
  connectionCapabilities?: unknown;
  connectionWorkspaceCwd?: string;
  workspaces?: unknown;
  lockedWorkspaceCwd?: string;
  sentKeys?: ReadonlySet<string>;
  onSentChange?: (key: string, sent: boolean) => void;
};

function renderBar(
  session: DaemonSessionSummary,
  overrides: RenderOverrides = {},
) {
  const container = document.createElement('div');
  const portalRoot = document.createElement('div');
  document.body.append(container, portalRoot);
  const root = createRoot(container);
  mountedRoots.push(root);
  const onSendSyncFollowUp =
    overrides.onSendSyncFollowUp ?? vi.fn().mockResolvedValue(undefined);
  const render = (nextSession: DaemonSessionSummary) => {
    act(() => {
      root.render(
        <I18nProvider language="en">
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
            <WebShellPortalRootContext.Provider value={portalRoot}>
              <SessionRetargetBar
                session={nextSession}
                clientId="local"
                client={(overrides.workspaceClient ?? {}) as never}
                connectionCapabilities={
                  overrides.connectionCapabilities as never
                }
                connectionWorkspaceCwd={overrides.connectionWorkspaceCwd}
                workspaces={overrides.workspaces as never}
                lockedWorkspaceCwd={overrides.lockedWorkspaceCwd}
                queuedPrompts={overrides.queuedPrompts}
                sentKeys={overrides.sentKeys}
                onSentChange={overrides.onSentChange}
                onSendSyncFollowUp={onSendSyncFollowUp}
              />
            </WebShellPortalRootContext.Provider>
          </WorkspaceRuntimeContext.Provider>
        </I18nProvider>,
      );
    });
  };
  render(session);
  const button = (testId: string) =>
    portalRoot.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  const unmount = () => {
    const index = mountedRoots.indexOf(root);
    if (index >= 0) mountedRoots.splice(index, 1);
    act(() => root.unmount());
  };
  return { container, portalRoot, button, rerender: render, unmount };
}

function findButton(container: HTMLElement, label: string) {
  return Array.from(container.querySelectorAll('button')).find(
    (item) => item.textContent === label,
  );
}

function refreshCapabilities() {
  return { features: ['session_pr_refresh'], workspaceCwd: '/repo' };
}

function workspaceClientFor(
  refreshSessionPr: ReturnType<typeof vi.fn>,
  cwd = '/repo',
) {
  const workspaceByCwd = vi.fn(() => ({ refreshSessionPr }));
  return { workspaceByCwd, expectedCwd: cwd };
}

afterEach(() => {
  act(() => {
    while (mountedRoots.length > 0) mountedRoots.pop()?.unmount();
  });
  document.body.replaceChildren();
  consumePendingPromptEvents(getPendingPromptEvents());
  catalog.sessions = [];
  resetRetargetDeliveryStateForTests();
  vi.restoreAllMocks();
});

describe('SessionRetargetBar review follow-ups', () => {
  it('keeps Close in queued and running phases without dispatching again', async () => {
    const { downstream } = makeStack();
    const queuedPrompts: QueuedPrompt[] = [];
    const queuedSend = vi.fn().mockResolvedValue('queued');
    const queuedCard = renderBar(downstream, {
      queuedPrompts,
      onSendSyncFollowUp: queuedSend,
    });
    act(() => queuedCard.container.querySelector('button')!.click());
    await act(async () =>
      queuedCard.button('session-stack-sync-confirm')!.click(),
    );
    queuedPrompts.push({
      id: 1,
      sessionId: downstream.sessionId,
      text: queuedSend.mock.calls[0]![1],
      serverPromptId: 'queued-1',
      serverState: 'queued',
    });
    queuedCard.rerender(downstream);
    expect(queuedCard.container.textContent).toContain('Queued');
    const queuedClose = findButton(queuedCard.container, 'Close');
    expect(queuedClose).toBeDefined();
    act(() => queuedClose!.click());
    expect(
      queuedCard.container.querySelector(
        '[data-testid="session-retarget-trigger"]',
      ),
    ).not.toBeNull();
    expect(queuedPrompts).toHaveLength(1);
    expect(queuedSend).toHaveBeenCalledTimes(1);

    const runningSend = vi.fn().mockResolvedValue({
      promptId: 'direct',
      completion: new Promise(() => {}),
    });
    const runningCard = renderBar(downstream, {
      onSendSyncFollowUp: runningSend,
    });
    act(() => runningCard.container.querySelector('button')!.click());
    await act(async () =>
      runningCard.button('session-stack-sync-confirm')!.click(),
    );
    expect(runningCard.container.textContent).toContain('Retarget in progress');
    const runningClose = findButton(runningCard.container, 'Close');
    expect(runningClose).toBeDefined();
    act(() => runningClose!.click());
    expect(
      runningCard.container.querySelector(
        '[data-testid="session-retarget-trigger"]',
      ),
    ).not.toBeNull();
    expect(runningSend).toHaveBeenCalledTimes(1);
  });

  it('keeps Close available while a base check is in flight', async () => {
    const { downstream } = makeStack();
    const viewed = Promise.withResolvers<StackPrInfo>();
    const refreshSessionPr = vi.fn(() => viewed.promise);
    const send = vi.fn().mockResolvedValue(undefined);
    const { container, button } = renderBar(downstream, {
      onSendSyncFollowUp: send,
      workspaceClient: { workspaceByCwd: vi.fn(() => ({ refreshSessionPr })) },
      capabilities: refreshCapabilities(),
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    const check = findButton(container, 'Check base')!;
    check.focus();
    act(() => check.click());
    expect(check.disabled).toBe(true);
    const close = findButton(container, 'Close')!;
    expect(close).toBeDefined();
    expect(close.disabled).toBe(false);
    close.focus();
    act(() => close.click());
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="session-retarget-trigger"]',
    );
    expect(trigger).not.toBeNull();
    expect(document.activeElement).toBe(trigger);
    await act(async () => {
      viewed.resolve(pr(12, { baseRefName: 'main' }));
      await viewed.promise;
    });
    expect(container.textContent).not.toContain('Remote base confirmed');
    expect(container.textContent).not.toContain('Base unconfirmed');
  });

  it('does not persist a sent receipt for an uncertain delivery', async () => {
    const { downstream } = makeStack();
    const keys = new Set<string>();
    const onSentChange = vi.fn((key: string, sent: boolean) => {
      if (sent) keys.add(key);
      else keys.delete(key);
    });
    const first = renderBar(downstream, {
      onSendSyncFollowUp: vi.fn().mockResolvedValue('uncertain'),
      sentKeys: keys,
      onSentChange,
    });
    act(() => first.container.querySelector('button')!.click());
    await act(async () => first.button('session-stack-sync-confirm')!.click());
    expect(first.container.textContent).toContain(
      'Delivery and base unconfirmed',
    );
    expect(keys.size).toBe(0);

    const remounted = renderBar(downstream, {
      sentKeys: keys,
      onSentChange,
    });
    const trigger = remounted.container.querySelector<HTMLButtonElement>(
      '[data-testid="session-retarget-trigger"]',
    )!;
    expect(trigger.getAttribute('aria-label')).not.toContain(
      'Sync request sent',
    );
    act(() => trigger.click());
    expect(remounted.button('session-stack-sync-confirm')).not.toBeNull();
  });

  it('re-checks a confirmed base and invalidates it on mismatch', async () => {
    const { downstream } = makeStack('release/1');
    const refreshSessionPr = vi
      .fn()
      .mockResolvedValueOnce(pr(12, { baseRefName: 'release/1' }))
      .mockResolvedValueOnce(pr(12, { baseRefName: 'main' }))
      .mockResolvedValueOnce(pr(12, { baseRefName: 'release/1' }));
    const workspaceClient = workspaceClientFor(refreshSessionPr);
    const send = vi.fn().mockResolvedValue({
      promptId: 'direct',
      completion: new Promise(() => {}),
    });
    const { container, button } = renderBar(downstream, {
      onSendSyncFollowUp: send,
      workspaceClient,
      capabilities: refreshCapabilities(),
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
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
    const firstCheck = findButton(container, 'Check base')!;
    firstCheck.focus();
    await act(async () => firstCheck.click());
    expect(container.textContent).toContain('Remote base confirmed');
    expect(findButton(container, 'Close')).toBeDefined();
    expect(findButton(container, 'Check base')).toBeDefined();
    expect(document.activeElement?.textContent).toBe('Close');
    await act(async () => findButton(container, 'Check base')!.click());
    expect(container.textContent).not.toContain('Remote base confirmed');
    expect(container.textContent).toContain('Base unconfirmed');
    await act(async () => findButton(container, 'Check base')!.click());
    expect(container.textContent).toContain('Remote base confirmed');
    expect(refreshSessionPr).toHaveBeenCalledTimes(3);
    expect(workspaceClient.workspaceByCwd).toHaveBeenCalledWith('/repo');
  });

  it.each(['cancelled', 'error'] as const)(
    'treats a %s turn as failed with manual retry',
    async (stopReason) => {
      const { downstream } = makeStack();
      const send = vi.fn().mockResolvedValue({
        promptId: 'direct',
        completion: new Promise(() => {}),
      });
      const { container, button } = renderBar(downstream, {
        onSendSyncFollowUp: send,
      });
      act(() => container.querySelector('button')!.click());
      await act(async () => button('session-stack-sync-confirm')!.click());
      expect(container.textContent).toContain('Retarget in progress');
      act(() =>
        publishPendingPromptEvent({
          type: 'turn_complete',
          data: {
            sessionId: downstream.sessionId,
            promptId: 'direct',
            stopReason,
          },
        }),
      );
      expect(container.textContent).toContain('Request failed or cancelled');
      expect(findButton(container, 'Review retry')).toBeDefined();
      expect(container.textContent).not.toContain('Remote base confirmed');
    },
  );

  it('downgrades a confirmed result when the turn later fails', async () => {
    const { downstream } = makeStack('release/1');
    const turn = Promise.withResolvers<unknown>();
    const refreshSessionPr = vi
      .fn()
      .mockResolvedValue(pr(12, { baseRefName: 'release/1' }));
    const send = vi.fn().mockResolvedValue({
      promptId: 'direct',
      completion: turn.promise,
    });
    const { container, button } = renderBar(downstream, {
      onSendSyncFollowUp: send,
      workspaceClient: { workspaceByCwd: vi.fn(() => ({ refreshSessionPr })) },
      capabilities: refreshCapabilities(),
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    await act(async () => findButton(container, 'Check base')!.click());
    expect(container.textContent).toContain('Retarget in progress');
    await act(async () => {
      turn.resolve(undefined);
      await turn.promise;
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Remote base confirmed');
    act(() =>
      settlement.listener?.({
        sessionId: downstream.sessionId,
        promptId: 'direct',
        outcome: 'cancelled',
      }),
    );
    expect(container.textContent).toContain('Request failed or cancelled');
    expect(findButton(container, 'Review retry')).toBeDefined();
    expect(container.textContent).not.toContain('Remote base confirmed');
  });

  it('keeps a failed request failed after a matching check', async () => {
    const { downstream } = makeStack('release/1');
    const refreshSessionPr = vi
      .fn()
      .mockResolvedValue(pr(12, { baseRefName: 'release/1' }));
    const send = vi.fn().mockResolvedValue({
      promptId: 'direct',
      completion: new Promise(() => {}),
    });
    const { container, button } = renderBar(downstream, {
      onSendSyncFollowUp: send,
      workspaceClient: { workspaceByCwd: vi.fn(() => ({ refreshSessionPr })) },
      capabilities: refreshCapabilities(),
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    act(() =>
      settlement.listener?.({
        sessionId: downstream.sessionId,
        promptId: 'direct',
        outcome: 'failed',
      }),
    );
    expect(container.textContent).toContain('Request failed or cancelled');
    await act(async () => findButton(container, 'Check base')!.click());
    expect(container.textContent).toContain('Request failed or cancelled');
    expect(findButton(container, 'Review retry')).toBeDefined();
    expect(container.textContent).not.toContain('Remote base confirmed');
  });

  it.each(['running', 'failed'] as const)(
    'shows Base unconfirmed after a mismatching check while %s',
    async (phase) => {
      const { downstream } = makeStack('release/1');
      const refreshSessionPr = vi
        .fn()
        .mockResolvedValue(pr(12, { baseRefName: 'main' }));
      const send = vi.fn().mockResolvedValue({
        promptId: 'direct',
        completion: new Promise(() => {}),
      });
      const { container, button } = renderBar(downstream, {
        onSendSyncFollowUp: send,
        workspaceClient: {
          workspaceByCwd: vi.fn(() => ({ refreshSessionPr })),
        },
        capabilities: refreshCapabilities(),
      });
      act(() => container.querySelector('button')!.click());
      await act(async () => button('session-stack-sync-confirm')!.click());
      if (phase === 'failed') {
        act(() =>
          settlement.listener?.({
            sessionId: downstream.sessionId,
            promptId: 'direct',
            outcome: 'failed',
          }),
        );
      }
      await act(async () => findButton(container, 'Check base')!.click());
      expect(container.textContent).toContain(
        `${phase === 'running' ? 'Retarget in progress' : 'Request failed or cancelled'} · Base unconfirmed`,
      );
    },
  );

  it('preserves focus outside the bar after a failed check', async () => {
    const { downstream } = makeStack('release/1');
    const viewed = Promise.withResolvers<StackPrInfo>();
    const refreshSessionPr = vi.fn(() => viewed.promise);
    const send = vi.fn().mockResolvedValue({
      promptId: 'direct',
      completion: new Promise(() => {}),
    });
    const { container, button } = renderBar(downstream, {
      onSendSyncFollowUp: send,
      workspaceClient: { workspaceByCwd: vi.fn(() => ({ refreshSessionPr })) },
      capabilities: refreshCapabilities(),
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    const check = findButton(container, 'Check base')!;
    check.focus();
    act(() => check.click());
    const input = document.createElement('input');
    document.body.append(input);
    input.focus();
    await act(async () => {
      viewed.resolve(pr(12, { baseRefName: 'main' }));
      await viewed.promise;
    });
    expect(document.activeElement).toBe(input);
  });

  it('keeps the delivery caveat when a matching check confirms the base', async () => {
    const { downstream } = makeStack('release/1');
    const refreshSessionPr = vi
      .fn()
      .mockResolvedValue(pr(12, { baseRefName: 'release/1' }));
    const { container, button } = renderBar(downstream, {
      onSendSyncFollowUp: vi.fn().mockResolvedValue('uncertain'),
      workspaceClient: { workspaceByCwd: vi.fn(() => ({ refreshSessionPr })) },
      capabilities: refreshCapabilities(),
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    expect(container.textContent).toContain('Delivery and base unconfirmed');
    await act(async () => findButton(container, 'Check base')!.click());
    expect(container.textContent).toContain('Remote base confirmed');
    expect(container.textContent).toContain('Delivery unconfirmed');
    expect(findButton(container, 'Close')).toBeDefined();
  });

  it('ignores a stale settlement from a previous attempt reusing the prompt id', async () => {
    const { downstream } = makeStack();
    const first = Promise.withResolvers<unknown>();
    const second = Promise.withResolvers<unknown>();
    const send = vi
      .fn()
      .mockResolvedValueOnce({ promptId: 'same', completion: first.promise })
      .mockResolvedValueOnce({ promptId: 'same', completion: second.promise });
    const { container, button } = renderBar(downstream, {
      onSendSyncFollowUp: send,
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    const instruction = send.mock.calls[0]![1];
    const close = findButton(container, 'Close')!;
    act(() => close.click());
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    expect(container.textContent).toContain('Retarget in progress');
    act(() =>
      publishPendingPromptEvent({
        type: 'turn_complete',
        data: {
          sessionId: downstream.sessionId,
          promptId: 'same',
          stopReason: 'cancelled',
        },
      }),
    );
    expect(container.textContent).toContain('Retarget in progress');
    act(() =>
      settlement.listener?.({
        sessionId: downstream.sessionId,
        promptId: 'same',
        outcome: 'failed',
      }),
    );
    expect(container.textContent).toContain('Retarget in progress');
    await act(async () => {
      first.resolve({ stopReason: 'cancelled' });
      await first.promise;
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Retarget in progress');
    expect(container.textContent).not.toContain('Request failed');
    expect(instruction).toBeTruthy();
    await act(async () => {
      second.resolve({ stopReason: 'cancelled' });
      await second.promise;
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Request failed or cancelled');
  });

  it('persists an in-flight dispatch receipt so a remount cannot dispatch again', async () => {
    const { downstream } = makeStack();
    const keys = new Set<string>();
    const onSentChange = vi.fn((key: string, sent: boolean) => {
      if (sent) keys.add(key);
      else keys.delete(key);
    });
    const admission = Promise.withResolvers<{
      promptId: string;
      completion: Promise<unknown>;
    }>();
    const send = vi.fn(() => admission.promise);
    const first = renderBar(downstream, {
      onSendSyncFollowUp: send,
      sentKeys: keys,
      onSentChange,
    });
    act(() => first.container.querySelector('button')!.click());
    act(() => first.button('session-stack-sync-confirm')!.click());
    expect(keys.size).toBe(1);
    const remounted = renderBar(downstream, {
      sentKeys: keys,
      onSentChange,
    });
    const trigger = remounted.container.querySelector<HTMLButtonElement>(
      '[data-testid="session-retarget-trigger"]',
    )!;
    expect(trigger.getAttribute('aria-label')).toContain('Sync request sent');
    act(() => trigger.click());
    expect(remounted.button('session-stack-sync-confirm')).toBeNull();
    await act(async () => {
      admission.resolve({
        promptId: 'late',
        completion: new Promise(() => {}),
      });
      await admission.promise;
    });
    expect(keys.size).toBe(1);
  });

  it('keeps failed requests without a sent receipt when admission arrives late', async () => {
    const { downstream } = makeStack();
    const keys = new Set<string>();
    const onSentChange = vi.fn((key: string, sent: boolean) => {
      if (sent) keys.add(key);
      else keys.delete(key);
    });
    const admission = Promise.withResolvers<{
      promptId: string;
      completion: Promise<unknown>;
    }>();
    const send = vi.fn(() => admission.promise);
    const { container, button } = renderBar(downstream, {
      onSendSyncFollowUp: send,
      sentKeys: keys,
      onSentChange,
    });
    act(() => container.querySelector('button')!.click());
    act(() => button('session-stack-sync-confirm')!.click());
    expect(keys.size).toBe(1);
    const instruction = send.mock.calls[0]![1];
    act(() => {
      publishPendingPromptEvent({
        type: 'pending_prompt_started',
        data: {
          sessionId: downstream.sessionId,
          promptId: 'late-id',
          text: instruction,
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
    expect(keys.size).toBe(0);
    await act(async () => {
      admission.resolve({
        promptId: 'late-id',
        completion: new Promise(() => {}),
      });
      await admission.promise;
    });
    expect(container.textContent).toContain('Request failed or cancelled');
    expect(keys.size).toBe(0);
    const remounted = renderBar(downstream, {
      sentKeys: keys,
      onSentChange,
    });
    const trigger = remounted.container.querySelector<HTMLButtonElement>(
      '[data-testid="session-retarget-trigger"]',
    )!;
    expect(trigger.getAttribute('aria-label')).not.toContain(
      'Sync request sent',
    );
  });

  it('keeps the new attempt receipt when an older removal callback fires late', async () => {
    const { downstream } = makeStack();
    const keys = new Set<string>();
    const onSentChange = vi.fn((key: string, sent: boolean) => {
      if (sent) keys.add(key);
      else keys.delete(key);
    });
    const send = vi.fn().mockResolvedValue('queued');
    const { container, button } = renderBar(downstream, {
      onSendSyncFollowUp: send,
      sentKeys: keys,
      onSentChange,
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    act(() => send.mock.calls[0]![2]());
    await act(async () => {});
    act(() => findButton(container, 'Close')!.click());
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    expect(container.textContent).toContain('Queued');
    expect(keys.size).toBe(1);
    act(() => send.mock.calls[0]![3]!());
    expect(container.textContent).toContain('Queued');
    expect(keys.size).toBe(1);
    act(() => send.mock.calls[1]![3]!());
    expect(container.textContent).toContain('Request failed or cancelled');
    expect(keys.size).toBe(0);
  });

  it('keeps focus on stable controls when the phase changes after a check', async () => {
    const { downstream } = makeStack('release/1');
    const refreshSessionPr = vi
      .fn()
      .mockResolvedValue(pr(12, { baseRefName: 'release/1' }));
    const send = vi.fn().mockResolvedValue({
      promptId: 'direct',
      completion: new Promise(() => {}),
    });
    const { container, button } = renderBar(downstream, {
      onSendSyncFollowUp: send,
      workspaceClient: { workspaceByCwd: vi.fn(() => ({ refreshSessionPr })) },
      capabilities: refreshCapabilities(),
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    const check = findButton(container, 'Check base')!;
    check.focus();
    await act(async () => check.click());
    expect(container.textContent).toContain('Retarget in progress');
    expect(document.activeElement).toBe(check);
    const close = findButton(container, 'Close')!;
    close.focus();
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
    expect(container.textContent).toContain('Remote base confirmed');
    expect(document.activeElement).toBe(close);
  });

  it('preserves focus moved inside the bar or panel during check and send errors', async () => {
    const { downstream } = makeStack('release/1');
    const viewed = Promise.withResolvers<StackPrInfo>();
    const refreshSessionPr = vi.fn(() => viewed.promise);
    const send = vi.fn().mockResolvedValue(undefined);
    const { container, button } = renderBar(downstream, {
      onSendSyncFollowUp: send,
      workspaceClient: { workspaceByCwd: vi.fn(() => ({ refreshSessionPr })) },
      capabilities: refreshCapabilities(),
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    const check = findButton(container, 'Check base')!;
    check.focus();
    act(() => check.click());
    const close = findButton(container, 'Close')!;
    close.focus();
    await act(async () => {
      viewed.resolve(pr(12, { baseRefName: 'main' }));
      await viewed.promise;
    });
    expect(document.activeElement).toBe(close);

    const failingSend = Promise.withResolvers<undefined>();
    const failed = renderBar(downstream, {
      onSendSyncFollowUp: vi.fn(() => failingSend.promise),
    });
    act(() => failed.container.querySelector('button')!.click());
    const confirm = failed.button('session-stack-sync-confirm')!;
    confirm.focus();
    act(() => confirm.click());
    expect(confirm.disabled).toBe(true);
    confirm.blur();
    const active = vi
      .spyOn(document, 'activeElement', 'get')
      .mockReturnValue(document.body);
    await act(async () => {
      failingSend.reject(new Error('offline'));
      await failingSend.promise.catch(() => undefined);
      await Promise.resolve();
    });
    active.mockRestore();
    expect(failed.portalRoot.textContent).toContain('offline');
    const confirmAfter = failed.button('session-stack-sync-confirm')!;
    expect(document.activeElement).toBe(confirmAfter);
  });
});
