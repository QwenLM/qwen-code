/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolNames } from '../tools/tool-names.js';
import { Config, type ConfigParameters } from './config.js';

describe('Video tool availability', () => {
  const makeConfig = (overrides: Partial<ConfigParameters>) =>
    new Config({
      targetDir: tmpdir(),
      cwd: tmpdir(),
      debugMode: false,
      model: 'test-model',
      interactive: true,
      chatRecording: true,
      trustedFolder: true,
      folderTrust: true,
      telemetry: { enabled: false },
      ...overrides,
    });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  it.each([
    { safeMode: true },
    { bareMode: true },
    { trustedFolder: false },
    { chatRecording: false },
    { provisionalWorkspace: true },
  ])('blocks video tasks with %o', (override) => {
    const config = makeConfig(override);
    expect(config.canRunVideoTasks()).toBe(false);
  });

  it('registers video_gen on selection without changing image_gen and disables it on clear', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'video-config-'));
    vi.stubEnv('QWEN_HOME', cwd);
    vi.stubEnv('TEST_MEDIA_KEY', 'test-only');
    const route = {
      baseUrl: 'https://media.example/api/v1',
      envKey: 'TEST_MEDIA_KEY',
    };
    const config = makeConfig({
      cwd,
      targetDir: cwd,
      // AgentTool kicks off background refreshSubagents() -> setTools() calls
      // during initialize(), racing this test's exact setTools() count assertions.
      excludeTools: [ToolNames.AGENT],
      modelProvidersConfig: {
        openai: [
          {
            ...route,
            id: 'studio-alias',
            videoOnly: true,
            videoProtocol: 'dashscope-video',
          },
          { ...route, id: 'qwen-image-2.0', imageOnly: true },
        ],
      },
      imageModel: `openai:qwen-image-2.0\0${route.baseUrl}`,
    });
    try {
      await config.initialize({
        skipLlmInitialization: true,
        skipMcpDiscovery: true,
        skipHooks: true,
        skipFileCheckpointing: true,
        skipSkillManager: false,
      });
      const registeredToolNames = () =>
        config.getToolRegistry().getAllToolNames();
      expect(registeredToolNames()).not.toContain(ToolNames.VIDEO_GEN);
      const refresh = vi.spyOn(config.getLlmClient(), 'setTools');
      await config.setVideoModel('openai:studio-alias');
      expect(config.isVideoGenerationEnabled()).toBe(false);
      expect(registeredToolNames()).not.toContain(ToolNames.VIDEO_GEN);
      expect(refresh).toHaveBeenCalledTimes(1);
      const detach = config
        .getVideoTaskManager()
        .setHost({ publish: vi.fn(), notify: vi.fn() });
      await vi.waitFor(
        () => {
          expect(registeredToolNames()).toContain(ToolNames.VIDEO_GEN);
          expect(
            config.getToolRegistry().getTool(ToolNames.VIDEO_GEN),
          ).toBeDefined();
          expect(refresh).toHaveBeenCalledTimes(2);
        },
        { timeout: 5_000 },
      );
      expect(config.isVideoGenerationEnabled()).toBe(true);
      expect(config.getVideoGenerationConfig()?.model).toBe('studio-alias');
      detach();
      expect(config.isVideoGenerationEnabled()).toBe(false);
      expect(
        config.getToolRegistry().getTool(ToolNames.VIDEO_GEN),
      ).toBeUndefined();
      await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(3));
      await config.setVideoModel(undefined);
      expect(config.isVideoGenerationEnabled()).toBe(false);
      expect(config.getImageGenerationConfig()?.model).toBe('qwen-image-2.0');
      expect(refresh).toHaveBeenCalledTimes(4);
    } finally {
      await config.shutdown();
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
