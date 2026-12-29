/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { ModRuntime } from './runtime.js';
import type { ModLog } from './types.js';

const signal = () => new AbortController().signal;
const command = (name: string) => `export function register(on) {
  on('turn.step', ($, e, next) => next(e));
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: '${name}', description: '${name}' });
    return next(e);
  });
  on('command.run', { command: '${name}' }, () => ({ text: '${name} ran' }));
}`;

describe('loading several Mods', () => {
  const runtimes: ModRuntime[] = [];
  afterEach(async () => {
    await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
  });

  const load = async (
    mods: Record<string, { source: string; requires?: string[] }>,
  ) => {
    const logs: Array<ModLog & { plugin: string }> = [];
    const runtime = await ModRuntime.createGroup(
      Object.entries(mods).map(([id, { source, requires }]) => ({
        id,
        name: id,
        options: {},
        requires,
        source: { root: '/' + id, entry: `/${id}/mod.js`, source },
      })),
      '/workspace',
      (entry, plugin) => logs.push({ ...entry, plugin }),
      signal(),
    );
    runtimes.push(runtime);
    return { runtime, logs };
  };

  it('leaves out a Mod that cannot load, with the Mods that need it', async () => {
    const { runtime, logs } = await load({
      needs: { source: command('needs'), requires: ['throws'] },
      throws: { source: "throw new Error('at load');" },
      syntax: { source: 'export function register( {' },
      registers: {
        source: "export function register(on) { on('tool.calls', () => {}); }",
      },
      healthy: { source: command('healthy') },
    });
    expect([...runtime.failed.keys()].sort()).toEqual([
      'needs',
      'registers',
      'syntax',
      'throws',
    ]);
    expect(runtime.failed.get('throws')).toContain('at load');
    expect(runtime.failed.get('needs')).toBe(
      'Its dependency throws did not load.',
    );
    expect(await runtime.runCommand('healthy', '', signal())).toBe(
      'healthy ran',
    );
    // A Mod left out runs no hook and reports nothing of its own.
    expect(runtime.getCommands('needs')).toEqual([]);
    expect(logs.map(({ plugin }) => plugin)).toEqual(['healthy']);
  });

  it('stops waiting for a Mod that never finishes loading', async () => {
    const { runtime } = await load({
      hangs: {
        source: `export async function register() { for (;;) await null; }`,
      },
      healthy: { source: command('healthy') },
    });
    expect(runtime.failed).toEqual(
      new Map([['hangs', 'Error: Loading timed out.']]),
    );
    expect(await runtime.runCommand('healthy', '', signal())).toBe(
      'healthy ran',
    );
  }, 30_000);
});
