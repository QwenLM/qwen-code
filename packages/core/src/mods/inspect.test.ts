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
        { name: '$.prompt.submit', runs: hosts(true, true, false) },
        { name: '$.store.set', runs: hosts(true, true, true) },
        { name: '$.ui.log', runs: hosts(true, true, true) },
      ],
      refusedOn: [],
      dependencies: ['helper'],
    });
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
