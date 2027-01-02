// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { getTranslator, I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { StackSyncDeliveryUncertainError } from '../sidebar/session-pr-stack-context';
import { deriveSessionCards } from './overview-model';
import { OverviewStackBadge } from './OverviewStackBadge';
import { OverviewRetarget, OverviewRetargetProvider } from './OverviewRetarget';

function stack(base = 'release/1'): DaemonSessionSummary[] {
  return ['parent', 'child', 'grandchild'].map((sessionId, index) => ({
    sessionId,
    workspaceCwd: '/repo',
    prs: [
      {
        number: 41 + index,
        url: `https://github.com/acme/widgets/pull/${41 + index}`,
        state: index === 0 ? 'merged' : 'open',
        headRefName: `feat/${index}`,
        baseRefName: index === 0 ? base : `feat/${index - 1}`,
      },
    ],
  }));
}

describe('overview stack retarget', () => {
  let root: Root;
  const host = document.createElement('div');
  const portal = document.createElement('div');
  const shadowHost = document.createElement('div');
  const shadow = shadowHost.attachShadow({ mode: 'open' });
  const send = vi.fn<(id: string, prompt: string) => Promise<void>>();
  const openCard = vi.fn();
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    document.body.append(host, portal);
    root = createRoot(host);
    send.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    portal.remove();
    shadowHost.remove();
    vi.unstubAllGlobals();
  });

  function render({
    caller = 'parent',
    cwd = '/repo',
    writable = true,
    grouped = false,
    sessions = stack(),
  } = {}) {
    const cards = deriveSessionCards(sessions, caller, [], cwd);
    const cardsById = new Map(cards.map((card) => [card.sessionId, card]));
    act(() =>
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <OverviewRetargetProvider
              callerId={caller}
              workspaceCwd={cwd}
              sessions={sessions}
              send={writable ? send : undefined}
            >
              {cards.slice(0, 2).map((card) => (
                <OverviewStackBadge
                  key={card.sessionId}
                  stack={card.stack!}
                  groupMembers={grouped ? cards : undefined}
                  currentSessionId={card.sessionId}
                  cardsById={cardsById}
                  onOpenCard={openCard}
                  t={getTranslator('en')}
                />
              ))}
            </OverviewRetargetProvider>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      ),
    );
  }
  const action = (id: string) =>
    portal.querySelector<HTMLButtonElement>(
      `[data-testid="overview-retarget-${id}"]`,
    );
  const badges = () => host.querySelectorAll<HTMLButtonElement>('button');
  const click = async (id: string | number) =>
    act(async () => {
      (typeof id === 'number' ? badges()[id] : action(id))!.click();
    });
  const closeWithEscape = async (badgeIndex: number) => {
    await act(async () => {
      (
        shadow.activeElement ??
        document.activeElement ??
        document.body
      ).dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          composed: true,
        }),
      );
    });
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(badges()[badgeIndex]),
    );
  };

  it.each([false, true])(
    'confirms only the direct dependent and shares receipts (grouped: %s)',
    async (grouped) => {
      render({ grouped });
      await click(1);
      expect(
        portal.querySelectorAll('[data-testid="overview-retarget-trigger"]'),
      ).toHaveLength(1);
      await click('trigger');
      expect(portal.textContent).toContain('feat/0 → release/1');
      await click('cancel');
      expect(send).not.toHaveBeenCalled();
      await click('trigger');
      await click('confirm');
      expect(document.activeElement).toBe(
        portal.querySelector('[role="status"]'),
      );
      expect(send).toHaveBeenCalledWith(
        'child',
        expect.stringContaining('PR #42'),
      );
      const prompt = send.mock.calls[0]![1];
      expect(prompt).toContain('origin/release/1');
      expect(prompt).toContain('Stop on mismatch or uncertainty.');
      expect(prompt).toContain(
        "Preserve only this PR's changes even after a squash merge.",
      );
      expect(prompt).toContain('Check downstream dependencies.');
      expect(prompt).toContain('Do not merge or delete branches.');
      expect(prompt).toContain('Verify the final remote base, diff and CI.');
      expect(openCard).not.toHaveBeenCalled();
      await closeWithEscape(1);
      await click(0);
      expect(portal.textContent).toContain('Sync request sent');
      expect(action('trigger')).toBeNull();
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { caller: 'child' },
    { caller: '' },
    { cwd: '/other' },
    { writable: false },
  ])('withholds dispatch for %o', async (options) => {
    render(options);
    await click(0);
    expect(
      portal.querySelector('[data-web-shell-overview-stack-details]'),
    ).not.toBeNull();
    expect(action('trigger')).toBeNull();
  });

  it.each(['standalone', 'qwen-live'])(
    'excludes %s targets in the same catalog',
    async (sourceType) => {
      const sessions = stack();
      sessions[1]!.sourceType = sourceType;
      render({ sessions });
      await click(0);
      expect(action('trigger')).toBeNull();
    },
  );

  it('revokes an open confirmation when the caller loses write access', async () => {
    render();
    await click(0);
    await click('trigger');
    expect(action('confirm')).not.toBeNull();
    render({ writable: false });
    expect(action('confirm')).toBeNull();
    render();
    expect(action('trigger')).not.toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['aaa-new-parent', 'zzz-new-parent'])(
    'withholds dispatch when the upstream branch is ambiguous (%s)',
    async (newParentId) => {
      const sessions = stack();
      sessions.push({
        sessionId: newParentId,
        workspaceCwd: '/repo',
        prs: [
          {
            number: 77,
            url: 'https://github.com/acme/widgets/pull/77',
            state: 'open',
            headRefName: 'feat/0',
            baseRefName: 'release/1',
          },
        ],
      });
      render({ sessions });
      await click(0);
      expect(portal.textContent).toContain('#77');
      expect(action('trigger')).toBeNull();

      const dependsOnPrs = [{ number: 41, url: sessions[0]!.prs![0]!.url }];
      const child = sessions[1]!.prs![0]!;
      sessions[1]!.prs = [
        {
          number: 70,
          url: 'https://github.com/acme/widgets/pull/70',
          source: 'create',
          state: 'open',
          baseRefName: 'main',
          dependsOnPrs,
        },
        child,
      ];
      render({ sessions });
      expect(portal.textContent).toContain('#42');
      expect(action('trigger')).toBeNull();

      sessions[1]!.prs = [{ ...child, source: 'create', dependsOnPrs }];
      render({ sessions });
      await click('trigger');
      await click('confirm');
      expect(send).toHaveBeenCalledWith(
        'child',
        expect.stringContaining('#41 merged into release/1'),
      );
    },
  );

  it('withholds dispatch when two same-workspace sessions own the delivery PR', async () => {
    const sessions = stack();
    sessions.push({
      ...structuredClone(sessions[1]!),
      sessionId: 'child-copy',
    });
    render({ sessions });
    await click(0);
    expect(action('trigger')).toBeNull();
  });

  it('ignores a duplicate delivery owner in another workspace', async () => {
    const sessions = stack();
    sessions.push({
      ...structuredClone(sessions[1]!),
      sessionId: 'child-other-workspace',
      workspaceCwd: '/other',
    });
    render({ sessions });
    await click(0);
    expect(action('trigger')).not.toBeNull();
  });

  it.each([
    [
      'non-delivery PR',
      {
        number: 77,
        url: 'https://github.com/acme/widgets/pull/77',
        source: 'review',
        state: 'open',
        headRefName: 'feat/0',
        baseRefName: 'main',
      },
    ],
    [
      'different-repo PR',
      {
        number: 78,
        url: 'https://github.com/other/repo/pull/78',
        source: 'create',
        state: 'open',
        headRefName: 'feat/0',
        baseRefName: 'main',
      },
    ],
  ] as const)(
    'ignores %s when checking upstream ambiguity',
    async (_label, pr) => {
      const sessions = stack();
      sessions.push({
        sessionId: 'new-parent',
        workspaceCwd: '/repo',
        prs: [pr],
      });
      render({ sessions });
      await click(0);
      expect(action('trigger')).not.toBeNull();
    },
  );

  it.each([{ archivedAt: '2027-01-01T00:00:00.000Z' }, { isArchived: true }])(
    'withholds dispatch for an archived target (%o)',
    async (archive) => {
      const sessions = stack();
      sessions[1] = { ...sessions[1]!, ...archive };
      render({ sessions });
      await click(0);
      expect(action('trigger')).toBeNull();
    },
  );

  it('withholds dispatch for a target with a removed worktree', async () => {
    const sessions = stack();
    sessions[1]!.worktree = {
      slug: 'gone',
      path: '/repo/.qwen/worktrees/gone',
      branch: 'feat/1',
      worktreeRemoved: { archiveKey: 'gone.tar.gz' },
    };
    render({ sessions });
    await click(0);
    expect(action('trigger')).toBeNull();
  });

  it('withholds a target from another workspace even when its own stack is retargetable', () => {
    const localCards = deriveSessionCards(stack(), 'parent', [], '/repo');
    const localParent = localCards.find((card) => card.sessionId === 'parent')!;
    const otherParent: DaemonSessionSummary = {
      sessionId: 'other-parent',
      workspaceCwd: '/other',
      prs: [
        {
          number: 51,
          url: 'https://github.com/acme/widgets/pull/51',
          state: 'merged',
          headRefName: 'feat/0',
          baseRefName: 'release/1',
        },
      ],
    };
    const otherChild: DaemonSessionSummary = {
      sessionId: 'other-child',
      workspaceCwd: '/other',
      prs: [
        {
          number: 52,
          url: 'https://github.com/acme/widgets/pull/52',
          state: 'open',
          headRefName: 'feat/other',
          baseRefName: 'feat/0',
        },
      ],
    };
    const sessions = [...stack(), otherParent, otherChild];
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <OverviewRetargetProvider
              callerId="parent"
              workspaceCwd="/repo"
              sessions={sessions}
              send={send}
            >
              <OverviewRetarget
                members={[otherChild]}
                visibleCards={[localParent]}
                anchorId="parent"
              />
            </OverviewRetargetProvider>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    expect(
      host.querySelector('[data-testid="overview-retarget-trigger"]'),
    ).toBeNull();
  });

  it('offers retarget in grouped view when the upstream card is filtered out', async () => {
    const sessions = stack();
    const cards = deriveSessionCards(sessions, 'parent', [], '/repo');
    const child = cards.find((card) => card.sessionId === 'child')!;
    const filteredById = new Map([[child.sessionId, child]]);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <OverviewRetargetProvider
              callerId="parent"
              workspaceCwd="/repo"
              sessions={sessions}
              send={send}
            >
              <OverviewStackBadge
                stack={child.stack!}
                groupMembers={[child]}
                currentSessionId="child"
                cardsById={filteredById}
                onOpenCard={openCard}
                t={getTranslator('en')}
              />
            </OverviewRetargetProvider>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    await click(0);
    expect(action('trigger')).not.toBeNull();
  });

  it.each([
    ['absent', []],
    [
      'standalone',
      [
        {
          ...deriveSessionCards(stack(), 'parent', [], '/repo')[0]!,
          sourceType: 'standalone',
        },
      ],
    ],
    [
      'live',
      [
        {
          ...deriveSessionCards(stack(), 'parent', [], '/repo')[0]!,
          sourceType: 'qwen-live',
          sourceId: 'realtime_voice_live',
        },
      ],
    ],
  ] as const)(
    'withholds rows when the anchor card is not visible (%s)',
    (_label, visibleCards) => {
      const sessions = stack();
      const child = sessions[1]!;
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={portal}>
              <OverviewRetargetProvider
                callerId="parent"
                workspaceCwd="/repo"
                sessions={sessions}
                send={send}
              >
                <OverviewRetarget
                  members={[child]}
                  visibleCards={visibleCards}
                  anchorId="parent"
                />
              </OverviewRetargetProvider>
            </WebShellPortalRootContext.Provider>
          </I18nProvider>,
        );
      });
      expect(
        host.querySelector('[data-testid="overview-retarget-trigger"]'),
      ).toBeNull();
    },
  );

  function siblingTargets() {
    const sessions = stack();
    sessions[2]!.prs![0]!.baseRefName = 'feat/0';
    return sessions;
  }

  it.each([
    ['branch', false],
    ['branch', true],
    ['removal', false],
    ['removal', true],
    ['access', false],
    ['access', true],
  ] as const)(
    'keeps focus on the second target or its popover after a change to %s (shadow: %s)',
    async (change, useShadow) => {
      const focusRoot = useShadow ? shadow : document;
      if (useShadow) {
        document.body.append(shadowHost);
        shadow.append(portal);
      }
      const sessions = siblingTargets();
      render({ sessions });
      await click(0);
      const triggers = () =>
        portal.querySelectorAll<HTMLButtonElement>(
          '[data-testid="overview-retarget-trigger"]',
        );
      expect(triggers()[1]?.textContent).toContain('#43');
      await act(async () => triggers()[1]!.click());
      expect(focusRoot.activeElement).toBe(action('cancel'));

      const next = structuredClone(sessions);
      if (change === 'branch') next[0]!.prs![0]!.baseRefName = 'stable';
      if (change === 'removal') next.pop();
      render({ sessions: next, writable: change !== 'access' });
      expect(action('confirm')).toBeNull();
      if (change === 'branch') {
        expect(triggers()[1]?.textContent).toContain('#43');
        expect(triggers()[1]?.textContent).toContain('stable');
        expect(focusRoot.activeElement).toBe(triggers()[1]);
      } else {
        expect(focusRoot.activeElement).toBe(
          portal.querySelector('[data-web-shell-overview-stack-details]'),
        );
      }
      await closeWithEscape(0);
      expect(send).not.toHaveBeenCalled();
    },
  );

  async function openSecondTarget() {
    const sessions = siblingTargets();
    const first = Promise.withResolvers<void>();
    send.mockReturnValueOnce(first.promise);
    render({ sessions });
    await click(0);
    await click('trigger');
    await click('confirm');
    expect(send).toHaveBeenCalledWith('child', expect.stringContaining('#42'));
    await click('trigger');
    expect(document.activeElement).toBe(action('cancel'));
    return { first, sessions };
  }

  it('queues a second target while the caller already has a send in flight', async () => {
    const { first, sessions } = await openSecondTarget();
    await click('confirm');
    expect(send).toHaveBeenCalledTimes(1);
    render({ sessions: structuredClone(sessions) });
    await act(async () => first.resolve());
    expect(send.mock.calls.map(([id]) => id)).toEqual(['child', 'grandchild']);
    expect(portal.querySelectorAll('[role="status"]')).toHaveLength(2);
    expect(portal.querySelector('[role="alert"]')).toBeNull();
  });

  it.each(['accepted', 'refused'])(
    'keeps focus on a sibling confirmation when a request is %s',
    async (result) => {
      const { first } = await openSecondTarget();
      const cancel = action('cancel');
      await act(async () => {
        if (result === 'accepted') first.resolve();
        else first.reject(new Error('denied'));
      });
      expect(document.activeElement).toBe(cancel);
      expect(action('confirm')).not.toBeNull();
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    'base',
    'owner',
    'retargeted',
    'archived',
    'access',
    'caller',
    'workspace',
    'head',
    'target-head',
    'unmount',
  ])('drops the queued request after a change to %s', async (change) => {
    const { first, sessions } = await openSecondTarget();
    await click('confirm');
    expect(send).toHaveBeenCalledTimes(1);
    const sameSessionsReference =
      change === 'access' || change === 'caller' || change === 'workspace';
    const next = sameSessionsReference ? sessions : structuredClone(sessions);
    if (change === 'base') next[0]!.prs![0]!.baseRefName = 'stable';
    if (change === 'owner') next.push({ ...next[2]!, sessionId: 'copy' });
    if (change === 'retargeted') next[2]!.prs![0]!.baseRefName = 'release/1';
    if (change === 'archived') next[2]!.isArchived = true;
    if (change === 'head') {
      next[0]!.prs![0]!.activity = {
        observedAt: '2027-01-01T00:00:03.000Z',
        headSha: 'abcdef1',
      };
    }
    if (change === 'target-head') {
      next[2]!.prs![0]!.activity = {
        observedAt: '2027-01-01T00:00:03.000Z',
        headSha: 'abcdef1',
      };
    }
    if (change === 'unmount') act(() => root.render(null));
    else {
      render({
        sessions: next,
        writable: change !== 'access',
        caller: change === 'caller' ? 'other' : 'parent',
        cwd: change === 'workspace' ? '/other' : '/repo',
      });
    }
    await act(async () => first.resolve());
    expect(send).toHaveBeenCalledTimes(1);
    if (change === 'unmount') return;
    render({ sessions });
    expect(portal.querySelector('[role="alert"]')).toBeNull();
    expect(action('confirm')).toBeNull();
    await click('trigger');
    await click('confirm');
    expect(send.mock.calls.map(([id]) => id)).toEqual(['child', 'grandchild']);
  });

  it('does not show a caller receipt to a different caller in the same workspace', async () => {
    render();
    await click(0);
    await click('trigger');
    await click('confirm');
    expect(portal.textContent).toContain('Sync request sent');
    await closeWithEscape(0);
    render({ caller: 'grandchild' });
    await click(0);
    expect(portal.textContent).not.toContain('Sync request sent');
    expect(action('trigger')).not.toBeNull();
  });

  it('keeps a target locked when a decision refresh lands during an in-flight send', async () => {
    render();
    await click(0);
    await click('trigger');
    const request = Promise.withResolvers<void>();
    send.mockReturnValueOnce(request.promise);
    await act(async () => {
      action('confirm')!.click();
    });
    expect(send).toHaveBeenCalledTimes(1);
    const changed = stack();
    changed[0]!.prs![0]!.activity = {
      observedAt: '2027-01-01T00:00:00.000Z',
      headSha: 'abcdef1',
    };
    render({ sessions: changed });
    expect(portal.textContent).toContain('Sending');
    expect(action('trigger')).toBeNull();
    await act(async () => request.resolve());
    expect(portal.textContent).toContain('Sync request sent');
    expect(action('trigger')).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('retains an uncertain receipt until explicitly acknowledged without offering a second send', async () => {
    send.mockRejectedValueOnce(new StackSyncDeliveryUncertainError('unknown'));
    render();
    await click(0);
    await click('trigger');
    await click('confirm');
    await closeWithEscape(0);
    await click(1);
    const alert = portal.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('check the session before retrying');
    expect(document.activeElement).toBe(alert);
    expect(action('trigger')).toBeNull();
    expect(action('confirm')).toBeNull();
    expect(action('acknowledge')).not.toBeNull();
    expect(send).toHaveBeenCalledOnce();
    await click('acknowledge');
    expect(portal.querySelector('[role="alert"]')).toBeNull();
    expect(document.activeElement).toBe(action('trigger'));
    expect(send).toHaveBeenCalledOnce();
    await click('trigger');
    await click('confirm');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('invalidates confirmation on base change and permits retry only after rejection', async () => {
    render();
    await click(0);
    await click('trigger');
    render({ sessions: stack('stable') });
    expect(action('confirm')).toBeNull();
    expect(document.activeElement).toBe(action('trigger'));
    await click('trigger');
    const request = Promise.withResolvers<void>();
    send.mockReturnValueOnce(request.promise);
    await act(async () => {
      const confirm = action('confirm')!;
      confirm.click();
      confirm.click();
    });
    expect(send).toHaveBeenCalledTimes(1);
    await closeWithEscape(0);
    await act(async () => request.reject(new Error('denied')));
    await click(1);
    expect(portal.querySelector('[role="alert"]')).not.toBeNull();
    expect(portal.querySelector('[role="alert"]')?.textContent).toContain(
      'denied',
    );
    expect(document.activeElement).toBe(portal.querySelector('[role="alert"]'));
    expect(send).toHaveBeenCalledTimes(1);
    await click('trigger');
    expect(document.activeElement).toBe(action('cancel'));
    await click('cancel');
    expect(document.activeElement).toBe(action('trigger'));
    await click('trigger');
    await click('confirm');
    expect(send).toHaveBeenCalledTimes(2);
    expect(portal.textContent).toContain('Sync request sent');
  });
});
