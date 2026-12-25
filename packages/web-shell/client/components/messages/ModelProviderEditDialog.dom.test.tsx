/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonModelConfiguration,
  DaemonModelConfigurationUpdateResult,
  DaemonModelConnectionTestResult,
  DaemonStatusCell,
} from '@qwen-code/sdk/daemon';
import { ModelProviderEditDialog } from './ModelProviderEditDialog';
import { I18nProvider } from '../../i18n';
import {
  ModelManagementSection,
  type ModelManagementProps,
} from './ModelManagementSection';

let container: HTMLDivElement;
let root: Root | null = null;

function setInputValue(
  input: HTMLInputElement | HTMLSelectElement,
  value: string,
) {
  const proto =
    input instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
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

function submitDisabled(rootEl: ParentNode): boolean {
  return rootEl.querySelector<HTMLButtonElement>('button[type="submit"]')!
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

describe('ModelProviderEditDialog & providerWarnings', () => {
  it('edits a video endpoint without rewriting an existing long credential reference', async () => {
    const envKey = 'K'.repeat(134);
    const onUpdateConfiguration = vi
      .fn()
      .mockResolvedValue({ updated: true, requiresRestart: false });
    const onOpenChange = vi.fn();
    act(() => {
      root = createRoot(container);
      root.render(
        <I18nProvider language="en">
          <ModelProviderEditDialog
            open
            editImmediately
            busy={false}
            onUpdateConfiguration={onUpdateConfiguration}
            onOpenChange={onOpenChange}
            entry={{
              rowKey: 'key',
              modelId: 'clip',
              name: 'clip',
              details: [],
              configuration: {
                key: 'key',
                modelId: 'clip',
                purpose: 'video',
                authType: 'openai',
                videoProtocol: 'dashscope-video',
                baseUrl: 'https://cn-beijing.maas.aliyuncs.com/api/v1',
                envKey,
              },
            }}
          />
        </I18nProvider>,
      );
    });
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain('workspace ID');
    expect(dialog.querySelector('details')?.open).toBe(false);
    const keyInput = dialog.querySelector<HTMLInputElement>(
      'input[placeholder="OPENAI_API_KEY"]',
    )!;
    setInputValue(keyInput, envKey + 'X');
    expect(submitDisabled(dialog)).toBe(true);
    expect(dialog.textContent).toContain('128 characters');
    setInputValue(keyInput, envKey);
    const baseUrl = 'https://ws-example.cn-beijing.maas.aliyuncs.com/api/v1';
    setInputValue(
      dialog.querySelector<HTMLInputElement>('input[type="url"]')!,
      baseUrl,
    );
    expect(dialog.textContent).not.toContain('workspace ID');
    expect(submitDisabled(dialog)).toBe(false);
    await act(async () => buttonByText(dialog, 'save').click());
    expect(onUpdateConfiguration).toHaveBeenCalledWith('key', { baseUrl });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('edits provider fields in-place with minimal diff patch, hides wireApi for non-OpenAI, and validates inline', async () => {
    const onUpdateConfiguration = vi.fn().mockResolvedValue({
      updated: true as const,
      key: 'refreshed-key',
      requiresRestart: true,
      runtimeSync: { status: 'applied' as const },
    });
    const onTestConnection = vi.fn().mockResolvedValue({
      ok: true,
      code: 'ok',
      httpStatus: 200,
      latencyMs: 88,
      message: 'Connection succeeded.',
    } satisfies DaemonModelConnectionTestResult);

    const openaiConfig: DaemonModelConfiguration = {
      key: 'openai-key',
      authType: 'openai',
      modelId: 'gpt-4o',
      name: 'GPT-4o',
      baseUrl: 'https://old.example.com/v1',
      envKey: 'OLD_KEY',
      wireApi: 'chat-completions',
      scope: 'user',
      purpose: 'chat',
      contextWindowSize: 65536,
      canEditContextWindow: true,
    };
    const anthropicConfig: DaemonModelConfiguration = {
      key: 'anthropic-key',
      authType: 'anthropic',
      modelId: 'claude-4',
      name: 'Claude 4',
      baseUrl: 'https://api.anthropic.com',
      envKey: 'ANTHROPIC_API_KEY',
      scope: 'workspace',
      purpose: 'chat',
      canEditContextWindow: true,
    };

    renderSection({
      configurations: [openaiConfig, anthropicConfig],
      onUpdateConfiguration,
      onTestConnection,
    });

    // Connection test is strictly on-demand — NEVER auto-called on mount or open.
    expect(onTestConnection).not.toHaveBeenCalled();

    const dialog = openProviderConfiguration('GPT-4o');
    expect(onTestConnection).not.toHaveBeenCalled();
    expect(dialog.textContent).toContain('Chat Completions');
    expect(dialog.textContent).toContain('User');

    act(() => buttonByText(dialog, 'Edit configuration').click());

    const nameInput = dialog.querySelector<HTMLInputElement>(
      'input[placeholder="gpt-4o"]',
    )!;
    const baseUrlInput =
      dialog.querySelector<HTMLInputElement>('input[type="url"]')!;
    const envKeyInput = dialog.querySelector<HTMLInputElement>(
      'input[placeholder="OPENAI_API_KEY"]',
    )!;
    const selects = dialog.querySelectorAll<HTMLSelectElement>('select');
    expect(selects).toHaveLength(2);
    const [wireSelect, purposeSelect] = [selects[0]!, selects[1]!];

    // Invalid baseUrl (credentials/query) and invalid envKey disable Save.
    setInputValue(baseUrlInput, 'https://user:pass@bad.example/v1');
    expect(dialog.textContent).toContain(
      'Enter an http(s) URL without credentials',
    );
    expect(submitDisabled(dialog)).toBe(true);

    setInputValue(baseUrlInput, 'https://new.example.com/v1');
    setInputValue(envKeyInput, '123-INVALID');
    expect(dialog.textContent).toContain(
      'Use an environment variable name starting with a letter',
    );
    expect(submitDisabled(dialog)).toBe(true);

    // Voice + Responses combination is flagged inline and blocks Save.
    setInputValue(envKeyInput, 'NEW_API_KEY');
    setInputValue(wireSelect, 'responses');
    setInputValue(purposeSelect, 'voice');
    expect(dialog.textContent).toContain(
      'Voice transcription requires OpenAI Chat Completions.',
    );
    expect(submitDisabled(dialog)).toBe(true);

    // Unsaved connection changes disable "Test connection" and explain why.
    setInputValue(purposeSelect, 'fast');
    setInputValue(nameInput, 'GPT-4o Fast');
    expect(buttonByText(dialog, 'Test connection').disabled).toBe(true);
    expect(dialog.textContent).toContain(
      'Save changes before testing connection.',
    );

    // Submitting sends a clean minimal diff patch.
    await act(async () => {
      dialog
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(onUpdateConfiguration).toHaveBeenCalledExactlyOnceWith(
      'openai-key',
      {
        name: 'GPT-4o Fast',
        baseUrl: 'https://new.example.com/v1',
        envKey: 'NEW_API_KEY',
        wireApi: 'responses',
        purpose: 'fast',
      },
    );
    expect(dialog.querySelector('[role="status"]')?.textContent).toBe(
      'Saved. Restart existing sessions to apply.',
    );

    // Clicking "Test connection" after save uses the refreshed key returned by PATCH.
    await act(async () => {
      buttonByText(dialog, 'Test connection').click();
    });
    expect(onTestConnection).toHaveBeenCalledExactlyOnceWith('refreshed-key');
    expect(dialog.textContent).toContain('Connected (88 ms)');

    // Close and verify non-OpenAI (Anthropic) omits the Wire API selector.
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    const claudeDialog = openProviderConfiguration('Claude 4');
    expect(claudeDialog.textContent).toContain('Workspace');
    act(() => buttonByText(claudeDialog, 'Edit configuration').click());
    expect(claudeDialog.querySelectorAll('select')).toHaveLength(1);
  });

  it('displays structured connection test failure feedback with latency on demand', async () => {
    const onTestConnection = vi.fn().mockResolvedValue({
      ok: false,
      code: 'auth_failed',
      httpStatus: 401,
      latencyMs: 142,
      message:
        'Authentication failed (HTTP 401). Check your API key and permissions.',
    } satisfies DaemonModelConnectionTestResult);

    renderSection({
      configurations: [
        {
          key: 'k1',
          authType: 'openai',
          modelId: 'gpt-4o',
          name: 'GPT-4o',
          purpose: 'chat',
          canEditContextWindow: true,
        },
      ],
      onTestConnection,
    });

    const dialog = openProviderConfiguration('GPT-4o');
    expect(onTestConnection).not.toHaveBeenCalled();
    await act(async () => {
      buttonByText(dialog, 'Test connection').click();
    });
    expect(onTestConnection).toHaveBeenCalledExactlyOnceWith('k1');
    const alert = dialog.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Connection test failed');
    expect(alert?.textContent).toContain('Authentication failed (HTTP 401)');
    expect(alert?.textContent).toContain('142 ms');
  });

  it('renders deduplicated providerWarnings banner when GET /workspace/providers reports warnings or errors', () => {
    const warnings: DaemonStatusCell[] = [
      {
        kind: 'providers',
        status: 'warning',
        error: 'Duplicate model id gpt-4o ignored',
      },
      {
        kind: 'providers',
        status: 'warning',
        error: 'Duplicate model id gpt-4o ignored',
      },
      {
        kind: 'providers',
        status: 'error',
        error: 'Invalid wireApi on provider custom',
      },
      {
        kind: 'providers',
        status: 'ok',
      },
    ];

    renderSection({ providerWarnings: warnings });
    const banner = container.querySelector('[data-testid="provider-warnings"]');
    expect(banner).not.toBeNull();
    expect(banner?.getAttribute('role')).toBe('alert');
    expect(banner?.textContent).toContain('Provider configuration warnings');
    expect(banner?.querySelectorAll('li')).toHaveLength(2);
    expect(banner?.textContent).toContain('Duplicate model id gpt-4o ignored');
    expect(banner?.textContent).toContain('Invalid wireApi on provider custom');
  });

  it('keeps the dialog anchored when live catalog reload rotates key and baseUrl before save resolves', async () => {
    const onTestConnection = vi.fn().mockResolvedValue({
      ok: true,
      code: 'ok',
      httpStatus: 200,
      latencyMs: 25,
      message: 'Connection succeeded.',
    } satisfies DaemonModelConnectionTestResult);
    const initialConfig: DaemonModelConfiguration = {
      key: 'key-before',
      authType: 'openai',
      modelId: 'gpt-4o',
      name: 'GPT-4o',
      baseUrl: 'https://before.example.com/v1',
      purpose: 'chat',
      canEditContextWindow: true,
    };
    const refreshedConfig: DaemonModelConfiguration = {
      ...initialConfig,
      key: 'key-after',
      baseUrl: 'https://after.example.com/v1',
    };
    let resolveSave!: (result: DaemonModelConfigurationUpdateResult) => void;
    const onUpdateConfiguration = vi.fn(() => {
      rerenderSection([refreshedConfig]);
      return new Promise<DaemonModelConfigurationUpdateResult>((resolve) => {
        resolveSave = resolve;
      });
    });

    function rerenderSection(configurations: DaemonModelConfiguration[]) {
      act(() => {
        if (!root) root = createRoot(container);
        root.render(
          <I18nProvider language="en">
            <ModelManagementSection
              providers={[]}
              configurations={configurations}
              currentModelId={undefined}
              loading={false}
              error={undefined}
              busy={false}
              onSelectModel={vi.fn()}
              onDeleteModel={vi.fn()}
              onAddModel={vi.fn()}
              onUpdateConfiguration={onUpdateConfiguration}
              onTestConnection={onTestConnection}
            />
          </I18nProvider>,
        );
      });
    }
    rerenderSection([initialConfig]);

    const dialog = openProviderConfiguration('GPT-4o');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    setInputValue(
      dialog.querySelector<HTMLInputElement>('input[type="url"]')!,
      'https://after.example.com/v1',
    );
    await act(async () => {
      dialog
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });

    // The reload already rotated the row identity while the PATCH is still in
    // flight, so only the last resolved entry keeps the drafted form mounted.
    const pendingDialog =
      document.querySelector<HTMLElement>('[role="dialog"]');
    expect(pendingDialog).not.toBeNull();
    expect(pendingDialog?.querySelector('form')).not.toBeNull();
    const pendingBaseUrl =
      pendingDialog?.querySelector<HTMLInputElement>('input[type="url"]');
    expect(pendingBaseUrl?.value).toBe('https://after.example.com/v1');

    await act(async () => {
      resolveSave({
        updated: true,
        key: 'key-after',
        requiresRestart: true,
      });
    });

    const openDialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(openDialog).not.toBeNull();
    expect(openDialog?.textContent).toContain('https://after.example.com/v1');
    expect(openDialog?.textContent).toContain(
      'Saved. Restart existing sessions to apply.',
    );

    await act(async () => {
      buttonByText(openDialog!, 'Test connection').click();
    });
    expect(onTestConnection).toHaveBeenCalledExactlyOnceWith('key-after');
  });

  it('keeps the drafted form and shows the save error when the reload drops the row and the PATCH rejects', async () => {
    const initialConfig: DaemonModelConfiguration = {
      key: 'vanishing-key',
      authType: 'openai',
      modelId: 'gpt-4o',
      name: 'GPT-4o',
      baseUrl: 'https://before.example.com/v1',
      purpose: 'chat',
      canEditContextWindow: true,
    };
    let rejectSave!: (reason: Error) => void;
    const onUpdateConfiguration = vi.fn(() => {
      renderSection({ configurations: [], onUpdateConfiguration });
      return new Promise<DaemonModelConfigurationUpdateResult>(
        (_resolve, reject) => {
          rejectSave = reject;
        },
      );
    });
    renderSection({ configurations: [initialConfig], onUpdateConfiguration });

    const dialog = openProviderConfiguration('GPT-4o');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    setInputValue(
      dialog.querySelector<HTMLInputElement>('input[type="url"]')!,
      'https://draft.example.com/v1',
    );
    await act(async () => {
      dialog
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });

    const pendingDialog =
      document.querySelector<HTMLElement>('[role="dialog"]');
    expect(pendingDialog).not.toBeNull();
    const pendingBaseUrl =
      pendingDialog?.querySelector<HTMLInputElement>('input[type="url"]');
    expect(pendingBaseUrl?.value).toBe('https://draft.example.com/v1');

    await act(async () => {
      rejectSave(new Error('Model configuration no longer exists'));
    });

    const openDialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(openDialog).not.toBeNull();
    expect(openDialog?.querySelector('form')).not.toBeNull();
    expect(openDialog?.querySelector('[role="alert"]')?.textContent).toBe(
      'Model configuration no longer exists',
    );
    const draftedBaseUrl =
      openDialog?.querySelector<HTMLInputElement>('input[type="url"]');
    expect(draftedBaseUrl?.value).toBe('https://draft.example.com/v1');
  });

  it('omits providerWarnings banner when there are no actionable warnings', () => {
    renderSection({
      providerWarnings: [{ kind: 'providers', status: 'ok' }],
    });
    expect(
      container.querySelector('[data-testid="provider-warnings"]'),
    ).toBeNull();
  });

  it('restores focus to the originating row actions button on close', async () => {
    renderSection({
      configurations: [
        {
          key: 'focus-key',
          authType: 'openai',
          modelId: 'gpt-4o',
          name: 'GPT-4o',
          purpose: 'chat',
          canEditContextWindow: true,
        },
      ],
    });
    const trigger = container.querySelector<HTMLButtonElement>(
      '[aria-label="Model actions · GPT-4o"]',
    )!;
    const dialog = openProviderConfiguration('GPT-4o');
    expect(document.activeElement).not.toBe(trigger);
    act(() => buttonByText(dialog, 'Close').click());
    // Radix FocusScope dispatches onCloseAutoFocus from a setTimeout(0) cleanup.
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(trigger);
    });
  });

  it('restores focus to the re-keyed row after a save rotates its identity', async () => {
    const initialConfig: DaemonModelConfiguration = {
      key: 'key-before',
      authType: 'openai',
      modelId: 'gpt-4o',
      name: 'GPT-4o',
      baseUrl: 'https://before.example.com/v1',
      purpose: 'chat',
      canEditContextWindow: true,
    };
    const refreshedConfig: DaemonModelConfiguration = {
      ...initialConfig,
      key: 'key-after',
      baseUrl: 'https://after.example.com/v1',
    };
    const onUpdateConfiguration = vi.fn(async () => {
      renderSection({
        configurations: [refreshedConfig],
        onUpdateConfiguration,
      });
      return {
        updated: true as const,
        key: 'key-after',
        requiresRestart: true,
      };
    });
    renderSection({ configurations: [initialConfig], onUpdateConfiguration });
    const before = container.querySelector<HTMLButtonElement>(
      '[aria-label="Model actions · GPT-4o"]',
    )!;
    const dialog = openProviderConfiguration('GPT-4o');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    setInputValue(
      dialog.querySelector<HTMLInputElement>('input[type="url"]')!,
      'https://after.example.com/v1',
    );
    await act(async () => {
      dialog
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    const after = container.querySelector<HTMLButtonElement>(
      '[aria-label="Model actions · GPT-4o"]',
    )!;
    expect(after).not.toBe(before);
    const openDialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    act(() => buttonByText(openDialog, 'Close').click());
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(after);
    });
  });

  it('edits a video protocol without offering a chat connection probe', async () => {
    const onUpdateConfiguration = vi.fn().mockResolvedValue({
      updated: true as const,
      requiresRestart: false,
    });
    renderSection({
      configurations: [
        {
          key: 'video-key',
          authType: 'openai',
          modelId: 'gen',
          name: 'Video model',
          purpose: 'video',
          videoProtocol: 'dashscope-video',
          canEditContextWindow: true,
        },
      ],
      onUpdateConfiguration,
      onTestConnection: vi.fn(),
    });
    const dialog = openProviderConfiguration('Video model');
    expect(dialog.textContent).not.toContain('Test connection');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    expect(dialog.textContent).toContain('https://example.com/api/v1');
    setInputValue(
      dialog.querySelector<HTMLSelectElement>(
        'select[aria-label="Video protocol"]',
      )!,
      'openai-videos',
    );
    expect(dialog.textContent).toContain('without /videos');
    expect(dialog.textContent).not.toContain('video-synthesis');
    await act(async () => {
      dialog
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(onUpdateConfiguration).toHaveBeenCalledExactlyOnceWith('video-key', {
      videoProtocol: 'openai-videos',
    });
  });

  it('hides the purpose editor and omits purpose from a realtime patch', async () => {
    const onUpdateConfiguration = vi.fn().mockResolvedValue({
      updated: true as const,
      requiresRestart: false,
    });
    renderSection({
      configurations: [
        {
          key: 'realtime-key',
          authType: 'openai',
          modelId: 'gpt-realtime',
          name: 'Live Model',
          purpose: 'realtime',
          canEditContextWindow: true,
        },
      ],
      onUpdateConfiguration,
    });
    const dialog = openProviderConfiguration('Live Model');
    expect(dialog.textContent).toContain('Realtime');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    expect(dialog.querySelectorAll('select')).toHaveLength(1);
    expect(dialog.querySelector('select[id$="-purpose"]')).toBeNull();
    setInputValue(
      dialog.querySelector<HTMLInputElement>(
        'input[placeholder="gpt-realtime"]',
      )!,
      'Live Model Renamed',
    );
    await act(async () => {
      dialog
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(onUpdateConfiguration).toHaveBeenCalledExactlyOnceWith(
      'realtime-key',
      { name: 'Live Model Renamed' },
    );
  });

  it('drops a pending purpose draft once the configuration turns realtime', async () => {
    const chatConfig: DaemonModelConfiguration = {
      key: 'live-key',
      authType: 'openai',
      modelId: 'gpt-realtime',
      name: 'Live Model',
      purpose: 'chat',
      canEditContextWindow: true,
    };
    const onUpdateConfiguration = vi.fn().mockResolvedValue({
      updated: true as const,
      requiresRestart: false,
    });
    renderSection({ configurations: [chatConfig], onUpdateConfiguration });
    const dialog = openProviderConfiguration('Live Model');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    setInputValue(
      dialog.querySelector<HTMLSelectElement>('select[id$="-purpose"]')!,
      'fast',
    );
    renderSection({
      configurations: [{ ...chatConfig, purpose: 'realtime' }],
      onUpdateConfiguration,
    });
    expect(dialog.querySelector('select[id$="-purpose"]')).toBeNull();
    await act(async () => {
      dialog
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(onUpdateConfiguration).toHaveBeenCalledExactlyOnceWith('live-key', {
      contextWindowSize: null,
    });
  });

  it('diffs the patch against the draft baseline so a concurrent edit to another field is not reverted', async () => {
    const initialConfig: DaemonModelConfiguration = {
      key: 'shared-key',
      authType: 'openai',
      modelId: 'gpt-4o',
      name: 'GPT-4o',
      baseUrl: 'https://api.example.com/v1',
      envKey: 'OPENAI_API_KEY',
      wireApi: 'chat-completions',
      purpose: 'chat',
      contextWindowSize: 4096,
      canEditContextWindow: true,
    };
    const onUpdateConfiguration = vi.fn().mockResolvedValue({
      updated: true as const,
      key: 'shared-key',
      requiresRestart: true,
    });
    renderSection({ configurations: [initialConfig], onUpdateConfiguration });

    const dialog = openProviderConfiguration('GPT-4o');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    setInputValue(
      dialog.querySelector<HTMLInputElement>('input[placeholder="gpt-4o"]')!,
      'GPT-4o Renamed',
    );

    // Another surface updates contextWindowSize under the same key while the
    // user is only renaming the model.
    renderSection({
      configurations: [{ ...initialConfig, contextWindowSize: 8192 }],
      onUpdateConfiguration,
    });

    await act(async () => {
      dialog
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(onUpdateConfiguration).toHaveBeenCalledExactlyOnceWith(
      'shared-key',
      { name: 'GPT-4o Renamed' },
    );
  });

  it('keeps the live contextWindowSize when saving an unchanged form after a concurrent window edit', async () => {
    const initialConfig: DaemonModelConfiguration = {
      key: 'noop-key',
      authType: 'openai',
      modelId: 'gpt-4o',
      name: 'GPT-4o',
      purpose: 'chat',
      contextWindowSize: 4096,
      canEditContextWindow: true,
    };
    const onUpdateConfiguration = vi.fn().mockResolvedValue({
      updated: true as const,
      key: 'noop-key',
      requiresRestart: true,
    });
    renderSection({ configurations: [initialConfig], onUpdateConfiguration });

    const dialog = openProviderConfiguration('GPT-4o');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    renderSection({
      configurations: [{ ...initialConfig, contextWindowSize: 8192 }],
      onUpdateConfiguration,
    });

    await act(async () => {
      dialog
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(onUpdateConfiguration).toHaveBeenCalledExactlyOnceWith('noop-key', {
      contextWindowSize: 8192,
    });
  });

  it('migrates an active draft without dropping edits or orphaning the old key when an external edit rotates configKey', async () => {
    const initialConfig: DaemonModelConfiguration = {
      key: 'ext-key-1',
      authType: 'openai',
      modelId: 'gpt-4o',
      name: 'GPT-4o',
      baseUrl: 'https://before.example.com/v1',
      envKey: 'OLD_KEY',
      purpose: 'chat',
      contextWindowSize: 4096,
      canEditContextWindow: true,
    };
    const externallyRotatedConfig: DaemonModelConfiguration = {
      ...initialConfig,
      key: 'ext-key-2',
      baseUrl: 'https://external.example.com/v1',
      envKey: 'EXTERNAL_KEY',
    };
    const onUpdateConfiguration = vi.fn().mockResolvedValue({
      updated: true as const,
      key: 'ext-key-2',
      requiresRestart: true,
    });
    renderSection({ configurations: [initialConfig], onUpdateConfiguration });

    const dialog = openProviderConfiguration('GPT-4o');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    setInputValue(
      dialog.querySelector<HTMLInputElement>('input[placeholder="gpt-4o"]')!,
      'My Renamed GPT',
    );

    // Another surface edits baseUrl/envKey, rotating the key while the form is open.
    renderSection({
      configurations: [externallyRotatedConfig],
      onUpdateConfiguration,
    });

    const openDialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(openDialog.querySelector('form')).not.toBeNull();
    expect(
      openDialog.querySelector<HTMLInputElement>('input[placeholder="gpt-4o"]')
        ?.value,
    ).toBe('My Renamed GPT');
    // Untouched connection fields rebase to the external values so saving does
    // not silently overwrite them.
    expect(
      openDialog.querySelector<HTMLInputElement>('input[type="url"]')?.value,
    ).toBe('https://external.example.com/v1');
    expect(openDialog.querySelector('[role="status"]')?.textContent).toContain(
      'updated elsewhere',
    );

    await act(async () => {
      openDialog
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(onUpdateConfiguration).toHaveBeenCalledExactlyOnceWith('ext-key-2', {
      name: 'My Renamed GPT',
    });
  });

  it('preserves user-edited baseUrl across external key rotation and leaves no orphaned draft on the old key', async () => {
    const initialConfig: DaemonModelConfiguration = {
      key: 'rot-key-1',
      authType: 'openai',
      modelId: 'gpt-4o',
      name: 'GPT-4o',
      baseUrl: 'https://before.example.com/v1',
      purpose: 'chat',
      canEditContextWindow: true,
    };
    const rotatedConfig: DaemonModelConfiguration = {
      ...initialConfig,
      key: 'rot-key-2',
      baseUrl: 'https://other.example.com/v1',
    };
    const onUpdateConfiguration = vi.fn().mockResolvedValue({
      updated: true as const,
      key: 'rot-key-3',
      requiresRestart: true,
    });
    renderSection({ configurations: [initialConfig], onUpdateConfiguration });

    const dialog = openProviderConfiguration('GPT-4o');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    setInputValue(
      dialog.querySelector<HTMLInputElement>('input[type="url"]')!,
      'https://mine.example.com/v1',
    );

    renderSection({ configurations: [rotatedConfig], onUpdateConfiguration });

    const openDialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(
      openDialog.querySelector<HTMLInputElement>('input[type="url"]')?.value,
    ).toBe('https://mine.example.com/v1');
    expect(openDialog.querySelector('[role="status"]')?.textContent).toContain(
      'updated elsewhere',
    );

    await act(async () => {
      openDialog
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(onUpdateConfiguration).toHaveBeenCalledExactlyOnceWith('rot-key-2', {
      baseUrl: 'https://mine.example.com/v1',
    });

    // If the old key later reappears (e.g. reverted externally), it must NOT
    // resurrect an orphaned draft.
    act(() => buttonByText(openDialog, 'Close').click());
    renderSection({ configurations: [initialConfig], onUpdateConfiguration });
    const reopened = openProviderConfiguration('GPT-4o');
    expect(reopened.querySelector('form')).toBeNull();
  });

  // The save was submitted against the old key, so a response without `key`
  // resolves to that same old key. Only the originKey sweep can retire the
  // draft that migrated to the rotated key while the PATCH was in flight.
  it('closes the migrated draft when an in-flight save resolves without a key', async () => {
    const initialConfig: DaemonModelConfiguration = {
      key: 'inflight-key-1',
      authType: 'openai',
      modelId: 'gpt-4o',
      name: 'GPT-4o',
      baseUrl: 'https://before.example.com/v1',
      purpose: 'chat',
      canEditContextWindow: true,
    };
    const rotatedConfig: DaemonModelConfiguration = {
      ...initialConfig,
      key: 'inflight-key-2',
      baseUrl: 'https://external.example.com/v1',
    };
    let resolveSave!: (result: DaemonModelConfigurationUpdateResult) => void;
    const onUpdateConfiguration = vi.fn(
      () =>
        new Promise<DaemonModelConfigurationUpdateResult>((resolve) => {
          resolveSave = resolve;
        }),
    );
    renderSection({ configurations: [initialConfig], onUpdateConfiguration });

    const dialog = openProviderConfiguration('GPT-4o');
    act(() => buttonByText(dialog, 'Edit configuration').click());
    setInputValue(
      dialog.querySelector<HTMLInputElement>('input[placeholder="gpt-4o"]')!,
      'In-flight Rename',
    );
    await act(async () => {
      dialog
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(onUpdateConfiguration).toHaveBeenCalledExactlyOnceWith(
      'inflight-key-1',
      { name: 'In-flight Rename' },
    );

    // External rotation lands while the PATCH is still pending.
    renderSection({ configurations: [rotatedConfig], onUpdateConfiguration });
    const pendingDialog =
      document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(pendingDialog.querySelector('form')).not.toBeNull();

    await act(async () => {
      resolveSave({ updated: true, requiresRestart: true });
    });

    const settledDialog =
      document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(settledDialog.querySelector('form')).toBeNull();

    // Neither the rotated key nor the submitted key may resurrect the draft.
    act(() => buttonByText(settledDialog, 'Close').click());
    renderSection({ configurations: [rotatedConfig], onUpdateConfiguration });
    expect(
      openProviderConfiguration('GPT-4o').querySelector('form'),
    ).toBeNull();
  });

  // The originKey sweep iterates every stored draft, so it must retire only the
  // ones descended from the submitted key and leave other rows' drafts alone.
  it('leaves an unrelated row draft intact when the originKey sweep runs', async () => {
    const configA: DaemonModelConfiguration = {
      key: 'sweep-a1',
      authType: 'openai',
      modelId: 'gpt-4o',
      name: 'GPT-4o',
      baseUrl: 'https://a.example.com/v1',
      purpose: 'chat',
      canEditContextWindow: true,
    };
    const configB: DaemonModelConfiguration = {
      key: 'sweep-b1',
      authType: 'openai',
      modelId: 'gpt-4o-mini',
      name: 'GPT-4o mini',
      baseUrl: 'https://b.example.com/v1',
      purpose: 'chat',
      canEditContextWindow: true,
    };
    const rotatedA: DaemonModelConfiguration = {
      ...configA,
      key: 'sweep-a2',
      baseUrl: 'https://a-external.example.com/v1',
    };
    let resolveSave!: (result: DaemonModelConfigurationUpdateResult) => void;
    const onUpdateConfiguration = vi.fn(
      () =>
        new Promise<DaemonModelConfigurationUpdateResult>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const render = (configurations: DaemonModelConfiguration[]) =>
      renderSection({ configurations, onUpdateConfiguration });
    render([configA, configB]);

    // Draft on B, then leave it pending while A is edited and saved.
    const dialogB = openProviderConfiguration('GPT-4o mini');
    act(() => buttonByText(dialogB, 'Edit configuration').click());
    setInputValue(
      dialogB.querySelector<HTMLInputElement>(
        'input[placeholder="gpt-4o-mini"]',
      )!,
      'B Pending Rename',
    );
    act(() => buttonByText(dialogB, 'Close').click());

    const dialogA = openProviderConfiguration('GPT-4o');
    act(() => buttonByText(dialogA, 'Edit configuration').click());
    setInputValue(
      dialogA.querySelector<HTMLInputElement>('input[placeholder="gpt-4o"]')!,
      'A Renamed',
    );
    await act(async () => {
      dialogA
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    render([rotatedA, configB]);
    await act(async () => {
      resolveSave({ updated: true, requiresRestart: true });
    });

    const settled = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(settled.querySelector('form')).toBeNull();
    act(() => buttonByText(settled, 'Close').click());

    render([rotatedA, configB]);
    const reopenedB = openProviderConfiguration('GPT-4o mini');
    expect(
      reopenedB.querySelector<HTMLInputElement>(
        'input[placeholder="gpt-4o-mini"]',
      )?.value,
    ).toBe('B Pending Rename');
  });
});
