// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';
import { resetPrAttentionAckForTests } from '../utils/prAttention';
import { SessionPrBadge } from './SessionPrBadge';

// Records every opener invocation so "no external navigation" is a real
// observation rather than an assertion against the test's own empty array.
const openerState = vi.hoisted(() => ({
  handle: true,
  calls: [] as (string | undefined)[],
}));
vi.mock('../hooks/useExternalLinkOpener', () => ({
  useExternalLinkOpener: () => (event: unknown, url: string | undefined) => {
    openerState.calls.push(url);
    void event;
    return openerState.handle;
  },
}));

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT =
  true;

const pr: DaemonSessionPrInfo = {
  number: 19867,
  url: 'https://github.com/o/r/pull/19867',
  state: 'open',
};

afterEach(() => {
  openerState.calls.length = 0;
  openerState.handle = true;
  document.body.replaceChildren();
  resetPrAttentionAckForTests();
});

describe('SessionPrBadge in-app activation', () => {
  it('renders a button trigger when onActivate is supplied and prevents external navigation', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onActivate = vi.fn();
    const onRowClick = vi.fn();
    const onRowKeyDown = vi.fn();
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <div onClick={onRowClick} onKeyDown={onRowKeyDown}>
              <SessionPrBadge
                prs={[pr]}
                sessionId="sess-mobile-badge"
                compact
                onActivate={onActivate}
              />
            </div>
          </I18nProvider>,
        );
      });

      expect(container.querySelector('a[data-web-shell-pr-badge]')).toBeNull();
      const button = container.querySelector<HTMLButtonElement>(
        'button[data-web-shell-pr-badge]',
      );
      expect(button).not.toBeNull();
      expect(button?.getAttribute('aria-haspopup')).toBe('dialog');
      expect(button?.textContent).toContain('#19867');

      act(() => {
        button!.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true }),
        );
      });
      expect(onActivate).toHaveBeenCalledTimes(1);
      expect(onActivate).toHaveBeenCalledWith(button);
      expect(onRowClick).not.toHaveBeenCalled();
      expect(openerState.calls).toHaveLength(0);

      act(() => {
        button!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
        button!.dispatchEvent(
          new KeyboardEvent('keydown', { key: ' ', bubbles: true }),
        );
      });
      expect(onRowKeyDown).not.toHaveBeenCalled();

      // Negative control: the same fixture without onActivate keeps the anchor
      // and does reach the shell opener, so the zero above is load-bearing.
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionPrBadge prs={[pr]} sessionId="sess-mobile-badge" compact />
          </I18nProvider>,
        );
      });
      const anchor = container.querySelector<HTMLAnchorElement>(
        'a[data-web-shell-pr-badge]',
      );
      expect(anchor).not.toBeNull();
      act(() => {
        anchor!.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true }),
        );
      });
      expect(openerState.calls).toEqual([pr.url]);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('keeps middle-click and modified-click opening the PR in a new tab from the button branch', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onActivate = vi.fn();
    const openSpy = vi
      .spyOn(window, 'open')
      .mockImplementation(() => null as unknown as Window);
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionPrBadge
              prs={[pr]}
              sessionId="sess-aux"
              compact
              onActivate={onActivate}
            />
          </I18nProvider>,
        );
      });
      const button = container.querySelector<HTMLButtonElement>(
        'button[data-web-shell-pr-badge]',
      )!;

      // Middle-click raises auxclick with no click event at all.
      act(() => {
        button.dispatchEvent(
          new MouseEvent('auxclick', {
            bubbles: true,
            cancelable: true,
            button: 1,
          }),
        );
      });
      expect(onActivate).not.toHaveBeenCalled();
      expect(openerState.calls).toEqual([pr.url]);

      // A right-button auxclick is not "open in new tab" and must do nothing.
      openerState.calls.length = 0;
      act(() => {
        button.dispatchEvent(
          new MouseEvent('auxclick', {
            bubbles: true,
            cancelable: true,
            button: 2,
          }),
        );
      });
      expect(openerState.calls).toHaveLength(0);
      expect(openSpy).not.toHaveBeenCalled();

      // Every modifier means "new tab" on a desktop mouse; the sheet must not
      // swallow the gesture.
      for (const modifier of ['metaKey', 'ctrlKey', 'shiftKey', 'altKey']) {
        openerState.calls.length = 0;
        act(() => {
          button.dispatchEvent(
            new MouseEvent('click', {
              bubbles: true,
              cancelable: true,
              [modifier]: true,
            }),
          );
        });
        expect({ [modifier]: openerState.calls }).toEqual({
          [modifier]: [pr.url],
        });
      }
      expect(onActivate).not.toHaveBeenCalled();
      expect(openSpy).not.toHaveBeenCalled();

      // Outside the packaged shell the opener declines, so the browser must
      // open the tab itself rather than the gesture doing nothing.
      openerState.handle = false;
      openerState.calls.length = 0;
      act(() => {
        button.dispatchEvent(
          new MouseEvent('auxclick', {
            bubbles: true,
            cancelable: true,
            button: 1,
          }),
        );
      });
      expect(openSpy).toHaveBeenCalledWith(
        pr.url,
        '_blank',
        'noopener,noreferrer',
      );

      // Plain click still opens the sheet and never navigates.
      openSpy.mockClear();
      openerState.calls.length = 0;
      act(() => {
        button.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true }),
        );
      });
      expect(onActivate).toHaveBeenCalledTimes(1);
      expect(openerState.calls).toHaveLength(0);
      expect(openSpy).not.toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
      act(() => root.unmount());
      container.remove();
    }
  });
});
