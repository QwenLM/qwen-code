// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Which surfaces show the PR watch summary.
 *
 * Kept in a sibling of `SessionDetailsTooltip.test.tsx` so the main suite
 * stays under the diff-scoped test-size ceiling. Local read-only rows keep
 * the summary they rendered before Managed parity landed; only surfaces that
 * disable local PR actions hide it.
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { indexAutofixPrWatches } from '../../utils/autofixPrWatches';
import {
  AutofixPrContext,
  type AutofixPrContextValue,
} from '../autofixPr/AutofixPrContext';
import { SessionDetailsTooltip } from './SessionDetailsTooltip';
import { StackCatalogSessionsContext } from './session-pr-stack-context';

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

async function openDetails(container: HTMLElement) {
  const trigger = container.querySelector('button');
  if (!trigger) throw new Error('trigger was not rendered');
  await act(async () => {
    trigger.dispatchEvent(new Event('pointerover', { bubbles: true }));
    vi.advanceTimersByTime(300);
    await Promise.resolve();
  });
}

function watchContext(): AutofixPrContextValue {
  const lists = new Map([
    [
      '',
      {
        available: true,
        watches: [
          {
            pr: 9517,
            repo: 'o/r',
            host: 'github.com',
            url: 'https://github.com/o/r/pull/9517',
            headRefName: 'feat',
            headSha: 'a'.repeat(40),
            pushes: 1,
            maxPushes: 10,
            session: 'watch-session',
            preparedAt: null,
            lastCheck: null,
            checkedRecently: true,
            lastRound: null,
            stopped: null,
            watch: {
              every: 2,
              reply: true,
              instructions: '',
              task: 'feedc0ffee12',
            },
            ended: null,
            needsHuman: [],
            worktreeExists: true,
            fix: null,
          },
        ],
      },
    ],
  ]);
  return {
    watchIndex: indexAutofixPrWatches(
      lists,
      new Map([['', '/work/qwen-code']]),
    ),
    lists,
    error: null,
    loaded: true,
    reload: vi.fn().mockResolvedValue(undefined),
    canStartInWorkspace: () => true,
    startInNewSession: vi.fn().mockResolvedValue(undefined),
    startInSession: vi.fn().mockResolvedValue(undefined),
    openWatch: vi.fn().mockResolvedValue(undefined),
  };
}

describe('SessionDetailsTooltip PR watch summary', () => {
  it('keeps the local read-only watch summary while disabling PR actions hides it', async () => {
    vi.useFakeTimers();
    const ctx = watchContext();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      const render = (props: {
        readOnly?: boolean;
        disablePrActions?: boolean;
      }) =>
        act(() => {
          root.render(
            <I18nProvider language="en">
              <AutofixPrContext.Provider value={ctx}>
                <SessionDetailsTooltip
                  session={{
                    sessionId: 'session-watch',
                    workspaceCwd: '/work/qwen-code',
                    clientCount: 1,
                    prs: [
                      {
                        number: 9517,
                        url: 'https://github.com/o/r/pull/9517',
                        state: 'open',
                      },
                    ],
                  }}
                  label="Fix CI"
                  time=""
                  completedUnread={false}
                  sidebarRow
                  {...props}
                >
                  <button type="button">Fix CI</button>
                </SessionDetailsTooltip>
              </AutofixPrContext.Provider>
            </I18nProvider>,
          );
        });

      render({ readOnly: true });
      await openDetails(container);
      expect(
        document.querySelector('[data-web-shell-pr-watch-summary]'),
      ).not.toBeNull();

      render({ disablePrActions: true });
      await openDetails(container);
      expect(
        document.querySelector('[data-web-shell-pr-watch-summary]'),
      ).toBeNull();
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('does not subscribe the popover to the local session catalogue when PR actions are disabled', async () => {
    vi.useFakeTimers();
    const peek = vi.fn(() => []);
    const catalogue = {
      subscribe: () => () => {},
      getRevision: () => 0,
      peek,
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = (disablePrActions: boolean) =>
      act(() => {
        root.render(
          <I18nProvider language="en">
            <StackCatalogSessionsContext.Provider value={catalogue}>
              <SessionDetailsTooltip
                session={{
                  sessionId: 'session-pr',
                  workspaceCwd: '/work/qwen-code',
                  clientCount: 1,
                  prs: [
                    {
                      number: 77,
                      url: 'https://github.com/o/r/pull/77',
                      state: 'open',
                    },
                  ],
                }}
                label="Fix CI"
                time=""
                completedUnread={false}
                sidebarRow
                disablePrActions={disablePrActions}
              >
                <button type="button">Fix CI</button>
              </SessionDetailsTooltip>
            </StackCatalogSessionsContext.Provider>
          </I18nProvider>,
        );
      });
    try {
      render(true);
      await openDetails(container);
      expect(peek).not.toHaveBeenCalled();

      // Positive control: a Local row without the flag does read the catalogue.
      render(false);
      await openDetails(container);
      expect(peek).toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
});
