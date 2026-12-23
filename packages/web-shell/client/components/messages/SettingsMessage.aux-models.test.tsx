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
  makeModelManagement as baseModelManagement,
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
  effective: string,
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
    values: { effective },
    ...extra,
  };
}

function makeModelManagement(): ModelManagementProps {
  return {
    ...baseModelManagement(),
    providers: [
      {
        kind: 'model_provider',
        status: 'ok',
        authType: 'openai',
        current: true,
        models: [
          {
            modelId: 'qwen3-coder-flash(openai)',
            baseModelId: 'qwen3-coder-flash',
            name: 'Qwen3 Coder Flash',
            baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
            isCurrent: true,
            isRuntime: false,
          },
          {
            modelId: 'deepseek-v3(openai)',
            baseModelId: 'deepseek-v3',
            name: 'DeepSeek V3',
            isCurrent: false,
            isRuntime: false,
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
  };
}

function rowValueText(container: HTMLElement, label: string): string {
  const row = Array.from(
    container.querySelectorAll<HTMLElement>('[data-slot="field"]'),
  ).find(
    (candidate) =>
      candidate.querySelector('[data-slot="field-label"] > span')
        ?.textContent === label,
  );
  if (!row) throw new Error(`Settings row not found: ${label}`);
  return row.querySelector('button')?.textContent?.trim() ?? '';
}

type PanelOptions = NonNullable<Parameters<typeof renderPanel>[1]>;

function renderModelPanel(
  settings: DaemonSettingDescriptor[],
  overrides: PanelOptions = {},
  setValue = vi.fn(),
) {
  return renderPanel(makeState(settings, setValue), {
    initialCategory: 'Model',
    ...overrides,
  });
}

describe('SettingsMessage auxiliary models and reasoningEffort', () => {
  it('groups media after other auxiliary models and keeps each scoped picker', () => {
    const onSubDialog = vi.fn();
    const container = renderModelPanel(
      [
        makeModelSetting('voiceModel', 'Voice Model', ''),
        makeModelSetting('fastModel', 'Fast Model', ''),
        makeModelSetting('imageModel', 'Image Model', ''),
        makeModelSetting('compactionModel', 'Compaction Model', ''),
        makeModelSetting('videoModel', 'Video Model', ''),
      ],
      {
        initialScope: 'workspace',
        modelManagementSectionProps: makeModelManagement(),
        onSubDialog,
      },
    );
    const fields = Array.from(
      container.querySelectorAll<HTMLElement>(
        '[data-slot="field"], [data-slot="field-separator"]',
      ),
    );
    expect(
      fields.map((field) =>
        (
          field.querySelector('[data-slot="field-label"] > span') ?? field
        ).textContent?.trim(),
      ),
    ).toEqual([
      'Fast Model',
      'Compaction Model',
      'Multimedia',
      'Voice Model',
      'Image Model',
      'Video Model',
    ]);
    act(() => {
      for (const field of fields) field.querySelector('button')?.click();
    });
    expect(onSubDialog.mock.calls).toEqual([
      ['fastModel', 'workspace'],
      ['compactionModel', 'workspace'],
      ['voiceModel', 'workspace'],
      ['imageModel', 'workspace'],
      ['videoModel', 'workspace'],
    ]);
  });

  it('renders empty advisorModel and imageModel as Disabled while keeping empty compactionModel as Use main model', () => {
    const container = renderModelPanel([
      makeModelSetting('advisorModel', 'Advisor Model', '', {
        writableScopes: ['user'],
        scopePolicy: 'user-only',
      }),
      makeModelSetting('imageModel', 'Image Model', ''),
      makeModelSetting('compactionModel', 'Compaction Model', ''),
    ]);

    clickUserTab(container);

    const buttons = Array.from(container.querySelectorAll('button')).map((b) =>
      b.textContent?.trim(),
    );
    expect(buttons.filter((text) => text === 'Disabled')).toHaveLength(2);
    expect(buttons.filter((text) => text === 'Use main model')).toHaveLength(1);
  });

  it('renders empty fastModel, visionModel and voiceModel as Use main model, Auto-select and Disabled instead of Select', () => {
    const container = renderModelPanel([
      makeModelSetting('fastModel', 'Fast Model', ''),
      makeModelSetting('visionModel', 'Vision Model', ''),
      makeModelSetting('voiceModel', 'Voice Model', ''),
    ]);

    expect(rowValueText(container, 'Fast Model')).toBe('Use main model');
    expect(rowValueText(container, 'Vision Model')).toBe('Auto-select');
    expect(rowValueText(container, 'Voice Model')).toBe('Disabled');
  });

  it('formats auxiliary model selectors and modelFallbacks cleanly with full title tooltips instead of 24-char truncation', () => {
    const pinnedFast =
      'openai:qwen3-coder-flash\0https://dashscope.aliyuncs.com/compatible-mode/v1';
    const pinnedImage = 'openai:wanx-v1\0https://images.example/v1';
    const container = renderModelPanel(
      [
        makeModelSetting('fastModel', 'Fast Model', pinnedFast),
        makeModelSetting('imageModel', 'Image Model', pinnedImage),
        makeModelSetting(
          'modelFallbacks',
          'Model Fallbacks',
          'qwen3-coder-flash,deepseek-v3',
        ),
      ],
      { modelManagementSectionProps: makeModelManagement() },
    );

    const advanced = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-slot="collapsible-trigger"]',
      ),
    ).find((button) => button.textContent?.trim() === 'Advanced settings');
    act(() => advanced?.click());

    const buttons = Array.from(container.querySelectorAll('button'));
    const byLabel = (label: string) =>
      buttons.find((b) => b.textContent?.trim() === label);
    const fastLabel = 'Qwen3 Coder Flash · dashscope.aliyuncs.com';
    for (const [label, title] of [
      [
        fastLabel,
        'openai:qwen3-coder-flash · https://dashscope.aliyuncs.com/compatible-mode/v1',
      ],
      [
        'Wanx Image · images.example',
        'openai:wanx-v1 · https://images.example/v1',
      ],
      ['Qwen3 Coder Flash, DeepSeek V3', 'qwen3-coder-flash, deepseek-v3'],
    ]) {
      const button = byLabel(label);
      expect(button).toBeDefined();
      expect(button?.getAttribute('title')).toBe(title);
    }
    expect(byLabel(fastLabel)?.textContent).not.toContain('…');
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

    const enContainer = renderModelPanel(
      [{ ...setting, values: { effective: 'none', workspace: 'none' } }],
      {},
      setValue,
    );
    const enTrigger = enContainer.querySelector<HTMLButtonElement>(
      'button[role="combobox"]',
    )!;
    expect(enTrigger.textContent?.trim()).toBe('Off');
  });

  it('keeps auxiliary model rows vertically stacked until @xl/field-group and allows title/badge wrapping', () => {
    const container = renderModelPanel([
      makeModelSetting(
        'compactionModel',
        'Compaction Model',
        'openai:qwen3-coder-flash',
        {
          values: {
            effective: 'openai:qwen3-coder-flash',
            workspace: 'openai:qwen3-coder-flash',
          },
        },
      ),
    ]);
    const field = Array.from(
      container.querySelectorAll<HTMLElement>('[data-slot="field"]'),
    ).find(
      (candidate) =>
        candidate.querySelector('[data-slot="field-label"] > span')
          ?.textContent === 'Compaction Model',
    );
    expect(field).toBeDefined();
    expect(field?.className).toContain('@xl/field-group:flex-row');
    expect(field?.className).not.toContain('@md/field-group:flex-row');

    const title = field?.querySelector<HTMLElement>(
      '[data-slot="field-label"]',
    );
    expect(title?.className).toContain('max-w-full');
    expect(title?.className).toContain('flex-wrap');

    const button = field?.querySelector<HTMLButtonElement>(
      'button:not([data-reset-setting])',
    );
    expect(button?.className).toContain('max-w-[min(260px,100%)]');

    const controlGroup = button?.parentElement;
    expect(controlGroup?.className).toContain('max-w-full');
    expect(controlGroup?.className).toContain('@xl/field-group:justify-end');
    expect(controlGroup?.className).toContain('justify-start');
  });
});
