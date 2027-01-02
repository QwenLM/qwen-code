// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';

const pendingSpy = vi.hoisted(() => vi.fn());
vi.mock('../sidebar/session-stack-lifecycle', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../sidebar/session-stack-lifecycle')>();
  pendingSpy.mockImplementation(actual.pendingRetarget);
  return { ...actual, pendingRetarget: pendingSpy };
});

const { I18nProvider } = await import('../../i18n');
const { deriveSessionCards } = await import('./overview-model');
const { OverviewRetarget, OverviewRetargetProvider } = await import(
  './OverviewRetarget'
);

describe('OverviewRetarget render stability', () => {
  const host = document.createElement('div');
  let root: ReturnType<typeof createRoot>;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    document.body.append(host);
    root = createRoot(host);
    pendingSpy.mockClear();
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it('does not rescan the catalog when only receipt state changes or props rerender unchanged', async () => {
    const sessions: DaemonSessionSummary[] = [
      {
        sessionId: 'parent',
        workspaceCwd: '/repo',
        prs: [
          {
            number: 41,
            url: 'https://github.com/acme/widgets/pull/41',
            state: 'merged',
            headRefName: 'feat/0',
            baseRefName: 'release/1',
          },
        ],
      },
      {
        sessionId: 'child',
        workspaceCwd: '/repo',
        prs: [
          {
            number: 42,
            url: 'https://github.com/acme/widgets/pull/42',
            state: 'open',
            headRefName: 'feat/1',
            baseRefName: 'feat/0',
          },
        ],
      },
    ];
    const cards = deriveSessionCards(sessions, 'parent', [], '/repo');
    const parent = cards.find((card) => card.sessionId === 'parent')!;
    const child = sessions[1]!;
    const members = [child];
    const visibleCards = [parent];
    const send = vi.fn().mockResolvedValue(undefined);
    const tree = () => (
      <I18nProvider language="en">
        <OverviewRetargetProvider
          callerId="parent"
          workspaceCwd="/repo"
          sessions={sessions}
          send={send}
        >
          <OverviewRetarget
            members={members}
            visibleCards={visibleCards}
            anchorId="parent"
          />
        </OverviewRetargetProvider>
      </I18nProvider>
    );
    act(() => root.render(tree()));
    expect(pendingSpy).toHaveBeenCalledTimes(1);
    const click = async (selector: string) => {
      await act(async () => {
        host.querySelector<HTMLButtonElement>(selector)!.click();
      });
    };
    await click('[data-testid="overview-retarget-trigger"]');
    await click('[data-testid="overview-retarget-confirm"]');
    expect(host.textContent).toContain('Sync request sent');
    expect(pendingSpy).toHaveBeenCalledTimes(1);
    act(() => root.render(tree()));
    expect(pendingSpy).toHaveBeenCalledTimes(1);
  });
});
