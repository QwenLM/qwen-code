/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCommandPaletteShortcut } from './use-command-palette-shortcut';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function Harness({
  open = false,
  disabled = false,
  onOpen,
  onClose,
}: {
  open?: boolean;
  disabled?: boolean;
  onOpen: (trigger: HTMLElement | null) => void;
  onClose: () => void;
}) {
  useCommandPaletteShortcut({
    enabled: true,
    open,
    disabled,
    onOpen,
    onClose,
  });
  return <div data-testid="shortcut-host" />;
}

let root: Root;
let container: HTMLDivElement;
let appended: HTMLElement[] = [];

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  for (const node of appended) node.remove();
  appended = [];
});

async function renderHarness(overrides: {
  open?: boolean;
  disabled?: boolean;
}) {
  const onOpen = vi.fn();
  const onClose = vi.fn();
  await act(async () =>
    root.render(<Harness {...overrides} onOpen={onOpen} onClose={onClose} />),
  );
  return { onOpen, onClose };
}

async function press(
  init: KeyboardEventInit = {},
  target: EventTarget = window,
) {
  const event = new KeyboardEvent('keydown', {
    key: 'k',
    code: 'KeyK',
    bubbles: true,
    composed: true,
    cancelable: true,
    ...init,
  });
  await act(async () => target.dispatchEvent(event));
  return event;
}

describe('useCommandPaletteShortcut guards', () => {
  it.each([
    ['repeat', { ctrlKey: true, repeat: true }],
    ['composition start', { ctrlKey: true, isComposing: true }],
    ['IME keyCode 229', { ctrlKey: true, keyCode: 229 }],
    ['alt modifier', { ctrlKey: true, altKey: true }],
    ['shift modifier', { metaKey: true, shiftKey: true }],
  ])('ignores %s', async (_name, init) => {
    const { onOpen } = await renderHarness({});
    await press(init);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('opens on Ctrl+K and Meta+K', async () => {
    const { onOpen } = await renderHarness({});
    await press({ ctrlKey: true });
    await press({ metaKey: true });
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it('closes and consumes the shortcut when already open', async () => {
    const { onOpen, onClose } = await renderHarness({ open: true });
    const event = await press({ ctrlKey: true });
    expect(onClose).toHaveBeenCalledOnce();
    expect(onOpen).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
  });

  it('records the focused element inside a shadow root instead of its host', async () => {
    const { onOpen } = await renderHarness({});
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const trigger = document.createElement('button');
    trigger.textContent = 'Composer';
    shadow.append(trigger);
    document.body.append(host);
    appended.push(host);
    trigger.focus();
    expect(shadow.activeElement).toBe(trigger);

    await press({ ctrlKey: true }, trigger);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(trigger);
  });

  it('allows Ctrl+K from ordinary buttons and switches in a keyboard scope but not editable controls', async () => {
    const { onOpen } = await renderHarness({});
    const scope = document.createElement('div');
    scope.setAttribute('data-keyboard-scope', '');
    const category = document.createElement('button');
    category.textContent = 'UI';
    const toggle = document.createElement('button');
    toggle.setAttribute('role', 'switch');
    const field = document.createElement('input');
    field.type = 'text';
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    editable.tabIndex = 0;
    scope.append(category, toggle, field, editable);
    document.body.append(scope);
    appended.push(scope);

    category.focus();
    await press({ ctrlKey: true }, category);
    expect(onOpen).toHaveBeenLastCalledWith(category);

    toggle.focus();
    await press({ ctrlKey: true }, toggle);
    expect(onOpen).toHaveBeenLastCalledWith(toggle);

    field.focus();
    await press({ ctrlKey: true }, field);
    expect(onOpen).toHaveBeenCalledTimes(2);

    editable.focus();
    await press({ ctrlKey: true }, editable);
    expect(onOpen).toHaveBeenCalledTimes(2);
  });
});
