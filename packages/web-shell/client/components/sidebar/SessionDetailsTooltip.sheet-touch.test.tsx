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
import { SessionDetailsContent } from './SessionDetailsTooltip';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

describe('SessionDetailsTooltip sheet touch styling', () => {
  it('marks the sheet variant container for enlarged touch PR and Autofix controls', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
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
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
});
