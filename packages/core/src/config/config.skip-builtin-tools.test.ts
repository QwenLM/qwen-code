/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolRegistry } from '../tools/tool-registry.js';
import * as ripgrepUtils from '../utils/ripgrepUtils.js';
import { Config } from './config.js';

const temporaryDirectories = new Set<string>();

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of temporaryDirectories) {
    await fs.rm(dir, { recursive: true, force: true });
  }
  temporaryDirectories.clear();
});

describe('Config.initialize({ skipBuiltinTools: true })', () => {
  it('skips ripgrep probing, built-in tool registration, and tool warmup', async () => {
    const cwd = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-config-skip-tools-'),
    );
    temporaryDirectories.add(cwd);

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
    });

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
    } finally {
      await config.shutdown({
        shutdownTelemetry: false,
        strictResourceCleanup: true,
      });
    }
  });
});
