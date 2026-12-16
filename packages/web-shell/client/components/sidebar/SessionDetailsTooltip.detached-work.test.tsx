// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { SessionDetailsTooltip } from './SessionDetailsTooltip';
import { openDetails } from './session-details-tooltip-test-utils';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const dotClasses = [
  'sessionStatusDotRunning',
  'sessionBackgroundRunning',
  'sessionBackgroundUnknown',
] as const;

const cases: Array<{
  session: Partial<DaemonSessionSummary>;
  unread?: boolean;
  suppressStatusDot?: boolean;
  label: string;
  dot: (typeof dotClasses)[number] | null;
}> = [
  {
    session: { detachedBackgroundWork: 'running' },
    label: 'Background tasks running',
    dot: 'sessionBackgroundRunning',
  },
  {
    session: { detachedBackgroundWork: 'unknown' },
    label: 'May still be running — status unknown',
    dot: 'sessionBackgroundUnknown',
  },
  {
    session: { detachedBackgroundWork: 'unknown' },
    suppressStatusDot: true,
    label: 'May still be running — status unknown',
    dot: null,
  },
  {
    session: { detachedBackgroundWork: 'unknown' },
    unread: true,
    label: 'Finished · May still be running — status unknown',
    dot: null,
  },
  {
    session: { detachedBackgroundWork: 'running', hasActivePrompt: true },
    label: 'Running · Background tasks running',
    dot: 'sessionStatusDotRunning',
  },
  {
    session: {
      detachedBackgroundWork: 'running',
      hasActivePrompt: true,
      hasRunningBackgroundTasks: true,
    },
    label: 'Running · Background tasks running',
    dot: 'sessionStatusDotRunning',
  },
  {
    session: { detachedBackgroundWork: 'running', activeWorkState: 'active' },
    label: 'Active work · Background tasks running',
    dot: 'sessionBackgroundRunning',
  },
  {
    session: { detachedBackgroundWork: 'running', activeWorkState: 'unknown' },
    label: 'Background activity unknown · Background tasks running',
    dot: 'sessionBackgroundRunning',
  },
];

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe('SessionDetailsTooltip detached work', () => {
  it.each(cases)(
    'renders $label with the expected status marker',
    async ({ session, unread = false, suppressStatusDot, label, dot }) => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        act(() => {
          root.render(
            <I18nProvider language="en">
              <SessionDetailsTooltip
                session={{
                  sessionId: 'status-dot',
                  workspaceCwd: '/workspace',
                  ...session,
                }}
                label="Session"
                time=""
                completedUnread={unread}
                suppressStatusDot={suppressStatusDot}
              >
                <button type="button">Session</button>
              </SessionDetailsTooltip>
            </I18nProvider>,
          );
        });
        await openDetails(container);
        const details = document.querySelector('[role="dialog"]');
        expect(details).not.toBeNull();
        const text = Array.from(
          details!.querySelectorAll('span'),
          (span) => span.textContent,
        );
        expect(text).toContain(label);

        const dots = details!.querySelectorAll(
          '[class*="sessionDetailsStatusDot"] > span',
        );
        expect(dots).toHaveLength(dot ? 1 : 0);
        expect(
          dotClasses.filter((name) => dots[0]?.className.includes(name)),
        ).toEqual(dot ? [dot] : []);
        expect(Boolean(details!.querySelector('svg.lucide-radio-tower'))).toBe(
          !dot,
        );
      } finally {
        act(() => root.unmount());
      }
    },
  );
});
