/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { ModRuntime } from './runtime.js';
import { MOD_MAX_SOURCE_BYTES, type ModLog, type ModPlugin } from './types.js';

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
    mods: Record<string, { source: string; requires?: ModPlugin['requires'] }>,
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
      needs: {
        source: command('needs'),
        requires: [{ id: 'throws', direct: false }],
      },
      throws: { source: "throw new Error('at load');" },
      syntax: { source: 'export function register( {' },
      registers: {
        source: "export function register(on) { on('tools.call', () => {}); }",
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

  it('loads a full group of large bundles containing quotes', async () => {
    const line = 'Labels: "ready", "loading", "done".\n';
    const comment = line.repeat(
      Math.floor((MOD_MAX_SOURCE_BYTES - 1024) / line.length),
    );
    const bundles = Object.fromEntries(
      Array.from({ length: 31 }, (_, i) => [
        `large${i}`,
        { source: `${command(`large${i}`)}\n/*${comment}*/` },
      ]),
    );
    const { runtime } = await load({
      ...bundles,
      healthy: { source: command('healthy') },
    });
    expect(runtime.failed.size).toBe(0);
    expect(await runtime.runCommand('large30', '', signal())).toBe(
      'large30 ran',
    );
    expect(await runtime.runCommand('healthy', '', signal())).toBe(
      'healthy ran',
    );
  }, 30_000);

  it('uses the remaining Mods to determine hook order', async () => {
    const source = `export function register(on) {
      on('session.start', ($, e, next) => {
        $.ui.log('started');
        return next(e);
      });
    }`;
    const mods = {
      first: { source },
      second: { source },
      consumer: { source, requires: [{ id: 'first', direct: true }] },
    };
    const loaded = await load(mods);
    expect(loaded.logs.map(({ plugin }) => plugin)).toEqual([
      'second',
      'consumer',
      'first',
    ]);
    const failed = await load({
      ...mods,
      consumer: { ...mods.consumer, source: 'throw new Error("load failed");' },
    });
    expect(failed.runtime.failed.has('consumer')).toBe(true);
    expect(failed.logs.map(({ plugin }) => plugin)).toEqual([
      'first',
      'second',
    ]);
  });

  it('shares one deadline across module evaluation and registration', async () => {
    const groups = await Promise.all(
      [
        `export async function register() { for (;;) await null; }`,
        `function initialize() {
          const until = Date.now() + 5500;
          while (Date.now() < until) {}
        }
        initialize();
        export function register() { initialize(); }`,
      ].map((source) =>
        load({ slow: { source }, healthy: { source: command('healthy') } }),
      ),
    );
    for (const { runtime } of groups) {
      expect(runtime.failed).toEqual(
        new Map([['slow', 'Error: Loading timed out.']]),
      );
      expect(await runtime.runCommand('healthy', '', signal())).toBe(
        'healthy ran',
      );
    }
  }, 30_000);
});
