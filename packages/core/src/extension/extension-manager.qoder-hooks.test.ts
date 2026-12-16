/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeHookKey } from '../hooks/hook-key.js';
import { HookType } from '../hooks/types.js';
import { ExtensionManager } from './extensionManager.js';
import { ExtensionStore } from './extension-store.js';

describe('installed Qoder command hooks', () => {
  let root: string;
  let source: string;
  let manager: ExtensionManager;
  const token = '${QODER_PLUGIN_ROOT}';
  const command = `QODER_WORK=1 bash "${token}/hooks/check.sh"`;

  function write(file: string, value: unknown) {
    const target = path.join(source, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(value));
  }

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-hooks-'));
    source = path.join(root, 'source');
    vi.stubEnv('QODER_PLUGIN_ROOT', '/unrelated/plugin');
    vi.stubEnv('QWEN_CODE_FORCE_FILE_STORAGE', 'true');
    manager = new ExtensionManager({
      workspaceDir: root,
      isWorkspaceTrusted: true,
      usageStatisticsEnabled: false,
      extensionStore: new ExtensionStore({
        extensionsDir: path.join(root, 'with spaces $HOME & $&', 'extensions'),
        storeDir: path.join(root, 'store'),
      }),
    });
    await manager.refreshCache();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each(['inline', 'manifest path', 'default file'])(
    'binds %s hooks to the installed directory after the source is gone',
    async (format) => {
      const shell = {
        type: 'command',
        name: 'trace',
        command,
        timeout: 3,
        statusMessage: 'Tracing',
        env: { KEEP: 'yes', QODER_PLUGIN_ROOT: '/wrong' },
      };
      const exec = {
        type: HookType.Command as const,
        command: `${token}/bin/run`,
        args: [`${token}/path with spaces`, `${token}:${token}`],
      };
      const prompt = { type: 'prompt', prompt: `Review ${token}` };
      const hooks = {
        PreToolUse: [{ matcher: '*', hooks: [shell, exec, prompt] }],
      };
      const file = './hooks/qoderwork-hooks.json';
      write('.qoder-plugin/plugin.json', {
        name: 'probe',
        ...(format === 'inline' && { hooks }),
        ...(format === 'manifest path' && { hooks: file }),
      });
      if (format === 'manifest path') write(file, { hooks });
      write('hooks/hooks.json', {
        hooks: format === 'default file' ? hooks : {},
      });

      const installed = await manager.installExtension({
        type: 'local',
        source,
      });
      fs.rmSync(source, { recursive: true });
      await manager.refreshCache();
      const [reloaded] = manager.getLoadedExtensions();
      const directory = installed.path;
      const env = { QODER_PLUGIN_ROOT: directory };
      const reloadedExec = reloaded.hooks!.PreToolUse![0].hooks[1];
      expect(computeHookKey(reloadedExec, 'PreToolUse', '*')).toBe(
        computeHookKey(exec, 'PreToolUse', '*'),
      );
      expect(reloaded.hooks?.PreToolUse).toMatchObject([
        {
          matcher: '*',
          hooks: [
            { ...shell, env: { KEEP: 'yes', ...env } },
            {
              type: 'command',
              command: `${directory}/bin/run`,
              args: [
                `${directory}/path with spaces`,
                `${directory}:${directory}`,
              ],
              commandForDisplay: exec.command,
              argsForDisplay: exec.args,
              env,
            },
            {
              type: 'prompt',
              prompt:
                format === 'default file'
                  ? prompt.prompt
                  : 'Review /unrelated/plugin',
            },
          ],
        },
      ]);
      expect(reloaded.hooks?.PreToolUse?.[0].hooks[2]).not.toHaveProperty(
        'env',
      );
    },
  );

  it.each(['qwen-extension.json', '.claude-plugin/plugin.json'])(
    'keeps the normal environment resolution for %s',
    async (manifest) => {
      write(manifest, {
        name: 'other',
        version: '1.0.0',
        hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] },
      });
      const extension = await manager.installExtension({
        type: 'local',
        source,
      });
      const hook = extension.hooks?.Stop?.[0].hooks[0];
      expect(hook).toMatchObject({
        command: 'QODER_WORK=1 bash "/unrelated/plugin/hooks/check.sh"',
      });
      expect(hook).not.toHaveProperty('env');
    },
  );
});
