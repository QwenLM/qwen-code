/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  getQwenOAuthConfig,
  QWEN_SUBSCRIPTION_BASE_URL,
} from '@qwen-code/qwen-code-core/qwen/oauth-config.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { modelCommand } from './modelCommand.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { loadSettings, SettingScope } from '../../config/settings.js';

let home: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), 'video-selector-'));
  vi.stubEnv('QWEN_HOME', home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});
it('refreshes the video scene and saves only a discovered subscription selection', async () => {
  const model = {
    id: 'movie',
    authType: AuthType.QWEN_SUBSCRIPTION,
    label: 'movie',
    baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
    subscriptionScenes: ['video' as const],
    subscriptionChatModel: false,
  };
  writeFileSync(
    path.join(home, 'subscription_credentials.json'),
    JSON.stringify({
      ...getQwenOAuthConfig(),
      revision: 'login',
      tokens: {
        access_token: 'test',
        refresh_token: 'test',
        token_type: 'Bearer',
        scope: 'model:invoke',
        expires_in: 3600,
        expiresAt: Date.now() + 3600000,
      },
      scenes: { video: [{ id: model.id }] },
    }),
  );
  const settings = loadSettings(home, {
    skipLoadEnvironment: true,
    workspaceTrusted: true,
  });
  const setVideoModel = vi.fn();
  const refreshSubscriptionScenes = vi
    .fn()
    .mockResolvedValue({ cached: false });
  const getSubscriptionModelIds = vi.fn().mockReturnValue(['movie']);
  const services = {
    config: {
      getModelProvidersConfig: () => ({}),
      getProviderProtocolConfig: () => ({}),
      getAllConfiguredModels: () => [model],
      refreshSubscriptionScenes,
      getSubscriptionModelIds,
      setVideoModel,
    },
  };
  const run = (id: string) => {
    const args = '--video ' + id + ' --global';
    const context = createMockCommandContext({
      services,
      executionMode: 'interactive',
      invocation: { name: 'model', args, raw: '/model ' + args },
    });
    return modelCommand.action!(
      { ...context, services: { ...context.services, settings } },
      args,
    );
  };
  const selector = 'qwen-subscription:movie';
  expect(await run(selector)).toMatchObject({ messageType: 'info' });
  expect(getSubscriptionModelIds).toHaveBeenCalledWith('video');
  expect(settings.user.settings.videoModel).toBe(selector);
  expect(
    settings.user.settings.modelProviders?.['qwen-subscription'],
  ).toMatchObject([
    {
      id: 'movie',
      subscriptionScenes: ['video'],
      subscriptionChatModel: false,
    },
  ]);
  expect(setVideoModel).toHaveBeenCalledWith(selector);
  getSubscriptionModelIds.mockReturnValue([]);
  expect(await run(selector)).toMatchObject({ messageType: 'error' });
  expect(await run('openai:missing')).toMatchObject({ messageType: 'error' });
  expect(refreshSubscriptionScenes).toHaveBeenCalledTimes(2);
  expect(setVideoModel).toHaveBeenCalledTimes(1);
});

it('opens the video picker and persists an endpoint-qualified route independently', async () => {
  const setValue = vi.fn();
  const setVideoModel = vi.fn();
  const model = {
    id: 'movie',
    baseUrl: 'https://video.example/v1',
    envKey: 'VIDEO_KEY',
    videoOnly: true,
    videoProtocol: 'openai-videos' as const,
  };
  const services = {
    config: {
      getModelProvidersConfig: () => ({ openai: [model] }),
      getProviderProtocolConfig: () => ({}),
      setVideoModel,
    },
    settings: { setValue, merged: {}, isTrusted: true },
  };
  const run = (args: string) =>
    modelCommand.action!(
      createMockCommandContext({
        services,
        executionMode: 'interactive',
        invocation: { name: 'model', args, raw: '/model ' + args },
      }),
      args,
    );
  expect(await run('--video')).toMatchObject({
    type: 'dialog',
    dialog: 'video-model',
  });
  expect(await run('--video movie --global')).toMatchObject({
    type: 'message',
    messageType: 'info',
  });
  expect(setValue).toHaveBeenCalledWith(
    SettingScope.User,
    'videoModel',
    'openai:movie\0https://video.example/v1',
  );
  expect(setVideoModel).toHaveBeenCalledWith(
    'openai:movie\0https://video.example/v1',
  );
  model.baseUrl = 'https://video.example/alternate/';
  expect(await run('--video openai:movie --project')).toMatchObject({
    messageType: 'info',
  });
  const pinned = 'openai:movie\0https://video.example/alternate/';
  expect(setValue).toHaveBeenLastCalledWith(
    SettingScope.Workspace,
    'videoModel',
    pinned,
  );
  expect(setVideoModel).toHaveBeenLastCalledWith(pinned);
  expect(await run('--video unknown')).toMatchObject({
    messageType: 'error',
  });
  expect(setVideoModel).toHaveBeenCalledTimes(2);
});
