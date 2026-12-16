// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { SessionDetailsTooltip } from './SessionDetailsTooltip';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

async function openDetails(container: HTMLElement) {
  const trigger = container.querySelector('button');
  if (!trigger) throw new Error('trigger was not rendered');
  await act(async () => {
    trigger.dispatchEvent(new Event('pointerover', { bubbles: true }));
    vi.advanceTimersByTime(300);
    await Promise.resolve();
  });
}

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe('SessionDetailsTooltip suppressStatusDot', () => {
  it.each([
    [
      { hasActivePrompt: true },
      'Preparing voice chat…',
      true,
      'Preparing voice chat…',
      null,
    ],
    [
      { hasRunningBackgroundTasks: true },
      'Preparing voice chat…',
      true,
      'Preparing voice chat… · Background tasks running',
      null,
    ],
    [
      { hasActivePrompt: true },
      'Running',
      undefined,
      'Running',
      'sessionStatusDotRunning',
    ],
    [
      { hasRunningBackgroundTasks: true },
      'Custom',
      undefined,
      'Custom · Background tasks running',
      'sessionBackgroundRunning',
    ],
  ])(
    'gates the status dot on suppressStatusDot while preserving statusLabel dots by default: %s (%s, suppress=%s)',
    async (flags, statusLabel, suppressStatusDot, expectedText, dotClass) => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        act(() =>
          root.render(
            <I18nProvider language="en">
              <SessionDetailsTooltip
                session={{
                  sessionId: 'suppress-dot',
                  workspaceCwd: '/workspace',
                  ...flags,
                }}
                label="Session"
                time=""
                completedUnread={false}
                statusLabel={statusLabel}
                suppressStatusDot={suppressStatusDot}
              >
                <button type="button">Session</button>
              </SessionDetailsTooltip>
            </I18nProvider>,
          ),
        );
        await openDetails(container);
        const details = document.querySelector('[role="dialog"]');
        expect(details?.textContent).toContain(expectedText);
        const dot = details?.querySelector(
          '[class*="sessionDetailsStatusDot"]',
        );
        if (dotClass) {
          expect(dot).not.toBeNull();
          expect(dot?.querySelector(`[class*="${dotClass}"]`)).not.toBeNull();
          expect(details?.querySelector('svg.lucide-radio-tower')).toBeNull();
        } else {
          expect(dot).toBeNull();
          expect(
            details?.querySelector('svg.lucide-radio-tower'),
          ).not.toBeNull();
        }
      } finally {
        act(() => root.unmount());
      }
    },
  );
});
