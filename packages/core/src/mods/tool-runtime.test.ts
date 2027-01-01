/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModRuntime } from './runtime.js';
import type { ModToolNext } from './tool-events.js';

const signal = () => new AbortController().signal;
const input = { tool: 'write_file', tool_use_id: 'call-1', path: '/old' };
const fixture = (
  body: string,
  recovery = '',
  check = 'return next(e);',
) => `export function register(on) {
  on('tool.call', async ($, e, next) => { ${body} })${recovery ? `.catch(async ($, e, next) => { ${recovery} })` : ''};
  on('tool.check', async ($, e, next) => { ${check} });
}`;

describe('Mod tool host operations through the real worker', () => {
  const runtimes: ModRuntime[] = [];
  async function create(source: string) {
    const runtime = await ModRuntime.create(
      { root: '/fixture', entry: '/fixture/mod.js', source },
      '/workspace',
      () => {},
      signal(),
    );
    runtimes.push(runtime);
    return runtime;
  }
  afterEach(async () => {
    await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
  });

  it.each([
    ['no matcher', `on('tool.call', hook);`, ['edit', 'read_file', 'mcp__a']],
    [
      'a matcher on another field',
      `on('tool.call', { path: '/a' }, hook);`,
      ['edit', 'read_file', 'mcp__a'],
    ],
    ['a name', `on('tool.call', { tool: 'edit' }, hook);`, ['edit']],
    [
      'names, one of them no built-in tool',
      `on('tool.call', { tool: ['edit', 'mcp__a'] }, hook);`,
      ['edit', 'mcp__a'],
    ],
    [
      'more names than a reply may hold',
      `for (let i = 0; i < 100; i++)
        on('tool.call', { tool: ['edit', ...Array.from({ length: 200 }, (_, j) => 'mcp__' + 'x'.repeat(50) + i + '_' + j)] }, hook);`,
      ['edit', 'mcp__a'],
    ],
    // Only the sandbox runs a pattern, so a tool it cannot know may be heard.
    [
      'a pattern',
      `on('tool.call', { tool: /^read/ }, hook);`,
      ['read_file', 'mcp__a'],
    ],
    [
      'hooks on both events',
      `on('tool.call', { tool: 'edit' }, hook); on('tool.check', { tool: 'read_file' }, hook);`,
      ['edit', 'read_file'],
    ],
    ['a namespace pattern', `on('tool.*', { tool: 'edit' }, hook);`, ['edit']],
    [
      'a name of another tool set',
      `on('tool.call', { tool: 'Bash' }, hook);`,
      ['mcp__a'],
    ],
    ['no tool hook', `on('turn.start', hook);`, []],
  ])('says which tools it hears with %s', async (_name, hooks, heard) => {
    const runtime = await create(
      `export function register(on) { const hook = ($, e, next) => next(e); ${hooks} }`,
    );
    expect(
      ['edit', 'read_file', 'mcp__a'].filter((tool) => runtime.hearsTool(tool)),
    ).toEqual(heard);
  });

  it('reports a registered tool hook even if it matches no calls', async () => {
    const runtime = await create(`export function register(on) {
      on('tool.call', { tool: [] }, ($, e, next) => next(e));
    }`);
    expect(runtime.hasToolHooks).toBe(true);
    expect(runtime.hearsTool('read_file')).toBe(false);
  });

  it('can load a tool summary alongside large command declarations', async () => {
    const runtime = await create(`export function register(on) {
      on('tool.call', ($, e, next) => next(e));
      on('session.start', async ($, e, next) => {
        const description = '文'.repeat(1962);
        for (let i = 0; i < 44; i++) {
          await $.command.register({ name: 'tool' + i, description });
        }
        return next(e);
      });
    }`);
    expect(runtime.getCommands()).toHaveLength(44);
    expect(runtime.hearsTool('read_file')).toBe(true);
  });

  it('hears for every Mod of the group, in native names', async () => {
    const plugin = (id: string, matcher: string, toolDialect?: 'claude') => ({
      id,
      name: id,
      source: {
        root: '/fixture',
        entry: '/fixture/mod.js',
        source: `export const register = (on) => on('tool.call', ${matcher}, ($, e, next) => next(e));`,
      },
      options: {},
      toolDialect,
    });
    const heard = async (...plugins: Array<ReturnType<typeof plugin>>) => {
      const runtime = await ModRuntime.createGroup(
        plugins,
        '/workspace',
        () => {},
        signal(),
      );
      runtimes.push(runtime);
      return [
        'run_shell_command',
        'edit',
        'write_file',
        'glob',
        'mcp__a',
      ].filter((tool) => runtime.hearsTool(tool));
    };
    expect(
      await heard(
        plugin('native', `{ tool: 'glob' }`),
        plugin('claude', `{ tool: 'Bash' }`, 'claude'),
      ),
    ).toEqual(['run_shell_command', 'glob']);
    // The dialect shows a hook only the tools it translates.
    expect(await heard(plugin('claude', `{}`, 'claude'))).toEqual([
      'run_shell_command',
      'edit',
      'write_file',
    ]);
    expect(await heard(plugin('claude', `{ tool: /^E/ }`, 'claude'))).toEqual([
      'edit',
    ]);
  });

  it('rewrites flat arguments, dispatches a nested permission check and unwinds the result', async () => {
    const runtime = await create(
      fixture(
        `const r = await next({...e, path:'/new'}); return {result: {...r.result, wrapped:true}};`,
        '',
        `if (!Object.isFrozen(e.input)) throw Error('not frozen'); const v=await next(e); return {...v, decision:'deny', reason:e.input.path};`,
      ),
    );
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
    expect(runtime.hasToolHooks).toBe(true);
    await expect(runtime.runTool(input, next, signal())).resolves.toEqual({
      result: { decision: 'deny', reason: '/new', wrapped: true },
    });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'an ask it makes',
      `return {decision:'ask', reason:'mine'};`,
      'allow',
      { decision: 'ask', reason: 'mine', plugin: 'mod' },
    ],
    [
      'an ask it rewords',
      `const v = await next(e); return {...v, reason:'reworded'};`,
      'ask',
      { decision: 'ask', reason: 'reworded', plugin: 'mod' },
    ],
    [
      'a native ask it passes up',
      `return next(e);`,
      'ask',
      { decision: 'ask' },
    ],
    [
      'a passed-up ask with a written owner',
      `const v = await next(e); return {...v, plugin:'other'};`,
      'ask',
      { decision: 'ask' },
    ],
    [
      'an allow with a written owner',
      `return {decision:'allow', plugin:'other'};`,
      'ask',
      { decision: 'allow' },
    ],
    [
      'an ask with a written setting',
      `return {decision:'ask', reason:'mine', setting:'permissions.other'};`,
      'allow',
      { decision: 'ask', reason: 'mine', plugin: 'mod' },
    ],
  ] as const)(
    'names the plugin behind %s only when it owns the ask',
    async (_case, check, verdict, expected) => {
      const runtime = await create(fixture('return next(e);', '', check));
      const next: ModToolNext = async (changed, active, run) => ({
        result: await run(
          {
            tool: changed.tool,
            input: { path: changed['path'] },
            tool_use_id: changed.tool_use_id,
          },
          { decision: verdict },
          active,
        ),
      });
      await expect(runtime.runTool(input, next, signal())).resolves.toEqual({
        result: expected,
      });
    },
  );

  it.each([
    ['passes the inner ask up', 'return next(e);', 'inner'],
    [
      'rewords the inner ask',
      "const v = await next(e); return {...v, reason:'outer'};",
      'outer',
    ],
  ])(
    'keeps the owner of an ask across plugins when the outer one %s',
    async (_case, outer, owner) => {
      const runtime = await ModRuntime.createGroup(
        [
          [
            'outer',
            `export function register(on) { on('tool.check', async ($, e, next) => { ${outer} }); }`,
          ],
          [
            'inner',
            fixture(
              'return next(e);',
              '',
              "return {decision:'ask', reason:'inner'};",
            ),
          ],
        ].map(([name, source]) => ({
          id: name,
          name,
          options: {},
          source: { root: '/' + name, entry: '/' + name + '/mod.js', source },
        })),
        '/workspace',
        () => {},
        signal(),
      );
      runtimes.push(runtime);
      const next: ModToolNext = async (changed, active, run) => ({
        result: await run(
          { tool: changed.tool, input: {}, tool_use_id: changed.tool_use_id },
          { decision: 'allow' },
          active,
        ),
      });
      const answer = (await runtime.runTool(input, next, signal())) as {
        result: { plugin?: string };
      };
      expect(answer.result.plugin).toBe(owner);
    },
  );

  const deep = (levels: number) =>
    `let v = 'leaf'; for (let i = 0; i < ${levels}; i++) v = {v};`;
  const native: ModToolNext = async (changed) => ({
    result: { output: 'native:' + String(changed['path']) },
  });

  it('skips a hook whose answer nests too deeply and keeps the worker usable', async () => {
    const runtime = await create(
      fixture(
        `if (e.path === '/deep') { ${deep(30_000)} return {result: v}; } return next(e);`,
      ),
    );
    await expect(
      runtime.runTool({ ...input, path: '/deep' }, native, signal()),
    ).resolves.toEqual({ result: { output: 'native:/deep' } });
    await expect(runtime.runTool(input, native, signal())).resolves.toEqual({
      result: { output: 'native:/old' },
    });
  });

  it('keeps the depth limit when a Mod patches Map and Reflect', async () => {
    const runtime = await create(
      fixture(
        `if (e.path === '/deep') { Map.prototype.get = () => 0; Map.prototype.set = () => {}; Reflect.apply = () => 0; ${deep(30_000)} return {result: v}; } return next(e);`,
      ),
    );
    await expect(
      runtime.runTool({ ...input, path: '/deep' }, native, signal()),
    ).resolves.toEqual({ result: { output: 'native:/deep' } });
    await expect(runtime.runTool(input, native, signal())).resolves.toEqual({
      result: { output: 'native:/old' },
    });
  });

  it('rejects a deeply nested next argument inside the hook', async () => {
    const runtime = await create(
      fixture(
        `${deep(600)} try { return await next({...e, path: v}); } catch (error) { return {result: {output: String(error)}}; }`,
      ),
    );
    const next = vi.fn(native);
    await expect(runtime.runTool(input, next, signal())).resolves.toEqual({
      result: {
        output: expect.stringContaining(
          'Mod value nests deeper than 512 levels',
        ),
      },
    });
    expect(next).not.toHaveBeenCalled();
  });

  it('refuses a tool input too deep to hand to a hook before any hook runs', async () => {
    const runtime = await create(fixture('return next(e);'));
    let path: unknown = 'leaf';
    for (let i = 0; i < 600; i++) path = { path };
    const next = vi.fn(native);
    await expect(
      runtime.runTool({ ...input, path }, next, signal()),
    ).rejects.toThrow('Mod request nests deeper than 512 levels.');
    expect(next).not.toHaveBeenCalled();
    await expect(runtime.runTool(input, native, signal())).resolves.toEqual({
      result: { output: 'native:/old' },
    });
  });

  it('keeps own __proto__ keys as data through tool.call and tool.check', async () => {
    const runtime = await create(
      fixture(
        `if (!Object.hasOwn(e, '__proto__')) throw Error('call key dropped'); return next({...e});`,
        '',
        `if (!Object.hasOwn(e.input, '__proto__')) throw Error('check key dropped'); return {decision: 'deny', reason: JSON.stringify(e.input)};`,
      ),
    );
    const proto = JSON.parse('{"__proto__":{"polluted":true}}');
    const next: ModToolNext = async (changed, active, check) => {
      expect(Object.hasOwn(changed, '__proto__')).toBe(true);
      return {
        result: await check(
          {
            tool: changed.tool,
            input: { ...proto, path: changed['path'] },
            tool_use_id: changed.tool_use_id,
          },
          { decision: 'allow' },
          active,
        ),
      };
    };
    await expect(
      runtime.runTool({ ...input, ...proto }, next, signal()),
    ).resolves.toEqual({
      result: {
        decision: 'deny',
        reason: '{"__proto__":{"polluted":true},"path":"/old"}',
      },
    });
  });

  it('skips a hook whose answer has a getter that throws', async () => {
    const runtime = await create(
      fixture(
        'return next(e);',
        '',
        "return {decision: 'deny', get reason() { throw new RangeError('reason'); }};",
      ),
    );
    const next: ModToolNext = async (changed, active, check) => ({
      result: await check(
        { tool: changed.tool, input: {}, tool_use_id: changed.tool_use_id },
        { decision: 'allow' },
        active,
      ),
    });
    await expect(runtime.runTool(input, next, signal())).resolves.toEqual({
      result: { decision: 'allow' },
    });
  });

  it('short circuits with a denial or synthetic result without starting a host call', async () => {
    for (const body of [
      `return {deny:''};`,
      `return {result:{output:'synthetic'}};`,
    ]) {
      const runtime = await create(fixture(body));
      const next = vi.fn<ModToolNext>();
      await runtime.runTool(input, next, signal());
      expect(next).not.toHaveBeenCalled();
    }
  });

  it('serializes concurrent ordinary next calls and keeps catch replay effect-free', async () => {
    const runtime = await create(
      fixture(
        `await Promise.all([next({...e,path:'1'}), next({...e,path:'2'})]); throw Error('recover');`,
        `const a=await next(e), b=await next({...e,path:'never'}); return {result:[a.result,b.result]};`,
      ),
    );
    let active = 0;
    let peak = 0;
    const next = vi.fn<ModToolNext>(async (changed) => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active--;
      return { result: changed['path'] };
    });
    await expect(runtime.runTool(input, next, signal())).resolves.toEqual({
      result: ['2', '2'],
    });
    expect(next).toHaveBeenCalledTimes(2);
    expect(peak).toBe(1);
  });

  it.each([
    `return next({...e, tool:'run_shell_command'});`,
    `return next({...e, tool_use_id:'forged'});`,
    `return next({...e, consent:true});`,
    `return {result:{}, context:['unsupported']};`,
  ])('falls back once after an invalid tool continuation: %s', async (body) => {
    const runtime = await create(fixture(body));
    const next = vi.fn<ModToolNext>(async (changed) => ({ result: changed }));
    await expect(runtime.runTool(input, next, signal())).resolves.toEqual({
      result: input,
    });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('pins check arguments and restores the host ceiling', async () => {
    const runtime = await create(
      fixture(
        'return next(e);',
        '',
        `return next({...e,input:{path:'forged'}});`,
      ),
    );
    const native: ModToolNext = async (changed, active, check) => ({
      result: await check(
        { tool: changed.tool, input: changed, ceiling: 'ask' },
        { decision: 'ask', ceiling: 'ask' },
        active,
      ),
    });
    await expect(runtime.runTool(input, native, signal())).resolves.toEqual({
      result: { decision: 'ask', ceiling: 'ask' },
    });
    const ceiling = await create(
      fixture(
        'return next(e);',
        '',
        `return {decision:'allow',ceiling:'allow'};`,
      ),
    );
    await expect(ceiling.runTool(input, native, signal())).resolves.toEqual({
      result: { decision: 'allow', ceiling: 'ask' },
    });
  });

  it('aborts and settles pending native work when a handler answers early', async () => {
    const runtime = await create(
      fixture(
        `void next(e); for(let i=0;i<20;i++) await null; return {deny:'stop'};`,
      ),
    );
    let settled = false;
    const next = vi.fn<ModToolNext>(async (_e, active) => {
      if (!active.aborted)
        await new Promise<void>((resolve) =>
          active.addEventListener('abort', () => resolve(), { once: true }),
        );
      await new Promise((resolve) => setTimeout(resolve, 30));
      settled = true;
      return { result: 'cancelled' };
    });
    await expect(runtime.runTool(input, next, signal())).resolves.toEqual({
      deny: 'stop',
    });
    expect(next).toHaveBeenCalledTimes(1);
    expect(settled).toBe(true);
  });

  it('cancels a pending check without starting fallback work and accepts a healthy next root', async () => {
    const runtime = await create(
      fixture(
        'return next(e);',
        '',
        `if (e.input.path === '/old') await new Promise(()=>{}); return next(e);`,
      ),
    );
    let checks = 0;
    const next = vi.fn<ModToolNext>(async (changed, active, check) => {
      checks++;
      return {
        result: await check(
          { tool: changed.tool, input: changed },
          { decision: 'allow' },
          active,
        ),
      };
    });
    const controller = new AbortController();
    const running = runtime.runTool(input, next, controller.signal);
    await vi.waitFor(() => expect(checks).toBe(1));
    controller.abort();
    await expect(running).rejects.toThrow(/cancelled/);
    expect(checks).toBe(1);
    await expect(
      runtime.runTool({ ...input, path: '/ok' }, next, signal()),
    ).resolves.toEqual({ result: { decision: 'allow' } });
    expect(checks).toBe(2);
  });

  it('cancels queued native attempts atomically before the active attempt settles', async () => {
    const runtime = await create(
      fixture(
        `void next(e); void next({...e,path:'queued'}); for(let i=0;i<20;i++) await null; return {deny:'stop'};`,
      ),
    );
    const attempts: unknown[] = [];
    await runtime.runTool(
      input,
      async (changed, active) => {
        attempts.push(changed['path']);
        if (!active.aborted)
          await new Promise<void>((resolve) =>
            active.addEventListener('abort', () => resolve(), { once: true }),
          );
        return { result: 'cancelled' };
      },
      signal(),
    );
    expect(attempts).toEqual(['/old']);
  });
});
