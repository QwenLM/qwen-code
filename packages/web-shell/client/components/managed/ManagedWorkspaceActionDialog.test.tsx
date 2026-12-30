/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedWorkspaceActionDialog } from './ManagedWorkspaceActionDialog';

async function mountRename(
  rename: (name: string) => Promise<void>,
  onClose = vi.fn(),
) {
  const root = createRoot(document.createElement('div'));
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <ManagedWorkspaceActionDialog
          action="rename"
          workspaceId="workspace-1"
          label="Before"
          rename={rename}
          onClose={onClose}
          restoreFocus={vi.fn()}
        />
      </I18nProvider>,
    ),
  );
  return { root, onClose };
}

it('ignores IME composition Escape and Enter while closing on plain Escape', async () => {
  const rename = vi.fn().mockResolvedValue(undefined);
  const { root, onClose } = await mountRename(rename);
  try {
    const input = document.querySelector('input')!;
    expect(input).not.toBeNull();
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      const enter = new KeyboardEvent('keydown', {
        key: 'Enter',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(enter, 'keyCode', { value: 229 });
      input.dispatchEvent(enter);
    });
    expect(rename).not.toHaveBeenCalled();

    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it('submits rename only once for same-tick duplicate triggers', async () => {
  let release!: () => void;
  const rename = vi.fn(
    () => new Promise<void>((resolve) => (release = () => resolve())),
  );
  const { root, onClose } = await mountRename(rename);
  try {
    const input = document.querySelector('input')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      setter.call(input, 'After');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const form = document.querySelector('form')!;
    const submitEvent = () =>
      new Event('submit', { bubbles: true, cancelable: true });
    await act(async () => {
      form.dispatchEvent(submitEvent());
      form.dispatchEvent(submitEvent());
    });
    expect(rename).toHaveBeenCalledTimes(1);
    await act(async () => release());
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});
