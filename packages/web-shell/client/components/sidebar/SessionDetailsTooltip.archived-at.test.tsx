// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { I18nProvider } from '../../i18n';
import { SessionDetailsContent } from './SessionDetailsTooltip';

afterEach(() => {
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
