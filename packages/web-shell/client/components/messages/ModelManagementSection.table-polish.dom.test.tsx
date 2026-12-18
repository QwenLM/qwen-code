// @vitest-environment jsdom
/**
 * Focused DOM coverage for Slice S6 ModelManagementSection refinements:
 * - manual header Refresh button & in-flight spinning/disabled state
 * - purpose, Vision capability, and User/Workspace scope badges
 * - accessible disabled-radio reason for non-chat purpose rows
 * - delete confirmation dialog scope & affected-references impact preview
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonModelConfiguration,
  DaemonSettingDescriptor,
  DaemonWorkspaceProviderStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import {
  ModelManagementSection,
  type ModelManagementProps,
} from './ModelManagementSection';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

function render(node: ReactNode): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
  return container;
}

function baseProviders(): DaemonWorkspaceProviderStatus[] {
  return [
    {
      kind: 'model_provider',
      status: 'ok',
      authType: 'openai',
      current: true,
      models: [
        {
          configurationKey: 'cfg-gpt4o',
          modelId: 'gpt-4o(openai)',
          baseModelId: 'gpt-4o',
          name: 'GPT-4o',
          baseUrl: 'https://api.openai.com/v1',
          modalities: { image: true },
          isCurrent: true,
          isRuntime: false,
        },
        {
          configurationKey: 'cfg-deepseek',
          modelId: 'deepseek-v4(openai)',
          baseModelId: 'deepseek-v4',
          name: 'DeepSeek V4',
          baseUrl: 'https://api.deepseek.com/v1',
          isCurrent: false,
          isRuntime: false,
        },
      ],
    },
  ];
}

function renderSection(overrides: Partial<ModelManagementProps> = {}) {
  const props: ModelManagementProps = {
    providers: baseProviders(),
    currentModelId: 'gpt-4o(openai)',
    loading: false,
    error: undefined,
    busy: false,
    onSelectModel: vi.fn(),
    onDeleteModel: vi.fn(),
    onAddModel: vi.fn(),
    ...overrides,
  };
  const container = render(
    <I18nProvider language="en">
      <ModelManagementSection {...props} />
    </I18nProvider>,
  );
  return { container, props };
}

function openDeleteDialog(container: HTMLElement, model: string): HTMLElement {
  const trigger = container.querySelector<HTMLButtonElement>(
    `button[aria-label="Model actions · ${model}"]`,
  );
  if (!trigger) throw new Error(`no actions button for ${model}`);
  act(() => {
    trigger.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
  });
  const item = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((candidate) => candidate.textContent?.trim() === 'Delete');
  if (!item) throw new Error(`Delete menu item not found for ${model}`);
  act(() => {
    item.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
  });
  const dialog = document.querySelector<HTMLElement>('[role="alertdialog"]');
  if (!dialog) throw new Error('Delete dialog did not open');
  return dialog;
}

describe('ModelManagementSection header refresh control', () => {
  it('omits the refresh button when onRefreshModels is not provided', () => {
    const { container } = renderSection();
    expect(
      container.querySelector('button[aria-label="Refresh models"]'),
    ).toBeNull();
  });

  it('renders a refresh button next to + Add Model, spins while async refresh is pending, and recovers on settle', async () => {
    let resolveRefresh!: () => void;
    const onRefreshModels = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    const { container } = renderSection({ onRefreshModels });
    const refreshBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh models"]',
    )!;
    expect(refreshBtn).not.toBeNull();
    expect(refreshBtn.textContent?.trim()).toBe('Refresh');
    expect(refreshBtn.disabled).toBe(false);
    expect(
      refreshBtn.querySelector('svg')?.getAttribute('class') ?? '',
    ).not.toContain('animate-spin');

    act(() => refreshBtn.click());
    expect(onRefreshModels).toHaveBeenCalledTimes(1);
    expect(refreshBtn.disabled).toBe(true);
    expect(refreshBtn.getAttribute('aria-busy')).toBe('true');
    expect(refreshBtn.querySelector('svg')?.getAttribute('class')).toContain(
      'animate-spin',
    );

    // Clicking again while in-flight does not trigger a duplicate call.
    act(() => refreshBtn.click());
    expect(onRefreshModels).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveRefresh();
      await Promise.resolve();
    });
    expect(refreshBtn.disabled).toBe(false);
    expect(refreshBtn.hasAttribute('aria-busy')).toBe(false);
    expect(
      refreshBtn.querySelector('svg')?.getAttribute('class') ?? '',
    ).not.toContain('animate-spin');
  });

  it('disables and spins the refresh button when refreshing or busy is true', () => {
    const onRefreshModels = vi.fn();
    const { container } = renderSection({
      onRefreshModels,
      refreshing: true,
    });
    const refreshBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh models"]',
    )!;
    expect(refreshBtn.disabled).toBe(true);
    expect(refreshBtn.querySelector('svg')?.getAttribute('class')).toContain(
      'animate-spin',
    );

    const { container: busyContainer } = renderSection({
      onRefreshModels,
      busy: true,
    });
    const busyBtn = busyContainer.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh models"]',
    )!;
    expect(busyBtn.disabled).toBe(true);
  });
});

describe('ModelManagementSection purpose, capability, and scope badges', () => {
  it('replaces Saved configuration with clear purpose badges on non-chat models and adds disabled radio reasons', () => {
    const nonChatConfigs: DaemonModelConfiguration[] = [
      {
        key: 'cfg-fast',
        authType: 'openai',
        modelId: 'gpt-4o-mini',
        name: 'Fast Helper',
        scope: 'user',
        purpose: 'fast',
      },
      {
        key: 'cfg-vision',
        authType: 'openai',
        modelId: 'vl-only',
        name: 'Vision Only',
        scope: 'workspace',
        purpose: 'vision',
      },
      {
        key: 'cfg-image',
        authType: 'openai',
        modelId: 'flux-pro',
        name: 'Image Gen',
        scope: 'user',
        purpose: 'image',
      },
      {
        key: 'cfg-voice',
        authType: 'openai',
        modelId: 'whisper-1',
        name: 'Voice STT',
        scope: 'workspace',
        purpose: 'voice',
      },
      {
        key: 'cfg-realtime',
        authType: 'openai',
        modelId: 'omni-live',
        name: 'Live Audio',
        scope: 'user',
        purpose: 'realtime',
      },
    ];
    const { container } = renderSection({
      providers: [],
      configurations: nonChatConfigs,
    });
    expect(container.textContent).not.toContain('Saved configuration');

    const rows = Array.from(
      container.querySelectorAll<HTMLElement>('[role="row"]'),
    ).slice(1);
    const badgesByRow = rows.map((row) =>
      Array.from(row.querySelectorAll('[data-slot="badge"]')).map((b) =>
        b.textContent?.trim(),
      ),
    );
    expect(badgesByRow).toEqual([
      ['Fast', 'User'],
      ['Vision', 'Workspace'],
      ['Image', 'User'],
      ['Voice', 'Workspace'],
      ['Live Voice', 'User'],
    ]);

    const imageRadio = container.querySelector<HTMLInputElement>(
      'input[aria-label^="Image Gen · Current"]',
    )!;
    expect(imageRadio.disabled).toBe(true);
    expect(imageRadio.title).toBe(
      'Configured for Image only — cannot be selected as the current chat model.',
    );
    expect(imageRadio.closest('label')?.title).toBe(imageRadio.title);
    expect(imageRadio.getAttribute('aria-label')).toContain(
      'Configured for Image only',
    );
  });

  it('shows a subtle Vision capability indicator on image-capable chat models alongside User/Workspace scope badges', () => {
    const configurations: DaemonModelConfiguration[] = [
      {
        key: 'cfg-gpt4o',
        authType: 'openai',
        modelId: 'gpt-4o',
        name: 'GPT-4o',
        baseUrl: 'https://api.openai.com/v1',
        scope: 'user',
        purpose: 'chat',
      },
      {
        key: 'cfg-deepseek',
        authType: 'openai',
        modelId: 'deepseek-v4',
        name: 'DeepSeek V4',
        baseUrl: 'https://api.deepseek.com/v1',
        scope: 'workspace',
        purpose: 'chat',
      },
    ];
    const { container } = renderSection({ configurations });
    const rows = Array.from(
      container.querySelectorAll<HTMLElement>('[role="row"]'),
    ).slice(1);
    const gptBadges = Array.from(
      rows[0]!.querySelectorAll('[data-slot="badge"]'),
    );
    expect(gptBadges.map((b) => b.textContent?.trim())).toEqual([
      'Vision',
      'User',
    ]);
    expect(gptBadges[0]!.getAttribute('title')).toBe('Supports image input');

    const dsBadges = Array.from(
      rows[1]!.querySelectorAll('[data-slot="badge"]'),
    );
    expect(dsBadges.map((b) => b.textContent?.trim())).toEqual(['Workspace']);
  });
});

describe('ModelManagementSection delete impact preview', () => {
  const makeSetting = (
    key: string,
    values: DaemonSettingDescriptor['values'],
  ): DaemonSettingDescriptor => ({
    key,
    type: 'string',
    label: key,
    category: 'Model',
    requiresRestart: false,
    default: '',
    values,
  });

  it('previews owning scope file and affected active, auxiliary, and fallback references', () => {
    const configurations: DaemonModelConfiguration[] = [
      {
        key: 'cfg-gpt4o',
        authType: 'openai',
        modelId: 'gpt-4o',
        name: 'GPT-4o',
        baseUrl: 'https://api.openai.com/v1',
        scope: 'user',
        purpose: 'chat',
      },
      {
        key: 'cfg-deepseek',
        authType: 'openai',
        modelId: 'deepseek-v4',
        name: 'DeepSeek V4',
        baseUrl: 'https://api.deepseek.com/v1',
        scope: 'workspace',
        purpose: 'chat',
      },
    ];
    const workspaceSettings: DaemonSettingDescriptor[] = [
      makeSetting('fastModel', {
        effective: 'openai:gpt-4o',
        user: 'openai:gpt-4o',
      }),
      makeSetting('compactionModel', {
        effective: 'openai:gpt-4o\0https://api.openai.com/v1',
        workspace: 'openai:gpt-4o\0https://api.openai.com/v1',
      }),
      makeSetting('modelFallbacks', {
        effective: 'gpt-4o,deepseek-v4',
        workspace: 'gpt-4o,deepseek-v4',
      }),
    ];

    const { container } = renderSection({
      configurations,
      workspaceSettings,
    });
    const dialog = openDeleteDialog(container, 'GPT-4o');
    const impact = dialog.querySelector('[data-testid="delete-impact"]')!;
    expect(impact).not.toBeNull();
    expect(impact.textContent).toContain('Configuration file');
    expect(impact.textContent).toContain('User');
    expect(impact.textContent).toContain('~/.qwen/settings.json');
    expect(impact.textContent).toContain('Also cleared or updated on delete:');
    expect(impact.textContent).toContain(
      'Current active model (selection will be cleared)',
    );
    expect(impact.textContent).toContain('Fast Model · User');
    expect(impact.textContent).toContain('Compaction Model · Workspace');
    expect(impact.textContent).toContain(
      'Model Fallbacks (removed from fallback list) · Workspace',
    );
  });

  it('shows workspace file path and omits the affected list when nothing else references the model', () => {
    const configurations: DaemonModelConfiguration[] = [
      {
        key: 'cfg-deepseek',
        authType: 'openai',
        modelId: 'deepseek-v4',
        name: 'DeepSeek V4',
        baseUrl: 'https://api.deepseek.com/v1',
        scope: 'workspace',
        purpose: 'chat',
      },
    ];
    const { container } = renderSection({
      configurations,
      workspaceSettings: [
        makeSetting('fastModel', {
          effective: 'openai:gpt-4o',
          user: 'openai:gpt-4o',
        }),
      ],
    });
    const dialog = openDeleteDialog(container, 'DeepSeek V4');
    const impact = dialog.querySelector('[data-testid="delete-impact"]')!;
    expect(impact.textContent).toContain('Workspace');
    expect(impact.textContent).toContain('.qwen/settings.json');
    expect(impact.textContent).not.toContain(
      'Also cleared or updated on delete:',
    );
    expect(impact.querySelector('ul')).toBeNull();
  });
});
