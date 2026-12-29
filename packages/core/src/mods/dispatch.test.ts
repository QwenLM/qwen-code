/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { jsonDepth, validateInput, validateResult } from './dispatch.js';
import {
  provider,
  setupDispatchTests,
  signal,
} from './dispatch-test-fixtures.js';

describe('Mod middleware through real isolated realms', () => {
  const { group, logs, effects } = setupDispatchTests();

  it('registers every plugin before startup, preserves ownership, and wraps another plugin', async () => {
    const runtime = await group(
      `export function register(on) {
      on('command.register', { name:'hello' }, ($, e, next) => next({...e,description:'Wrapped'}));
      on('command.run', ($, e, next) => next({...e,args:e.args+'!'}).then(r=>({text:'['+r.text+']'})));
    }`,
      provider,
    );
    expect(runtime.getCommands('id0')).toEqual([]);
    expect(runtime.getCommands('id1')).toEqual([
      { name: 'hello', description: 'Wrapped' },
    ]);
    expect(await runtime.runCommand('hello', 'world', signal())).toBe(
      '[1:world!]',
    );
    expect(effects()).toEqual(['effect:1']);
  });

  it('keeps same-name commands owned by the first registering plugin', async () => {
    const runtime = await group(provider, provider);
    expect(runtime.getCommands('id0')).toHaveLength(1);
    expect(runtime.getCommands('id1')).toEqual([]);
    expect(await runtime.runCommand('hello', '', signal())).toBe('1:');
    expect(logs.some((log) => /already registered/.test(log.text))).toBe(true);
  });

  it('takes the command fields of Claude Code 2.1.332 and keeps the ones it runs', async () => {
    const runtime = await group(`export function register(on) {
      on('session.start', async ($, e, next) => {
        await $.command.register({
          name: 'hello', description: 'Hello', aliases: ['hi', 'Hey'],
          immediate: true, isHidden: true, isTerminalOnly: true, isWorkspaceFree: true,
        });
        return next(e);
      });
      on('command.run', {command:'hello'}, ($, e) => ({text: e.command, isTextDisplayOnly: true}));
    }`);
    expect(runtime.getCommands('id0')).toEqual([
      {
        name: 'hello',
        description: 'Hello',
        aliases: ['hi', 'Hey'],
        isTerminalOnly: true,
      },
    ]);
    expect(await runtime.runCommand('hello', '', signal())).toBe('hello');
  });

  it.each([
    ['an unknown field', `{name:'x',description:'X',color:'red'}`],
    ['a flag that is not true', `{name:'x',description:'X',isHidden:false}`],
    ['an alias with a space', `{name:'x',description:'X',aliases:['a b']}`],
    [
      'more than eight aliases',
      `{name:'x',description:'X',aliases:['a','b','c','d','e','f','g','h','i']}`,
    ],
  ])('refuses a command specification with %s', async (_, spec) => {
    const runtime = await group(`export function register(on) {
      on('session.start', async ($, e, next) => {
        try { await $.command.register(${spec}); } catch (error) { $.ui.log(error.message); }
        return next(e);
      });
    }`);
    expect(runtime.getCommands('id0')).toEqual([]);
    expect(logs.map((log) => log.text)).toEqual([
      'Error: Invalid Mod command specification.',
    ]);
  });

  it('refuses an alias another Mod command holds, in any case', async () => {
    const register = (spec: string) => `export function register(on) {
      on('session.start', async ($, e, next) => {
        try { await $.command.register(${spec}); } catch (error) { $.ui.log(error.message); }
        return next(e);
      });
    }`;
    const runtime = await group(
      register(`{name:'hello',description:'Hello',aliases:['hi']}`),
      register(`{name:'other',description:'Other',aliases:['HELLO']}`),
      register(`{name:'HI',description:'Upper'}`),
      register(`{name:'third',description:'Third',aliases:['third-x']}`),
    );
    expect(runtime.getCommands('id1')).toEqual([]);
    expect(runtime.getCommands('id2')).toEqual([]);
    expect(runtime.getCommands('id3')).toHaveLength(1);
    expect(logs.map((log) => log.text)).toEqual([
      'Error: Mod command name already registered: HELLO',
      'Error: Mod command name already registered: HI',
    ]);
  });

  it('registers and logs at the group and command capacity', async () => {
    const runtime = await group(
      ...Array.from(
        { length: 32 },
        (_, i) => `export function register(on) {
          on('session.start', async ($, e, next) => {
            await $.command.register({name:'first${i}',description:'First'});
            await $.command.register({name:'second${i}',description:'Second'});
            $.ui.log('first${i}'); $.ui.log('second${i}');
            return next(e);
          });
        }`,
      ),
    );
    for (let i = 0; i < 32; i++) {
      expect(
        runtime.getCommands('id' + i).map((command) => command.name),
      ).toEqual(['first' + i, 'second' + i]);
    }
    expect(logs.filter((log) => log.to === 'transcript')).toHaveLength(64);
  });

  it.each([1, 32])(
    'delivers the same log volume with %s plugins',
    async (size) => {
      const runtime = await group(
        ...Array.from(
          { length: size - 1 },
          () => 'export function register() {}',
        ),
        provider.replace(
          "$.ui.log('effect:' + ++count); return {text: count + ':' + e.args};",
          "for (let i=0; i<200; i++) $.ui.log('line:' + i); return {text:'done'};",
        ),
      );
      expect(await runtime.runCommand('hello', '', signal())).toBe('done');
      expect(logs.map((log) => log.text)).toEqual(
        Array.from({ length: 200 }, (_, i) => 'line:' + i),
      );
    },
  );

  it('retains the operation cap for API chains and resets it on the next request', async () => {
    const runtime = await group(
      provider.replace(
        "$.ui.log('effect:' + ++count); return {text: count + ':' + e.args};",
        "for (let i=0; i<(e.args==='limit'?4200:1); i++) $.ui.log('line:' + i); return {text:'done'};",
      ),
    );
    expect(await runtime.runCommand('hello', 'limit', signal())).toBe('done');
    expect(logs.map((log) => log.text)).toEqual(
      Array.from({ length: 4095 }, (_, i) => 'line:' + i),
    );
    logs.length = 0;
    expect(await runtime.runCommand('hello', '', signal())).toBe('done');
    expect(logs.map((log) => log.text)).toEqual(['line:0']);
  });

  it('allows lifecycle short circuit after all module registrations', async () => {
    const runtime = await group(
      `export function register(on) { on('session.start', ($,e) => ({cwd:e.cwd})); }`,
      provider,
    );
    expect(runtime.getCommands('id1')).toEqual([]);
  });

  it('matches patterns, copied nested/array/regex fields, and equal exact matchers in registration order', async () => {
    const runtime = await group(
      `export function register(on) {
      const matcher = { command: ['unused', /^hell/], origin: {kind:['sdk']}, presentation:{columns:/^80$/} };
      on('command.*', matcher, async ($,e,next) => { $.ui.log('prefix'); return next(e); });
      matcher.command.length=0;
      on('!session.*', {command:'hello'}, async ($,e,next) => { $.ui.log('negative'); return next(e); });
      on('command.run', {command:'hello'}, async ($,e,next) => { $.ui.log('same1'); return next(e); });
      on('command.run', {command:'hello'}, async ($,e,next) => { $.ui.log('same2'); return next(e); });
      on('command.run', {args:{startsWith:'x'}}, () => ({text:'wrong'}));
      on('command.run', {missing:null}, () => ({text:'wrong'}));
    }`,
      provider,
    );
    expect(await runtime.runCommand('hello', 'x', signal())).toBe('1:x');
    expect(logs.map((log) => log.text)).toEqual([
      'prefix',
      'negative',
      'same1',
      'same2',
      'effect:1',
    ]);
  });

  it.each([
    "on('command.run',()=>({})); on('command.run',()=>({}));",
    "on('*',{},()=>({})); on('*',{args:'x'},()=>({}));",
    "on('command.run',{command:/hello/g},()=>({}));",
    "on('!*',()=>({}));",
    "on('models.request',()=>({}));",
    "on('command.run',{args:undefined},()=>({}));",
    "on('command.run',()=>({})).catch(()=>({})).catch(()=>({}));",
  ])('rejects unsupported registration: %s', async (code) => {
    const runtime = await group(`export function register(on) {${code}}`);
    expect([...runtime.failed.keys()]).toEqual(['id0']);
  });

  it('exposes frozen data, origin/is metadata, a fresh budget snapshot and void log API events', async () => {
    const runtime = await group(
      `export function register(on) {
      on('ui.log', async ($,e,next)=>{
        if(next.origin.plugin!=='plugin1'||next.origin.tier!=='user') throw new Error('wrong origin');
        const result=await next({...e,text:'wrapped:'+e.text});
        if(!Object.hasOwn(result,'value')||result.value!==undefined) throw new Error('wrong void envelope');
        return result;
      });
    }`,
      `export function register(on) {
      on('session.start',async ($,e,next)=>{await $.command.register({name:'hello',description:'Hello'}); return next(e);});
      on('command.run',async ($,e,next)=>{
        if(!Object.isFrozen(next)||!Object.isFrozen(e.origin)||!Object.isFrozen(next.origin)||!next.is('command.*')||next.is('session.*')||next.origin.plugin!=='engine'||next.signal.aborted) throw new Error('metadata');
        const before=next.budget; const until=Date.now()+30; while(Date.now()<until){};
        if(before.ms!==10000||next.budget.remainingMs>=before.remainingMs||!Object.isFrozen(before)) throw new Error('budget');
        if($.ui.log('hello')!==undefined) throw new Error('log not void'); return {text:'ok'};
      });
    }`,
    );
    expect(await runtime.runCommand('hello', '', signal())).toBe('ok');
    expect(logs).toEqual([
      { plugin: 'plugin1', to: 'transcript', text: 'wrapped:hello' },
    ]);
  });

  it('denies an API without executing its core operation', async () => {
    const runtime = await group(
      `export function register(on) {on('ui.log',()=>({deny:'no log'}));}`,
      provider,
    );
    expect(await runtime.runCommand('hello', '', signal())).toBe('1:');
    expect(effects()).toEqual([]);
  });

  it.each(['direct', 'middleware'])(
    'rejects non-string log sinks from %s without leaking debug output',
    async (path) => {
      const runtime = await group(
        path === 'middleware'
          ? `export function register(on) {on('ui.log', ($,e,next)=>next({...e,to:['debug']}));}`
          : `export function register() {}`,
        provider.replace(
          "$.ui.log('effect:' + ++count)",
          `$.ui.log('effect:' + ++count, {to:${path === 'direct' ? "['debug']" : "'debug'"}})`,
        ),
      );
      expect(await runtime.runCommand('hello', '', signal())).toBe('1:');
      const output = logs.filter((log) => log.text.startsWith('effect:'));
      expect(output).toEqual(
        path === 'direct'
          ? []
          : [{ text: 'effect:1', to: 'debug', plugin: 'plugin1' }],
      );
    },
  );

  it('preserves the void API envelope when a catch answers before core', async () => {
    const runtime = await group(
      `let observed; export function register(on) {
      on('ui.log', async ($,e,next)=>{const result=await next(e); observed=Object.hasOwn(result,'value')&&result.value===undefined; return result;});
      on('command.run', ($,e,next)=>e.args==='inspect'?{text:String(observed)}:next(e));
    }`,
      `export function register(on) {
      on('ui.log', ()=>{throw new Error('recover');}).catch(()=>({value:undefined}));
    }`,
      provider,
    );
    expect(await runtime.runCommand('hello', '', signal())).toBe('1:');
    expect(await runtime.runCommand('hello', 'inspect', signal())).toBe('true');
    expect(effects()).toEqual([]);
  });

  it('refuses stale next and API continuations after settlement', async () => {
    const runtime = await group(
      `let saved; export function register(on) {
      on('command.run',async ($,e,next)=>{
        if(e.args==='save') {saved=next; return {text:'saved'};}
        try {await saved(e);} catch {return {text:'closed'};} return {text:'bad'};
      });
    }`,
      provider,
    );
    expect(await runtime.runCommand('hello', 'save', signal())).toBe('saved');
    expect(await runtime.runCommand('hello', 'later', signal())).toBe('closed');
    expect(effects()).toEqual([]);
  });
});

describe('Mod API event shapes', () => {
  const usage = { startedAt: 1, context: { window: 0 }, rateLimits: [] };
  it.each([
    ['clock.now', 0, true],
    ['clock.now', -1, false],
    ['clock.sleep', undefined, true],
    ['clock.sleep', 0, false],
    ['session.id', 'abc', true],
    ['session.model', 1, false],
    ['session.turns', 3, true],
    ['session.turns', 1.5, false],
    ['session.surfaces', ['terminal', 'vscode'], true],
    ['session.surfaces', ['web'], false],
    ['session.surface', null, true],
    ['session.surface', 'web', false],
    ['session.usage', usage, true],
    [
      'session.usage',
      {
        startedAt: 1,
        context: { tokens: 5, window: 10, percent: 50, breakdown: {} },
        rateLimits: [{ kind: 'five_hour', percentUsed: 12.5, resetsAt: 'x' }],
        cost: { usd: 0.5 },
      },
      true,
    ],
    [
      'session.usage',
      { ...usage, context: { window: 10, percent: 100 } },
      true,
    ],
    [
      'session.usage',
      { ...usage, context: { window: 10, percent: 33.5 } },
      false,
    ],
    [
      'session.usage',
      { ...usage, context: { window: 10, percent: 101 } },
      false,
    ],
    ['session.usage', { ...usage, extra: 1 }, false],
    ['session.usage', { ...usage, context: {} }, false],
    ['session.usage', { ...usage, rateLimits: [{ kind: 'x' }] }, false],
    ['session.usage', { ...usage, cost: { usd: -1 } }, false],
    ['turn.abort', undefined, true],
    ['turn.abort', true, false],
  ] as const)('checks a %s answer of %j', (event, value, valid) => {
    const check = () => validateResult(event, { value });
    if (valid) expect(check).not.toThrow();
    else expect(check).toThrow('Unsupported ' + event + ' result fields.');
  });

  it.each([
    ['clock.sleep', { ms: 0 }, true],
    ['clock.sleep', { ms: -1 }, false],
    ['clock.sleep', { ms: Infinity }, false],
    ['clock.sleep', { ms: 1, signal: {} }, false],
    ['session.usage', {}, true],
    ['session.usage', { breakdown: 'full', columns: 80 }, true],
    ['session.usage', { columns: 0 }, false],
    ['session.usage', { mode: 'full' }, false],
    ['session.id', {}, true],
    ['session.id', { force: true }, false],
    ['turn.abort', { turnId: 'turn-1' }, true],
    ['turn.abort', {}, false],
    ['turn.abort', { turnId: 1 }, false],
    ['turn.abort', { turnId: 'turn-1', reason: 'x' }, false],
  ] as const)('checks %s arguments %j', (event, value, valid) => {
    const check = () => validateInput(event, value, {});
    if (valid) expect(check).not.toThrow();
    else expect(check).toThrow();
  });

  const turnUsage = {
    input_tokens: 1,
    output_tokens: 2,
    cache_read_input_tokens: 3,
    cache_creation_input_tokens: 0,
    model: 'qwen-max',
  };
  it.each([
    ['turn.start', { turnId: 'turn-1' }, true],
    ['turn.start', { turnId: 'turn-1', text: 'x' }, false],
    ['turn.start', {}, false],
    ['turn.complete', { text: '' }, true],
    ['turn.complete', { text: 'TL;DR', usage: turnUsage }, true],
    ['turn.complete', { text: 'x', extra: 1 }, false],
    ['turn.complete', { usage: turnUsage }, false],
    ['turn.complete', { text: 'x', usage: { ...turnUsage, model: 1 } }, false],
    [
      'turn.complete',
      { text: 'x', usage: { ...turnUsage, output_tokens: 1.5 } },
      false,
    ],
    [
      'turn.complete',
      { text: 'x', usage: { ...turnUsage, cache_read_input_tokens: -1 } },
      false,
    ],
  ] as const)('checks a %s result of %j', (event, value, valid) => {
    const check = () => validateResult(event, value);
    if (valid) expect(check).not.toThrow();
    else expect(check).toThrow('Unsupported ' + event + ' result fields.');
  });

  it('pins the turn events against a rewritten input', () => {
    const start = { text: 'Fix it', turnId: 'turn-1' };
    expect(() =>
      validateInput('turn.start', { ...start }, start),
    ).not.toThrow();
    expect(() =>
      validateInput('turn.start', { ...start, text: 'other' }, start),
    ).toThrow('Mod hook changed pinned event fields.');
  });
});

describe('Mod value depth', () => {
  it.each([
    ['1', 0],
    ['"[{"', 0],
    ['{"a":"\\"[{"}', 1],
    ['[[1],[[2]]]', 3],
    ['{"a":{"b":[{}]}}', 4],
  ])('counts the nesting of %s without parsing it', (json, depth) => {
    expect(jsonDepth(json)).toBe(depth);
  });
});
