// @vitest-environment jsdom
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

describe('SessionDetailsContent archivedAt display', () => {
  it('renders an explicit Archived timestamp row when archivedAt is present', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionDetailsContent
              session={{
                sessionId: 'archived-1',
                workspaceCwd: '/workspace',
                isArchived: true,
                updatedAt: '2026-10-01T10:00:00.000Z',
                archivedAt: '2026-11-25T15:30:00.000Z',
              }}
              label="Archived task"
              time="Oct 1, 2026"
              completedUnread={false}
            />
          </I18nProvider>,
        );
      });
      const archivedRow = container.querySelector(
        '[data-web-shell-session-details-archived-at]',
      );
      expect(archivedRow).not.toBeNull();
      expect(archivedRow?.textContent).toContain('Archived');
      // The desktop header renders the update time right next to the Archived
      // row, so it has to be labelled too — a bare timestamp there is
      // ambiguous about which of the two moments it names.
      expect(container.textContent).toContain('Updated Oct 1, 2026');
    } finally {
      act(() => root.unmount());
    }
  });

  it('omits the Archived timestamp row for legacy archives without archivedAt', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionDetailsContent
              session={{
                sessionId: 'legacy-archived-1',
                workspaceCwd: '/workspace',
                isArchived: true,
                updatedAt: '2026-10-01T10:00:00.000Z',
              }}
              label="Legacy archived task"
              time="Oct 1, 2026"
              completedUnread={false}
            />
          </I18nProvider>,
        );
      });
      expect(
        container.querySelector('[data-web-shell-session-details-archived-at]'),
      ).toBeNull();
      // With no Archived row the header names a single moment, so it stays
      // bare; the archived list row carries the Updated label instead.
      expect(container.textContent).toContain('Oct 1, 2026');
      expect(container.textContent).not.toContain('Updated');
    } finally {
      act(() => root.unmount());
    }
  });
});

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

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
