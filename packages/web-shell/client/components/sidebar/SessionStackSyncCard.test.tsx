// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type Root, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import type { StackPrInfo, StackSession } from './session-stack-lifecycle';
import { StackSyncDeliveryUncertainError } from './session-pr-stack-context';
const catalog = vi.hoisted(() => ({
  sessions: [] as DaemonSessionSummary[],
}));
vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useSessionCatalogQuery: () => ({ sessions: catalog.sessions }),
  useSessionCatalogController: () => ({ refreshWorkspace: vi.fn() }),
}));
const { I18nProvider } = await import('../../i18n');
const { WebShellPortalRootContext } = await import('../../portalRoot');
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@qwen-code/web-shell/daemon-react-sdk')
  >()),
  useDaemonSessionOwnerGuard: () => ({
    capture: () => ({ isCurrent: () => true }),
  }),
}));
const { SessionRetargetBarHost } = await import('./SessionRetargetBarHost');
const { WorkspaceRuntimeContext } = await import(
  '../../utils/workspace-context'
);
const {
  dispatchRetarget,
  guardStackSyncFollowUp,
  SessionStackSyncCard,
  SessionRetargetBar,
  useStackSyncFollowUp,
  resetRetargetDeliveryStateForTests,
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
    onSendSyncFollowUp?: (
      id: string,
      prompt: string,
      onAdmittedOrWorkspace?: (() => void) | string,
      onRemoved?: () => void,
    ) => Promise<
      | void
      | 'queued'
      | 'uncertain'
      | { promptId: string; completion: Promise<unknown> }
    >;
    withWorkspace?: boolean;
    retarget?: boolean;
    queuedPrompts?: { text: string }[];
    sentKeys?: ReadonlySet<string>;
    onSentChange?: (key: string, sent: boolean) => void;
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
              sentKeys={overrides.sentKeys}
              onSentChange={overrides.onSentChange}
              onSendSyncFollowUp={onSendSyncFollowUp}
            />
          ) : (
            <SessionStackSyncCard
              session={nextSession}
              compact={overrides.compact}
              onSendSyncFollowUp={onSendSyncFollowUp as never}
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
  resetRetargetDeliveryStateForTests();
  vi.restoreAllMocks();
});

describe('dispatchRetarget', () => {
  it('rejects a stale session, a blocked queue and unaccepted requests', async () => {
    const current = {
      status: 'connected' as const,
      sessionId: 's',
      workspaceCwd: '/repo',
    };
    const options = {
      current,
      id: 's',
      workspaceCwd: '/repo',
      t: (key: string) => key,
      blocked: false,
      busy: true,
      queueBlocked: false,
      enqueue: vi.fn(() => false),
      send: vi.fn(async () => undefined),
    };
    const refused = 'sidebar.stackSync.refused';
    for (const changes of [
      { id: 'other' },
      { workspaceCwd: '/other' },
      { current: { ...current, loadingTranscript: true } },
      { current: { ...current, status: 'disconnected' as const } },
      { current: { ...current, runtimeStopped: true } },
      { blocked: true },
    ]) {
      await expect(
        dispatchRetarget({ ...options, ...changes }),
      ).rejects.toThrow(refused);
    }
    await expect(
      dispatchRetarget({ ...options, queueBlocked: true }),
    ).rejects.toThrow('sidebar.stackSync.queueBlocked');
    await expect(
      dispatchRetarget({
        ...options,
        busy: false,
        send: async () => {
          throw new Error('timeout');
        },
      }),
    ).resolves.toBe('uncertain');
    expect(options.enqueue).not.toHaveBeenCalled();
    expect(options.send).not.toHaveBeenCalled();
    await expect(dispatchRetarget(options)).rejects.toThrow(refused);
    await expect(dispatchRetarget({ ...options, busy: false })).rejects.toThrow(
      refused,
    );
    expect(options.enqueue).toHaveBeenCalledOnce();
    expect(options.send).toHaveBeenCalledOnce();
    await expect(
      dispatchRetarget({
        ...options,
        busy: false,
        send: async (admit) => {
          admit();
        },
      }),
    ).resolves.toBeUndefined();
    await expect(
      dispatchRetarget({
        ...options,
        busy: false,
        send: async () => {
          throw new Error('offline');
        },
      }),
    ).resolves.toBe('uncertain');
    await expect(
      dispatchRetarget({
        ...options,
        busy: false,
        send: async () => {
          throw Object.assign(new Error('rejected'), { rpcRejected: true });
        },
      }),
    ).rejects.toThrow('rejected');
  });
});

it('keeps host receipts across remounts and recognizes queued instructions after metadata changes', async () => {
  const { upstream, downstream } = makeStack();
  upstream.prs = [
    pr(11, { state: 'merged', headRefName: 'feat/up', baseRefName: 'main' }),
  ];
  catalog.sessions = [upstream, downstream];
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  const send = vi.fn(
    async (
      _text: string,
      _images: undefined,
      _files: undefined,
      options: { onAdmitted: () => void },
    ) => options.onAdmitted(),
  );
  const enqueue = vi.fn(() => true);
  const connection = {
    status: 'connected',
    sessionId: downstream.sessionId,
    workspaceCwd: downstream.workspaceCwd,
  } as import('@qwen-code/web-shell/daemon-react-sdk').DaemonConnectionState;
  function Host({ visible, text }: { visible: boolean; text?: string }) {
    const [sentKeys, setSentKeys] = useState<ReadonlySet<string>>(new Set());
    return visible ? (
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
          queuedPrompts={text ? [{ id: 1, text }] : []}
          streamingStateRef={{ current: 'idle' }}
          sessionHasActivePromptRef={{ current: false }}
          queueBlocked={false}
          enqueuePrompt={enqueue}
          sendPrompt={send}
          sentKeys={sentKeys}
          setSentKeys={setSentKeys}
        />
      </I18nProvider>
    ) : null;
  }
  const render = (visible: boolean, text?: string) =>
    act(() => root.render(<Host visible={visible} text={text} />));
  render(true);
  act(() => container.querySelector('button')!.click());
  await act(async () =>
    document
      .querySelector<HTMLButtonElement>(
        '[data-testid="session-stack-sync-confirm"]',
      )!
      .click(),
  );
  expect(send).toHaveBeenCalledOnce();
  const [prompt, , , options] = send.mock.calls[0]!;
  expect(options).toMatchObject({
    skipPrepareSubmit: true,
    suppressInputHistory: true,
  });
  render(false);
  render(true);
  expect(container.textContent).toContain('Sync request sent');
  render(true, `${prompt.split('\n\n')[0]}\n\nOlder workspace metadata`);
  expect(container.textContent).toContain('Queued');
  expect(enqueue).not.toHaveBeenCalled();
});

it('queues a busy host retarget without recording it in input history', async () => {
  const { upstream, downstream } = makeStack();
  upstream.prs = [
    pr(11, { state: 'merged', headRefName: 'feat/up', baseRefName: 'main' }),
  ];
  catalog.sessions = [upstream, downstream];
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  const enqueue = vi.fn(() => true);
  const send = vi.fn();
  const connection = {
    status: 'connected',
    sessionId: downstream.sessionId,
    workspaceCwd: downstream.workspaceCwd,
  } as import('@qwen-code/web-shell/daemon-react-sdk').DaemonConnectionState;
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
          streamingStateRef={{ current: 'responding' }}
          sessionHasActivePromptRef={{ current: true }}
          queueBlocked={false}
          enqueuePrompt={enqueue}
          sendPrompt={send}
          sentKeys={new Set()}
          setSentKeys={() => undefined}
        />
      </I18nProvider>,
    ),
  );
  act(() => container.querySelector('button')!.click());
  await act(async () =>
    document
      .querySelector<HTMLButtonElement>(
        '[data-testid="session-stack-sync-confirm"]',
      )!
      .click(),
  );
  expect(send).not.toHaveBeenCalled();
  expect(enqueue).toHaveBeenCalledOnce();
  const call = enqueue.mock.calls[0]!;
  expect(call[9]).toBe(true);
  expect(call[10]).toMatchObject({
    restoreOnFailure: false,
    onRemoved: expect.any(Function),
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

  it('keeps rebase-only sync for a downstream checkout without a PR', async () => {
    const { upstream, downstream } = makeStack();
    upstream.prs = [
      pr(11, {
        state: 'merged',
        headRefName: 'feat/up',
        baseRefName: 'release/1',
      }),
    ];
    catalog.sessions = [upstream, { ...downstream, prs: [] }];
    const send = vi.fn().mockResolvedValue(undefined);
    const { trigger, button } = renderCard(upstream, {
      onSendSyncFollowUp: send,
    });
    act(() => trigger()!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    expect(send).toHaveBeenCalledWith(
      downstream.sessionId,
      expect.stringContaining('Rebase this branch onto origin/release/1.'),
      downstream.workspaceCwd,
    );
    expect(send.mock.calls[0]![1]).not.toContain('retarget this PR');
  });

  it('uses the same guarded retarget instructions from the upstream card', async () => {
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
    const send = vi.fn().mockResolvedValue(undefined);
    const { trigger, panel, button } = renderCard(upstream, {
      onSendSyncFollowUp: send,
    });
    expect(trigger()?.getAttribute('data-stack-state')).toBe(
      'upstream-merged-retarget',
    );
    act(() => trigger()!.click());
    expect(panel()?.textContent).toContain('PR #11 merged');
    await act(async () => button('session-stack-sync-confirm')!.click());
    expect(send.mock.calls[0]![0]).toBe(downstream.sessionId);
    expect(send.mock.calls[0]![2]).toBe(downstream.workspaceCwd);
    expect(send.mock.calls[0]![1]).toContain(
      'First verify github.com/acme/widgets PR #12',
    );
    expect(send.mock.calls[0]![1]).toContain('Do not merge or delete branches');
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
    const [targetId, prompt, targetWorkspace] =
      vi.mocked(onSendSyncFollowUp).mock.calls[0]!;
    expect(targetId).toBe('downstream-session');
    expect(targetWorkspace).toBe('/repo');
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
  it('does not offer a blind retry when delivery is uncertain', async () => {
    const { upstream, downstream } = makeStack();
    catalog.sessions = [upstream, downstream];
    const send = vi.fn().mockResolvedValue('uncertain');
    let deliver!: ReturnType<typeof useStackSyncFollowUp>;
    function Probe() {
      deliver = useStackSyncFollowUp(
        send,
        (key) => key,
        () => upstream,
        () => 'accepted',
      );
      return null;
    }
    const probeContainer = document.createElement('div');
    document.body.append(probeContainer);
    const root = createRoot(probeContainer);
    mountedRoots.push(root);
    act(() => root.render(<Probe />));
    const { trigger, button, panel } = renderCard(upstream, {
      onSendSyncFollowUp: (id, prompt) => deliver(id, prompt),
    });
    act(() => trigger()!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    expect(panel()?.querySelector('[role="alert"]')?.textContent).toContain(
      'check the session before retrying',
    );
    expect(panel()?.textContent).not.toContain('Send failed');
    expect(panel()?.textContent).not.toContain('Sync request sent');
    expect(button('session-stack-sync-confirm')).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(panel()).toBeNull();
    act(() => trigger()!.click());
    expect(panel()?.querySelector('[role="alert"]')).not.toBeNull();
    expect(button('session-stack-sync-confirm')).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
    act(() => button('session-stack-sync-cancel')!.click());
    act(() => trigger()!.click());
    expect(button('session-stack-sync-confirm')?.disabled).toBe(false);
  });
  it('treats a handler-returned uncertain result as delivery unknown', async () => {
    const { upstream, downstream } = makeStack();
    catalog.sessions = [upstream, downstream];
    const send = vi.fn().mockResolvedValue('uncertain');
    const { trigger, button, panel } = renderCard(upstream, {
      onSendSyncFollowUp: send,
    });
    act(() => trigger()!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    expect(panel()?.querySelector('[role="alert"]')?.textContent).toContain(
      'check the session before retrying',
    );
    expect(button('session-stack-sync-confirm')).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('shows a late uncertain result on reopen if the send was still pending at dismissal', async () => {
    const { upstream, downstream } = makeStack();
    catalog.sessions = [upstream, downstream];
    const pending = Promise.withResolvers<void>();
    const { trigger, button, panel } = renderCard(upstream, {
      onSendSyncFollowUp: () => pending.promise,
    });
    act(() => trigger()!.click());
    act(() => button('session-stack-sync-confirm')!.click());
    act(() => button('session-stack-sync-cancel')!.click());
    await act(async () =>
      pending.reject(new StackSyncDeliveryUncertainError('unknown')),
    );
    act(() => trigger()!.click());
    expect(panel()?.querySelector('[role="alert"]')?.textContent).toContain(
      'check the session before retrying',
    );
    expect(button('session-stack-sync-confirm')).toBeNull();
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
      workspace?: string;
    }) => Promise<boolean>,
    currentSession?: {
      getCurrentSession: () => {
        sessionId?: string;
        workspaceCwd?: string;
      };
      submitCurrentSession: (
        prompt: string,
      ) => 'accepted' | 'refused' | 'uncertain';
    },
  ) {
    let send:
      | ((
          targetSessionId: string,
          prompt: string,
          targetWorkspaceCwd?: string,
        ) => Promise<void>)
      | undefined;
    function Probe() {
      send = useStackSyncFollowUp(
        runSendCommand,
        (key) => `t:${key}`,
        currentSession?.getCurrentSession,
        currentSession?.submitCurrentSession,
      );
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

  it('refuses cross-session sends after the caller becomes unavailable', async () => {
    const run = vi.fn();
    await expect(
      guardStackSyncFollowUp(
        mountSend(run)(),
        () => false,
        (key) => `t:${key}`,
      )!('child', 'sync'),
    ).rejects.toThrow('t:sidebar.stackSync.refused');
    expect(run).not.toHaveBeenCalled();
  });

  it('resolves when the send leaves', async () => {
    const runSendCommand = vi.fn().mockResolvedValue(true);
    const send = mountSend(runSendCommand);
    await expect(
      send()('downstream-session', 'rebase please'),
    ).resolves.toBeUndefined();
  });
  it('routes a cross-workspace target with its explicit workspace', async () => {
    const runSendCommand = vi.fn().mockResolvedValue(true);
    const send = mountSend(runSendCommand, {
      getCurrentSession: () => ({
        sessionId: 'current-session',
        workspaceCwd: '/repo',
      }),
      submitCurrentSession: vi.fn(() => 'accepted' as const),
    });
    await send()('other-session', 'rebase please', '/other-repo');
    expect(runSendCommand).toHaveBeenCalledWith({
      ok: true,
      sessionId: 'other-session',
      message: 'rebase please',
      workspace: '/other-repo',
    });
  });
  it('submits through the normal prompt flow when targeting the current session', async () => {
    const runSendCommand = vi.fn().mockResolvedValue(true);
    const submitCurrentSession = vi.fn(() => 'accepted' as const);
    const send = mountSend(runSendCommand, {
      getCurrentSession: () => ({
        sessionId: 'downstream-session',
        workspaceCwd: '/repo',
      }),
      submitCurrentSession,
    });
    await send()('downstream-session', 'rebase please', '/repo');
    expect(submitCurrentSession).toHaveBeenCalledWith('rebase please');
    expect(runSendCommand).not.toHaveBeenCalled();
  });
  it('rejects when the current-session prompt submission is refused', async () => {
    const runSendCommand = vi.fn().mockResolvedValue(true);
    const send = mountSend(runSendCommand, {
      getCurrentSession: () => ({
        sessionId: 'current-session',
        workspaceCwd: '/repo',
      }),
      submitCurrentSession: vi.fn(() => 'refused' as const),
    });
    await expect(
      send()('current-session', 'rebase please', '/repo'),
    ).rejects.toThrow('t:sidebar.stackSync.refused');
    expect(runSendCommand).not.toHaveBeenCalled();
  });
  it('reports delivery-unknown when the current-session outcome is uncertain', async () => {
    const runSendCommand = vi.fn().mockResolvedValue(true);
    const send = mountSend(runSendCommand, {
      getCurrentSession: () => ({
        sessionId: 'current-session',
        workspaceCwd: '/repo',
      }),
      submitCurrentSession: vi.fn(() => 'uncertain' as const),
    });
    await expect(
      send()('current-session', 'rebase please', '/repo'),
    ).rejects.toThrow('t:sidebar.stackSync.deliveryUncertain');
    expect(runSendCommand).not.toHaveBeenCalled();
  });
});

describe('SessionRetargetBar retarget state', () => {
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
            admit({ promptId: 'r4' });
            return turn.promise;
          },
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

  it('keeps a persisted decision receipt without re-offering confirm', () => {
    const { upstream, downstream } = makeStack();
    upstream.prs = [
      pr(11, { state: 'merged', headRefName: 'feat/up', baseRefName: 'main' }),
    ];
    catalog.sessions = [upstream, downstream];
    const key = JSON.stringify([
      '/repo',
      'downstream-session',
      'github.com/acme/widgets',
      11,
      12,
      'feat/up',
      'main',
    ]);
    const sentKeys = new Set([key]);
    const onSentChange = vi.fn();
    const { container, button } = renderCard(downstream, {
      retarget: true,
      sentKeys,
      onSentChange,
    });
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="session-retarget-trigger"]',
    )!;
    expect(trigger.getAttribute('aria-label')).toContain('Sync request sent');
    act(() => trigger.click());
    expect(button('session-stack-sync-confirm')).toBeNull();
    expect(container.textContent).not.toContain('Retarget to main');
    act(() => button('session-stack-sync-cancel')!.click());
    expect(onSentChange).toHaveBeenCalledWith(key, false);
  });

  it('clears the persisted decision from an old removal callback after unmount', async () => {
    const { upstream, downstream } = makeStack();
    upstream.prs = [
      pr(11, { state: 'merged', headRefName: 'feat/up', baseRefName: 'main' }),
    ];
    catalog.sessions = [upstream, downstream];
    const key = JSON.stringify([
      '/repo',
      'downstream-session',
      'github.com/acme/widgets',
      11,
      12,
      'feat/up',
      'main',
    ]);
    const sentKeys = new Set<string>();
    const onSentChange = vi.fn();
    const send = vi.fn().mockResolvedValue('queued');
    const { container, button } = renderCard(downstream, {
      retarget: true,
      sentKeys,
      onSentChange,
      onSendSyncFollowUp: send,
    });
    act(() => container.querySelector('button')!.click());
    await act(async () => button('session-stack-sync-confirm')!.click());
    expect(onSentChange).toHaveBeenCalledWith(key, true);
    const onRemoved = send.mock.calls[0]![3]!;
    act(() => {
      while (mountedRoots.length > 0) mountedRoots.pop()?.unmount();
    });
    onSentChange.mockClear();
    act(() => onRemoved());
    expect(onSentChange).toHaveBeenCalledWith(key, false);
  });
});

describe('SessionRetargetBar ownership guards', () => {
  it('withholds retarget when two same-workspace sessions own the delivery PR', () => {
    const { upstream, downstream } = makeStack();
    upstream.prs = [
      pr(11, {
        state: 'merged',
        headRefName: 'feat/up',
        baseRefName: 'release/1',
      }),
    ];
    catalog.sessions = [
      upstream,
      downstream,
      { ...downstream, sessionId: 'downstream-copy' },
    ];
    const { container } = renderCard(downstream, { retarget: true });
    expect(container.textContent).toBe('');
  });

  it('withholds retarget when multiple sessions match the upstream branch', () => {
    const { upstream, downstream } = makeStack();
    upstream.prs = [
      pr(11, {
        state: 'merged',
        headRefName: 'feat/up',
        baseRefName: 'release/1',
      }),
    ];
    const competing: StackSession = {
      ...upstream,
      sessionId: 'zzz-new-parent',
      prs: [
        pr(77, { state: 'open', headRefName: 'feat/up', baseRefName: 'main' }),
      ],
    };
    catalog.sessions = [upstream, downstream, competing];
    const { container } = renderCard(downstream, { retarget: true });
    expect(container.textContent).toBe('');
  });
});
