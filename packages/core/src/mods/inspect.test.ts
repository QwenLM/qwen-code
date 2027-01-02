/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { inspectMod } from './inspect.js';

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

  const hosts = (terminal: boolean, headless: boolean, webShell: boolean) => ({
    terminal,
    headless,
    webShell,
  });

  it('says where each hook and call runs, without running a hook', async () => {
    const directory = await mod(
      {
        'hooks/register.ts': `import { save } from './save.js';
          export function register(on: any) {
            on('session.start', async ($, e, next) => {
              throw new Error('a hook ran');
            });
            on('tool.call', { tool: 'Bash' }, ($, e, next) => next(e));
            on('ui.render', { component: 'AbovePrompt' }, ($, e, next) => next(e));
            on('ui.render', { component: 'AssistantMessage' }, ($, e, next) => next(e));
            on('ui.render', { component: 'Pane' }, ($, e, next) => next(e));
            on('ui.scroll', ($, e, next) => next(e));
            on('ui.key', async ($, e, next) => {
              $.ui.log($.plugin.name + $.plugin.root);
              $.ui.resolve(e);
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
        { name: 'session.start', runs: hosts(true, true, true) },
        { name: 'tool.call', runs: hosts(true, true, false) },
        { name: 'ui.key', runs: hosts(false, false, false), isUnknown: true },
        {
          name: 'ui.render (AbovePrompt)',
          runs: hosts(true, false, false),
        },
        {
          name: 'ui.render (AssistantMessage)',
          runs: hosts(true, false, true),
        },
        {
          name: 'ui.render (other components)',
          runs: hosts(false, false, false),
        },
        { name: 'ui.scroll', runs: hosts(false, false, false) },
      ],
      calls: [
        { name: '$.fs.write', runs: hosts(false, false, false) },
        { name: '$.plugin.name', runs: hosts(true, true, true) },
        { name: '$.plugin.root', runs: hosts(true, true, true) },
        { name: '$.prompt.submit', runs: hosts(true, true, false) },
        { name: '$.store.set', runs: hosts(true, true, true) },
        { name: '$.ui.log', runs: hosts(true, true, true) },
        { name: '$.ui.resolve', runs: hosts(true, true, true) },
      ],
      missingOptions: [],
      dependencies: ['helper'],
    });
  });

  const hooksOf = async (source: string) =>
    (await inspectMod(await mod({ 'hooks/register.ts': source })))!.hooks;

  it('keeps different results for hooks registered for the same event', async () => {
    expect(
      await hooksOf(`export function register(on) {
        const hook = ($, e, next) => next(e);
        on('session.start', hook);
        on('session.start', { component: 'AbovePrompt' }, hook);
      }`),
    ).toEqual([
      { name: 'session.start', runs: hosts(true, true, true) },
      {
        name: 'session.start (component matcher)',
        runs: hosts(false, false, false),
      },
    ]);
  });

  it('looks for a component only on the events that carry one', async () => {
    expect(
      await hooksOf(`export function register(on: any) {
        const hook = ($: any, e: any, next: any) => next(e);
        on('*', hook);
        on('ui.*', { component: 'AbovePrompt' }, hook);
        on('session.start', { component: 'AbovePrompt' }, hook);
        on('tool.call', { component: 'a tool argument' }, hook);
      }`),
    ).toEqual([
      { name: '*', runs: hosts(true, true, true) },
      {
        name: 'session.start (component matcher)',
        runs: hosts(false, false, false),
      },
      { name: 'tool.call (component matcher)', runs: hosts(true, true, false) },
      { name: 'ui.* (AbovePrompt)', runs: hosts(true, false, false) },
    ]);
  });

  it('says that the Web Shell registers a command and never runs it', async () => {
    const report = await inspectMod(
      await mod({
        'hooks/register.ts': `export function register(on: any) {
          on('session.start', async ($: any, e: any, next: any) => {
            await $.command.register({ name: 'hi', description: 'Hi' });
            return next(e);
          });
          on('command.run', () => ({ text: 'hi' }));
        }`,
      }),
    );
    expect(report).toMatchObject({
      hooks: [
        { name: 'command.run', runs: hosts(true, true, false) },
        { name: 'session.start', runs: hosts(true, true, true) },
      ],
      calls: [{ name: '$.command.register', runs: hosts(true, true, true) }],
    });
  });

  it('uses the default options and names the required ones without one', async () => {
    const text = (rest: object) => ({
      type: 'string',
      title: 'Event',
      description: 'Event',
      ...rest,
    });
    const manifest = {
      userConfig: {
        event: text({ default: 'turn.start' }),
        other: text({}),
        token: text({ required: true }),
      },
    };
    const inspect = async (source: string) =>
      inspectMod(await mod({ 'hooks/register.ts': source }, manifest));
    expect(
      await inspect(`export function register(on, { event }) {
        on(event, ($, e, next) => next(e));
      }`),
    ).toMatchObject({
      hooks: [{ name: 'turn.start' }],
      missingOptions: ['token'],
    });
    await expect(
      inspect(`export function register(on, { token }) {
        on(token.trim(), ($, e, next) => next(e));
      }`),
    ).rejects.toThrow(/\(checked without its required options: token\)$/);
  });

  it('refuses an extension whose Mod no session loads', async () => {
    const register = {
      'hooks/register.ts': `export function register() { throw new Error('ran'); }`,
    };
    await expect(
      inspectMod(
        await mod({
          ...register,
          'plugin.json': JSON.stringify({
            $schema:
              'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
            name: 'example',
          }),
        }),
      ),
    ).rejects.toThrow('no Mods from an Agent Plugins package');
    // The Qwen manifest decides, whatever the Claude one says.
    await expect(
      inspectMod(await mod({ ...register, 'qwen-extension.json': '{}' })),
    ).rejects.toThrow('The extension manifest has no name.');
    const other = await mod(register);
    await fs.rename(
      path.join(other, '.claude-plugin'),
      path.join(other, '.qoder-plugin'),
    );
    await expect(inspectMod(other)).rejects.toThrow(
      'gets one when it is installed',
    );
  });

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
