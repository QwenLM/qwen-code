// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSettingDescriptor,
  DaemonSettingUpdateResult,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import {
  cleanupMounted,
  clickUserTab,
  makeState,
  render,
  renderPanel,
} from '../../test/settingsMessageHarness';
import { SettingsMessage } from './SettingsMessage';
import type { ModelManagementProps } from './ModelManagementSection';

const localControlRequestRest = vi.hoisted(() =>
  vi.fn(() => new Promise<Response>(() => {})),
);
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useWorkspace: () => ({
      baseUrl: 'http://127.0.0.1:8080/',
      token: 'test-token',
      client: { requestRest: localControlRequestRest },
    }),
  };
});

afterEach(() => {
  localControlRequestRest.mockClear();
  cleanupMounted();
  vi.restoreAllMocks();
});

function makeModelSetting(
  key: string,
  label: string,
  values: DaemonSettingDescriptor['values'],
  extra: Partial<DaemonSettingDescriptor> = {},
): DaemonSettingDescriptor {
  return {
    key,
    type: 'string',
    label,
    category: 'Model',
    requiresRestart: false,
    default: '',
    writableScopes: ['workspace', 'user'],
    values,
    ...extra,
  };
}

function makeModelManagement(): ModelManagementProps {
  return {
    providers: [
      {
        authType: 'openai',
        configured: true,
        models: [
          {
            modelId: 'qwen3-coder-flash(openai)',
            baseModelId: 'qwen3-coder-flash',
            name: 'Qwen3 Coder Flash',
            baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          },
          {
            modelId: 'deepseek-v3(openai)',
            baseModelId: 'deepseek-v3',
            name: 'DeepSeek V3',
          },
        ],
      },
    ],
    configurations: [
      {
        key: 'cfg-image',
        authType: 'openai',
        modelId: 'wanx-v1',
        name: 'Wanx Image',
        baseUrl: 'https://images.example/v1',
        purpose: 'image',
        imageModel: 'openai:wanx-v1\0https://images.example/v1',
      },
    ],
    currentModelId: 'qwen3-coder-flash(openai)',
    loading: false,
    error: undefined,
    busy: false,
    onSelectModel: vi.fn(),
    onDeleteModel: vi.fn(),
    onAddModel: vi.fn(),
  };
}

describe('SettingsMessage auxiliary models and reasoningEffort', () => {
  it('renders empty advisorModel and imageModel as Disabled while keeping empty compactionModel as Use main model', () => {
    const container = renderPanel(
      makeState(
        [
          makeModelSetting(
            'advisorModel',
            'Advisor Model',
            { effective: '' },
            { writableScopes: ['user'], scopePolicy: 'user-only' },
          ),
          makeModelSetting('imageModel', 'Image Model', { effective: '' }),
          makeModelSetting('compactionModel', 'Compaction Model', {
            effective: '',
          }),
        ],
        vi.fn(),
      ),
      { initialCategory: 'Model' },
    );

    clickUserTab(container);

    const buttons = Array.from(container.querySelectorAll('button')).map((b) =>
      b.textContent?.trim(),
    );
    expect(buttons.filter((text) => text === 'Disabled')).toHaveLength(2);
    expect(buttons.filter((text) => text === 'Use main model')).toHaveLength(1);
  });

  it('formats auxiliary model selectors and modelFallbacks cleanly with full title tooltips instead of 24-char truncation', () => {
    const pinnedFast =
      'openai:qwen3-coder-flash\0https://dashscope.aliyuncs.com/compatible-mode/v1';
    const pinnedImage = 'openai:wanx-v1\0https://images.example/v1';
    const container = renderPanel(
      makeState(
        [
          makeModelSetting('fastModel', 'Fast Model', {
            effective: pinnedFast,
          }),
          makeModelSetting('imageModel', 'Image Model', {
            effective: pinnedImage,
          }),
          makeModelSetting('modelFallbacks', 'Model Fallbacks', {
            effective: 'qwen3-coder-flash,deepseek-v3',
          }),
        ],
        vi.fn(),
      ),
      {
        initialCategory: 'Model',
        modelManagementSectionProps: makeModelManagement(),
      },
    );

    const advanced = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-slot="collapsible-trigger"]',
      ),
    ).find((button) => button.textContent?.trim() === 'Advanced settings');
    act(() => {
      advanced?.click();
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    const fastBtn = buttons.find(
      (b) =>
        b.textContent?.trim() === 'Qwen3 Coder Flash · dashscope.aliyuncs.com',
    );
    expect(fastBtn).toBeDefined();
    expect(fastBtn?.getAttribute('title')).toBe(
      'openai:qwen3-coder-flash · https://dashscope.aliyuncs.com/compatible-mode/v1',
    );
    expect(fastBtn?.textContent).not.toContain('…');

    const imageBtn = buttons.find(
      (b) => b.textContent?.trim() === 'Wanx Image · images.example',
    );
    expect(imageBtn).toBeDefined();
    expect(imageBtn?.getAttribute('title')).toBe(
      'openai:wanx-v1 · https://images.example/v1',
    );

    const fallbacksBtn = buttons.find(
      (b) => b.textContent?.trim() === 'Qwen3 Coder Flash, DeepSeek V3',
    );
    expect(fallbacksBtn).toBeDefined();
    expect(fallbacksBtn?.getAttribute('title')).toBe(
      'qwen3-coder-flash, deepseek-v3',
    );
  });

  it('localizes and selects none (Off / 关闭) in model.reasoningEffort dropdown', async () => {
    const setValue = vi.fn(() =>
      Promise.resolve({} as DaemonSettingUpdateResult),
    );
    const setting: DaemonSettingDescriptor = {
      key: 'model.reasoningEffort',
      type: 'enum',
      label: 'Reasoning Effort',
      category: 'Model',
      requiresRestart: false,
      default: undefined,
      writableScopes: ['workspace', 'user'],
      options: [
        { value: 'none', label: 'Off' },
        { value: 'low', label: 'Low' },
        { value: 'high', label: 'High' },
      ],
      values: { effective: 'high', workspace: 'high' },
    };

    const zhContainer = render(
      <I18nProvider language="zh-CN">
        <SettingsMessage
          settingsState={makeState([setting], setValue)}
          embedded
          initialCategory="Model"
          onLanguageChange={vi.fn()}
          onOutputLanguageChange={vi.fn()}
          onThemeChange={vi.fn()}
          onSubDialog={vi.fn()}
          chatWidthMode="1000"
          onChatWidthModeChange={vi.fn()}
        />
      </I18nProvider>,
    );
    const zhTrigger = zhContainer.querySelector<HTMLButtonElement>(
      'button[role="combobox"]',
    )!;
    await act(async () => zhTrigger.click());
    const zhOptions = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    );
    expect(zhOptions.map((el) => el.textContent?.trim())).toEqual([
      '关闭',
      '低',
      '高',
    ]);
    await act(async () => zhOptions[0]!.click());
    expect(setValue).toHaveBeenCalledWith(
      'workspace',
      'model.reasoningEffort',
      'none',
    );

    cleanupMounted();

    const enContainer = renderPanel(
      makeState(
        [{ ...setting, values: { effective: 'none', workspace: 'none' } }],
        setValue,
      ),
      { initialCategory: 'Model' },
    );
    const enTrigger = enContainer.querySelector<HTMLButtonElement>(
      'button[role="combobox"]',
    )!;
    expect(enTrigger.textContent?.trim()).toBe('Off');
  });
});
