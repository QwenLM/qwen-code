/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MOD_WORKER_CLOSURE, resolveDevModWorkerEntry } from './runtime.js';
import { type ModQueuedPrompt } from './types.js';
import {
  setupRuntimeTests,
  createModRuntimeHelpers,
  fixture,
  prompt,
  signal,
} from './runtime-test-fixtures.js';

describe('ModRuntime with the real QuickJS worker', () => {
  const { runtimes, logs } = setupRuntimeTests();
  const { create, createTurns } = createModRuntimeHelpers(runtimes, logs);

  describe('$.prompt.submit', () => {
    const queueing = () => {
      const queued: ModQueuedPrompt[] = [];
      return {
        queued,
        queue: (prompt: ModQueuedPrompt) => void queued.push(prompt),
      };
    };

    it("raises prompt.submit through every hook but the caller's and queues what arrives", async () => {
      const { queued, queue } = queueing();
      const runtime = await createTurns(
        [
          `export function register(on) {
            on('prompt.submit', ($, e, next) => {
              $.ui.log('mod-0 heard:' + JSON.stringify(e));
              return next({...e, text: e.text + '!', context: ['from mod-0']});
            });
            on('turn.start', async ($, e, next) => {
              $.ui.log('result:' + JSON.stringify(await $.prompt.submit({text: 'next step'})));
              return next(e);
            });
          }`,
          `export function register(on) {
            on('prompt.submit', async ($, e, next) => {
              // A hook that submits does not hear its own submission.
              if (e.origin.kind === 'composer')
                $.ui.log('echo:' + JSON.stringify(await $.prompt.submit({text: 'echo', asUser: true})));
              else $.ui.log('mod-1 heard:' + e.text);
              return next(e);
            });
          }`,
        ],
        undefined,
        queue,
      );
      await runtime.startTurn({ text: 'go', turnId: 'turn-1' }, signal());
      expect(queued).toEqual([
        { plugin: 'mod-0', text: 'next step!', context: ['from mod-0'] },
      ]);
      expect(logs.map((log) => log.text)).toEqual([
        'mod-0 heard:{"text":"next step","wait":false,"origin":{"kind":"plugin","name":"mod-0"}}',
        'mod-1 heard:next step!',
        'result:{"text":"next step!","context":["from mod-0"],"origin":{"kind":"plugin","name":"mod-0"}}',
      ]);

      logs.length = 0;
      expect(await runtime.submitPrompt(prompt, signal())).toEqual({
        text: 'Fix it!',
        context: ['from mod-0'],
      });
      // Nor does a hook it runs beneath: mod-0's hook passed this prompt on.
      expect(queued.at(-1)).toEqual({
        plugin: 'mod-1',
        text: 'echo',
        asUser: true,
      });
      expect(logs.map((log) => log.text)).toEqual([
        'mod-0 heard:{"text":"Fix it","wait":false,"origin":{"kind":"composer"}}',
        'echo:{"text":"echo","origin":{"kind":"plugin","name":"mod-1","asUser":true}}',
      ]);
    });

    it('resolves a drop, queuing nothing, when a hook or the host refuses', async () => {
      const { queued, queue } = queueing();
      const submitting = `export function register(on) {
        on('turn.start', async ($, e, next) => {
          for (const text of ['secret', 'answer', 'full', ' ', 'blank'])
            $.ui.log(JSON.stringify(await $.prompt.submit({text})));
          return next(e);
        });
      }`;
      const runtime = await createTurns(
        [
          `export function register(on) {
            on('prompt.submit', ($, e, next) => {
              if (!e.text.trim()) $.ui.log('"heard a blank prompt"');
              return e.text === 'secret' ? {drop: 'it holds a secret'}
                : e.text === 'answer' ? {text: 'mine'}
                : next(e.text === 'blank' ? {...e, text: ''} : e);
            });
          }`,
          submitting,
        ],
        undefined,
        (prompt) =>
          prompt.text === 'full' ? 'the queue is full' : queue(prompt),
      );
      await runtime.startTurn({ text: '', turnId: 'turn-1' }, signal());
      expect(queued).toEqual([]);
      expect(logs.map((log) => JSON.parse(log.text))).toEqual([
        { drop: 'it holds a secret' },
        { drop: 'a hook answered without passing the prompt on' },
        { drop: 'the queue is full' },
        { drop: 'the prompt is empty' },
        { drop: 'a hook left the prompt empty' },
      ]);

      logs.length = 0;
      // No hook hears a prompt the host would not run, nor lists the method.
      const hostless = await createTurns([
        `export function register(on) {
          on('prompt.submit', ($, e, next) => { $.ui.log('heard'); return next(e); });
        }`,
        submitting,
      ]);
      await hostless.startTurn({ text: '', turnId: 'turn-1' }, signal());
      expect(logs.map((log) => JSON.parse(log.text))).toEqual(
        Array(5).fill({ drop: 'this host does not run prompts a Mod submits' }),
      );
    });

    it('queues a call its hook does not await, once, as it last arrived', async () => {
      const { queued, queue } = queueing();
      const runtime = await createTurns(
        [
          `export function register(on) {
            on('turn.start', ($, e, next) => {
              void $.prompt.submit({text: 'later'});
              return next(e);
            });
          }`,
          `export function register(on) {
            on('prompt.submit', async ($, e, next) => {
              // Still running once the hook that submitted has returned.
              await $.clock.sleep(30);
              $.ui.log('first:' + JSON.stringify(await next(e)));
              return next({...e, text: e.text + ' retry'});
            });
          }`,
        ],
        undefined,
        queue,
      );
      await runtime.startTurn({ text: '', turnId: 'turn-1' }, signal());
      expect(queued).toEqual([{ plugin: 'mod-0', text: 'later retry' }]);
      expect(logs.map((log) => log.text)).toEqual([
        'first:{"text":"later","origin":{"kind":"plugin","name":"mod-0"}}',
      ]);
    });

    it('keeps charging the caller while the other Mods hear its submit', async () => {
      const { queued, queue } = queueing();
      const runtime = await createTurns(
        [
          `export function register(on) {
            on('turn.start', async ($, e, next) => {
              void $.prompt.submit({text: 'later'});
              const before = next.budget.remainingMs;
              await $.clock.sleep(300);
              $.ui.log('charged:' + (before - next.budget.remainingMs >= 250));
              return next(e);
            });
          }`,
          `export function register(on) {
            on('prompt.submit', async ($, e, next) => {
              await $.clock.sleep(600);
              return next(e);
            });
          }`,
        ],
        undefined,
        queue,
      );
      await runtime.startTurn({ text: '', turnId: 'turn-1' }, signal());
      expect(logs.map((log) => log.text)).toEqual(['charged:true']);
      expect(queued).toEqual([{ plugin: 'mod-0', text: 'later' }]);
    });

    it('refuses a prompt too long for a Mod payload before it is queued', async () => {
      const { queued, queue } = queueing();
      const runtime = await createTurns(
        [
          `export function register(on) {
            on('prompt.submit', ($, e, next) =>
              next(e.text === 'grow' ? {...e, text: 'y'.repeat(140000)} : e));
          }`,
          `export function register(on) {
            on('turn.start', async ($, e, next) => {
              // Past half a payload, and in the band where the answer, which
              // echoes the origin, would no longer fit one.
              for (const text of ['x'.repeat(140000), 'x'.repeat(262100), 'grow'])
                $.ui.log(JSON.stringify(await $.prompt.submit({text})));
              // Too large for the bridge, the call rejects rather than throws.
              const huge = $.prompt.submit({text: 'x'.repeat(300000)});
              $.ui.log(await huge.then(() => 'resolved', (error) => 'rejected:' + error));
              return next(e);
            });
          }`,
        ],
        undefined,
        queue,
      );
      await runtime.startTurn({ text: '', turnId: 'turn-1' }, signal());
      expect(queued).toEqual([]);
      expect(logs.map((log) => log.text)).toEqual([
        JSON.stringify({ drop: 'the prompt is too long for a Mod payload' }),
        JSON.stringify({ drop: 'the prompt is too long for a Mod payload' }),
        JSON.stringify({
          drop: 'a hook made the prompt too long for a Mod payload',
        }),
        expect.stringMatching(/^rejected:.*too large/),
      ]);
    });

    it('lists the method only for a host that runs such prompts', async () => {
      const reporting = `export function register(on) {
        on('turn.start', async ($, e, next) => {
          $.ui.log(String((await $.session.version()).qwen.methods.includes('prompt.submit')));
          return next(e);
        });
      }`;
      for (const queue of [() => undefined, undefined]) {
        const runtime = await createTurns([reporting], undefined, queue);
        await runtime.startTurn({ text: '', turnId: 'turn-1' }, signal());
      }
      expect(logs.map((log) => log.text)).toEqual(['true', 'false']);
    });

    it('rejects a call of the wrong shape', async () => {
      const { queued, queue } = queueing();
      const runtime = await createTurns(
        [
          `export function register(on) {
            on('turn.start', async ($, e, next) => {
              for (const args of [{text: 1}, {text: 'a', asUser: false},
                {text: 'a', attachments: []}, {text: 'a', origin: {kind: 'composer'}}])
                $.ui.log(await $.prompt.submit(args).then(() => 'ok', String));
              return next(e);
            });
          }`,
        ],
        undefined,
        queue,
      );
      await runtime.startTurn({ text: '', turnId: 'turn-1' }, signal());
      expect(queued).toEqual([]);
      expect(logs.map((log) => log.text)).toEqual([
        expect.stringContaining('takes { text, asUser? }'),
        expect.stringContaining('takes { text, asUser? }'),
        expect.stringContaining('does not take attachments'),
        expect.stringContaining('takes { text, asUser? }'),
      ]);
    });
  });

  it('lets a .catch drop a prompt its failed guard never passed on', async () => {
    const runtime = await createTurns([
      `export function register(on) {
        on('prompt.submit', () => { throw new Error('broken'); })
          .catch(($, e, next) => next.called ? next(e) : {drop: 'no'});
      }`,
    ]);
    expect(await runtime.submitPrompt(prompt, signal())).toEqual({
      drop: 'no',
      byHook: true,
    });
  });

  it('bounds logs and applies a whole session.end timeout', async () => {
    const noisy = await create(
      fixture(
        "for (let i=0;i<1000;i++) $.ui.log('x'.repeat(1000)); return {};",
      ),
    );
    expect(await noisy.runCommand('hello', '', signal())).toBe('');
    expect(logs.length).toBeLessThan(105);
    const hanging = await create(`export function register(on) {
      on('session.end', async () => { await new Promise(() => {}); });
    }`);
    const started = Date.now();
    await expect(hanging.end('session', 'other', signal())).rejects.toThrow(
      /timed out/,
    );
    expect(Date.now() - started).toBeLessThan(3000);
  });
  describe('resolveDevModWorkerEntry', () => {
    function scaffoldTree(
      srcTimeSec: number,
      distTimeSec: number,
    ): {
      root: string;
      srcRoot: string;
      distSrcRoot: string;
    } {
      const root = mkdtempSync(join(tmpdir(), 'qwen-mod-worker-resolve-'));
      const srcRoot = join(root, 'src');
      const distSrcRoot = join(root, 'dist', 'src');
      for (const rel of MOD_WORKER_CLOSURE) {
        const srcFile = join(srcRoot, `${rel}.ts`);
        const distFile = join(distSrcRoot, `${rel}.js`);
        mkdirSync(join(srcFile, '..'), { recursive: true });
        mkdirSync(join(distFile, '..'), { recursive: true });
        writeFileSync(srcFile, 'export {};\n');
        writeFileSync(distFile, 'export {};\n');
        utimesSync(srcFile, srcTimeSec, srcTimeSec);
        utimesSync(distFile, distTimeSec, distTimeSec);
      }
      return { root, srcRoot, distSrcRoot };
    }

    it('lists every module the worker imports', () => {
      const srcRoot = fileURLToPath(new URL('..', import.meta.url));
      const found = new Set(['mods/mod-worker']);
      for (const rel of found) {
        const source = readFileSync(join(srcRoot, `${rel}.ts`), 'utf8');
        for (const [, target] of source.matchAll(
          /^(?:import|export)\s(?!type\b)[^;]*?from '(\.[^']*)\.js';/gm,
        ))
          found.add(posix.join(posix.dirname(rel), target));
      }
      expect([...found].sort()).toEqual([...MOD_WORKER_CLOSURE].sort());
    });

    it('reuses built mod-worker.js when the full closure is fresh and coverage is off', () => {
      const { root, srcRoot, distSrcRoot } = scaffoldTree(1000, 2000);
      try {
        const entry = resolveDevModWorkerEntry(srcRoot, distSrcRoot, {});
        expect(entry?.href).toMatch(/\/dist\/src\/mods\/mod-worker\.js$/);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('falls back to tsx when any source file in the closure is newer than dist', () => {
      const { root, srcRoot, distSrcRoot } = scaffoldTree(1000, 2000);
      try {
        utimesSync(join(srcRoot, 'tools/tool-names.ts'), 3000, 3000);
        expect(
          resolveDevModWorkerEntry(srcRoot, distSrcRoot, {}),
        ).toBeUndefined();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('falls back to tsx when a transitive closure module is newer than dist', () => {
      const { root, srcRoot, distSrcRoot } = scaffoldTree(1000, 2000);
      try {
        utimesSync(join(srcRoot, 'mods/discovery.ts'), 3000, 3000);
        expect(
          resolveDevModWorkerEntry(srcRoot, distSrcRoot, {}),
        ).toBeUndefined();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('falls back to tsx when a built sibling file is missing or coverage is enabled', () => {
      const { root, srcRoot, distSrcRoot } = scaffoldTree(1000, 2000);
      try {
        expect(
          resolveDevModWorkerEntry(srcRoot, distSrcRoot, {
            QWEN_CI_COVERAGE: '1',
          }),
        ).toBeUndefined();
        rmSync(join(distSrcRoot, 'mods/dispatch.js'));
        expect(
          resolveDevModWorkerEntry(srcRoot, distSrcRoot, {}),
        ).toBeUndefined();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('falls back to tsx when a source file in the closure is missing', () => {
      const { root, srcRoot, distSrcRoot } = scaffoldTree(1000, 2000);
      try {
        rmSync(join(srcRoot, 'mods/types.ts'));
        expect(
          resolveDevModWorkerEntry(srcRoot, distSrcRoot, {}),
        ).toBeUndefined();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('re-evaluates freshness on successive resolutions', () => {
      const { root, srcRoot, distSrcRoot } = scaffoldTree(1000, 2000);
      try {
        expect(
          resolveDevModWorkerEntry(srcRoot, distSrcRoot, {})?.href,
        ).toMatch(/\/dist\/src\/mods\/mod-worker\.js$/);
        utimesSync(join(srcRoot, 'mods/dispatch.ts'), 3000, 3000);
        expect(
          resolveDevModWorkerEntry(srcRoot, distSrcRoot, {}),
        ).toBeUndefined();
        utimesSync(join(distSrcRoot, 'mods/dispatch.js'), 4000, 4000);
        expect(
          resolveDevModWorkerEntry(srcRoot, distSrcRoot, {})?.href,
        ).toMatch(/\/dist\/src\/mods\/mod-worker\.js$/);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
});
