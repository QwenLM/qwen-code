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
import type { DaemonConnectionState } from '@qwen-code/web-shell/daemon-react-sdk';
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
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@qwen-code/web-shell/daemon-react-sdk')
  >()),
  useDaemonSessionOwnerGuard: () => ({
    capture: () => ({ isCurrent: () => true }),
  }),
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellPortalRootContext } = await import('../../portalRoot');
const { WorkspaceRuntimeContext } = await import(
  '../../utils/workspace-context'
);
const { SessionRetargetBarHost } = await import('./SessionRetargetBarHost');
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
  it('ignores a retired start event for an unbound new attempt', async () => {
    const { downstream } = makeStack();
    const send = vi
      .fn()
      .mockResolvedValueOnce({
        promptId: 'retired-prompt',
        completion: new Promise(() => {}),
      })
      .mockResolvedValueOnce('queued');
    const { container, button } = renderBar(downstream, {
      onSendSyncFollowUp: send,
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    const instruction = send.mock.calls[0]![1];
    act(() => findButton(container, 'Close')!.click());
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    expect(container.textContent).toContain('Queued');
    act(() =>
      publishPendingPromptEvent({
        type: 'pending_prompt_started',
        data: {
          sessionId: downstream.sessionId,
          promptId: 'retired-prompt',
          text: instruction,
        },
      }),
    );
    expect(container.textContent).toContain('Queued');
    expect(container.textContent).not.toContain('Retarget in progress');
    act(() =>
      publishPendingPromptEvent({
        type: 'pending_prompt_started',
        data: {
          sessionId: downstream.sessionId,
          promptId: 'fresh-prompt',
          text: instruction,
        },
      }),
    );
    expect(container.textContent).toContain('Retarget in progress');
  });

  it('keeps the receipt when a started event precedes an uncertain admission', async () => {
    const { downstream } = makeStack();
    const keys = new Set<string>();
    const onSentChange = vi.fn((key: string, sent: boolean) => {
      if (sent) keys.add(key);
      else keys.delete(key);
    });
    const admission = Promise.withResolvers<
      | void
      | 'queued'
      | 'uncertain'
      | { promptId: string; completion: Promise<unknown> }
    >();
    const send = vi.fn(() => admission.promise);
    const { container, button } = renderBar(downstream, {
      onSendSyncFollowUp: send,
      sentKeys: keys,
      onSentChange,
    });
    act(() => container.querySelector('button')!.click());
    act(() => button('session-stack-sync-confirm')!.click());
    const instruction = send.mock.calls[0]![1];
    act(() =>
      publishPendingPromptEvent({
        type: 'pending_prompt_started',
        data: {
          sessionId: downstream.sessionId,
          promptId: 'early-start',
          text: instruction,
        },
      }),
    );
    expect(container.textContent).toContain('Retarget in progress');
    expect(keys.size).toBe(1);
    await act(async () => {
      admission.resolve('uncertain');
      await admission.promise;
    });
    expect(container.textContent).toContain('Retarget in progress');
    expect(keys.size).toBe(1);
  });

  it('ignores removal callbacks from an unmounted previous mount', async () => {
    const { downstream } = makeStack();
    const keys = new Set<string>();
    const onSentChange = vi.fn((key: string, sent: boolean) => {
      if (sent) keys.add(key);
      else keys.delete(key);
    });
    const send = vi.fn().mockResolvedValue('queued');
    const first = renderBar(downstream, {
      onSendSyncFollowUp: send,
      sentKeys: keys,
      onSentChange,
    });
    act(() => first.container.querySelector('button')!.click());
    await act(async () => first.button('session-stack-sync-confirm')!.click());
    const oldRemoved = send.mock.calls[0]![3]!;
    first.unmount();
    keys.clear();
    const second = renderBar(downstream, {
      onSendSyncFollowUp: send,
      sentKeys: keys,
      onSentChange,
    });
    second.rerender(downstream);
    act(() => second.container.querySelector('button')!.click());
    await act(async () => second.button('session-stack-sync-confirm')!.click());
    expect(second.container.textContent).toContain('Queued');
    expect(keys.size).toBe(1);
    act(() => oldRemoved());
    expect(second.container.textContent).toContain('Queued');
    expect(keys.size).toBe(1);
    act(() => send.mock.calls[1]![3]!());
    expect(second.container.textContent).toContain(
      'Request failed or cancelled',
    );
    expect(keys.size).toBe(0);
  });

  it('shows execution when a matching start arrives after the accepted row vanished', async () => {
    const { downstream } = makeStack();
    const queuedPrompts: QueuedPrompt[] = [];
    const send = vi.fn().mockResolvedValue('queued');
    const { container, button, rerender } = renderBar(downstream, {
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
      serverPromptId: 'gap-prompt',
      serverState: 'queued',
    });
    rerender(downstream);
    act(() => send.mock.calls[0]![2]());
    queuedPrompts.pop();
    rerender(downstream);
    expect(container.textContent).toContain('Sync request sent');
    act(() =>
      publishPendingPromptEvent({
        type: 'pending_prompt_started',
        data: {
          sessionId: downstream.sessionId,
          promptId: 'gap-prompt',
          text,
        },
      }),
    );
    expect(container.textContent).toContain('Retarget in progress');
  });

  it('allows terminal events after a queued retry reuses the prompt id', async () => {
    const { downstream } = makeStack();
    const queuedPrompts: QueuedPrompt[] = [];
    const send = vi
      .fn()
      .mockResolvedValueOnce({
        promptId: 'shared-id',
        completion: new Promise(() => {}),
      })
      .mockResolvedValueOnce('queued');
    const { container, button, rerender } = renderBar(downstream, {
      queuedPrompts,
      onSendSyncFollowUp: send,
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    const instruction = send.mock.calls[0]![1] as string;
    act(() => findButton(container, 'Close')!.click());
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    queuedPrompts.push({
      id: 1,
      sessionId: downstream.sessionId,
      text: instruction,
      serverPromptId: 'shared-id',
      serverState: 'queued',
    });
    rerender(downstream);
    queuedPrompts.pop();
    rerender(downstream);
    act(() =>
      publishPendingPromptEvent({
        type: 'pending_prompt_started',
        data: {
          sessionId: downstream.sessionId,
          promptId: 'shared-id',
          text: instruction,
        },
      }),
    );
    expect(container.textContent).toContain('Retarget in progress');
    act(() =>
      publishPendingPromptEvent({
        type: 'turn_complete',
        data: {
          sessionId: downstream.sessionId,
          promptId: 'shared-id',
          stopReason: 'end_turn',
        },
      }),
    );
    expect(container.textContent).toContain('Sync request sent');
    expect(container.textContent).toContain('Base unconfirmed');
  });

  it('clears the persisted receipt when the turn fails after unmount', async () => {
    const { downstream } = makeStack();
    const keys = new Set<string>();
    const onSentChange = vi.fn((key: string, sent: boolean) => {
      if (sent) keys.add(key);
      else keys.delete(key);
    });
    const turn = Promise.withResolvers<unknown>();
    const send = vi.fn().mockResolvedValue({
      promptId: 'direct',
      completion: turn.promise,
    });
    const card = renderBar(downstream, {
      onSendSyncFollowUp: send,
      sentKeys: keys,
      onSentChange,
    });
    act(() => card.container.querySelector('button')!.click());
    await act(async () => card.button('session-stack-sync-confirm')!.click());
    expect(keys.size).toBe(1);
    card.unmount();
    await act(async () => {
      turn.resolve({ stopReason: 'cancelled' });
      await turn.promise;
      await Promise.resolve();
    });
    expect(keys.size).toBe(0);
  });

  it('ignores retired events after remounting the same decision', async () => {
    const { downstream } = makeStack();
    const gate = Promise.withResolvers<{
      promptId: string;
      completion: Promise<unknown>;
    }>();
    const send = vi
      .fn()
      .mockResolvedValueOnce({
        promptId: 'stale-mount-prompt',
        completion: new Promise(() => {}),
      })
      .mockImplementationOnce(() => gate.promise);
    const keys = new Set<string>();
    const onSentChange = vi.fn((key: string, sent: boolean) => {
      if (sent) keys.add(key);
      else keys.delete(key);
    });
    const first = renderBar(downstream, {
      onSendSyncFollowUp: send,
      sentKeys: keys,
      onSentChange,
    });
    act(() => first.container.querySelector('button')!.click());
    await act(async () => first.button('session-stack-sync-confirm')!.click());
    const instruction = send.mock.calls[0]![1];
    expect(first.container.textContent).toContain('Retarget in progress');
    first.unmount();
    keys.clear();
    const second = renderBar(downstream, {
      onSendSyncFollowUp: send,
      sentKeys: keys,
      onSentChange,
    });
    second.rerender(downstream);
    act(() => second.container.querySelector('button')!.click());
    act(() => second.button('session-stack-sync-confirm')!.click());
    act(() =>
      publishPendingPromptEvent({
        type: 'pending_prompt_started',
        data: {
          sessionId: downstream.sessionId,
          promptId: 'stale-mount-prompt',
          text: instruction,
        },
      }),
    );
    expect(second.container.textContent).not.toContain('Retarget in progress');
    await act(async () => {
      gate.resolve({
        promptId: 'fresh-mount-prompt',
        completion: new Promise(() => {}),
      });
      await gate.promise;
      await Promise.resolve();
    });
    expect(second.container.textContent).toContain('Retarget in progress');
    act(() =>
      publishPendingPromptEvent({
        type: 'turn_complete',
        data: {
          sessionId: downstream.sessionId,
          promptId: 'stale-mount-prompt',
          stopReason: 'end_turn',
        },
      }),
    );
    expect(second.container.textContent).toContain('Retarget in progress');
    act(() =>
      publishPendingPromptEvent({
        type: 'turn_complete',
        data: {
          sessionId: downstream.sessionId,
          promptId: 'fresh-mount-prompt',
          stopReason: 'end_turn',
        },
      }),
    );
    expect(second.container.textContent).toContain('Sync request sent');
  });

  it('keeps a confirmed request settled when a late start replays after re-check', async () => {
    const { downstream } = makeStack();
    const queuedPrompts: QueuedPrompt[] = [];
    const secondCheck = Promise.withResolvers<StackPrInfo>();
    const refreshSessionPr = vi
      .fn()
      .mockResolvedValueOnce(pr(12, { baseRefName: 'main' }))
      .mockImplementationOnce(() => secondCheck.promise);
    const send = vi.fn().mockResolvedValue('queued');
    const { container, button, rerender } = renderBar(downstream, {
      queuedPrompts,
      onSendSyncFollowUp: send,
      workspaceClient: { workspaceByCwd: vi.fn(() => ({ refreshSessionPr })) },
      capabilities: refreshCapabilities(),
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    const text = send.mock.calls[0]![1] as string;
    queuedPrompts.push({
      id: 1,
      sessionId: downstream.sessionId,
      text,
      serverPromptId: 'gap-confirmed',
      serverState: 'queued',
    });
    rerender(downstream);
    act(() => send.mock.calls[0]![2]());
    queuedPrompts.pop();
    rerender(downstream);
    await act(async () => findButton(container, 'Check base')!.click());
    expect(container.textContent).toContain('Remote base confirmed');
    act(() =>
      publishPendingPromptEvent({
        type: 'turn_complete',
        data: {
          sessionId: downstream.sessionId,
          promptId: 'gap-confirmed',
          stopReason: 'end_turn',
        },
      }),
    );
    const check = findButton(container, 'Check base')!;
    act(() => check.click());
    act(() =>
      publishPendingPromptEvent({
        type: 'pending_prompt_started',
        data: {
          sessionId: downstream.sessionId,
          promptId: 'gap-confirmed',
          text,
        },
      }),
    );
    await act(async () => {
      secondCheck.resolve(pr(12, { baseRefName: 'release/1' }));
      await secondCheck.promise;
    });
    expect(container.textContent).toContain('Base unconfirmed');
    expect(container.textContent).not.toContain('Retarget in progress');
  });

  it('uses the locked workspace fallback for Check base availability', async () => {
    const { upstream, downstream } = makeStack('release/1');
    const movedUpstream = { ...upstream, workspaceCwd: '/locked' };
    const session = { ...downstream, workspaceCwd: '/locked' };
    catalog.sessions = [movedUpstream, session];
    const refreshSessionPr = vi
      .fn()
      .mockResolvedValue(pr(12, { baseRefName: 'release/1' }));
    const workspaceByCwd = vi.fn(() => ({ refreshSessionPr }));
    const send = vi.fn().mockResolvedValue({
      promptId: 'direct',
      completion: new Promise(() => {}),
    });
    const { container, button } = renderBar(session, {
      onSendSyncFollowUp: send,
      workspaceClient: { workspaceByCwd },
      capabilities: {
        features: ['session_pr_refresh'],
        workspaces: [{ cwd: '/repo', primary: true, trusted: true }],
      },
      workspaces: [
        { cwd: '/repo', primary: true, trusted: true },
        { cwd: '/locked', trusted: true },
      ],
      lockedWorkspaceCwd: '/locked',
      connectionWorkspaceCwd: '/repo',
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    expect(findButton(container, 'Check base')).toBeDefined();
    await act(async () => findButton(container, 'Check base')!.click());
    expect(workspaceByCwd).toHaveBeenCalledWith('/locked');
  });

  it('resolves Check base through the session workspace cwd', async () => {
    const { upstream, downstream } = makeStack('release/1');
    const movedUpstream = { ...upstream, workspaceCwd: '/other' };
    const session = { ...downstream, workspaceCwd: '/other' };
    catalog.sessions = [movedUpstream, session];
    const refreshSessionPr = vi
      .fn()
      .mockResolvedValue(pr(12, { baseRefName: 'release/1' }));
    const workspaceByCwd = vi.fn((cwd: string) => ({
      refreshSessionPr: cwd === '/other' ? refreshSessionPr : vi.fn(),
    }));
    const send = vi.fn().mockResolvedValue({
      promptId: 'direct',
      completion: new Promise(() => {}),
    });
    const { container, button } = renderBar(session, {
      onSendSyncFollowUp: send,
      workspaceClient: { workspaceByCwd },
      capabilities: {
        features: ['session_pr_refresh'],
        workspaces: [
          { cwd: '/repo', primary: true, trusted: true },
          { cwd: '/other', trusted: true },
        ],
      },
      connectionWorkspaceCwd: '/repo',
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    act(() =>
      publishPendingPromptEvent({
        type: 'turn_complete',
        data: {
          sessionId: session.sessionId,
          promptId: 'direct',
          stopReason: 'end_turn',
        },
      }),
    );
    await act(async () => findButton(container, 'Check base')!.click());
    expect(container.textContent).toContain('Remote base confirmed');
    expect(workspaceByCwd).toHaveBeenCalledWith('/other');
    expect(workspaceByCwd).not.toHaveBeenCalledWith('/repo');
    expect(refreshSessionPr).toHaveBeenCalledWith(session.sessionId, 12);
  });

  it('hides Check base when the session workspace is not checkable', async () => {
    const { upstream, downstream } = makeStack('release/1');
    const movedUpstream = { ...upstream, workspaceCwd: '/other' };
    const session = { ...downstream, workspaceCwd: '/other' };
    catalog.sessions = [movedUpstream, session];
    const workspaceByCwd = vi.fn(() => ({ refreshSessionPr: vi.fn() }));
    const send = vi.fn().mockResolvedValue({
      promptId: 'direct',
      completion: new Promise(() => {}),
    });
    const { container, button } = renderBar(session, {
      onSendSyncFollowUp: send,
      workspaceClient: { workspaceByCwd },
      capabilities: { features: ['session_pr_refresh'], workspaceCwd: '/repo' },
      connectionWorkspaceCwd: '/repo',
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    expect(container.textContent).toContain('Retarget in progress');
    expect(findButton(container, 'Check base')).toBeUndefined();
    expect(findButton(container, 'Close')).toBeDefined();
    expect(workspaceByCwd).not.toHaveBeenCalled();
  });

  it('wires the connection client id into delivery matching', async () => {
    const { upstream, downstream } = makeStack();
    upstream.prs = [
      pr(11, { state: 'merged', headRefName: 'feat/up', baseRefName: 'main' }),
    ];
    catalog.sessions = [upstream, downstream];
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    mountedRoots.push(root);
    const sendPrompt = vi.fn(
      async (
        _text: string,
        _images: undefined,
        _files: undefined,
        options: { onAdmitted: () => void },
      ) => options.onAdmitted(),
    );
    const connection = {
      status: 'connected',
      sessionId: downstream.sessionId,
      workspaceCwd: downstream.workspaceCwd,
      clientId: 'local',
    } as unknown as DaemonConnectionState;
    const renderHost = () =>
      act(() =>
        root.render(
          <I18nProvider language="en">
            <SessionRetargetBarHost
              client={{} as never}
              session={downstream}
              connection={connection}
              connectionRef={{ current: connection }}
              canSync={() => true}
              sessionWriteBlocked={false}
              sidebarSwitchingSessionId={null}
              showMissingSessionState={false}
              queuedPrompts={[]}
              streamingStateRef={{ current: 'idle' }}
              sessionHasActivePromptRef={{ current: false }}
              queueBlocked={false}
              enqueuePrompt={vi.fn(() => true)}
              sendPrompt={sendPrompt as never}
              sentKeys={new Set()}
              setSentKeys={() => undefined}
            />
          </I18nProvider>,
        ),
      );
    renderHost();
    const trigger = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-testid="session-retarget-trigger"]',
      );
    const confirm = () =>
      document.querySelector<HTMLButtonElement>(
        '[data-testid="session-stack-sync-confirm"]',
      );
    act(() => trigger()!.click());
    await act(async () => {
      confirm()!.click();
      await Promise.resolve();
    });
    const text = sendPrompt.mock.calls[0]![0];
    expect(container.textContent).toContain('Sync request sent');
    act(() =>
      publishPendingPromptEvent({
        type: 'pending_prompt_started',
        originatorClientId: 'other',
        data: {
          sessionId: downstream.sessionId,
          promptId: 'foreign',
          text,
        },
      }),
    );
    expect(container.textContent).toContain('Sync request sent');
    expect(container.textContent).not.toContain('Retarget in progress');
    act(() => findButton(container, 'Close')!.click());
    act(() => trigger()!.click());
    await act(async () => {
      confirm()!.click();
      await Promise.resolve();
    });
    act(() =>
      publishPendingPromptEvent({
        type: 'pending_prompt_started',
        originatorClientId: 'local',
        data: {
          sessionId: downstream.sessionId,
          promptId: 'own',
          text,
        },
      }),
    );
    expect(container.textContent).toContain('Retarget in progress');
  });
});
