// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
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
import {
  makeEventInboxId,
  readInboxAckMap,
  writeInboxAckMap,
} from '../event-inbox/event-inbox-model';
import { SessionDetailsContent } from './SessionDetailsTooltip';

afterEach(() => {
  writeInboxAckMap({});
  document.body.replaceChildren();
});

describe('SessionDetailsContent Event Inbox PR sync', () => {
  it('syncs Event Inbox ack when Update Branch or PR Watch runs inside SessionDetailsContent', async () => {
    const headSha = 'd'.repeat(40);
    const prUrl = 'https://github.com/o/r/pull/512';
    const inboxId = makeEventInboxId('/repo\0sess-header', 'pr_attention');
    const session = {
      sessionId: 'sess-header',
      workspaceCwd: '/repo',
      displayName: 'Header PR session',
      updatedAt: '2026-12-25T10:00:00Z',
      clientCount: 1,
      hasActivePrompt: false,
      prs: [
        {
          number: 512,
          url: prUrl,
          state: 'open' as const,
          activity: {
            observedAt: '2026-12-25T10:00:00Z',
            headSha,
            checks: 'failing' as const,
            failingChecksTotal: 1,
            mergeStateStatus: 'behind' as const,
          },
        },
      ],
    };
    const updateBranch = vi.fn(async () => ({ updated: true }));
    const startInSession = vi.fn(async () => undefined);
    const lists = new Map([
      ['', { available: true, watches: [], unreadable: [] }],
    ]);
    const autofixCtx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(lists, new Map([['', '/repo']])),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession: vi.fn().mockResolvedValue(undefined),
      startInSession,
      openWatch: vi.fn(),
      openPrLinks: vi.fn(),
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <AutofixPrContext.Provider value={autofixCtx}>
              <SessionDetailsContent
                session={session}
                prActions={{ updateBranch }}
              />
            </AutofixPrContext.Provider>
          </I18nProvider>,
        );
      });

      const updateBtn = container.querySelector<HTMLButtonElement>(
        `[data-web-shell-session-pr-update-branch="${prUrl}"]`,
      )!;
      expect(updateBtn).not.toBeNull();
      await act(async () => {
        updateBtn.click();
        await Promise.resolve();
      });
      expect(updateBranch).toHaveBeenCalledOnce();
      expect(readInboxAckMap()[inboxId]?.fingerprint).toBe(
        `pr:github.com/o/r#512:failingCi:1:${headSha}`,
      );

      writeInboxAckMap({});
      const watchBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="autofix-pr-action"]',
      )!;
      expect(watchBtn).not.toBeNull();
      await act(async () => {
        watchBtn.click();
        await Promise.resolve();
      });
      expect(startInSession).toHaveBeenCalledOnce();
      expect(readInboxAckMap()[inboxId]?.fingerprint).toBe(
        `pr:github.com/o/r#512:failingCi:1:${headSha}`,
      );
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
});
