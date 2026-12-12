// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  AutofixPrContext,
  type AutofixPrContextValue,
} from '../autofixPr/AutofixPrContext';
import autofixStyles from '../autofixPr/AutofixPrActionButton.module.css';
import sidebarStyles from './WebShellSidebar.module.css';
import { SessionDetailsContent } from './SessionDetailsTooltip';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// A minimal ready context with no watches so the open PR renders the "start"
// Autofix action; without a provider AutofixPrActionButton returns null and
// the enlarged-control contract could not be observed at all.
const autofixContext: AutofixPrContextValue = {
  watchIndex: new Map(),
  lists: new Map(),
  error: null,
  loaded: true,
  reload: async () => undefined,
  // A fresh in-place start requires this session's workspace watch list to be
  // available (a git repository); without it the action resolves to null.
  getWatchListForWorkspace: () => ({ available: true, watches: [] }),
  canStartInWorkspace: () => true,
  startInNewSession: async () => undefined,
  startInSession: async () => undefined,
  openWatch: async () => undefined,
};

describe('SessionDetailsTooltip sheet touch styling', () => {
  it('marks the sheet variant container for enlarged touch PR and Autofix controls', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <AutofixPrContext.Provider value={autofixContext}>
              <SessionDetailsContent
                session={{
                  sessionId: 'sheet-session',
                  workspaceCwd: '/work/repo',
                  prs: [
                    {
                      number: 99,
                      url: 'https://github.com/o/r/pull/99',
                      state: 'open',
                    },
                  ],
                }}
                label="Sheet session"
                time="2m ago"
                completedUnread={false}
                variant="sheet"
              />
            </AutofixPrContext.Provider>
          </I18nProvider>,
        );
      });
      const sheetBox = container.querySelector<HTMLElement>(
        '[data-web-shell-session-details-sheet]',
      );
      expect(sheetBox).not.toBeNull();
      expect(sheetBox?.className).toContain('sessionDetailsSheet');
      const link = sheetBox?.querySelector<HTMLAnchorElement>(
        'a[href="https://github.com/o/r/pull/99"]',
      );
      expect(link).not.toBeNull();
      // The enlarged-touch CSS selectors target rows inside the sheet, so the
      // link must actually sit in a sessionDetailsRow for the rule to apply.
      expect(
        link?.closest(`.${sidebarStyles.sessionDetailsRow}`),
      ).not.toBeNull();

      // The Autofix control renders (provider mounted) and is NOT compact in
      // the sheet variant — compact={!isSheet} must be false here.
      const autofixButton = sheetBox?.querySelector<HTMLButtonElement>(
        '[data-testid="autofix-pr-action"]',
      );
      expect(autofixButton).not.toBeNull();
      expect(autofixButton?.className).not.toContain(autofixStyles.compact);
      expect(
        autofixButton?.closest(`.${sidebarStyles.sessionDetailsRow}`),
      ).not.toBeNull();
      expect(
        autofixButton?.classList.contains(
          sidebarStyles.sessionDetailsCopyButtonSheet,
        ),
      ).toBe(false);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
});
