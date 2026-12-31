/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import { SearchDialogShell } from './SearchDialogShell';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let portal: HTMLDivElement;
let trigger: HTMLButtonElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  portal = document.createElement('div');
  trigger = document.createElement('button');
  trigger.textContent = 'Search';
  document.body.append(container, portal, trigger);
  trigger.focus();
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  portal.remove();
  trigger.remove();
});

function input() {
  return portal.querySelector<HTMLInputElement>('input')!;
}

async function renderShell(
  overrides: Partial<Parameters<typeof SearchDialogShell>[0]> = {},
) {
  const props = {
    query: '',
    onQueryChange: vi.fn(),
    onClose: vi.fn(),
    restoreFocus: trigger,
    children: <div data-testid="body">Results</div>,
    ...overrides,
  };
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portal}>
          <SearchDialogShell {...props} />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
  });
  return props;
}

async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input(), value);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
}

it('portals with the drawer-guard markers and auto-focuses the input', async () => {
  await renderShell();
  const content = portal.querySelector('[data-web-shell-dialog]')!;
  expect(content).not.toBeNull();
  expect(content.hasAttribute('data-keyboard-scope')).toBe(true);
  expect(document.activeElement).toBe(input());
  expect(portal.querySelector('[data-testid="body"]')).not.toBeNull();
});

it('forwards query changes and the listbox aria wiring', async () => {
  const props = await renderShell({
    inputAriaControls: 'list-id',
    inputActiveDescendant: 'list-id-0',
  });
  expect(input().getAttribute('aria-controls')).toBe('list-id');
  expect(input().getAttribute('aria-activedescendant')).toBe('list-id-0');
  await type('hello');
  expect(props.onQueryChange).toHaveBeenCalledWith('hello');
});

it('toggles the header spinner and footer navigate hints', async () => {
  await renderShell({ loading: true, showNavigateHints: true });
  expect(portal.querySelector('.animate-spin')).not.toBeNull();
  expect(portal.textContent).toContain('Navigate');
  expect(portal.textContent).toContain('Open');

  await renderShell({ loading: false, showNavigateHints: false });
  expect(portal.querySelector('.animate-spin')).toBeNull();
  expect(portal.textContent).not.toContain('Navigate');
});

it('renders the status region between the header and the body', async () => {
  await renderShell({
    statusRegion: <div data-testid="status">Progress</div>,
  });
  const status = portal.querySelector('[data-testid="status"]')!;
  const body = portal.querySelector('[data-testid="body"]')!;
  expect(
    status.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});

it('closes through the close button and restores focus to the trigger', async () => {
  const props = await renderShell({ onClose: vi.fn(() => root.render(null)) });
  expect(document.activeElement).toBe(input());
  const close = portal.querySelector<HTMLButtonElement>(
    'button[aria-label="close"]',
  )!;
  await act(async () => close.click());
  expect(props.onClose).toHaveBeenCalledOnce();
  expect(input()).toBeNull();
  await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
});

it('skips restoring focus when shouldRestoreFocus returns false', async () => {
  const props = await renderShell({
    onClose: vi.fn(() => root.render(null)),
    shouldRestoreFocus: () => false,
  });
  const close = portal.querySelector<HTMLButtonElement>(
    'button[aria-label="close"]',
  )!;
  await act(async () => close.click());
  expect(props.onClose).toHaveBeenCalledOnce();
  expect(input()).toBeNull();
  await vi.waitFor(() => expect(document.activeElement).not.toBe(trigger));
});

it('keeps a composing Escape from dismissing the dialog', async () => {
  const props = await renderShell();
  await act(async () => {
    input().dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(props.onClose).not.toHaveBeenCalled();
});

it('supports a controlled query without owning the result list', async () => {
  function Host() {
    const [query, setQuery] = useState('');
    return (
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portal}>
          <SearchDialogShell
            query={query}
            onQueryChange={setQuery}
            onClose={() => {}}
            restoreFocus={trigger}
          >
            <div data-testid="custom">{query || 'empty'}</div>
          </SearchDialogShell>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>
    );
  }
  await act(async () => root.render(<Host />));
  await type('abc');
  expect(portal.querySelector('[data-testid="custom"]')?.textContent).toBe(
    'abc',
  );
});
