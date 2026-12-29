/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { render, cleanup } from '@testing-library/react';
import { it, expect, vi, afterEach } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { ModelDialog } from './ModelDialog.js';
import { DescriptiveRadioButtonSelect } from './shared/DescriptiveRadioButtonSelect.js';
import { ConfigContext } from '../contexts/ConfigContext.js';
import { SettingsContext } from '../contexts/SettingsContext.js';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';

vi.mock('../hooks/useKeypress.js', () => ({ useKeypress: vi.fn() }));
vi.mock('./shared/DescriptiveRadioButtonSelect.js', () => ({
  DescriptiveRadioButtonSelect: vi.fn(() => null),
}));
vi.mock('@qwen-code/qwen-code-core/qwen/subscription-session.js', () => ({
  QwenSubscriptionSession: class {
    isSignedIn = () => false;
    onChange = () => () => {};
  },
}));
afterEach(cleanup);
it('shows the video protocol and saves the video selector independently', async () => {
  const model = {
    id: 'studio-alias',
    baseUrl: 'https://video.example/v1',
    envKey: 'VIDEO_KEY',
    videoOnly: true,
    videoProtocol: 'dashscope-video' as const,
  };
  const resolveVideoGenerationModel = vi.fn(() => ({
    ...model,
    model: model.id,
    apiKeyEnv: model.envKey,
  }));
  const setVideoModel = vi.fn();

  const mockSettings = {
    merged: {},
    user: { settings: {} },
    workspace: { settings: {} },
    isTrusted: true,
    setValue: vi.fn(),
  } as unknown as LoadedSettings;
  const config = {
    getAuthType: () => 'openai',
    getModel: () => 'main',
    getModelsConfig: () => ({ getGenerationConfig: () => ({}) }),
    getModelProvidersConfig: () => ({ openai: [model] }),
    getProviderProtocolConfig: () => ({}),
    resolveVideoGenerationModel,
    setVideoModel,
  } as unknown as Config;
  const { getByText, queryByText } = render(
    <SettingsContext.Provider value={mockSettings}>
      <ConfigContext.Provider value={config}>
        <ModelDialog isVideoModelMode onClose={vi.fn()} />
      </ConfigContext.Provider>
    </SettingsContext.Provider>,
  );
  expect(resolveVideoGenerationModel).not.toHaveBeenCalled();
  expect(getByText('Video API:')).toBeDefined();
  expect(getByText('dashscope-video')).toBeDefined();
  const select = vi.mocked(DescriptiveRadioButtonSelect).mock.calls[0][0];
  expect(select.items[0].description).toBe('');
  await select.onSelect(select.items[0].value);
  const selector = 'openai:studio-alias\0https://video.example/v1';
  expect(mockSettings.setValue).toHaveBeenCalledWith(
    SettingScope.User,
    'videoModel',
    selector,
  );
  expect(setVideoModel).toHaveBeenCalledWith(selector);
  expect(queryByText('Modality:')).toBeNull();
  expect(queryByText('Context Window:')).toBeNull();
});
