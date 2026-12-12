// @vitest-environment jsdom

import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebShellPortalRootContext } from '../../portalRoot';
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  DrawerTrigger,
} from './drawer';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let container: HTMLDivElement | undefined;
let portalRoot: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  portalRoot?.remove();
  root = undefined;
  container = undefined;
  portalRoot = undefined;
});

describe('Drawer non-modal mode', () => {
  it('forwards refs, portals through useWebShellPortalRoot, and leaves sibling controls accessible without aria-hidden', async () => {
    container = document.createElement('div');
    portalRoot = document.createElement('div');
    document.body.appendChild(container);
    document.body.appendChild(portalRoot);
    root = createRoot(container);

    const triggerRef = createRef<HTMLButtonElement>();
    const contentRef = createRef<HTMLDivElement>();
    const titleRef = createRef<HTMLHeadingElement>();
    const descriptionRef = createRef<HTMLParagraphElement>();
    const closeRef = createRef<HTMLButtonElement>();

    await act(async () => {
      root!.render(
        <WebShellPortalRootContext.Provider value={portalRoot!}>
          <div data-testid="app-shell">
            <button type="button" data-testid="adjacent-control">
              Adjacent
            </button>
            <Drawer modal={false} open onOpenChange={() => {}}>
              <DrawerTrigger ref={triggerRef} asChild>
                <button type="button">Open</button>
              </DrawerTrigger>
              <DrawerContent ref={contentRef} data-testid="non-modal-sheet">
                <DrawerTitle ref={titleRef}>Sheet title</DrawerTitle>
                <DrawerDescription ref={descriptionRef}>
                  Sheet description
                </DrawerDescription>
                <DrawerClose ref={closeRef} asChild>
                  <button type="button">Close</button>
                </DrawerClose>
              </DrawerContent>
            </Drawer>
          </div>
        </WebShellPortalRootContext.Provider>,
      );
    });

    expect(triggerRef.current).toBeInstanceOf(HTMLButtonElement);
    expect(contentRef.current).toBeInstanceOf(HTMLDivElement);
    expect(titleRef.current).toBeInstanceOf(HTMLHeadingElement);
    expect(descriptionRef.current).toBeInstanceOf(HTMLParagraphElement);
    expect(closeRef.current).toBeInstanceOf(HTMLButtonElement);

    const sheet = portalRoot.querySelector('[data-testid="non-modal-sheet"]');
    expect(sheet).not.toBeNull();
    expect(portalRoot.contains(contentRef.current)).toBe(true);

    // Unlike vaul's modal DialogContentModal, non-modal Drawer must not mark
    // the app shell aria-hidden or lock body pointer events.
    const appShell = container.querySelector('[data-testid="app-shell"]')!;
    expect(appShell.getAttribute('aria-hidden')).toBeNull();
    expect(
      container
        .querySelector('[data-testid="adjacent-control"]')!
        .closest('[aria-hidden="true"]'),
    ).toBeNull();
  });

  it('defaults modal vaul drawers to noBodyStyles so iOS Safari does not pin document.body', async () => {
    container = document.createElement('div');
    portalRoot = document.createElement('div');
    document.body.appendChild(container);
    document.body.appendChild(portalRoot);
    root = createRoot(container);

    const ua = vi
      .spyOn(window.navigator, 'userAgent', 'get')
      .mockReturnValue(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
      );
    try {
      await act(async () => {
        root!.render(
          <WebShellPortalRootContext.Provider value={portalRoot!}>
            <Drawer>
              <DrawerTrigger asChild>
                <button type="button" data-testid="open-modal-vaul-sheet">
                  Open
                </button>
              </DrawerTrigger>
              <DrawerContent data-testid="modal-vaul-sheet">
                <DrawerTitle>Modal sheet</DrawerTitle>
              </DrawerContent>
            </Drawer>
          </WebShellPortalRootContext.Provider>,
        );
      });
      await act(async () => {
        container!
          .querySelector<HTMLButtonElement>(
            '[data-testid="open-modal-vaul-sheet"]',
          )!
          .click();
      });
      expect(
        portalRoot.querySelector('[data-testid="modal-vaul-sheet"]'),
      ).not.toBeNull();
      expect(document.body.style.position).not.toBe('fixed');
      expect(document.body.style.height).not.toBe('auto');
    } finally {
      ua.mockRestore();
      document.body.style.position = '';
      document.body.style.height = '';
    }
  });
});
