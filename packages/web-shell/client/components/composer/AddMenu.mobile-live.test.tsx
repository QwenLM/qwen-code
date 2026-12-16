/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { AddMenu, type AddMenuProps } from './AddMenu';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let portalRoot: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  portalRoot?.remove();
  root = null;
  container = null;
  portalRoot = null;
});

function mobileProps(overrides: Partial<AddMenuProps> = {}): AddMenuProps {
  return {
    availabilityKey: 'mobile-live',
    addFileAvailable: true,
    uploadAvailable: true,
    onAddFiles: vi.fn(),
    onFilePickerCancel: vi.fn(),
    onInsertReference: vi.fn(),
    onPrependSkill: vi.fn(),
    getWorkspaceActions: () => undefined,
    skills: [],
    mobileActions: {
      shellMode: false,
      commands: [],
      onHistory: vi.fn(),
      onToggleShell: vi.fn(),
      onLiveVoice: vi.fn(),
      onPrepareLiveVoice: vi.fn(),
    },
    ...overrides,
  };
}

async function openDrawer(props: AddMenuProps): Promise<void> {
  container = document.createElement('div');
  portalRoot = document.createElement('div');
  portalRoot.dataset.webShellPortalRoot = '';
  document.body.appendChild(container);
  document.body.appendChild(portalRoot);
  root = createRoot(container);
  act(() =>
    root!.render(
      <WebShellPortalRootContext.Provider value={portalRoot}>
        <I18nProvider language="en">
          <AddMenu {...props} />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    ),
  );
  const trigger = container.querySelector<HTMLButtonElement>(
    '[data-testid="composer-add-menu-trigger"]',
  )!;
  await act(async () => {
    trigger.click();
  });
}

describe('mobile AddMenu Live UX (S1 + S3)', () => {
  it('promotes Open Live Voice to the top of the mobile drawer above the compact media grid', async () => {
    await openDrawer(mobileProps());

    const scroll = portalRoot!.querySelector(
      '[data-web-shell-mobile-add-menu-scroll]',
    )!;
    const buttons = Array.from(scroll.querySelectorAll('button'));
    expect(buttons[0]?.getAttribute('data-testid')).toBe(
      'composer-add-menu-live-voice',
    );
    expect(buttons[0]?.textContent).toBe('Open Live Voice');
    expect(
      scroll.querySelectorAll('[data-testid="composer-add-menu-live-voice"]'),
    ).toHaveLength(1);

    const grid = scroll.querySelector(
      '[data-web-shell-mobile-add-menu-quick-grid]',
    )!;
    expect(grid).not.toBeNull();
    expect(
      Array.from(grid.querySelectorAll('button')).map((b) => b.textContent),
    ).toEqual(['Photos', 'Take photo', 'Attach files', 'Upload to workspace']);
    expect(
      Boolean(
        buttons[0]!.compareDocumentPosition(grid) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);
  });

  it('shows the bottom scroll-overflow fade only while more mobile rows sit below the fold', async () => {
    const clientHeight = 200;
    const scrollHeight = 520;
    let scrollTop = 0;
    const origClientHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'clientHeight',
    );
    const origScrollHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'scrollHeight',
    );
    const origScrollTop = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'scrollTop',
    );
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return this.hasAttribute('data-web-shell-mobile-add-menu-scroll')
          ? clientHeight
          : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return this.hasAttribute('data-web-shell-mobile-add-menu-scroll')
          ? scrollHeight
          : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
      configurable: true,
      get(this: HTMLElement) {
        return this.hasAttribute('data-web-shell-mobile-add-menu-scroll')
          ? scrollTop
          : 0;
      },
      set(this: HTMLElement, value: number) {
        if (this.hasAttribute('data-web-shell-mobile-add-menu-scroll')) {
          scrollTop = value;
        }
      },
    });
    try {
      await openDrawer(mobileProps());
      const frame = portalRoot!.querySelector(
        '[data-web-shell-mobile-add-menu-scroll-more]',
      );
      expect(
        frame?.getAttribute('data-web-shell-mobile-add-menu-scroll-more'),
      ).toBe('true');
      expect(
        portalRoot!.querySelector(
          '[data-web-shell-mobile-add-menu-scroll-fade]',
        ),
      ).not.toBeNull();

      const scrollEl = portalRoot!.querySelector<HTMLElement>(
        '[data-web-shell-mobile-add-menu-scroll]',
      )!;
      scrollTop = 320;
      act(() => {
        scrollEl.dispatchEvent(new Event('scroll'));
      });
      expect(
        portalRoot!.querySelector(
          '[data-web-shell-mobile-add-menu-scroll-fade]',
        ),
      ).toBeNull();
      expect(
        portalRoot!.querySelector(
          '[data-web-shell-mobile-add-menu-scroll-more]',
        ),
      ).toBeNull();

      scrollTop = 100;
      act(() => {
        scrollEl.dispatchEvent(new Event('scroll'));
      });
      expect(
        portalRoot!.querySelector(
          '[data-web-shell-mobile-add-menu-scroll-fade]',
        ),
      ).not.toBeNull();
    } finally {
      if (origClientHeight) {
        Object.defineProperty(
          HTMLElement.prototype,
          'clientHeight',
          origClientHeight,
        );
      } else {
        delete (HTMLElement.prototype as { clientHeight?: unknown })
          .clientHeight;
      }
      if (origScrollHeight) {
        Object.defineProperty(
          HTMLElement.prototype,
          'scrollHeight',
          origScrollHeight,
        );
      } else {
        delete (HTMLElement.prototype as { scrollHeight?: unknown })
          .scrollHeight;
      }
      if (origScrollTop) {
        Object.defineProperty(
          HTMLElement.prototype,
          'scrollTop',
          origScrollTop,
        );
      } else {
        delete (HTMLElement.prototype as { scrollTop?: unknown }).scrollTop;
      }
    }
  });
});
