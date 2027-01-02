/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthType } from '../core/contentGenerator.js';
import * as omniFfmpeg from '../omni/ffmpeg.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import * as ripgrepUtils from '../utils/ripgrepUtils.js';
import { Config } from './config.js';

const temporaryDirectories = new Set<string>();

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of temporaryDirectories) {
    await fs.rm(dir, { recursive: true, force: true });
  }
  temporaryDirectories.clear();
});

describe('Config.initialize({ skipBuiltinTools: true })', () => {
  it('skips ripgrep probing, built-in tool registration, tool warmup, and refreshAuth web_search sync', async () => {
    const cwd = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-config-skip-tools-'),
    );
    temporaryDirectories.add(cwd);
    vi.stubEnv('OPENAI_API_KEY', 'test-openai-key');

    const ripgrepSpy = vi.spyOn(ripgrepUtils, 'canUseRipgrep');
    const registerFactorySpy = vi.spyOn(
      ToolRegistry.prototype,
      'registerFactory',
    );
    const registerToolSpy = vi.spyOn(ToolRegistry.prototype, 'registerTool');
    const ensureToolSpy = vi.spyOn(ToolRegistry.prototype, 'ensureTool');

    const config = new Config({
      sessionId: 'skip-builtin-tools-test',
      targetDir: cwd,
      cwd,
      debugMode: false,
      model: 'test-model',
      safeMode: true,
      experimentalZedIntegration: true,
      chatRecording: false,
      telemetry: { enabled: false },
      webSearch: { enabled: true },
      modelProvidersConfig: {
        [AuthType.USE_OPENAI]: [
          {
            id: 'test-model',
            baseUrl: 'https://api.example.invalid/v1',
            envKey: 'OPENAI_API_KEY',
            generationConfig: {
              contextWindowSize: 65_536,
            },
          },
        ],
      },
    });
    const syncWebSearchSpy = vi.spyOn(
      config as unknown as {
        syncWebSearchToolRegistration: (
          registry: ToolRegistry,
        ) => Promise<void>;
      },
      'syncWebSearchToolRegistration',
    );

    try {
      await config.initialize({
        skipHooks: true,
        skipMcpDiscovery: true,
        skipSkillManager: true,
        skipFileCheckpointing: true,
        lenientToolWarmup: true,
        skipBuiltinTools: true,
      });

      const registry = config.getToolRegistry();
      expect(registry.getAllToolNames()).toEqual([]);
      expect(registry.getFunctionDeclarations()).toEqual([]);
      expect(ripgrepSpy).not.toHaveBeenCalled();
      expect(registerFactorySpy).not.toHaveBeenCalled();
      expect(registerToolSpy).not.toHaveBeenCalled();
      expect(ensureToolSpy).not.toHaveBeenCalled();

      await config.refreshAuth(AuthType.USE_OPENAI, true);
      expect(syncWebSearchSpy).not.toHaveBeenCalled();
      expect(registry.getAllToolNames()).toEqual([]);
      expect(registry.getFunctionDeclarations()).toEqual([]);
    } finally {
      await config.shutdown({
        shutdownTelemetry: false,
        strictResourceCleanup: true,
      });
    }
  });

  it('honors isOmniEnabled() consistently across ripgrep, tool registry, warmup, and refreshAuth', async () => {
    const cwd = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-config-skip-tools-omni-'),
    );
    temporaryDirectories.add(cwd);
    vi.stubEnv('OPENAI_API_KEY', 'test-openai-key');

    const ripgrepSpy = vi
      .spyOn(ripgrepUtils, 'canUseRipgrep')
      .mockResolvedValue(false);
    vi.spyOn(omniFfmpeg, 'assertOmniRuntimeDependencies').mockResolvedValue(
      undefined,
    );

    const config = new Config({
      sessionId: 'skip-builtin-tools-omni-test',
      targetDir: cwd,
      cwd,
      debugMode: false,
      model: 'test-model',
      safeMode: true,
      experimentalZedIntegration: true,
      chatRecording: false,
      telemetry: { enabled: false },
      webSearch: { enabled: true },
      modelProvidersConfig: {
        [AuthType.USE_OPENAI]: [
          {
            id: 'test-model',
            baseUrl: 'https://api.example.invalid/v1',
            envKey: 'OPENAI_API_KEY',
            generationConfig: {
              contextWindowSize: 65_536,
            },
          },
        ],
      },
    });
    vi.spyOn(config, 'isOmniEnabled').mockReturnValue(true);
    const syncWebSearchSpy = vi.spyOn(
      config as unknown as {
        syncWebSearchToolRegistration: (
          registry: ToolRegistry,
        ) => Promise<void>;
      },
      'syncWebSearchToolRegistration',
    );

    try {
      await config.initialize({
        skipHooks: true,
        skipMcpDiscovery: true,
        skipSkillManager: true,
        skipFileCheckpointing: true,
        lenientToolWarmup: true,
        skipBuiltinTools: true,
      });

      expect(ripgrepSpy).toHaveBeenCalledTimes(1);
      expect(config.getToolRegistry().getAllToolNames().length).toBeGreaterThan(
        0,
      );

      syncWebSearchSpy.mockClear();
      await config.refreshAuth(AuthType.USE_OPENAI, true);
      expect(syncWebSearchSpy).toHaveBeenCalledTimes(1);
    } finally {
      await config.shutdown({
        shutdownTelemetry: false,
        strictResourceCleanup: true,
      });
    }
  });
});
