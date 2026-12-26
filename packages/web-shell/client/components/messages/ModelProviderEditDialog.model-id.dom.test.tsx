/**
 * @license
 * Copyright 2026 Qwen Team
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

    setInputValue(input, 'a'.repeat(256));
    expect(input.getAttribute('aria-invalid')).toBe('false');
    expect(submitDisabled(dialog)).toBe(false);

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

  it('rejects reserved, provider-qualified, and comma modelId values inline', () => {
    const config: DaemonModelConfiguration = {
      key: 'bare-key-1',
      authType: 'openai',
      modelId: 'gpt-4o',
      name: 'GPT-4o',
      baseUrl: 'https://api.example.com/v1',
      purpose: 'chat',
      canEditContextWindow: true,
    };
    renderSection({ configurations: [config], onUpdateConfiguration: vi.fn() });
    const dialog = openProviderConfiguration('GPT-4o');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    const input = modelIdInput(dialog);
    for (const bad of [
      'fast',
      'inherit',
      'openai:gpt-4',
      'gpt-4,mini',
      '__proto__',
      'constructor',
      'prototype',
    ]) {
      setInputValue(input, bad);
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect(submitDisabled(dialog)).toBe(true);
    }
    for (const good of ['gpt-4o:online', 'openrouter/qwen3-coder:free']) {
      setInputValue(input, good);
      expect(input.getAttribute('aria-invalid')).toBe('false');
      expect(submitDisabled(dialog)).toBe(false);
    }
  });

  it('explains why the Model ID field is disabled for a subscription model', () => {
    const subConfig: DaemonModelConfiguration = {
      key: 'sub-hint-1',
      authType: 'qwen-subscription',
      modelId: 'qwen-image-3.0',
      name: 'Qwen Image',
      purpose: 'image',
      canEditContextWindow: true,
    };
    renderSection({
      configurations: [subConfig],
      onUpdateConfiguration: vi.fn(),
    });
    const dialog = openProviderConfiguration('Qwen Image');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    const input = modelIdInput(dialog);
    expect(input.disabled).toBe(true);
    expect(dialog.textContent).toContain(
      'Model ID cannot be changed for Qwen subscription models.',
    );
    const describedBy = input.getAttribute('aria-describedby') ?? '';
    const hintId = describedBy
      .split(' ')
      .find((id) => id.endsWith('-model-id-locked'));
    expect(hintId).toBeDefined();
    expect(document.getElementById(hintId!)?.textContent).toContain(
      'Model ID cannot be changed for Qwen subscription models.',
    );
  });

  it.each(['other', 'old'])(
    'keeps a deleted row draft off the surviving %s model',
    (modelId) => {
      const initial: DaemonModelConfiguration = {
        key: 'a',
        authType: 'openai',
        modelId: 'old',
        name: 'First',
        baseUrl: 'https://a.example/v1',
        purpose: 'chat',
        canEditContextWindow: true,
      };
      const sibling = {
        ...initial,
        key: 'b',
        modelId,
        name: 'Second',
        baseUrl: modelId === 'old' ? 'https://b.example/v1' : initial.baseUrl,
      };
      const onUpdateConfiguration = vi.fn();
      renderSection({
        configurations: modelId === 'old' ? [initial] : [initial, sibling],
        onUpdateConfiguration,
      });
      const dialog = openProviderConfiguration('First');
      act(() => buttonByText(dialog, 'Edit configuration').click());
      const url = dialog.querySelector<HTMLInputElement>('input[type="url"]')!;
      setInputValue(url, 'https://edited.example/v1');
      renderSection({
        configurations: [initial, sibling],
        onUpdateConfiguration,
      });
      renderSection({ configurations: [sibling], onUpdateConfiguration });

      expect(url.value).toBe('https://edited.example/v1');
      expect(dialog.textContent).toMatch(/model catalog changed/i);
      expect(submitDisabled(dialog)).toBe(true);
      act(() => {
        dialog
          .querySelector('form')!
          .dispatchEvent(
            new Event('submit', { bubbles: true, cancelable: true }),
          );
      });
      expect(onUpdateConfiguration).not.toHaveBeenCalled();
      renderSection({
        configurations: [initial, sibling],
        onUpdateConfiguration,
      });
      expect(submitDisabled(dialog)).toBe(false);
    },
  );

  it('allows a display name edit on a legacy reserved id', async () => {
    const initial: DaemonModelConfiguration = {
      key: 'legacy',
      authType: 'openai',
      modelId: 'fast',
      name: 'Legacy',
      purpose: 'chat',
      canEditContextWindow: true,
    };
    const onUpdateConfiguration = vi.fn(async () => ({
      updated: true as const,
      requiresRestart: true,
    }));
    renderSection({ configurations: [initial], onUpdateConfiguration });
    const dialog = openProviderConfiguration('Legacy');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    setInputValue(
      dialog.querySelector<HTMLInputElement>('input[placeholder="fast"]')!,
      'Renamed',
    );
    expect(submitDisabled(dialog)).toBe(false);
    await act(async () => {
      dialog
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(onUpdateConfiguration).toHaveBeenCalledExactlyOnceWith('legacy', {
      name: 'Renamed',
    });
  });

  it('follows an external modelId rename and preserves a typed name draft', () => {
    const initial: DaemonModelConfiguration = {
      key: 'ren-1',
      authType: 'openai',
      modelId: 'gpt-4o',
      name: 'GPT-4o',
      baseUrl: 'https://before.example.com/v1',
      purpose: 'chat',
      canEditContextWindow: true,
    };
    const rotated: DaemonModelConfiguration = {
      ...initial,
      key: 'ren-2',
      modelId: 'gpt-4.1',
    };
    const onUpdateConfiguration = vi.fn();
    renderSection({ configurations: [initial], onUpdateConfiguration });
    const dialog = openProviderConfiguration('GPT-4o');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    const nameInput = dialog.querySelector<HTMLInputElement>(
      'input[placeholder="gpt-4o"]',
    )!;
    setInputValue(nameInput, 'My GPT');

    renderSection({ configurations: [rotated], onUpdateConfiguration });
    const openDialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(openDialog.querySelector('form')).not.toBeNull();
    expect(modelIdInput(openDialog).value).toBe('gpt-4.1');
    const rebasedName = openDialog.querySelector<HTMLInputElement>(
      'input[placeholder="gpt-4.1"]',
    );
    expect(rebasedName?.value).toBe('My GPT');
  });

  it('keeps a deleted row draft off a different default-endpoint row in the same refresh', () => {
    const initial: DaemonModelConfiguration = {
      key: 'def-1',
      authType: 'openai',
      modelId: 'gpt-4o',
      name: 'Default',
      purpose: 'chat',
      canEditContextWindow: true,
    };
    const replacement: DaemonModelConfiguration = {
      ...initial,
      key: 'def-2',
      modelId: 'gpt-4.1',
      name: 'Replacement',
    };
    const onUpdateConfiguration = vi.fn();
    renderSection({ configurations: [initial], onUpdateConfiguration });
    const dialog = openProviderConfiguration('Default');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    const name = dialog.querySelector<HTMLInputElement>(
      'input[placeholder="gpt-4o"]',
    )!;
    setInputValue(name, 'My Draft');
    renderSection({ configurations: [replacement], onUpdateConfiguration });
    const openDialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(openDialog.textContent).toMatch(/model catalog changed/i);
    expect(submitDisabled(openDialog)).toBe(true);
    expect(
      openDialog.querySelector<HTMLInputElement>('input[placeholder="gpt-4o"]')
        ?.value,
    ).toBe('My Draft');
    act(() => {
      openDialog
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(onUpdateConfiguration).not.toHaveBeenCalled();
  });

  it('follows an external wireApi change within the OpenAI family and keeps the draft', () => {
    const initial: DaemonModelConfiguration = {
      key: 'wire-1',
      authType: 'openai',
      modelId: 'gpt-4o',
      name: 'GPT-4o',
      baseUrl: 'https://before.example/v1',
      wireApi: 'chat-completions',
      purpose: 'chat',
      canEditContextWindow: true,
    };
    const rotated: DaemonModelConfiguration = {
      ...initial,
      key: 'wire-2',
      authType: 'openai-responses',
      wireApi: 'responses',
    };
    const onUpdateConfiguration = vi.fn();
    renderSection({ configurations: [initial], onUpdateConfiguration });
    const dialog = openProviderConfiguration('GPT-4o');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    const name = dialog.querySelector<HTMLInputElement>(
      'input[placeholder="gpt-4o"]',
    )!;
    setInputValue(name, 'My GPT');
    renderSection({ configurations: [rotated], onUpdateConfiguration });
    const openDialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(openDialog.querySelector('form')).not.toBeNull();
    expect(modelIdInput(openDialog).value).toBe('gpt-4o');
    expect(
      openDialog.querySelector<HTMLInputElement>('input[placeholder="gpt-4o"]')
        ?.value,
    ).toBe('My GPT');
    expect(submitDisabled(openDialog)).toBe(false);
  });

  it('keeps a deleted row draft off a sibling that rotates while stale', () => {
    const first: DaemonModelConfiguration = {
      key: 'sib-a',
      authType: 'openai',
      modelId: 'shared',
      name: 'First',
      baseUrl: 'https://a.example/v1',
      purpose: 'chat',
      canEditContextWindow: true,
    };
    const second: DaemonModelConfiguration = {
      ...first,
      key: 'sib-b',
      name: 'Second',
      baseUrl: 'https://b.example/v1',
    };
    const onUpdateConfiguration = vi.fn();
    renderSection({ configurations: [first, second], onUpdateConfiguration });
    const dialog = openProviderConfiguration('First');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    const url = dialog.querySelector<HTMLInputElement>('input[type="url"]')!;
    setInputValue(url, 'https://edited.example/v1');
    renderSection({ configurations: [second], onUpdateConfiguration });
    renderSection({
      configurations: [
        { ...second, key: 'sib-b2', baseUrl: 'https://b2.example/v1' },
      ],
      onUpdateConfiguration,
    });
    expect(url.value).toBe('https://edited.example/v1');
    expect(dialog.textContent).toMatch(/model catalog changed/i);
    expect(submitDisabled(dialog)).toBe(true);
    act(() => {
      dialog
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(onUpdateConfiguration).not.toHaveBeenCalled();
  });

  it('keeps a deleted row draft off a sibling that rotates in the same refresh', () => {
    const first: DaemonModelConfiguration = {
      key: 'same-a',
      authType: 'openai',
      modelId: 'shared',
      name: 'First',
      baseUrl: 'https://a.example/v1',
      purpose: 'chat',
      canEditContextWindow: true,
    };
    const second: DaemonModelConfiguration = {
      ...first,
      key: 'same-b',
      name: 'Second',
      baseUrl: 'https://b.example/v1',
    };
    const onUpdateConfiguration = vi.fn();
    renderSection({ configurations: [first, second], onUpdateConfiguration });
    const dialog = openProviderConfiguration('First');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    const url = dialog.querySelector<HTMLInputElement>('input[type="url"]')!;
    setInputValue(url, 'https://edited.example/v1');
    renderSection({
      configurations: [
        { ...second, key: 'same-b2', baseUrl: 'https://b2.example/v1' },
      ],
      onUpdateConfiguration,
    });
    expect(url.value).toBe('https://edited.example/v1');
    expect(dialog.textContent).toMatch(/model catalog changed/i);
    expect(submitDisabled(dialog)).toBe(true);
    act(() => {
      dialog
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(onUpdateConfiguration).not.toHaveBeenCalled();
  });

  it('keeps following a model after a baseUrl save then an external modelId rename', async () => {
    const initial: DaemonModelConfiguration = {
      key: 'anch-1',
      authType: 'openai',
      modelId: 'gpt-4o',
      name: 'GPT-4o',
      baseUrl: 'https://before.example/v1',
      purpose: 'chat',
      canEditContextWindow: true,
    };
    const saved: DaemonModelConfiguration = {
      ...initial,
      key: 'anch-2',
      baseUrl: 'https://after.example/v1',
    };
    const onUpdateConfiguration = vi.fn(async () => {
      renderSection({ configurations: [saved], onUpdateConfiguration });
      return {
        updated: true as const,
        key: 'anch-2',
        requiresRestart: true,
      };
    });
    renderSection({ configurations: [initial], onUpdateConfiguration });
    const dialog = openProviderConfiguration('GPT-4o');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    setInputValue(
      dialog.querySelector<HTMLInputElement>('input[type="url"]')!,
      'https://after.example/v1',
    );
    await act(async () => {
      dialog
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    const savedDialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(savedDialog.querySelector('form')).toBeNull();
    act(() => buttonByText(savedDialog, 'Edit configuration').click());
    renderSection({
      configurations: [{ ...saved, key: 'anch-3', modelId: 'gpt-4.1' }],
      onUpdateConfiguration,
    });
    const openDialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(openDialog.querySelector('form')).not.toBeNull();
    expect(modelIdInput(openDialog).value).toBe('gpt-4.1');
    expect(submitDisabled(openDialog)).toBe(false);
  });

  it('keeps following a model after a same-key save then an external rename', async () => {
    const initial: DaemonModelConfiguration = {
      key: 'same-1',
      authType: 'openai',
      modelId: 'gpt-4o',
      name: 'GPT-4o',
      baseUrl: 'https://x.example/v1',
      purpose: 'chat',
      canEditContextWindow: true,
    };
    const renamedName: DaemonModelConfiguration = {
      ...initial,
      name: 'My GPT',
    };
    const onUpdateConfiguration = vi.fn(async () => {
      renderSection({ configurations: [renamedName], onUpdateConfiguration });
      return {
        updated: true as const,
        key: 'same-1',
        requiresRestart: true,
      };
    });
    renderSection({ configurations: [initial], onUpdateConfiguration });
    const dialog = openProviderConfiguration('GPT-4o');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    setInputValue(
      dialog.querySelector<HTMLInputElement>('input[placeholder="gpt-4o"]')!,
      'My GPT',
    );
    await act(async () => {
      dialog
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    const savedDialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(savedDialog.querySelector('form')).toBeNull();
    renderSection({
      configurations: [{ ...renamedName, key: 'same-2', modelId: 'gpt-4.1' }],
      onUpdateConfiguration,
    });
    const openDialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(openDialog.textContent).not.toMatch(/model catalog changed/i);
    act(() => buttonByText(openDialog, 'Edit configuration').click());
    const editing = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(editing.querySelector('form')).not.toBeNull();
    expect(modelIdInput(editing).value).toBe('gpt-4.1');
  });

  it('stays anchored to the renamed entry when the save resolves without a key', async () => {
    const initial: DaemonModelConfiguration = {
      key: 'nk-1',
      authType: 'openai',
      modelId: 'gpt-4o',
      name: 'GPT-4o',
      baseUrl: 'https://x.example.com/v1',
      purpose: 'chat',
      canEditContextWindow: true,
    };
    const renamed: DaemonModelConfiguration = {
      ...initial,
      key: 'nk-2',
      modelId: 'gpt-4.1',
      name: 'GPT-4.1',
    };
    const onUpdateConfiguration = vi.fn(async () => {
      renderSection({ configurations: [renamed], onUpdateConfiguration });
      return { updated: true as const, requiresRestart: true };
    });
    renderSection({ configurations: [initial], onUpdateConfiguration });
    const dialog = openProviderConfiguration('GPT-4o');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    setInputValue(modelIdInput(dialog), 'gpt-4.1');
    await act(async () => {
      dialog
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    const settled = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(settled.textContent).toContain('gpt-4.1');
    expect(settled.textContent).toContain('GPT-4.1');
  });

  it('stays anchored after a keyless save of a default-endpoint model rename', async () => {
    const initial: DaemonModelConfiguration = {
      key: 'dn-1',
      authType: 'openai',
      modelId: 'gpt-4o',
      name: 'GPT-4o',
      purpose: 'chat',
      canEditContextWindow: true,
    };
    const renamed: DaemonModelConfiguration = {
      ...initial,
      key: 'dn-2',
      modelId: 'gpt-4.1',
      name: 'GPT-4.1',
    };
    const onUpdateConfiguration = vi.fn(async () => {
      renderSection({ configurations: [renamed], onUpdateConfiguration });
      return { updated: true as const, requiresRestart: true };
    });
    renderSection({ configurations: [initial], onUpdateConfiguration });
    const dialog = openProviderConfiguration('GPT-4o');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    setInputValue(modelIdInput(dialog), 'gpt-4.1');
    await act(async () => {
      dialog
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    const settled = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(settled.textContent).not.toMatch(/model catalog changed/i);
    expect(settled.textContent).toContain('GPT-4.1');
  });

  it('does not fall back to the pre-save row when refresh lags behind save', async () => {
    const initial: DaemonModelConfiguration = {
      key: 'lag-1',
      authType: 'openai',
      modelId: 'gpt-4o',
      name: 'Before',
      baseUrl: 'https://before.example/v1',
      purpose: 'chat',
      canEditContextWindow: true,
    };
    const onUpdateConfiguration = vi.fn(async () => ({
      updated: true as const,
      key: 'lag-2',
      requiresRestart: true,
    }));
    renderSection({ configurations: [initial], onUpdateConfiguration });
    const dialog = openProviderConfiguration('Before');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    setInputValue(modelIdInput(dialog), 'gpt-4.1');
    setInputValue(
      dialog.querySelector<HTMLInputElement>('input[type="url"]')!,
      'https://after.example/v1',
    );
    setInputValue(
      dialog.querySelector<HTMLInputElement>('input[placeholder="gpt-4o"]')!,
      'After',
    );
    await act(async () => {
      dialog
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    renderSection({
      configurations: [
        {
          ...initial,
          key: 'lag-2',
          modelId: 'gpt-4.1',
          name: 'After',
          baseUrl: 'https://after.example/v1',
        },
      ],
      onUpdateConfiguration,
    });
    const refreshed = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(refreshed.textContent).not.toMatch(/model catalog changed/i);
    expect(refreshed.textContent).toContain('After');
  });

  it('anchors to the refreshed configuration row when providers still carry the pre-save row', async () => {
    const provider = {
      kind: 'model_provider' as const,
      status: 'ok' as const,
      authType: 'openai',
      current: false,
      models: [
        {
          configurationKey: 'ck-old',
          modelId: 'gpt-4o',
          baseModelId: 'gpt-4o',
          name: 'GPT-4o',
          baseUrl: 'https://x.example.com/v1',
          isCurrent: false,
          isRuntime: false,
        },
      ],
    };
    const initial: DaemonModelConfiguration = {
      key: 'ck-old',
      authType: 'openai',
      modelId: 'gpt-4o',
      name: 'GPT-4o',
      baseUrl: 'https://x.example.com/v1',
      purpose: 'chat',
      canEditContextWindow: true,
    };
    const refreshed: DaemonModelConfiguration = {
      ...initial,
      key: 'ck-new',
      modelId: 'gpt-4.1',
      name: 'GPT-4.1',
    };
    const onUpdateConfiguration = vi.fn(async () => {
      renderSection({
        providers: [provider],
        configurations: [refreshed],
        onUpdateConfiguration,
      });
      return { updated: true as const, key: 'ck-new', requiresRestart: true };
    });
    renderSection({
      providers: [provider],
      configurations: [initial],
      onUpdateConfiguration,
    });
    const dialog = openProviderConfiguration('GPT-4o');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    setInputValue(modelIdInput(dialog), 'gpt-4.1');
    await act(async () => {
      dialog
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    const settled = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(settled.textContent).toContain('GPT-4.1');
    expect(settled.textContent).toContain('gpt-4.1');
  });
});
