/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MODEL_SHEET_QUERY } from '../hooks/useIsTouchComposer';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import { ChatEditor } from './ChatEditor';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const mounted: Array<{
  root: Root;
  container: HTMLDivElement;
  portal: HTMLDivElement;
}> = [];

function stubMobileSheetMedia(matches: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: matches && query === MODEL_SHEET_QUERY,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

function renderEditor(
  props: Partial<ComponentProps<typeof ChatEditor>>,
  existing?: { root: Root; container: HTMLDivElement; portal: HTMLDivElement },
) {
  const entry =
    existing ??
    (() => {
      const container = document.createElement('div');
      container.dataset.webShellRoot = '';
      const portal = document.createElement('div');
      portal.dataset.webShellPortalRoot = '';
      document.body.append(container, portal);
      const root = createRoot(container);
      const created = { root, container, portal };
      mounted.push(created);
      return created;
    })();
  act(() => {
    entry.root.render(
      <WebShellPortalRootContext.Provider value={entry.portal}>
        <I18nProvider language="en">
          <ChatEditor
            onSubmit={() => undefined}
            commands={[]}
            showChatWidthToggle={false}
            currentMode="default"
            currentModel="qwen"
            visibleToolbarActions={['approvalMode']}
            availableModes={['default', 'auto-edit']}
            {...props}
          />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    );
  });
  return entry;
}

afterEach(() => {
  for (const { root, container, portal } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
    portal.remove();
  }
  vi.unstubAllGlobals();
});

describe('ChatEditor approvalMenuAction', () => {
  it('renders in the desktop mode popover, closes with focus handoff on click, and stays reachable when mode switching is disabled', async () => {
    stubMobileSheetMedia(false);
    const onSelectMode = vi.fn();
    const onOpenRules = vi.fn();
    const entry = renderEditor({
      onSelectMode,
      approvalMenuAction: {
        label: 'Permission rules',
        badge: 3,
        onSelect: onOpenRules,
      },
    });
    const modeBtn = entry.container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-button]',
    )!;
    act(() => modeBtn.click());

    const popover = entry.portal.querySelector<HTMLElement>(
      '[data-web-shell-mode-popover]',
    )!;
    expect(popover).not.toBeNull();
    const actionBtn = popover.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-footer-action]',
    )!;
    expect(actionBtn).not.toBeNull();
    expect(actionBtn.textContent).toContain('Permission rules');
    expect(actionBtn.textContent).toContain('3');
    expect(actionBtn.disabled).toBe(false);

    const modeFocus = vi.spyOn(modeBtn, 'focus');
    await act(async () => {
      actionBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(onOpenRules).toHaveBeenCalledOnce();
    expect(
      entry.portal.querySelector('[data-web-shell-mode-popover]'),
    ).toBeNull();
    expect(modeFocus).not.toHaveBeenCalled();

    // Live turn: mode switching works while the footer action is disabled.
    renderEditor(
      {
        onSelectMode,
        approvalMenuAction: {
          label: 'Permission rules',
          disabled: true,
          onSelect: onOpenRules,
        },
      },
      entry,
    );
    expect(modeBtn.disabled).toBe(false);
    act(() => modeBtn.click());
    const disabledAction = entry.portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-footer-action]',
    )!;
    expect(disabledAction.disabled).toBe(true);
    act(() =>
      entry.portal
        .querySelectorAll<HTMLButtonElement>(
          '[data-web-shell-mode-popover] [data-model-id]',
        )[1]!
        .click(),
    );
    expect(onSelectMode).toHaveBeenCalledWith('auto-edit');

    // Locked mode switching with enabled footer action: trigger stays enabled,
    // mode rows are disabled without unavailable-model chrome, footer action works.
    onSelectMode.mockClear();
    onOpenRules.mockClear();
    renderEditor(
      {
        modeControlsDisabled: true,
        onSelectMode,
        approvalMenuAction: {
          label: 'Permission rules',
          disabled: false,
          onSelect: onOpenRules,
        },
      },
      entry,
    );
    expect(modeBtn.disabled).toBe(false);
    act(() => modeBtn.click());
    const lockedRows = entry.portal.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-mode-popover] [data-model-id]',
    );
    expect(lockedRows).toHaveLength(2);
    expect(lockedRows[0]!.getAttribute('aria-disabled')).toBe('true');
    expect(
      lockedRows[0]!.hasAttribute('data-web-shell-unavailable-model'),
    ).toBe(false);
    act(() => lockedRows[1]!.click());
    expect(onSelectMode).not.toHaveBeenCalled();
    act(() =>
      entry.portal
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-mode-footer-action]',
        )!
        .click(),
    );
    expect(onOpenRules).toHaveBeenCalledOnce();
    expect(
      entry.portal.querySelector('[data-web-shell-mode-popover]'),
    ).toBeNull();
  });

  it('closes the mobile approval mode sheet and hands off focus when tapped', async () => {
    stubMobileSheetMedia(true);
    const onOpenRules = vi.fn();
    const entry = renderEditor({
      approvalMenuAction: {
        label: 'Permission rules',
        badge: 2,
        onSelect: onOpenRules,
      },
    });
    const modeBtn = entry.container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-button]',
    )!;
    await act(async () => {
      modeBtn.click();
      await Promise.resolve();
    });
    const sheet = entry.portal.querySelector<HTMLElement>(
      '[data-web-shell-mode-sheet]',
    )!;
    expect(sheet).not.toBeNull();
    const actionBtn = sheet.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-footer-action]',
    )!;
    expect(actionBtn).not.toBeNull();
    expect(actionBtn.textContent).toContain('Permission rules');
    expect(actionBtn.textContent).toContain('2');

    const modeFocus = vi.spyOn(modeBtn, 'focus');
    await act(async () => {
      actionBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(onOpenRules).toHaveBeenCalledOnce();
    expect(
      entry.portal.querySelector('[data-web-shell-mode-sheet]'),
    ).toBeNull();
    expect(modeFocus).not.toHaveBeenCalled();
  });
});
