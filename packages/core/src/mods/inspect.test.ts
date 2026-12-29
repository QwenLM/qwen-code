/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { inspectMod, MOD_HOST_NAMES } from './inspect.js';

describe('inspecting a Mod', () => {
  const directories: string[] = [];

  afterEach(async () => {
    await Promise.all(
      directories
        .splice(0)
        .map((directory) => fs.rm(directory, { recursive: true, force: true })),
    );
  });

  async function mod(
    files: Record<string, string>,
    manifest: Record<string, unknown> = {},
  ) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mod-inspect-'));
    directories.push(directory);
    const all: Record<string, string> = {
      '.claude-plugin/plugin.json': JSON.stringify({
        name: 'example',
        version: '1.0.0',
        ...manifest,
      }),
      'hooks/hooks.json': JSON.stringify({ modules: ['./register.ts'] }),
      ...files,
    };
    for (const [name, text] of Object.entries(all)) {
      await fs.mkdir(path.dirname(path.join(directory, name)), {
        recursive: true,
      });
      await fs.writeFile(path.join(directory, name), text);
    }
    return directory;
  }

  const hosts = (
    terminal: boolean,
    headless: boolean,
    webShell: boolean,
    inkScrollback = terminal,
  ) => ({
    terminal,
    inkScrollback,
    headless,
    webShell,
  });

  it('imports the built inspector in a fresh Node process', () => {
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        'await import("@qwen-code/qwen-code-core/mods/inspect.js")',
      ],
      { encoding: 'utf8', timeout: 10_000 },
    );
    expect(result.status).toBe(0);
  });

  it('says where each hook and call runs, without running a hook', async () => {
    const directory = await mod(
      {
        'hooks/register.ts': `import { save } from './save.js';
          export function register(on: any) {
            on('session.start', async ($, e, next) => {
              await $.command.register({ name: 'hello', description: 'Greet' });
              throw new Error('a hook ran');
            });
            on('command.run', { command: 'hello' }, () => ({ text: 'Hello' }));
            on('tool.call', { tool: 'Bash' }, ($, e, next) => next(e));
            on('ui.render', { component: 'AbovePrompt' }, ($, e, next) => next(e));
            on('ui.render', { component: 'AssistantMessage' }, ($, e, next) => next(e));
            on('ui.render', { component: 'Pane' }, ($, e, next) => next(e));
            on('ui.scroll', ($, e, next) => next(e));
            on('ui.key', async ($, e, next) => {
              $.ui.log($.plugin.name);
              await $.prompt.submit({ text: 'hi' });
              await save($);
              return next(e);
            });
          }`,
        'hooks/save.ts': `export const save = async ($: any) => {
          await $.store.set('a', 1);
          await $.fs.write({ path: 'a', text: '' });
        };`,
      },
      { dependencies: ['helper'] },
    );
    expect(await inspectMod(directory)).toEqual({
      name: 'example',
      hooks: [
        { name: 'command.run', runs: hosts(true, true, false) },
        { name: 'session.start', runs: hosts(true, true, true) },
        { name: 'tool.call', runs: hosts(true, true, false) },
        { name: 'ui.key', runs: hosts(false, false, false), isUnknown: true },
        {
          name: 'ui.render (AbovePrompt)',
          runs: hosts(true, false, false),
        },
        {
          name: 'ui.render (AssistantMessage)',
          runs: hosts(true, false, true, false),
        },
        {
          name: 'ui.render (other components)',
          runs: hosts(false, false, false),
        },
        { name: 'ui.scroll', runs: hosts(false, false, false) },
      ],
      calls: [
        { name: '$.command.register', runs: hosts(true, true, true) },
        { name: '$.fs.write', runs: hosts(false, false, false) },
        { name: '$.plugin.name', runs: hosts(true, true, true) },
        { name: '$.prompt.submit', runs: hosts(true, true, false) },
        { name: '$.store.set', runs: hosts(true, true, true) },
        { name: '$.ui.log', runs: hosts(true, true, true) },
      ],
      refusedOn: [],
      dependencies: ['helper'],
    });
  });

  it('applies component, surface and interactivity filters to each event', async () => {
    const directory = await mod({
      'hooks/register.ts': `export function register(on) {
        const pass = ($, e, next) => next(e);
        on('ui.*', { component: 'AbovePrompt' }, pass);
        on('!tool.call', { component: 'AbovePrompt' }, pass);
        on('ui.render', { component: 'AssistantMessage', surface: /^desktop$/ }, pass);
        on('ui.render', { component: 'AssistantMessage', surface: 'terminal' }, pass);
        on('session.start', { surface: null, isInteractive: false }, pass);
      }`,
    });
    const hooks = (await inspectMod(directory))!.hooks;
    expect(hooks).toEqual([
      { name: '!tool.call (AbovePrompt)', runs: hosts(true, false, false) },
      {
        name: 'session.start (surface=null, isInteractive=false)',
        runs: hosts(false, true, false),
      },
      { name: 'ui.* (AbovePrompt)', runs: hosts(true, false, false) },
      {
        name: 'ui.render (AssistantMessage, surface=desktop)',
        runs: hosts(false, false, true),
      },
      {
        name: 'ui.render (AssistantMessage, surface=terminal)',
        runs: hosts(true, false, false, false),
      },
    ]);
  });

  it('keeps native tool argument matchers separate from host fields', async () => {
    const directory = await mod({
      'hooks/register.ts': `export function register(on) {
        const pass = ($, e, next) => next(e);
        on('tool.call', { component: 'menu', surface: 'service', isInteractive: true }, pass);
        on('tool.*', { component: 'menu' }, pass);
        on('!ui.render', { surface: 'service' }, pass);
        on('tool.check', { component: 'menu' }, pass);
      }`,
    });

    const native = await inspectMod(directory);
    expect(native?.hooks).toEqual([
      { name: '!ui.render', runs: hosts(true, true, false) },
      { name: 'tool.*', runs: hosts(true, true, false) },
      { name: 'tool.call', runs: hosts(true, true, false) },
      { name: 'tool.check', runs: hosts(false, false, false) },
    ]);
    const claude = await inspectMod(directory, [
      { example: { toolDialect: 'claude' } },
    ]);
    expect(claude?.hooks.map(({ runs }) => runs)).toEqual(
      Array.from({ length: 4 }, () => hosts(false, false, false)),
    );
  });

  it('says where the operator setting refuses the Mod', async () => {
    const directory = await mod({
      'hooks/register.ts': `export function register(on) {
        on('tool.call', ($, e, next) => next(e));
      }`,
    });
    const refused = async (unsupportedEvents: string) =>
      (await inspectMod(directory, [{ example: { unsupportedEvents } }]))!
        .refusedOn;
    expect(await refused('skip')).toEqual([]);
    expect(await refused('reject')).toEqual(['webShell']);
  });

  it('lists every host under reject when the event is unavailable everywhere', async () => {
    const directory = await mod({
      'hooks/register.ts': `export function register(on) {
        on('classic.Stop', () => {});
      }`,
    });
    expect(
      (
        await inspectMod(directory, [
          { example: { unsupportedEvents: 'reject' } },
        ])
      )?.refusedOn,
    ).toEqual(MOD_HOST_NAMES);
  });

  it('gives register the options a session would', async () => {
    const directory = await mod(
      {
        'hooks/register.ts': `export function register(on, { event }) {
          on(event, ($, e, next) => next(e));
        }`,
      },
      {
        userConfig: {
          event: {
            type: 'string',
            title: 'Event',
            description: 'Event',
            default: 'turn.start',
          },
        },
      },
    );
    const names = async (scopes?: unknown[]) =>
      (await inspectMod(directory, scopes))!.hooks.map(({ name }) => name);
    expect(await names()).toEqual(['turn.start']);
    expect(
      await names([{ example: { options: { event: 'turn.complete' } } }]),
    ).toEqual(['turn.complete']);
  });

  it('uses marketplace-scoped options and rejection policy for an installed Mod', async () => {
    const directory = await mod(
      {
        '.qwen-extension-install.json': JSON.stringify({
          marketplaceConfig: {
            name: 'team',
            plugins: [{ name: 'other', description: 'x'.repeat(1024 * 1024) }],
          },
        }),
        'hooks/register.ts': `export function register(on, { event }) {
          on(event, ($, e, next) => next(e));
        }`,
      },
      {
        userConfig: {
          event: {
            type: 'string',
            title: 'Event',
            description: 'Event',
            required: true,
          },
        },
      },
    );
    const report = await inspectMod(directory, [
      { example: { options: { event: 'turn.start' } } },
      {
        'example@team': {
          options: { event: 'tool.call' },
          unsupportedEvents: 'reject',
        },
      },
    ]);
    expect(report?.hooks).toEqual([
      { name: 'tool.call', runs: hosts(true, true, false) },
    ]);
    expect(report?.refusedOn).toEqual(['webShell']);
  });

  it.each(['toolDialect', 'unsupportedEvents'])(
    'validates %s before evaluating the module',
    async (key) => {
      const directory = await mod({
        'hooks/register.ts': `throw new Error('module was evaluated');`,
      });
      await expect(
        inspectMod(directory, [{ example: { [key]: 'invalid' } }]),
      ).rejects.toThrow(`Invalid Mod ${key}`);
    },
  );

  it('excludes modules in unrecognized and Agent Plugins v1 directories', async () => {
    const directory = await mod({
      'hooks/register.ts': `throw new Error('module was evaluated');`,
    });
    await fs.unlink(path.join(directory, '.claude-plugin/plugin.json'));
    await expect(inspectMod(directory)).resolves.toBeUndefined();
    await fs.writeFile(
      path.join(directory, 'plugin.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
        name: 'example',
        version: '1.0.0',
      }),
    );
    await expect(inspectMod(directory)).resolves.toBeUndefined();
  });

  it('rejects an invalid native manifest even when a Claude manifest is present', async () => {
    const directory = await mod({
      'qwen-extension.json': '{}',
      'hooks/register.ts': `throw new Error('module was evaluated');`,
    });
    await expect(inspectMod(directory)).rejects.toThrow('missing "name"');
  });

  it('checks native extension settings before evaluating the Mod', async () => {
    const directory = await mod({
      'qwen-extension.json': JSON.stringify({
        name: 'native',
        settings: [
          { name: 'setting', description: 'Setting', envVar: 'bad-name' },
        ],
      }),
      'hooks/register.ts': `throw new Error('module was evaluated');`,
    });
    await expect(inspectMod(directory)).rejects.toThrow(
      'Extension setting "envVar" must be a valid environment variable name.',
    );
  });

  it('bounds the root plugin manifest read before evaluating a Mod', async () => {
    const directory = await mod({
      'plugin.json': JSON.stringify({ description: 'x'.repeat(1024 * 1024) }),
      'hooks/register.ts': `throw new Error('module was evaluated');`,
    });
    await expect(inspectMod(directory)).rejects.toThrow(
      '1 MiB regular-file limit',
    );
  });

  it.skipIf(process.platform === 'win32')(
    'classifies a root manifest that links to a file in the extension',
    async () => {
      const directory = await mod({
        'local-plugin.json': '{"name":"unrelated"}',
        'hooks/register.ts': 'export function register() {}',
      });
      await fs.symlink(
        'local-plugin.json',
        path.join(directory, 'plugin.json'),
      );
      expect((await inspectMod(directory))?.name).toBe('example');
      await fs.writeFile(
        path.join(directory, 'local-plugin.json'),
        '{"$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"}',
      );
      await expect(inspectMod(directory)).resolves.toBeUndefined();
    },
  );

  it('ignores a Gemini probe with no config and uses the Claude manifest', async () => {
    const directory = await mod({
      'gemini-extension.json': 'null',
      'hooks/register.ts': 'export function register() {}',
    });
    expect((await inspectMod(directory))?.name).toBe('example');
  });

  it('uses the Gemini name for a source the installer can convert', async () => {
    const directory = await mod({
      'gemini-extension.json': '{"name":"gemini-source","version":"1.0.0"}',
      'plugin.json': '{unrelated to Agent Plugins',
      'hooks/register.ts': 'export function register() {}',
    });
    expect((await inspectMod(directory))?.name).toBe('gemini-source');
  });

  it('uses the Qoder source manifest and its relative hooks path', async () => {
    const directory = await mod({
      'gemini-extension.json': '[]',
      '.qoder-plugin/plugin.json':
        '{"name":"qoder-source","hooks":"custom/hooks.json"}',
      'custom/hooks.json': '{"modules":["./register.js"]}',
      'custom/register.js': `export function register(on) {
        on('turn.start', ($, e, next) => next(e));
      }`,
      'hooks/register.ts': `throw new Error('Claude fallback was evaluated');`,
    });
    const report = await inspectMod(directory);
    expect(report?.name).toBe('qoder-source');
    expect(report?.hooks).toEqual([
      { name: 'turn.start', runs: hosts(true, true, true) },
    ]);
  });

  it.each<{
    name: string;
    mcpServers?: unknown;
    files?: Record<string, string>;
    reason: string;
  }>([
    {
      name: 'an inline array',
      mcpServers: [],
      reason: 'mcpServers must be an object or file path',
    },
    {
      name: 'an invalid inline server entry',
      mcpServers: { sample: null },
      reason: 'server entries must be JSON objects',
    },
    {
      name: 'an explicit file with malformed JSON',
      mcpServers: 'servers.json',
      files: { 'servers.json': '{' },
      reason: 'Invalid Qoder MCP configuration',
    },
    {
      name: 'an explicit file with an invalid wrapper',
      mcpServers: 'servers.json',
      files: { 'servers.json': '{"mcpServers":[]}' },
      reason: 'expected an "mcpServers" object',
    },
    {
      name: 'a default file without a wrapper',
      files: { '.mcp.json': '{"sample":{"command":"sample"}}' },
      reason: 'expected an "mcpServers" object',
    },
    {
      name: 'an invalid default server entry with a null inline value',
      mcpServers: null,
      files: { '.mcp.json': '{"mcpServers":{"sample":[]}}' },
      reason: 'server entries must be JSON objects',
    },
  ])(
    'rejects $name before evaluating the Qoder Mod',
    async ({ mcpServers, files, reason }) => {
      const directory = await mod({
        ...files,
        '.qoder-plugin/plugin.json': JSON.stringify({
          name: 'qoder',
          mcpServers,
        }),
        'hooks/register.ts': `throw new Error('module was evaluated');`,
      });
      await expect(inspectMod(directory)).rejects.toThrow(reason);
    },
  );

  it('throws the reason a session would report', async () => {
    const reason = async (source: string) =>
      inspectMod(await mod({ 'hooks/register.ts': source })).then(
        () => undefined,
        (error: Error) => error.message,
      );
    expect(await reason(`throw new Error('BROKEN');`)).toContain('BROKEN');
    expect(await reason(`export function register( {`)).toContain(
      'Invalid Mod TypeScript',
    );
    expect(
      await reason(
        `export const register = (on) => on('tools.call', () => {});`,
      ),
    ).toContain('Mod event not supported: tools.call');
  });

  it('is undefined for an extension without a Mod', async () => {
    const directory = await mod({ 'hooks/hooks.json': '{"hooks":{}}' });
    expect(await inspectMod(directory)).toBeUndefined();
  });
});
