/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { ModRuntime } from './runtime.js';
import type { ModToolNext } from './tool-events.js';
import {
  setupRuntimeTests,
  createModRuntimeHelpers,
  fixture,
  signal,
} from './runtime-test-fixtures.js';

describe('ModRuntime with the real QuickJS worker', () => {
  const { runtimes, logs } = setupRuntimeTests();
  const { create, createTerminal } = createModRuntimeHelpers(runtimes, logs);

  it('awaits register/start, retains closure state, and ends without reloading', async () => {
    const runtime = await create();
    expect(runtime.getCommands()).toEqual([
      { name: 'hello', description: 'Hello' },
    ]);
    expect(logs).toEqual([
      { to: 'transcript', text: 'start:hello:null:false' },
    ]);
    expect(await runtime.runCommand('hello', 'one', signal())).toBe('1:one');
    await runtime.end('old', 'clear', signal());
    expect(await runtime.runCommand('hello', 'two', signal())).toBe('2:two');
    await runtime.end('new', 'other', signal());
    expect(logs.map((log) => log.text)).toEqual([
      'start:hello:null:false',
      'end:clear:old:old',
      'end:other:new:new',
    ]);
  });

  it('uses terminal identity and current presentation while allowing argument middleware', async () => {
    const runtime = await createTerminal([
      `export function register(on) {
        on('command.run', ($, e, next) => next({...e, args:'changed:' + e.args}));
      }`,
      fixture('return {text: JSON.stringify(e)};'),
    ]);
    expect(logs).toEqual([
      { to: 'transcript', text: 'start:hello:terminal:true' },
    ]);
    for (const presentation of [
      { isFullscreen: false, columns: 81 },
      { isFullscreen: true, columns: 144 },
    ]) {
      expect(
        JSON.parse(
          await runtime.runCommand('hello', 'input', signal(), presentation),
        ),
      ).toEqual({
        command: 'hello',
        args: 'changed:input',
        origin: { kind: 'composer' },
        presentation,
      });
    }
    await runtime.end('old', 'clear', signal());
    expect(
      await runtime.runCommand('hello', 'after-clear', signal()),
    ).toContain('changed:after-clear');
    expect(logs.filter((log) => log.text.startsWith('start:'))).toHaveLength(1);
  });

  it('starts a desktop host as one that draws, with a person at its prompt', async () => {
    const runtime = await ModRuntime.createGroup(
      [
        {
          id: 'mod-0',
          name: 'mod-0',
          source: {
            root: '/fixture',
            entry: '/fixture/mod.js',
            source: `export function register(on) {
              on('session.start', async ($, e, next) => {
                $.ui.log(e.surface + ':' + e.isInteractive + ':'
                  + JSON.stringify(await $.session.surfaces()) + ':' + await $.session.surface());
                return next(e);
              });
            }`,
          },
          options: {},
        },
      ],
      '/workspace',
      (log) => logs.push(log),
      signal(),
      undefined,
      'desktop',
    );
    runtimes.push(runtime);
    expect(logs).toEqual([
      { to: 'transcript', text: 'desktop:true:["desktop"]:desktop' },
    ]);
  });

  it('preserves headless identity and presentation defaults', async () => {
    const runtime = await create(fixture('return {text: JSON.stringify(e)};'));
    expect(
      JSON.parse(
        await runtime.runCommand('hello', 'headless', signal(), {
          isFullscreen: true,
          columns: 144,
        }),
      ),
    ).toEqual({
      command: 'hello',
      args: 'headless',
      origin: { kind: 'sdk' },
      presentation: { isFullscreen: false, columns: 80 },
    });
    expect(logs).toEqual([
      { to: 'transcript', text: 'start:hello:null:false' },
    ]);
  });

  it.each(['surface:null', 'isInteractive:false'])(
    'pins terminal startup identity: %s',
    async (change) => {
      const runtime = await createTerminal([
        `export function register(on) {
          on('session.start', ($, e, next) => next({...e, ${change}}));
        }`,
        fixture(),
      ]);
      expect(logs).toContainEqual({
        to: 'debug',
        hookFailed: true,
        text: expect.stringContaining('pinned event fields'),
      });
      expect(logs).toContainEqual({
        to: 'transcript',
        text: 'start:hello:terminal:true',
      });
      expect(await runtime.runCommand('hello', '', signal())).toBe('1:');
    },
  );

  it.each([
    "origin:{kind:'sdk'}",
    'presentation:{isFullscreen:false,columns:80}',
  ])('pins terminal command identity and presentation: %s', async (change) => {
    const runtime = await createTerminal([
      `export function register(on) {
        on('command.run', ($, e, next) => next({...e, ${change}}));
      }`,
      fixture('return {text: JSON.stringify(e)};'),
    ]);
    expect(
      JSON.parse(
        await runtime.runCommand('hello', '', signal(), {
          isFullscreen: true,
          columns: 144,
        }),
      ),
    ).toEqual({
      command: 'hello',
      args: '',
      origin: { kind: 'composer' },
      presentation: { isFullscreen: true, columns: 144 },
    });
    expect(logs).toContainEqual({
      to: 'debug',
      hookFailed: true,
      text: expect.stringContaining('pinned event fields'),
    });
  });

  it.each([
    'tool.call',
    'tool.check',
    'tool.*',
    '*',
    '!session.*',
    '!tool.call',
  ])(
    'dispatches terminal %s subscriptions through the real worker',
    async (pattern) => {
      const runtime = await createTerminal([
        `export function register(on) {
          on('${pattern}', ($, e, next) => {
            $.ui.log('observed:' + ('input' in e ? 'check' : 'call'));
            return next(e);
          });
        }`,
        fixture(),
      ]);
      expect(runtime.hasToolHooks).toBe(true);
      expect(logs.map((log) => log.text).join('\n')).not.toContain(
        'not supported',
      );
      logs.length = 0;
      const next = vi.fn<ModToolNext>(async (changed, active, check) => ({
        result: await check(
          {
            tool: changed.tool,
            input: { path: changed['path'] },
            tool_use_id: changed.tool_use_id,
          },
          { decision: 'allow' },
          active,
        ),
      }));
      await expect(
        runtime.runTool(
          { tool: 'write_file', tool_use_id: 'call-1', path: '/unused' },
          next,
          signal(),
        ),
      ).resolves.toEqual({ result: { decision: 'allow' } });
      expect(next).toHaveBeenCalledOnce();
      const events = logs.map((log) => log.text);
      expect(events.includes('observed:call')).toBe(
        pattern !== 'tool.check' && pattern !== '!tool.call',
      );
      // The registration handling tool.call is an ancestor of its nested check.
      expect(events.includes('observed:check')).toBe(
        pattern === 'tool.check' || pattern === '!tool.call',
      );
    },
  );

  it('does not warn for terminal patterns that exclude tool events', async () => {
    const runtime = await createTerminal([
      `export function register(on) {
        on('!tool.*', ($, e, next) => next(e));
      }`,
      fixture(),
    ]);
    expect(runtime.hasToolHooks).toBe(false);
    expect(logs).toEqual([
      { to: 'transcript', text: 'start:hello:terminal:true' },
    ]);
    expect(await runtime.runCommand('hello', '', signal())).toBe('1:');
  });

  it('skips tool hooks on a host that raises no tool events, and says so', async () => {
    const runtime = await ModRuntime.createGroup(
      [
        {
          id: 'mod-0',
          name: 'mod-0',
          source: {
            root: '/fixture',
            entry: '/fixture/mod.js',
            source: `export function register(on) {
              on('tool.call', ($, e, next) => next(e));
              on('session.start', async ($, e, next) =>
                { $.ui.log(JSON.stringify((await $.session.version()).qwen.events.filter((name) => name.startsWith('tool.')))); return next(e); });
            }`,
          },
          options: {},
        },
      ],
      '/workspace',
      (log) => logs.push(log),
      signal(),
      undefined,
      null,
      'unknown',
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      false,
    );
    runtimes.push(runtime);
    expect(runtime.hasToolHooks).toBe(false);
    expect(logs.map((log) => log.text)).toEqual([
      'Hooks for unsupported events will not run: tool.call',
      '[]',
    ]);
  });

  it('isolates globals and state between plugins without Node capabilities', async () => {
    const one = await create(
      fixture(
        `globalThis.secret = 'one'; return {text: [typeof process, typeof require, typeof fetch, new Function('return typeof process')()].join(',')};`,
      ),
    );
    const two = await create(
      fixture(`return { text: typeof globalThis.secret };`),
    );
    expect(await one.runCommand('hello', '', signal())).toBe(
      'undefined,undefined,undefined,undefined',
    );
    expect(await two.runCommand('hello', '', signal())).toBe('undefined');
  });

  it('ignores a registration object returned from register', async () => {
    const runtime = await create(`export function register(on) {
      return on('session.start', ($, e, next) => next(e));
    }`);
    expect(runtime.getCommands()).toEqual([]);
  });

  it('suspends detached guest jobs between requests without losing logs or state', async () => {
    const runtime = await create(
      fixture(`
        if (e.args === 'start') {
          void (async () => { for (;;) { await null; count++; } })();
          $.ui.log('queued'); return {text:'started'};
        }
        return {text:String(count)};
      `),
    );
    expect(await runtime.runCommand('hello', 'start', signal())).toBe(
      'started',
    );
    expect(logs.some((log) => log.text === 'queued')).toBe(true);
    let previous = Number(
      await runtime.runCommand('hello', 'inspect', signal()),
    );
    for (let i = 0; i < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      const current = Number(
        await runtime.runCommand('hello', 'inspect', signal()),
      );
      expect(current - previous).toBeLessThan(1000);
      previous = current;
    }
  });

  it('allows repeated next calls with equivalent frozen lifecycle input', async () => {
    const runtime = await create(`export function register(on) {
      on('session.start', async ($, e, next) => {
        if (!Object.isFrozen(e)) throw new Error('not frozen');
        const a = await next(e); const b = await next({...e});
        if (a.cwd !== b.cwd) throw new Error('repeat failed');
        await $.command.register({name:'hello',description:'ok'});
        return b;
      });
      on('command.run',{command:'hello'},() => ({}));
    }`);
    expect(await runtime.runCommand('hello', '', signal())).toBe('');
  });

  it('skips hooks for known Claude Code events it does not run and reports them once', async () => {
    const runtime = await create(`export function register(on) {
      on('prompt.edit', ($, e, next) => next(e));
      on('prompt.edit', {key:'enter'}, ($, e, next) => next(e)).catch(() => ({}));
      on('prompt.*', ($, e, next) => next(e));
      on('!prompt.change', async ($, e, next) => {
        if (e.command === 'hello') $.ui.log('negated:' + next.event);
        return next(e);
      });
      on('classic.Stop', ($, e, next) => next(e));
      // Added in Claude Code 2.1.316 and 2.1.318.
      on('prompt.paint', ($, e, next) => next(e));
      on('ui.place', ($, e, next) => next(e));
      on('ui.backdrop', ($, e, next) => next(e));
      on('ui.render', {component:'Spinner'}, ($, e, next) => next(e));
      on('session.start', async ($, e, next) => {
        await $.command.register({name:'hello',description:'Hello'});
        return next(e);
      });
      on('command.run', {command:'hello'}, () => ({text:'still works'}));
    }`);
    expect(logs).toEqual([
      {
        to: 'transcript',
        text: 'Hooks for unsupported events will not run: classic.Stop, prompt.*, prompt.edit, prompt.paint, ui.backdrop, ui.place, ui.render',
      },
    ]);
    expect(await runtime.runCommand('hello', '', signal())).toBe('still works');
    expect(logs.at(-1)).toEqual({
      to: 'transcript',
      text: 'negated:command.run',
    });
  });

  it('loads a Mod that hooks events Claude Code 2.1.332 added', async () => {
    const runtime = await create(`export function register(on) {
      on('session.stop', ($, e, next) => next(e));
      on('tool.run', {tool:'Bash'}, ($, e, next) => next(e));
      on('vcs.*', ($, e, next) => next(e));
      on('classic.PreSkillShellCommand', ($, e, next) => next(e));
      on('session.start', async ($, e, next) => {
        $.ui.invalidate('tool.offer');
        $.ui.invalidate('tool.list');
        $.ui.invalidate('ui.offer');
        await $.command.register({name:'hello',description:'Hello'});
        return next(e);
      });
      on('command.run', {command:'hello'}, () => ({text:'still works'}));
    }`);
    expect(logs).toEqual([
      {
        to: 'transcript',
        text: 'Hooks for unsupported events will not run: classic.PreSkillShellCommand, session.stop, tool.run, vcs.*',
      },
    ]);
    expect(await runtime.runCommand('hello', '', signal())).toBe('still works');
  });

  it('names the skipped hooks whose event it does not know', async () => {
    const runtime = await create(`export function register(on) {
      on('tool.calls', () => ({ deny: 'never' }));
      on('ui.key', ($, e, next) => next(e));
      on('ui.scroll', ($, e, next) => next(e));
      on('session.start', async ($, e, next) => {
        await $.command.register({name:'hello',description:'Hello'});
        return next(e);
      });
      on('command.run', {command:'hello'}, () => ({text:'still works'}));
    }`);
    expect(logs).toEqual([
      {
        to: 'transcript',
        text: 'Hooks for unsupported events will not run: tool.calls (unknown name), ui.key (unknown name), ui.scroll',
      },
    ]);
    expect([...runtime.skipped.values()]).toEqual([
      ['tool.calls (unknown name)', 'ui.key (unknown name)', 'ui.scroll'],
    ]);
    expect(await runtime.runCommand('hello', '', signal())).toBe('still works');
  });

  it('leaves out a plugin with skipped hooks when it opts in', async () => {
    const runtime = await ModRuntime.createGroup(
      [
        {
          id: 'strict',
          name: 'strict',
          options: {},
          unsupportedEvents: 'reject',
          source: {
            root: '/fixture',
            entry: '/fixture/mod.js',
            source: `export function register(on) {
                on('turn.step', ($, e, next) => next(e));
                on('ui.key', ($, e, next) => next(e));
                on('prompt.submit', ($, e, next) => next(e));
                on('session.start', ($, e, next) => next(e));
              }`,
          },
        },
      ],
      '/workspace',
      (log) => logs.push(log),
      signal(),
    );
    runtimes.push(runtime);
    expect(runtime.failed).toEqual(
      new Map([
        [
          'strict',
          'Error: Mod events not supported: prompt.submit, turn.step, ui.key (unknown name)',
        ],
      ]),
    );
    expect(logs).toEqual([]);
  });
});
