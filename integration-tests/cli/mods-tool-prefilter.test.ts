/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A Mod that hooks one tool on the built CLI: the other tools must run as they
 * do without Mods, and the hooked one must still pass its guard.
 */

import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';
import { removeScratchDir } from '../scratch-dir.js';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const bundle = join(repo, 'dist/cli.js');
const run = promisify(execFile);
const json = (file: string, value: unknown) =>
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');

const GUARD = `export function register(on) {
  on('tool.call', { tool: 'write_file' }, () => ({ deny: 'GUARDED' }));
}`;

describe('a Mod that hooks one tool', () => {
  let server: FakeOpenAIServer | undefined;
  let scratch: string | undefined;

  afterEach(async () => {
    await server?.close();
    if (scratch) await removeScratchDir(scratch);
    server = scratch = undefined;
  });

  it.skipIf(process.platform === 'win32')(
    'leaves the other tools parallel and still guards its own',
    async () => {
      scratch = mkdtempSync(join(tmpdir(), 'qwen-mods-tool-prefilter-'));
      const workspace = join(scratch, 'workspace');
      const home = join(scratch, 'home');
      const qwenHome = join(home, '.qwen');
      const plugin = join(scratch, 'guard');
      for (const directory of [
        workspace,
        qwenHome,
        join(plugin, '.claude-plugin'),
        join(plugin, 'hooks'),
      ])
        mkdirSync(directory, { recursive: true });
      json(join(qwenHome, 'settings.json'), {
        experimental: { mods: true },
        general: { enableAutoUpdate: false },
        memory: E2E_MEMORY_SETTINGS_DEFAULTS,
        security: {
          folderTrust: { enabled: false },
          auth: { selectedType: 'openai' },
        },
      });
      json(join(plugin, '.claude-plugin/plugin.json'), {
        name: 'guard',
        version: '1.0.0',
      });
      json(join(plugin, 'hooks/hooks.json'), { modules: ['./register.js'] });
      writeFileSync(join(plugin, 'hooks/register.js'), GUARD);
      const env = {
        PATH: process.env['PATH'],
        HOME: home,
        QWEN_HOME: qwenHome,
        QWEN_RUNTIME_DIR: join(scratch, 'runtime'),
        NO_PROXY: 'localhost,127.0.0.1',
        no_proxy: 'localhost,127.0.0.1',
        QWEN_SANDBOX: 'false',
        QWEN_CODE_DISABLE_CRON: '1',
        QWEN_CODE_DISABLE_UPDATE_CHECK: '1',
      };
      await run(
        process.execPath,
        [bundle, 'extensions', 'install', plugin, '--consent'],
        { cwd: workspace, env, timeout: 120_000 },
      );

      const target = join(workspace, 'new.txt');
      const rounds = [
        [
          fakeToolCall('run_shell_command', { command: 'cat first' }, 'one'),
          fakeToolCall('run_shell_command', { command: 'cat second' }, 'two'),
        ],
        [
          fakeToolCall(
            'write_file',
            { file_path: target, content: 'x' },
            'three',
          ),
        ],
      ];
      let messages = '';
      server = await startFakeOpenAIServer(({ body }) => {
        messages = JSON.stringify(body['messages']);
        const toolCalls = rounds.shift();
        return toolCalls ? { toolCalls } : { content: 'done' };
      });

      await run('mkfifo', ['first', 'second'], { cwd: workspace });
      // Writes to neither pipe until both have a reader, so the first `cat`
      // ends only if the second one runs beside it.
      const feeder = spawn(
        'sh',
        ['-c', 'exec 3>first 4>second; echo FED-1 >&3; echo FED-2 >&4'],
        { cwd: workspace, stdio: 'ignore' },
      );
      try {
        await run(
          process.execPath,
          [
            bundle,
            '-p',
            'go',
            '--approval-mode',
            'yolo',
            '--auth-type',
            'openai',
            '--model',
            'fixture',
            '--openai-base-url',
            server.baseUrl,
            '--openai-api-key',
            'fixture',
          ],
          { cwd: workspace, env, timeout: 60_000 },
        );
      } finally {
        feeder.kill();
      }
      expect(messages).toContain('FED-1');
      expect(messages).toContain('FED-2');
      expect(messages).toContain('GUARDED');
      expect(existsSync(target)).toBe(false);
    },
    180_000,
  );
});
