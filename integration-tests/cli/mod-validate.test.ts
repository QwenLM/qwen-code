/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { text } from 'node:stream/consumers';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { removeScratchDir } from '../scratch-dir.js';

const bundle = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const exec = promisify(execFile);

describe('qwen extensions validate on the built CLI', () => {
  let scratch: string;
  let workspace: string;
  let qwenHome: string;
  let env: NodeJS.ProcessEnv;

  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'qwen-mod-validate-'));
    workspace = join(scratch, 'workspace');
    qwenHome = join(scratch, 'settings');
    const home = join(scratch, 'home');
    await Promise.all([
      mkdir(join(workspace, '.qwen'), { recursive: true }),
      mkdir(qwenHome),
      mkdir(home),
    ]);
    env = {
      PATH: process.env['PATH'],
      HOME: home,
      USERPROFILE: home,
      QWEN_HOME: qwenHome,
      QWEN_RUNTIME_DIR: join(scratch, 'runtime'),
      QWEN_CODE_SYSTEM_SETTINGS_PATH: join(scratch, 'policy.json'),
      QWEN_CODE_SYSTEM_DEFAULTS_PATH: join(scratch, 'defaults.json'),
      QWEN_CODE_NO_RELAUNCH: '1',
      QWEN_TELEMETRY_DISABLED: '1',
    };
  });

  afterAll(async () => {
    if (scratch) await removeScratchDir(scratch);
  });

  async function mod(name: string, source: string, userConfig?: unknown) {
    const directory = join(scratch, name);
    const hooks = join(directory, 'hooks');
    await mkdir(hooks, { recursive: true });
    await Promise.all([
      writeFile(
        join(directory, 'qwen-extension.json'),
        JSON.stringify({
          name,
          version: '1.0.0',
          userConfig,
        }),
      ),
      writeFile(join(hooks, 'hooks.json'), '{"modules":["./register.js"]}'),
      writeFile(join(hooks, 'register.js'), source),
    ]);
    return directory;
  }

  it('reads configured options without writing settings on either exit status', async () => {
    const userPath = join(qwenHome, 'settings.json');
    const workspacePath = join(workspace, '.qwen/settings.json');
    const defaultsPath = join(scratch, 'defaults.json');
    const policyPath = join(scratch, 'policy.json');
    const homeEnvPath = join(qwenHome, '.env');
    const defaults = JSON.stringify({
      env: { MOD_VALIDATE_EVENT: 'turn.complete' },
    });
    const policy = JSON.stringify({ env: { MOD_VALIDATE_POLICY: 'reject' } });
    const user = JSON.stringify({
      env: { MOD_VALIDATE_EVENT: 'turn.start', MOD_VALIDATE_POLICY: 'skip' },
      pluginConfigs: {
        strict: {
          options: { event: '${MOD_VALIDATE_EVENT}' },
          unsupportedEvents: '${MOD_VALIDATE_POLICY}',
        },
      },
    });
    const workspaceSettings = '{"broken":\n';
    await Promise.all([
      writeFile(userPath, user),
      writeFile(workspacePath, workspaceSettings),
      writeFile(defaultsPath, defaults),
      writeFile(policyPath, policy),
      writeFile(homeEnvPath, 'MOD_VALIDATE_EVENT=classic.Stop\n'),
      writeFile(join(workspace, '.env'), 'MOD_VALIDATE_EVENT=classic.Stop\n'),
    ]);
    const directory = await mod(
      'strict',
      'export function register(on, {event}) { on(event, ($, e, next) => next(e)); }',
      {
        event: {
          type: 'string',
          title: 'Event',
          description: 'Event name',
          required: true,
        },
      },
    );
    const args = [bundle, 'extensions', 'validate', directory];
    await expect(
      exec(process.execPath, args, {
        cwd: workspace,
        env: { ...env, MOD_VALIDATE_EVENT: '' },
        timeout: 30_000,
      }),
    ).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringContaining('is refused in every listed host'),
    });
    await expect(
      exec(process.execPath, args, {
        cwd: workspace,
        env: { ...env, MOD_VALIDATE_EVENT: 'tool.call' },
        timeout: 30_000,
      }),
    ).resolves.toMatchObject({
      stdout: expect.stringContaining('refuses it in: Web Shell (legacy ACP)'),
    });
    await writeFile(homeEnvPath, '');
    await expect(
      exec(process.execPath, args, { cwd: workspace, env, timeout: 30_000 }),
    ).resolves.toMatchObject({ stdout: expect.stringContaining('turn.start') });
    expect(await readFile(userPath, 'utf8')).toBe(user);
    expect(await readFile(workspacePath, 'utf8')).toBe(workspaceSettings);
    expect(await readFile(defaultsPath, 'utf8')).toBe(defaults);
    expect(await readFile(policyPath, 'utf8')).toBe(policy);
  });

  it('fails on a Qoder MCP declaration the installer rejects', async () => {
    const directory = join(scratch, 'invalid-qoder');
    const manifest = join(directory, '.qoder-plugin');
    const hooks = join(directory, 'hooks');
    await Promise.all([
      mkdir(manifest, { recursive: true }),
      mkdir(hooks, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(
        join(manifest, 'plugin.json'),
        '{"name":"qoder","mcpServers":[]}',
      ),
      writeFile(join(hooks, 'hooks.json'), '{"modules":["./register.js"]}'),
      writeFile(join(hooks, 'register.js'), 'export function register() {}'),
    ]);
    await expect(
      exec(process.execPath, [bundle, 'extensions', 'validate', directory], {
        cwd: workspace,
        env,
        timeout: 30_000,
      }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(
        'mcpServers must be an object or file path',
      ),
    });
  });

  it.each([
    ['qwen', 'qwen-extension.json', undefined],
    ['gemini', 'gemini-extension.json', undefined],
    ['claude-inline', '.claude-plugin/plugin.json', undefined],
    ['claude-explicit', '.claude-plugin/plugin.json', 'servers.json'],
    ['claude-default', '.claude-plugin/plugin.json', '.mcp.json'],
    ['claude-explicit-large', '.claude-plugin/plugin.json', 'servers.json'],
    ['claude-default-large', '.claude-plugin/plugin.json', '.mcp.json'],
  ])('rejects a null MCP server in %s', async (name, manifestName, mcpFile) => {
    const directory = join(scratch, name);
    const file = join(directory, manifestName);
    const hooks = join(directory, 'hooks');
    await Promise.all([
      mkdir(dirname(file), { recursive: true }),
      mkdir(hooks, { recursive: true }),
    ]);
    const servers = { demo: null };
    const mcpServers =
      mcpFile === '.mcp.json' ? undefined : (mcpFile ?? servers);
    await Promise.all([
      writeFile(file, JSON.stringify({ name, version: '1.0.0', mcpServers })),
      writeFile(join(hooks, 'hooks.json'), '{"modules":["./register.js"]}'),
      writeFile(join(hooks, 'register.js'), 'export function register() {}'),
    ]);
    if (mcpFile) {
      const padding = name.endsWith('-large') ? ' '.repeat(1024 * 1024) : '';
      await writeFile(
        join(directory, mcpFile),
        padding +
          JSON.stringify(
            mcpFile === '.mcp.json' ? { mcpServers: servers } : servers,
          ),
      );
    }
    await expect(
      exec(process.execPath, [bundle, 'extensions', 'validate', directory], {
        cwd: workspace,
        env,
        timeout: 30_000,
      }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(
        'Invalid MCP server configuration for "demo"',
      ),
    });
  });

  it('drains a full report when stdout waits for its reader', async () => {
    const directory = await mod(
      'large-report',
      `export function register(on) {
        on('ui.' + 'long'.repeat(4000), () => {});
        for (let i = 0; i < 110; i++) on('ui.fixture' + i, () => {});
      }`,
    );
    const child = spawn(
      process.execPath,
      [bundle, 'extensions', 'validate', directory],
      {
        cwd: workspace,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
      },
    );
    const closed = once(child, 'close');
    const stderr = text(child.stderr);
    await once(child.stdout, 'readable');
    await setTimeout(100);
    const output = await text(child.stdout);
    const [status, diagnostics] = await Promise.all([closed, stderr]);
    expect(status, diagnostics).toEqual([0, null]);
    expect(output).toContain('ui.fixture109');
    expect(output).toContain('another name than $ are missing.\n');
  });
});
