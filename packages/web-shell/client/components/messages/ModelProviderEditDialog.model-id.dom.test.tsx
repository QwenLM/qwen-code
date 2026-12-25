/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonModelConfiguration } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import {
  ModelManagementSection,
  type ModelManagementProps,
} from './ModelManagementSection';

let container: HTMLDivElement;
let root: Root | null = null;

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function renderSection(overrides: Partial<ModelManagementProps> = {}) {
  const props: ModelManagementProps = {
    providers: [],
    configurations: [],
    currentModelId: undefined,
    loading: false,
    error: undefined,
    busy: false,
    onSelectModel: vi.fn(),
    onDeleteModel: vi.fn(),
    onAddModel: vi.fn(),
    ...overrides,
  };
  act(() => {
    if (!root) root = createRoot(container);
    root.render(
      <I18nProvider language="en">
        <ModelManagementSection {...props} />
      </I18nProvider>,
    );
  });
  return { props };
}

function openProviderConfiguration(name: string): HTMLElement {
  const trigger = container.querySelector<HTMLButtonElement>(
    `[aria-label="Model actions · ${name}"]`,
  );
  if (!trigger) throw new Error(`Missing actions trigger for ${name}`);
  act(() => {
    trigger.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
  });
  const item = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((el) => el.textContent?.trim() === 'Provider configuration');
  if (!item) throw new Error('Missing Provider configuration menu item');
  act(() => item.click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
  if (!dialog) throw new Error('Provider configuration dialog did not open');
  return dialog;
}

function buttonByText(rootEl: ParentNode, text: string): HTMLButtonElement {
  const match = Array.from(
    rootEl.querySelectorAll<HTMLButtonElement>('button'),
  ).find((btn) => btn.textContent?.trim() === text);
  if (!match) throw new Error(`Button "${text}" not found`);
  return match;
}

function modelIdInput(dialog: HTMLElement): HTMLInputElement {
  const label = Array.from(dialog.querySelectorAll('label')).find(
    (el) => el.textContent?.trim() === 'Model ID',
  );
  if (!label) throw new Error('Model ID label not found');
  const htmlFor = label.getAttribute('for');
  const input = htmlFor
    ? (document.getElementById(htmlFor) as HTMLInputElement | null)
    : null;
  if (!input || !dialog.contains(input)) {
    throw new Error('Model ID input not found');
  }
  return input;
}

function submitDisabled(dialog: HTMLElement): boolean {
  return dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!
    .disabled;
}

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
});

describe('ModelProviderEditDialog modelId editing', () => {
  it('submits modelId, name, and baseUrl edits and stays anchored on the updated key and modelId', async () => {
    const initial: DaemonModelConfiguration = {
      key: 'id-key-1',
      authType: 'openai',
      modelId: 'gpt-4o',
      name: 'GPT-4o',
      baseUrl: 'https://old.example.com/v1',
      purpose: 'chat',
      canEditContextWindow: true,
    };
    const updated: DaemonModelConfiguration = {
      ...initial,
      key: 'id-key-2',
      modelId: 'gpt-4.1',
      name: 'GPT-4.1',
      baseUrl: 'https://new.example.com/v1',
    };
    const onUpdateConfiguration = vi.fn(async () => {
      renderSection({ configurations: [updated], onUpdateConfiguration });
      return { updated: true as const, key: 'id-key-2', requiresRestart: true };
    });
    renderSection({ configurations: [initial], onUpdateConfiguration });

    const dialog = openProviderConfiguration('GPT-4o');
    act(() => buttonByText(dialog, 'Edit configuration').click());

    expect(modelIdInput(dialog).value).toBe('gpt-4o');
    expect(submitDisabled(dialog)).toBe(false);

    setInputValue(modelIdInput(dialog), '  gpt-4.1  ');
    setInputValue(
      dialog.querySelector<HTMLInputElement>('input[placeholder="gpt-4o"]')!,
      'GPT-4.1',
    );
    setInputValue(
      dialog.querySelector<HTMLInputElement>('input[type="url"]')!,
      'https://new.example.com/v1',
    );
    expect(submitDisabled(dialog)).toBe(false);

    await act(async () => {
      dialog
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });

    expect(onUpdateConfiguration).toHaveBeenCalledExactlyOnceWith('id-key-1', {
      modelId: 'gpt-4.1',
      name: 'GPT-4.1',
      baseUrl: 'https://new.example.com/v1',
    });

    const settled = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(settled.querySelector('form')).toBeNull();
    expect(settled.textContent).toContain('gpt-4.1');
    expect(settled.textContent).toContain('GPT-4.1');
  });

  it('validates empty, over-length, and control-character modelId values inline and guards connection testing', () => {
    const config: DaemonModelConfiguration = {
      key: 'val-key-1',
      authType: 'openai',
      modelId: 'gpt-4o',
      name: 'GPT-4o',
      baseUrl: 'https://api.example.com/v1',
      purpose: 'chat',
      canEditContextWindow: true,
    };
    const onUpdateConfiguration = vi.fn();
    const onTestConnection = vi.fn();
    renderSection({
      configurations: [config],
      onUpdateConfiguration,
      onTestConnection,
    });

    const dialog = openProviderConfiguration('GPT-4o');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    const input = modelIdInput(dialog);

    setInputValue(input, '   ');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(dialog.textContent).toContain('Model ID cannot be empty.');
    expect(submitDisabled(dialog)).toBe(true);

    setInputValue(input, 'a'.repeat(257));
    expect(dialog.textContent).toContain(
      'Model ID cannot exceed 256 characters.',
    );
    expect(submitDisabled(dialog)).toBe(true);

    setInputValue(input, 'bad\0id');
    expect(dialog.textContent).toContain(
      'Model ID cannot contain control characters.',
    );
    expect(submitDisabled(dialog)).toBe(true);

    setInputValue(input, 'gpt-4.1-mini');
    expect(input.getAttribute('aria-invalid')).toBe('false');
    expect(submitDisabled(dialog)).toBe(false);
    expect(buttonByText(dialog, 'Test connection').disabled).toBe(true);
    expect(dialog.textContent).toContain(
      'Save changes before testing connection.',
    );
  });

  it('disables modelId editing for qwen-subscription while preserving display name editing', async () => {
    const subConfig: DaemonModelConfiguration = {
      key: 'sub-key-1',
      authType: 'qwen-subscription',
      modelId: 'qwen-image-3.0',
      name: 'Qwen Image',
      purpose: 'image',
      canEditContextWindow: true,
    };
    const onUpdateConfiguration = vi.fn().mockResolvedValue({
      updated: true as const,
      key: 'sub-key-1',
      requiresRestart: true,
    });
    renderSection({ configurations: [subConfig], onUpdateConfiguration });

    const dialog = openProviderConfiguration('Qwen Image');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    expect(modelIdInput(dialog).disabled).toBe(true);

    setInputValue(
      dialog.querySelector<HTMLInputElement>(
        'input[placeholder="qwen-image-3.0"]',
      )!,
      'Qwen Image Custom',
    );
    await act(async () => {
      dialog
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(onUpdateConfiguration).toHaveBeenCalledExactlyOnceWith('sub-key-1', {
      name: 'Qwen Image Custom',
    });
  });

  it('preserves an unsaved modelId edit across external route rotation rebase', () => {
    const initial: DaemonModelConfiguration = {
      key: 'rebase-1',
      authType: 'openai',
      modelId: 'gpt-4o',
      name: 'GPT-4o',
      baseUrl: 'https://before.example.com/v1',
      purpose: 'chat',
      canEditContextWindow: true,
    };
    const rotated: DaemonModelConfiguration = {
      ...initial,
      key: 'rebase-2',
      baseUrl: 'https://external.example.com/v1',
    };
    const onUpdateConfiguration = vi.fn();
    renderSection({ configurations: [initial], onUpdateConfiguration });

    const dialog = openProviderConfiguration('GPT-4o');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    setInputValue(modelIdInput(dialog), 'gpt-4o-custom');

    renderSection({ configurations: [rotated], onUpdateConfiguration });
    const openDialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(modelIdInput(openDialog).value).toBe('gpt-4o-custom');
    expect(
      openDialog.querySelector<HTMLInputElement>('input[type="url"]')?.value,
    ).toBe('https://external.example.com/v1');
  });
});
