/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, forwardRef, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { SessionDetailsTooltip } from './SessionDetailsTooltip';

const popoverContentProps = vi.hoisted(() => vi.fn());
vi.mock('../ui/popover', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../ui/popover')>();
  return {
    ...actual,
    PopoverContent: forwardRef<
      HTMLDivElement,
      ComponentProps<typeof actual.PopoverContent>
    >(function ObservedPopoverContent(props, ref) {
      popoverContentProps(props);
      return <actual.PopoverContent {...props} ref={ref} />;
    }),
  };
});

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function mockRect(left: number, right: number): DOMRect {
  return {
    left,
    right,
    top: 0,
    bottom: 34,
    width: right - left,
    height: 34,
    x: left,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect;
}

async function openHover(container: HTMLElement) {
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
  popoverContentProps.mockClear();
  document.body.replaceChildren();
});

describe('SessionDetailsTooltip desktop rows', () => {
  it('lets a new hover supersede a pending keyboard reveal', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            {['First', 'Second'].map((label) => (
              <SessionDetailsTooltip
                key={label}
                session={{ sessionId: label, workspaceCwd: '/work/repo' }}
                label={label}
                time=""
                completedUnread={false}
              >
                <button type="button">
                  <span data-desktop-title="">{label}</span>
                </button>
              </SessionDetailsTooltip>
            ))}
          </I18nProvider>,
        );
      });
      const [first, second] = container.querySelectorAll('button');
      act(() => {
        first!.focus();
        vi.advanceTimersByTime(40);
        second!.dispatchEvent(new Event('pointerover', { bubbles: true }));
      });
      await act(async () => {
        vi.advanceTimersByTime(300);
      });
      const cards = document.querySelectorAll('[role="dialog"]');
      expect([...cards].map((el) => el.getAttribute('aria-label'))).toEqual([
        'Second',
      ]);
      expect(document.activeElement).toBe(first);
    } finally {
      act(() => root.unmount());
    }
  });

  it.each([
    [
      'an active PR action overlay',
      (dialog: HTMLElement) => {
        const node = document.createElement('span');
        node.setAttribute('data-web-shell-session-pr-action-open', 'true');
        dialog.appendChild(node);
      },
    ],
    [
      'focus-visible inside the card',
      (dialog: HTMLElement) => {
        const button = dialog.querySelector('button')!;
        const original = dialog.querySelector.bind(dialog);
        vi.spyOn(dialog, 'querySelector').mockImplementation((selector) =>
          selector === ':focus-visible' ? button : original(selector),
        );
      },
    ],
  ])(
    'keeps an open card with %s when another row is hovered',
    async (_name, protect) => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        act(() => {
          root.render(
            <I18nProvider language="en">
              {['First', 'Second'].map((label) => (
                <SessionDetailsTooltip
                  key={label}
                  sidebarRow
                  session={{ sessionId: label, workspaceCwd: '/work/repo' }}
                  label={label}
                  time=""
                  completedUnread={false}
                >
                  <div role="button" tabIndex={0}>
                    <span data-desktop-title="">{label}</span>
                    <button type="button" aria-haspopup="menu">
                      More actions
                    </button>
                  </div>
                </SessionDetailsTooltip>
              ))}
            </I18nProvider>,
          );
        });
        const [first, second] = Array.from(
          container.querySelectorAll<HTMLElement>('[role="button"]'),
        );
        const hover = async (row: HTMLElement) => {
          await act(async () => {
            row.dispatchEvent(new Event('pointerover', { bubbles: true }));
            vi.advanceTimersByTime(300);
            await Promise.resolve();
          });
        };
        await hover(first!);
        const firstDialog = document.querySelector<HTMLElement>(
          '[role="dialog"][aria-label="First"]',
        )!;
        expect(firstDialog).not.toBeNull();
        protect(firstDialog);
        await hover(second!);
        expect(
          document.querySelector('[role="dialog"][aria-label="First"]'),
        ).toBe(firstDialog);
        expect(
          document.querySelector('[role="dialog"][aria-label="Second"]'),
        ).not.toBeNull();
      } finally {
        act(() => root.unmount());
      }
    },
  );

  it('lets a hover on a row without a desktop title supersede a pending keyboard reveal', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              sidebarRow
              session={{ sessionId: 'first', workspaceCwd: '/work/repo' }}
              label="First"
              time=""
              completedUnread={false}
            >
              <div role="button" tabIndex={0} data-test-first>
                <span data-desktop-title="">First</span>
              </div>
            </SessionDetailsTooltip>
            <SessionDetailsTooltip
              sidebarRow
              session={{ sessionId: 'second', workspaceCwd: '/work/repo' }}
              label="Second"
              time=""
              completedUnread={false}
            >
              <div role="button" tabIndex={0} data-test-second>
                <span>Second</span>
              </div>
            </SessionDetailsTooltip>
          </I18nProvider>,
        );
      });
      const first = container.querySelector<HTMLElement>('[data-test-first]')!;
      const second =
        container.querySelector<HTMLElement>('[data-test-second]')!;
      act(() => {
        first.focus();
        vi.advanceTimersByTime(40);
      });
      await act(async () => {
        second.dispatchEvent(new Event('pointerover', { bubbles: true }));
        vi.advanceTimersByTime(300);
        await Promise.resolve();
      });
      expect(
        document.querySelector('[role="dialog"][aria-label="First"]'),
      ).toBeNull();
      expect(
        document.querySelector('[role="dialog"][aria-label="Second"]'),
      ).not.toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  it('keeps a keyboard-focused row card open when the pointer passes over and leaves', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              sidebarRow
              session={{ sessionId: 'row', workspaceCwd: '/work/repo' }}
              label="Row"
              time=""
              completedUnread={false}
            >
              <div role="button" tabIndex={0} data-test-row>
                <span data-desktop-title="">Row</span>
              </div>
            </SessionDetailsTooltip>
          </I18nProvider>,
        );
      });
      const row = container.querySelector<HTMLElement>('[data-test-row]')!;
      act(() => {
        row.focus();
      });
      await act(async () => {
        vi.advanceTimersByTime(300);
        await Promise.resolve();
      });
      const dialog = () =>
        document.querySelector('[role="dialog"][aria-label="Row"]');
      expect(dialog()).not.toBeNull();
      act(() => {
        row.dispatchEvent(new Event('pointerover', { bubbles: true }));
        row.dispatchEvent(new MouseEvent('pointerout', { bubbles: true }));
        vi.advanceTimersByTime(150);
      });
      expect(dialog()).not.toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  it('measures the side gap when keyboard focus opens a PR badge preview', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              sidebarRow
              session={{ sessionId: 'badge', workspaceCwd: '/work/repo' }}
              label="PR row"
              time=""
              completedUnread={false}
            >
              <div role="button" tabIndex={0} data-test-row>
                <span data-desktop-title="">PR row</span>
                <button type="button" data-web-shell-pr-badge="">
                  PR
                </button>
                <button type="button" aria-haspopup="menu">
                  More actions
                </button>
              </div>
            </SessionDetailsTooltip>
          </I18nProvider>,
        );
      });
      const row = container.querySelector<HTMLElement>('[data-test-row]')!;
      const [badge, menu] = Array.from(
        row.querySelectorAll<HTMLButtonElement>('button'),
      );
      vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(mockRect(68, 333));
      vi.spyOn(menu, 'getBoundingClientRect').mockReturnValue(
        mockRect(317, 341),
      );
      vi.spyOn(badge, 'matches').mockImplementation((selector) =>
        selector === ':focus-visible'
          ? true
          : Element.prototype.matches.call(badge, selector),
      );
      await act(async () => {
        badge.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      });

      expect(popoverContentProps).toHaveBeenLastCalledWith(
        expect.objectContaining({ side: 'right', sideOffset: 9 }),
      );
    } finally {
      act(() => root.unmount());
    }
  });

  it.each([
    ['right overhang', [317, 341], 9],
    ['left overhang', [60, 84], 9],
    ['flush right', [309, 333], 1],
    ['flush left', [68, 92], 1],
    ['inset trigger', [307, 331], 0],
    ['zero-size hidden trigger', [0, 0], 0],
  ])('sets the side gap for %s', async (_name, [left, right], expected) => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              session={{ sessionId: 'overhang', workspaceCwd: '/work/repo' }}
              label="Overhanging row"
              time=""
              completedUnread={false}
            >
              <div role="button" tabIndex={0} data-test-row>
                <span data-desktop-title="">Overhanging row</span>
                <button type="button" aria-haspopup="menu">
                  More actions
                </button>
              </div>
            </SessionDetailsTooltip>
          </I18nProvider>,
        );
      });
      const row = container.querySelector<HTMLElement>('[data-test-row]')!;
      const menu = row.querySelector('button')!;
      vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(mockRect(68, 333));
      vi.spyOn(menu, 'getBoundingClientRect').mockReturnValue(
        mockRect(left, right),
      );

      await openHover(container);

      expect(popoverContentProps).toHaveBeenLastCalledWith(
        expect.objectContaining({ side: 'right', sideOffset: expected }),
      );
    } finally {
      act(() => root.unmount());
    }
  });
});
