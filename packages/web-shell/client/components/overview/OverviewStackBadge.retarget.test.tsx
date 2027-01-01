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
import { deriveSessionCards } from './overview-model';
import { OverviewStackBadge } from './OverviewStackBadge';
import { OverviewRetargetProvider } from './OverviewRetarget';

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
      (document.activeElement ?? document.body).dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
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
      expect(send).toHaveBeenCalledWith(
        'child',
        expect.stringContaining('PR #42'),
      );
      expect(send.mock.calls[0]![1]).toContain('origin/release/1');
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
    expect(action('trigger')).not.toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('invalidates confirmation on base change and permits retry only after rejection', async () => {
    render();
    await click(0);
    await click('trigger');
    render({ sessions: stack('stable') });
    expect(action('confirm')).toBeNull();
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
