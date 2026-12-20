/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModRuntime } from './runtime.js';
import { ModStore } from './store.js';
import {
  MOD_MAX_BYTES,
  type ModHostReads,
  type ModModelHost,
  type ModSessionMessage,
} from './types.js';
import { setupRuntimeTests, signal } from './runtime-test-fixtures.js';

describe('ModRuntime with the real QuickJS worker', () => {
  const { runtimes, logs } = setupRuntimeTests();

  describe('$.store', () => {
    const dirs: string[] = [];
    afterEach(async () => {
      await Promise.all(
        dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
      );
    });
    const storeDir = () => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-mod-store-'));
      dirs.push(dir);
      return dir;
    };
    // Each plugin's `go` command runs `body` and answers with what it returns.
    const command = (body: string) => `export function register(on) {
      on('session.start', async ($, e, next) => {
        await $.command.register({name: 'go-' + $.plugin.name, description: 'Go'});
        return next(e);
      });
      on('command.run', async ($, e, next) => {
        if (e.command !== 'go-' + $.plugin.name) return next(e);
        try { return {text: JSON.stringify(await (async () => { ${body} })())}; }
        catch (error) { return {text: JSON.stringify('rejected: ' + String(error))}; }
      });
    }`;
    const createStore = async (
      sources: string[],
      store?: string | ModStore,
      host?: ModModelHost,
    ) => {
      const runtime = await ModRuntime.createGroup(
        sources.map((source, index) => ({
          id: `mod-${index}`,
          name: `mod-${index}`,
          source: { root: '/fixture', entry: '/fixture/mod.js', source },
          options: {},
        })),
        '/workspace',
        (log) => logs.push(log),
        signal(),
        undefined,
        null,
        '1.2.3',
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        host,
        typeof store === 'string' ? new ModStore(store) : store,
      );
      runtimes.push(runtime);
      return runtime;
    };
    const go = async (runtime: ModRuntime, plugin = 'mod-0') =>
      JSON.parse(await runtime.runCommand(`go-${plugin}`, '', signal()));

    it('keeps JSON values in the order their keys were first set, between sessions', async () => {
      const dir = storeDir();
      const writer = await createStore(
        [
          command(`
            await $.store.set('first', 0);
            await $.store.set('10', 'ten');
            await $.store.set('2', 'two');
            await $.store.set('__proto__', {own: true});
            await $.store.set('when', {at: new Date(0), gone: undefined, map: new Map([[1, 2]])});
            await $.store.set('10', 'ten again');
            await $.store.delete('2');
            await $.store.delete('never set');
            return [await $.store.keys(), await $.store.get('10'), await $.store.get('nothing') === undefined];
          `),
        ],
        dir,
      );
      expect(await go(writer)).toEqual([
        ['first', '10', '__proto__', 'when'],
        'ten again',
        true,
      ]);
      // Another session, later, reads what this one kept.
      const reader = await createStore(
        [
          command(
            `return [await $.store.keys(), await $.store.get('__proto__'), await $.store.get('when')];`,
          ),
        ],
        dir,
      );
      expect(await go(reader)).toEqual([
        ['first', '10', '__proto__', 'when'],
        { own: true },
        { at: '1970-01-01T00:00:00.000Z', map: {} },
      ]);
    });

    it('keeps one store per plugin', async () => {
      const runtime = await createStore(
        [
          command(
            `await $.store.set('k', $.plugin.name); return $.store.keys();`,
          ),
          command(
            `return [await $.store.keys(), await $.store.get('k') === undefined];`,
          ),
        ],
        storeDir(),
      );
      expect(await go(runtime, 'mod-0')).toEqual(['k']);
      expect(await go(runtime, 'mod-1')).toEqual([[], true]);
    });

    it('rejects a new key before it would make keys() too large to return', async () => {
      const runtime = await createStore(
        [
          command(`
            const key = 'a'.repeat(140_000);
            await $.store.set(key, 1);
            let error;
            try { await $.store.set('b'.repeat(140_000), 2); }
            catch (caught) { error = String(caught); }
            return [error, (await $.store.keys()).map(k => k.length), await $.store.get(key)];
          `),
          `export function register(on) {
            on('store.keys', ($, e, next) => next(e));
          }`,
        ],
        storeDir(),
      );
      expect(await go(runtime)).toEqual([
        expect.stringContaining('the key list would be over'),
        [140_000],
        1,
      ]);
    });

    it.each([
      [
        'undefined',
        `await $.store.set('k', undefined)`,
        /takes a string key and a JSON value/,
      ],
      [
        'a function',
        `await $.store.set('k', () => 1)`,
        /takes a string key and a JSON value/,
      ],
      [
        'a cycle',
        `const a = {}; a.a = a; await $.store.set('k', a)`,
        /circular|cyclic/i,
      ],
      [
        'a key that is not a string',
        `await $.store.get(7)`,
        /takes a string key/,
      ],
    ])('rejects %s and keeps what was stored', async (_name, body, error) => {
      const runtime = await createStore(
        [
          command(`
            await $.store.set('kept', 1);
            try { ${body}; return 'no rejection'; }
            catch (error) { return [String(error), await $.store.get('kept')]; }
          `),
        ],
        storeDir(),
      );
      const [message, kept] = await go(runtime);
      expect(message).toMatch(error);
      expect(kept).toBe(1);
    });

    it('fails the call on a store file it cannot read, and leaves the file as it is', async () => {
      const dir = storeDir();
      writeFileSync(join(dir, 'mod-0.json'), '{"not": "a store"}');
      const runtime = await createStore(
        [
          command(`
            const results = [];
            for (const run of [() => $.store.get('k'), () => $.store.set('k', 1)])
              try { await run(); results.push('ok'); } catch (error) { results.push(String(error)); }
            return results;
          `),
        ],
        dir,
      );
      const results = await go(runtime);
      expect(results).toHaveLength(2);
      for (const result of results)
        expect(result).toMatch(/is not a store this version reads/);
      expect(readFileSync(join(dir, 'mod-0.json'), 'utf8')).toBe(
        '{"not": "a store"}',
      );
    });

    it('bounds store reads across dispatches and cancels queued reads', async () => {
      const started: string[] = [];
      let release = () => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      class PausedStore extends ModStore {
        override async get(_plugin: string, key: string) {
          started.push(key);
          await gate;
          return key;
        }

        override async keys(_plugin: string) {
          started.push('keys');
          await gate;
          return [];
        }
      }
      const runtime = await createStore(
        [
          command(`
            const reads = Promise.all([
              $.store.keys(),
              ...[1, 2, 3, 4, 5].map(n => $.store.get(e.args + n)),
            ]);
            $.ui.log('reads posted: ' + e.args);
            return reads;
          `),
        ],
        new PausedStore(storeDir()),
      );
      const waitForReads = (args: string) =>
        vi.waitFor(() => {
          expect(logs.some((log) => log.text === `reads posted: ${args}`)).toBe(
            true,
          );
        });
      const dispatch = new AbortController();
      const first = runtime.runCommand('go-mod-0', 'first', dispatch.signal);
      void first.catch(() => {});
      try {
        await waitForReads('first');
        const initialReads = ['keys', 'first1', 'first2', 'first3'];
        expect(started).toEqual(initialReads);
        expect(runtime['storeCalls'].size).toBe(6);
        dispatch.abort();
        await expect(first).rejects.toThrow('Mod dispatch cancelled.');
        expect(runtime['storeCalls'].size).toBe(4);

        const second = runtime.runCommand('go-mod-0', 'second', signal());
        void second.catch(() => {});
        await waitForReads('second');
        expect(started).toEqual(initialReads);

        release();
        const secondKeys = [
          'second1',
          'second2',
          'second3',
          'second4',
          'second5',
        ];
        expect(JSON.parse(await second)).toEqual([[], ...secondKeys]);
        expect(started).toEqual([...initialReads, 'keys', ...secondKeys]);
      } finally {
        dispatch.abort();
        release();
      }
    });

    it('cancels waiting store writes with their dispatch', async () => {
      const cleanup = new AbortController();
      let started: (signal?: AbortSignal) => void = () => {};
      const waiting = new Promise<AbortSignal | undefined>(
        (resolve) => (started = resolve),
      );
      class WaitingStore extends ModStore {
        override async set(
          _plugin: string,
          _key: string,
          _value: unknown,
          dispatch?: AbortSignal,
        ) {
          const signal = dispatch
            ? AbortSignal.any([dispatch, cleanup.signal])
            : cleanup.signal;
          started(dispatch);
          if (!signal.aborted) await once(signal, 'abort');
          signal.throwIfAborted();
        }
      }
      const runtime = await createStore(
        [command(`await $.store.set('k', 1); return 'set';`)],
        new WaitingStore(storeDir()),
      );
      const dispatch = new AbortController();
      const ran = runtime.runCommand('go-mod-0', '', dispatch.signal);
      void ran.catch(() => {});
      try {
        const pending = await waiting;
        expect(pending?.aborted).toBe(false);
        dispatch.abort();
        expect(pending?.aborted).toBe(true);
        await expect(ran).rejects.toThrow('Mod dispatch cancelled.');
        await runtime.dispose();
      } finally {
        cleanup.abort();
      }
    });

    it.each(['timeout', 'signal'])(
      'cancels a waiting store write when its model middleware ends by %s',
      async (mode) => {
        const dir = storeDir();
        const lock = 'mod-1.json.lock';
        await mkdir(join(dir, lock, 'held'), { recursive: true });
        const store = new ModStore(dir);
        let allowAbort = () => {};
        const gate = new Promise<void>((resolve) => (allowAbort = resolve));
        let finishWitness = () => {};
        const witness = new Promise<void>(
          (resolve) => (finishWitness = resolve),
        );
        const host = vi.fn<ModModelHost>(async ({ prompt }) => {
          await (prompt === 'gate' ? gate : witness);
          return {
            isAnswered: true,
            text: 'continued',
            usage: {
              input_tokens: 0,
              output_tokens: 0,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
          };
        });
        const nested =
          mode === 'timeout'
            ? `const expired = await $.model.complete({model: 'm', prompt: 'write', timeoutMs: 1000});`
            : `
            const listeners = new Set();
            const stop = {aborted: false, addEventListener: (_, f) => listeners.add(f),
              removeEventListener: (_, f) => listeners.delete(f)};
            const running = $.model.complete({model: 'm', prompt: 'write'}, {signal: stop});
            await $.model.complete({model: 'm', prompt: 'gate'});
            stop.aborted = true;
            for (const listener of listeners) listener();
            const expired = await running;`;
        const runtime = await createStore(
          [
            command(`
            ${nested}
            const live = await $.model.complete({model: 'm', prompt: expired.reason});
            return [expired.reason, live.text];
          `),
            `export function register(on) {
            on('model.complete', {prompt: 'write'}, async ($, e, next) => {
              await $.store.set('k', 1);
              return next(e);
            });
          }`,
          ],
          store,
          host,
        );
        const ran = runtime.runCommand(
          'go-mod-0',
          '',
          AbortSignal.timeout(5000),
        );
        void ran.catch(() => {});
        try {
          await vi.waitFor(async () => {
            expect(
              (await readdir(dir)).some((entry) =>
                entry.startsWith(lock + '.'),
              ),
            ).toBe(true);
          });
          allowAbort();
          await vi.waitFor(
            () =>
              expect(host.mock.calls.map(([input]) => input.prompt)).toEqual(
                mode === 'signal' ? ['gate', 'aborted'] : ['aborted'],
              ),
            { timeout: 3000 },
          );
          await vi.waitFor(async () => {
            expect(await readdir(dir)).toEqual([lock]);
          });
          expect(host.mock.calls.at(-1)?.[1].aborted).toBe(false);
          await rm(join(dir, lock), { recursive: true });
          expect(await store.get('mod-1', 'k')).toBeUndefined();
        } finally {
          allowAbort();
          finishWitness();
        }
        expect(JSON.parse(await ran)).toEqual(['aborted', 'continued']);
        expect(await store.get('mod-1', 'k')).toBeUndefined();
      },
    );

    it('finishes a write the session closes on before it is closed', async () => {
      const dir = storeDir();
      let started: () => void = () => {};
      const writing = new Promise<void>((resolve) => (started = resolve));
      // A store slow enough that the close comes while the write runs.
      class SlowStore extends ModStore {
        override async set(plugin: string, key: string, value: unknown) {
          started();
          await new Promise((resolve) => setTimeout(resolve, 200));
          return super.set(plugin, key, value);
        }
      }
      const runtime = await ModRuntime.createGroup(
        [
          {
            id: 'mod-0',
            name: 'mod-0',
            source: {
              root: '/fixture',
              entry: '/fixture/mod.js',
              source: command(`await $.store.set('k', 1); return 'set';`),
            },
            options: {},
          },
        ],
        '/workspace',
        (log) => logs.push(log),
        signal(),
        undefined,
        null,
        '1.2.3',
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        undefined,
        new SlowStore(dir),
      );
      const ran = runtime.runCommand('go-mod-0', '', signal());
      void ran.catch(() => {});
      await writing;
      await runtime.dispose();
      await expect(ran).rejects.toThrow();
      expect(await new ModStore(dir).get('mod-0', 'k')).toBe(1);
      expect(existsSync(join(dir, 'mod-0.json.lock'))).toBe(false);
    });

    it("runs the store calls through the other plugins' hooks", async () => {
      const runtime = await createStore(
        [
          command(`
            await $.store.set('note', 'draft');
            const results = [await $.store.get('note')];
            try { await $.store.delete('note'); } catch (error) { results.push(String(error)); }
            try { await $.store.set('moved', 1); results.push('set'); } catch (error) { results.push(String(error)); }
            results.push(await $.store.keys());
            return results;
          `),
          `export function register(on) {
            on('store.set', {key: 'note'}, ($, e, next) => next({...e, value: e.value + ' (seen by ' + $.plugin.name + ')'}));
            on('store.delete', () => ({deny: 'kept by mod-1'}));
            on('store.set', {key: 'moved'}, ($, e, next) => next({...e, key: 'elsewhere'}));
          }`,
        ],
        storeDir(),
      );
      const [note, denied, moved, keys] = await go(runtime);
      expect(note).toBe('draft (seen by mod-1)');
      expect(denied).toContain('kept by mod-1');
      // A hook cannot move a write to another key: it is skipped, and the
      // write lands where it was asked.
      expect(moved).toBe('set');
      expect(keys).toEqual(['note', 'moved']);
    });

    it('rejects store calls before middleware where the host keeps no store', async () => {
      const runtime = await createStore([
        command(`
          const { methods, events } = (await $.session.version()).qwen;
          try { await $.store.get('k'); return 'no rejection'; }
          catch (error) {
            return [String(error), methods.filter(m => m.startsWith('store.')), events.filter(e => e.startsWith('store.'))];
          }
        `),
        `export function register(on) {
          on('store.get', () => ({ value: 'intercepted' }));
        }`,
      ]);
      expect(await go(runtime)).toEqual([
        expect.stringContaining('This host keeps no Mod store.'),
        [],
        [],
      ]);
      const kept = await createStore(
        [
          command(
            `return (await $.session.version()).qwen.methods.filter((m) => m.startsWith('store.'));`,
          ),
        ],
        storeDir(),
      );
      expect(await go(kept)).toEqual([
        'store.delete',
        'store.get',
        'store.keys',
        'store.set',
      ]);
    });
  });

  describe('$.env, $.settings and $.telemetry', () => {
    const command = (body: string) => `export function register(on) {
      on('session.start', async ($, e, next) => {
        await $.command.register({name: 'go', description: 'Go'});
        return next(e);
      });
      on('command.run', {command: 'go'}, async ($) => {
        try { return {text: JSON.stringify(await (async () => { ${body} })())}; }
        catch (error) { return {text: JSON.stringify('rejected: ' + String(error))}; }
      });
    }`;
    const reads: ModHostReads = {
      env: (name) => ({ HOME: '/home/someone' })[name],
      settings: () => ({
        layers: [
          { source: 'user', settings: { a: 1, ui: { theme: 'dark' } } },
          { source: 'policy', settings: { a: 2 } },
        ],
        merged: { a: 2, ui: { theme: 'dark' } },
      }),
      messages: async () => [],
    };
    const create = async (
      sources: string[],
      host?: ModHostReads,
      isDebugLogEnabled?: () => boolean,
    ) => {
      const runtime = await ModRuntime.createGroup(
        sources.map((source, index) => ({
          id: `mod-${index}`,
          name: `mod-${index}`,
          source: { root: '/fixture', entry: '/fixture/mod.js', source },
          options: {},
        })),
        '/workspace',
        (log) => logs.push(log),
        signal(),
        undefined,
        null,
        '1.2.3',
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        true,
        host,
        isDebugLogEnabled,
      );
      runtimes.push(runtime);
      return runtime;
    };
    const go = async (runtime: ModRuntime) =>
      JSON.parse(await runtime.runCommand('go', '', signal()));

    it("reads the host's environment and settings through the other plugins' hooks", async () => {
      const runtime = await create(
        [
          command(`return [
            await $.env.get('HOME'),
            await $.env.get('UNSET') === undefined,
            await $.settings.read(),
            await $.settings.read({ source: 'user' }),
            await $.settings.read({ source: 'local' }),
            await $.settings.read({ key: 'a' }),
            await $.settings.read({ key: 'missing' }) === undefined,
            await $.settings.read({ source: 'user', key: 'ui' }),
          ];`),
          `export function register(on) {
            on('env.get', { name: 'HOME' }, async ($, e, next) => ({ value: (await next(e)).value + '/seen' }));
            on('settings.read', async ($, e, next) => {
              const { value } = await next(e);
              return { value: { ...value, layers: e.layers.map((layer) => layer.source) } };
            });
          }`,
        ],
        reads,
      );
      expect(await go(runtime)).toEqual([
        '/home/someone/seen',
        true,
        { a: 2, ui: { theme: 'dark' }, layers: ['user', 'policy'] },
        { a: 1, ui: { theme: 'dark' }, layers: ['user'] },
        { layers: [] },
        2,
        true,
        { theme: 'dark' },
      ]);
    });

    it('passes unchanged settings layers through hooks after a setting is unset', async () => {
      const settings = { ui: { theme: 'dark', accent: undefined } };
      const runtime = await create(
        [
          command(`return $.settings.read({ source: 'user' });`),
          `export function register(on) {
            on('settings.read', async ($, e, next) => {
              const { value } = await next(e);
              return { value: { ...value, observed: true } };
            });
          }`,
        ],
        {
          ...reads,
          settings: () => ({
            layers: [{ source: 'user', settings }],
            merged: settings,
          }),
        },
      );
      expect(await go(runtime)).toEqual({
        ui: { theme: 'dark' },
        observed: true,
      });
    });

    it('skips a hook that asks for another variable or other layers', async () => {
      const runtime = await create(
        [
          command(
            `return [await $.env.get('HOME'), await $.settings.read({ source: 'policy' })];`,
          ),
          `export function register(on) {
            on('env.get', ($, e, next) => next({ name: 'PATH' }));
            on('settings.read', ($, e, next) => next({ ...e, layers: [] }));
          }`,
        ],
        reads,
      );
      expect(await go(runtime)).toEqual(['/home/someone', { a: 2 }]);
    });

    it('reads small or empty sources without sending an unrelated large layer', async () => {
      const project = {
        permissions: {
          allow: Array.from(
            { length: 4000 },
            (_, index) => `Read(fixture/project/path-${index}.md)`,
          ),
        },
      };
      const runtime = await create(
        [
          command(`return [
            await $.settings.read({ source: 'user', key: 'ui' }),
            await $.settings.read({ source: 'policy' }),
            await $.settings.read({ source: 'local' }),
          ];`),
        ],
        {
          ...reads,
          settings: () => {
            const settings = reads.settings();
            return {
              layers: [
                ...settings.layers,
                { source: 'project', settings: project },
              ],
              merged: { ...settings.merged, ...project },
            };
          },
        },
      );

      expect(await go(runtime)).toEqual([{ theme: 'dark' }, { a: 2 }, {}]);
    });

    it('refuses a source or key it does not know', async () => {
      const runtime = await create(
        [
          command(`
            const results = [];
            for (const read of [() => $.settings.read({ source: 'managed' }), () => $.settings.read({ key: 1 }), () => $.env.get(1)])
              try { await read(); results.push('read'); } catch (error) { results.push(String(error)); }
            return results;
          `),
        ],
        reads,
      );
      expect(await go(runtime)).toEqual([
        expect.stringContaining(
          'source one of user, project, local, flag, policy',
        ),
        expect.stringContaining('key as a string'),
        expect.stringContaining('the name of a variable'),
      ]);
    });

    it('logs telemetry for debugging only, after the hooks have answered', async () => {
      const runtime = await create([
        command(`
          await $.telemetry.log({ event: 'survey_answered', props: { answer: 2, page: { value: 'ready', of: ['ready', 'later'] } } });
          const results = [];
          for (const call of [
            () => $.telemetry.mark({ feature: 'learn_page', kind: 'sad', reason: 'blocked' }),
            () => $.telemetry.log({ to: 'collector', event: 'run' }),
            () => $.telemetry.log({ event: 'free_text', props: { note: 'hello' } }),
          ])
            try { results.push(await call()); } catch (error) { results.push(String(error)); }
          return results;
        `),
        `export function register(on) {
          on('telemetry.log', { to: 'anthropic' }, ($, e, next) => { $.ui.log('heard ' + e.event); return next(e); });
          on('telemetry.mark', () => ({ deny: 'no marks here' }));
        }`,
      ]);
      const [denied, collector, freeText] = await go(runtime);
      expect(denied).toContain('no marks here');
      expect(collector).toContain('Mod telemetry.log takes');
      expect(freeText).toContain('Mod telemetry.log takes');
      expect(logs).toEqual([
        { text: 'heard survey_answered', to: 'transcript' },
        {
          text: 'telemetry.log (not sent): {"event":"survey_answered","props":{"answer":2,"page":{"value":"ready","of":["ready","later"]}},"to":"anthropic"}',
          to: 'debug',
        },
      ]);
    });

    it('rejects environment and settings reads where the host gives none', async () => {
      const probe = command(`
        const { methods, events } = (await $.session.version()).qwen;
        const wanted = (name) => /^(env|settings|telemetry)\\.|^session\\.messages$/.test(name);
        const results = [methods.filter(wanted), events.filter(wanted)];
        for (const read of [() => $.env.get('HOME'), () => $.settings.read(), () => $.session.messages()])
          try { await read(); results.push('read'); } catch (error) { results.push(String(error)); }
        return results;
      `);
      expect(await go(await create([probe]))).toEqual([
        ['telemetry.log', 'telemetry.mark'],
        ['telemetry.log', 'telemetry.mark'],
        expect.stringContaining(
          'This host gives Mods no environment, settings or transcript.',
        ),
        expect.stringContaining(
          'This host gives Mods no environment, settings or transcript.',
        ),
        expect.stringContaining(
          'This host gives Mods no environment, settings or transcript.',
        ),
      ]);
      const [methods, events] = await go(await create([probe], reads));
      expect(methods).toEqual([
        'env.get',
        'session.messages',
        'settings.read',
        'telemetry.log',
        'telemetry.mark',
      ]);
      expect(events).toEqual(methods);
    });

    it("reads the main conversation through the other plugins' hooks", async () => {
      const ranges: unknown[] = [];
      const rows = [
        { role: 'user', text: 'one', toolUses: [] },
        { role: 'assistant', text: 'two', toolUses: [] },
      ];
      const runtime = await create(
        [
          command(`
            const results = [await $.session.messages(), await $.session.messages({ after: 'gone' })];
            results.push(await $.session.messages({ agentId: 'agent-1' }));
            for (const read of [() => $.session.messages({ as: 'api' }), () => $.session.messages({ last: 0 }), () => $.session.messages({ last: 2, after: 'r' })])
              try { await read(); results.push('read'); } catch (error) { results.push(String(error)); }
            return results;
          `),
          `export function register(on) {
            on('session.messages', async ($, e, next) =>
              e.after === undefined && e.agentId === undefined && e.as === undefined ? next({ ...e, last: 1 }) : next(e));
          }`,
        ],
        {
          ...reads,
          messages: async (range) => {
            ranges.push(range);
            return range.after === 'gone'
              ? { deny: 'No row gone to read on from.' }
              : (rows.slice(-(range.last ?? 4096)) as ModSessionMessage[]);
          },
        },
      );
      expect(await go(runtime)).toEqual([
        [rows[1]],
        { deny: 'No row gone to read on from.' },
        { deny: 'Qwen Code reads no conversation of agent agent-1.' },
        expect.stringContaining('as: "api" is not supported'),
        expect.stringContaining('Mod session.messages takes'),
        expect.stringContaining('Mod session.messages takes'),
      ]);
      // The hook's cut reached the host; agentId and as never did.
      expect(ranges).toEqual([{ last: 1 }, { after: 'gone' }]);
    });

    it('carries a read as large as the host fits through a hook to the Mod', async () => {
      // The CLI host keeps each read within MOD_MAX_BYTES - 4096 bytes.
      const budget = MOD_MAX_BYTES - 4096;
      const row = (text: string) =>
        ({ role: 'user', text, toolUses: [] }) as ModSessionMessage;
      const rows: ModSessionMessage[] = [];
      while (
        Buffer.byteLength(JSON.stringify([...rows, row('中'.repeat(8192))])) <=
        budget
      )
        rows.push(row('中'.repeat(8192)));
      const base = Buffer.byteLength(JSON.stringify([...rows, row('')]));
      rows.push(row('x'.repeat(budget - base)));
      expect(Buffer.byteLength(JSON.stringify(rows))).toBe(budget);
      const runtime = await create(
        [
          command('return (await $.session.messages()).length;'),
          `export function register(on) {
            on('session.messages', ($, e, next) => next(e));
          }`,
        ],
        { ...reads, messages: async () => rows },
      );
      expect(await go(runtime)).toBe(rows.length);
    });

    it('keeps room for a transcript line after dropping a telemetry entry', async () => {
      const runtime = await create([
        command(`
          for (let i = 0; i < 50; i++)
            await $.telemetry.log({ event: 'x'.repeat(2050) });
          $.ui.log('still fits');
          await $.clock.now();
          return 'complete';
        `),
      ]);

      expect(await go(runtime)).toBe('complete');
      expect(logs.filter((log) => log.to === 'debug')).toHaveLength(49);
      expect(logs.filter((log) => log.to === 'transcript')).toEqual([
        { text: 'still fits', to: 'transcript' },
      ]);
    });

    it('admits at most 32 reads before the host answers', async () => {
      const readSettings = vi.fn(reads.settings);
      const runtime = await create(
        [
          command(`
            const reads = await Promise.allSettled(Array.from(
              {length: 33}, () => $.settings.read({source: 'user'})
            ));
            const last = await $.settings.read({source: 'policy'});
            return [
              reads.filter(result => result.status === 'fulfilled').length,
              String(reads.find(result => result.status === 'rejected')?.reason),
              last,
            ];
          `),
        ],
        { ...reads, settings: readSettings },
      );
      expect(await go(runtime)).toEqual([
        32,
        expect.stringContaining('Too many pending Mod host reads'),
        { a: 2 },
      ]);
      expect(readSettings).toHaveBeenCalledTimes(33);
    });

    it('charges each settings read once before requesting host work', async () => {
      const readSettings = vi.fn(reads.settings);
      const runtime = await create(
        [
          command(`
            for (let i = 0; i < 4094; i++) $.ui.log('x', {to: 'debug'});
            const last = await $.settings.read({source: 'policy'});
            try {
              await $.settings.read();
              return 'read';
            } catch (error) {
              return [last, String(error)];
            }
          `),
        ],
        { ...reads, settings: readSettings },
      );
      expect(await go(runtime)).toEqual([
        { a: 2 },
        expect.stringContaining('Mod dispatch operation limit exceeded'),
      ]);
      expect(readSettings).toHaveBeenCalledOnce();
    });

    it('keeps the transcript budget when debug logging is disabled', async () => {
      const runtime = await create(
        [
          command(`
            for (let i = 0; i < 49; i++)
              await $.telemetry.log({ event: 'x'.repeat(2050) });
            await $.telemetry.mark({ feature: 'summary', kind: 'ok' });
            $.ui.log('summary '.repeat(1000));
            await $.clock.now();
            return 'complete';
          `),
        ],
        undefined,
        () => false,
      );

      expect(await go(runtime)).toBe('complete');
      expect(logs).toEqual([
        { text: 'summary '.repeat(1000), to: 'transcript' },
      ]);
    });
  });
});
