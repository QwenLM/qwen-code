/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  provider,
  setupDispatchTests,
  signal,
} from './dispatch-test-fixtures.js';

const wrapper = (body: string, recovery = '') => `export function register(on) {
  on('command.run', {command:'hello'}, async ($, e, next) => { ${body} })${recovery ? `.catch(async ($, e, next) => { ${recovery} })` : ''};
}`;

describe('Mod middleware through real isolated realms', () => {
  const { group, logs, effects } = setupDispatchTests();

  it.each([
    'throw new Error("before")',
    'return undefined',
    'return {context:[]}',
    'return next({...e,command:"other"})',
  ])(
    'skips failed middleware without poisoning the session: %s',
    async (body) => {
      const runtime = await group(wrapper(body), provider);
      expect(await runtime.runCommand('hello', 'one', signal())).toBe('1:one');
      expect(await runtime.runCommand('hello', 'two', signal())).toBe('2:two');
      expect(effects()).toEqual(['effect:1', 'effect:2']);
      expect(logs.filter((log) => log.to === 'debug')).toHaveLength(2);
    },
  );

  it.each([
    [
      "new Error('upload interrupted by server')",
      'Error: upload interrupted by server',
    ],
    ["new Error('interrupted')", 'Error: interrupted'],
    [
      "Object.assign(new Error('upload interrupted'), {name:'InternalError'})",
      'InternalError: upload interrupted',
    ],
  ])('preserves guest-thrown error metadata for %s', async (error, message) => {
    const runtime = await group(
      wrapper(
        `throw ${error};`,
        `return {text: next.error.kind + ':' + next.error.message};`,
      ),
      provider,
    );
    expect(await runtime.runCommand('hello', '', signal())).toBe(
      'throw:' + message,
    );
    expect(effects()).toEqual([]);
  });

  it('keeps an outer failure distinct from a sibling catch timeout in the same realm', async () => {
    const runtime = await group(
      `let innerCatches = 0; export function register(on) {
        on('*', async ($, e, next) => {
          const result = await next(e);
          if (next.event === 'command.run' && e.args !== 'inspect') throw new Error('outer unrelated failure');
          return result;
        }).catch(($, e, next) => {
          if (next.event === 'command.run') return {text: next.error.kind + ':' + next.error.message};
          return next(e);
        });
        on('ui.log', {text:'effect:1'}, () => { throw new Error('inner failure'); })
          .catch(() => { innerCatches++; while (true) {} });
        on('command.run', {args:'inspect'}, () => ({text:String(innerCatches)}));
      }`,
      provider,
    );
    expect(await runtime.runCommand('hello', '', signal())).toBe(
      'throw:Error: outer unrelated failure',
    );
    expect(effects()).toEqual(['effect:1']);
    expect(await runtime.runCommand('hello', 'inspect', signal())).toBe('1');
  });

  it.each(['throw new Error("after")', 'return undefined', 'return {text:3}'])(
    'retains the last normal next result after %s',
    async (ending) => {
      const runtime = await group(
        wrapper(
          `await next({...e,args:'first'}); await next({...e,args:'last'}); ${ending}`,
        ),
        provider,
      );
      expect(await runtime.runCommand('hello', '', signal())).toBe('2:last');
      expect(effects()).toEqual(['effect:1', 'effect:2']);
    },
  );

  it('replays only the last started next in catch and does not inspect replay arguments', async () => {
    const runtime = await group(
      wrapper(
        `await Promise.all([next({...e,args:'first'}),next({...e,args:'last'})]); throw new Error('boom');`,
        `if (!next.called || next.error.kind!=='throw') throw new Error('metadata'); const a=await next({get args(){throw new Error('must not read')}}); const b=await next(); return {text:a.text+'|'+b.text};`,
      ),
      provider,
    );
    expect(await runtime.runCommand('hello', '', signal())).toBe(
      '2:last|2:last',
    );
    expect(effects()).toEqual(['effect:1', 'effect:2']);
  });

  it.each([
    'return b',
    'throw new Error("catch failed")',
    'return undefined',
    'return {wrong:true}',
  ])(
    'catch before next executes downstream at most once when %s',
    async (ending) => {
      const runtime = await group(
        wrapper(
          'throw new Error("before")',
          `if (next.called) throw new Error('called'); const a=await next({...e,args:'catch'}); const b=await next({...e,args:'ignored'}); ${ending}`,
        ),
        provider,
      );
      expect(await runtime.runCommand('hello', '', signal())).toBe('1:catch');
      expect(effects()).toEqual(['effect:1']);
    },
  );

  it('contains throwing catches and allows a catch to answer without next', async () => {
    const runtime = await group(
      wrapper(
        'throw new Error("before")',
        'return {text:next.error.kind+":"+next.called}',
      ),
      provider,
    );
    expect(await runtime.runCommand('hello', '', signal())).toBe('throw:false');
    expect(effects()).toEqual([]);
  });

  it('folds same-plugin hooks and tries catches in registration order with each passed input', async () => {
    const runtime = await group(
      `export function register(on) {
      on('command.run', {command:'hello'}, ($,e,next)=>next({...e,args:'inner'})).catch(($,e,next)=>{ if(next.called) throw new Error('must be false'); $.ui.log('outer:'+e.args); });
      on('command.run', {command:'hello'}, ()=>{throw new Error('inner');}).catch(($,e,next)=>{ $.ui.log('inner:'+e.args); return next({...e,args:'recovered'}); });
    }`,
      provider,
    );
    expect(await runtime.runCommand('hello', 'original', signal())).toBe(
      '1:recovered',
    );
    expect(logs.map((log) => log.text)).toEqual([
      'outer:original',
      'inner:inner',
      'effect:1',
    ]);
  });

  it.each([
    ['return {wrong:true};', '1:', true],
    ['return {text:"first catch recovered"};', 'first catch recovered', false],
    ['return undefined;', 'second catch recovered', false],
    ['throw new Error("catch failed");', 'second catch recovered', false],
    ['await next(e); throw new Error("catch failed");', '1:', true],
    ['await next(e); return {wrong:true};', '1:', true],
    ['await next(e);', '1:', true],
  ])(
    'stops catch selection after an answer or a replay: %s',
    async (body, expected, called) => {
      const runtime = await group(
        `export function register(on) {
        on('command.run', {}, ($,e,next)=>next(e)).catch(async ($,e,next)=>{${body}});
        on('command.run', {}, ()=>{throw new Error('inner');}).catch(()=>({text:'second catch recovered'}));
      }`,
        provider,
      );
      expect(await runtime.runCommand('hello', '', signal())).toBe(expected);
      expect(effects()).toEqual(called ? ['effect:1'] : []);
    },
  );

  it.each([false, true])(
    'retains catch replay when normal next was called: %s',
    async (called) => {
      const runtime = await group(
        `export function register(on) {
        on('command.run', {}, ($,e,next)=>next(e)).catch(async ($,e,next)=>{await next({...e,args:'first'}); throw new Error('catch failed');});
        on('command.run', {}, async ($,e,next)=>{${called ? "await next({...e,args:'normal'});" : ''} throw new Error('inner');}).catch(($,e,next)=>{$.ui.log('unexpected later catch'); return next(e);});
      }`,
        provider,
      );
      const result = called ? '1:normal' : '1:first';
      expect(await runtime.runCommand('hello', '', signal())).toBe(result);
      expect(
        logs.filter((log) => log.to === 'transcript').map((log) => log.text),
      ).toEqual(['effect:1']);
    },
  );

  it.each(['undefined', 'null', 'false'])(
    'rejects a missing same-plugin next result before an outer hook can wrap it: %s',
    async (result) => {
      const runtime = await group(
        `export function register(on) {
        on('command.run', {}, async ($,e,next)=>({text:'outer accepted '+String(await next(e))})).catch(()=>({text:'caught missing result'}));
        on('command.run', {}, ()=>${result});
      }`,
        provider,
      );
      expect(await runtime.runCommand('hello', '', signal())).toBe(
        'caught missing result',
      );
      expect(effects()).toEqual([]);
    },
  );

  it('keeps pending and rejected downstream calls in the recovery ledger', async () => {
    const runtime = await group(
      wrapper(
        `next(e); throw new Error('after starting next');`,
        `const a=await next(e).then(()=>false,()=>true); const b=await next({...e,args:'retry'}).then(()=>false,()=>true); return {text:String(next.called)+':'+a+':'+b};`,
      ),
      provider.replace(
        "return {text: count + ':' + e.args};",
        "throw new Error('provider failed');",
      ),
    );
    expect(await runtime.runCommand('hello', '', signal())).toBe(
      'true:true:true',
    );
    expect(effects()).toEqual(['effect:1']);
  });

  it('abandons unawaited downstream work when an outer hook answers early', async () => {
    const runtime = await group(
      wrapper(
        `if(e.args==='short'){void next(e).catch(()=>{}); return {text:'short'};} return next(e);`,
      ),
      provider.replace(
        "$.ui.log('effect:' + ++count); return {text: count + ':' + e.args};",
        "if(e.args==='short') return new Promise(()=>{}); $.ui.log('effect:'+ ++count); return {text:'alive'};",
      ),
    );
    const start = Date.now();
    expect(await runtime.runCommand('hello', 'short', signal())).toBe('short');
    expect(Date.now() - start).toBeLessThan(2000);
    expect(await runtime.runCommand('hello', 'ok', signal())).toBe('alive');
    expect(effects()).toEqual(['effect:1']);
  });

  it('cancels without falling through to provider effects and keeps later commands working', async () => {
    const runtime = await group(
      wrapper(
        `if(e.args==='cancel') await new Promise(()=>{}); return next(e);`,
      ),
      provider,
    );
    await expect(
      runtime.runCommand('hello', 'cancel', AbortSignal.timeout(100)),
    ).rejects.toThrow(/cancelled/);
    expect(effects()).toEqual([]);
    expect(await runtime.runCommand('hello', 'ok', signal())).toBe('1:ok');
  });

  it('keeps later commands working when the host is busy past the cancel grace', async () => {
    const runtime = await group(
      wrapper(
        `if(e.args==='cancel') await new Promise(()=>{}); return next(e);`,
      ),
      provider,
    );
    const cancel = new AbortController();
    const cancelled = runtime.runCommand('hello', 'cancel', cancel.signal);
    // Busy outside the timers phase, so the grace timer is due before the
    // worker's answer is read.
    await new Promise<void>((done) => {
      setTimeout(() => {
        setImmediate(() => {
          cancel.abort();
          const busyUntil = performance.now() + 1000;
          while (performance.now() < busyUntil);
          done();
        });
      }, 50);
    });
    await expect(cancelled).rejects.toThrow(/cancelled/);
    expect(await runtime.runCommand('hello', 'ok', signal())).toBe('1:ok');
  });

  it('falls back once when catch exceeds its grace after calling next', async () => {
    const runtime = await group(
      wrapper(
        'throw new Error("before")',
        "await next({...e,args:'once'}); await new Promise(()=>{});",
      ),
      provider,
    );
    expect(await runtime.runCommand('hello', '', signal())).toBe('1:once');
    expect(effects()).toEqual(['effect:1']);
  });

  it('charges catch execution while a void log notification is pending', async () => {
    const runtime = await group(
      wrapper(
        'throw new Error("before")',
        `$.ui.log('hold'); await Promise.resolve(); await Promise.resolve();
        const start=Date.now(); while(Date.now()-start<1600){}
        return {text:'catch escaped its budget'};`,
      ),
      `export function register(on) {
        on('ui.log', {text:'hold'}, ()=>new Promise(()=>{}));
      }`,
      provider,
    );
    expect(await runtime.runCommand('hello', '', signal())).toBe('1:');
    expect(effects()).toEqual(['effect:1']);
  }, 20_000);

  it('skips immediate and ancestor catches without disabling other registrations or later calls', async () => {
    const runtime = await group(
      `let caught = 0, logCalls = 0; export function register(on) {
      on('*', ($,e,next)=>next(e)).catch(($,e,next)=>{caught++; return next(e);});
      on('ui.log', ($,e,next)=>{
        logCalls++;
        $.ui.log('self');
        return next({...e,text:'seen:'+e.text});
      }).catch(($,e,next)=>{caught++; return next(e);});
      on('command.run', {args:'inspect'}, ()=>{
        return {text:JSON.stringify({caught,logCalls})};
      });
    }`,
      provider,
    );
    expect(await runtime.runCommand('hello', 'ok', signal())).toBe('1:ok');
    expect(
      logs
        .filter((log) => log.to === 'transcript')
        .map((log) => log.text)
        .sort(),
    ).toEqual(['seen:effect:1', 'self']);
    expect(await runtime.runCommand('hello', 'inspect', signal())).toBe(
      '{"caught":0,"logCalls":1}',
    );
    expect(await runtime.runCommand('hello', 'again', signal())).toBe(
      '2:again',
    );
    expect(await runtime.runCommand('hello', 'inspect', signal())).toBe(
      '{"caught":0,"logCalls":2}',
    );
    expect(runtime.getCommands('id0')).toEqual([]);
    expect(runtime.getCommands('id1')).toEqual([
      { name: 'hello', description: 'Hello' },
    ]);
  });

  it('excludes ancestor catches while preserving matching siblings and their normal budget', async () => {
    const runtime = await group(
      `let caught = 0, siblingBudget; export function register(on) {
      on('ui.log', {}, ($,e,next)=>{if(e.text==='outer') $.ui.log('nested-a'); return next(e);}).catch(($,e,next)=>{caught++; return next(e);});
      on('ui.log', {text:'ancestor'}, ($,e,next)=>{siblingBudget=next.budget.ms; return next({...e,text:'SIBLING:'+e.text});});
      on('ui.log', {text:'not-matched'}, ()=>{throw new Error('matcher was ignored');});
      on('command.run', {args:'inspect'}, ()=>({text:JSON.stringify({caught,siblingBudget})}));
    }`,
      `export function register(on) {
      on('ui.log', ($,e,next)=>{if(e.text==='nested-a') $.ui.log('ancestor'); return next(e);});
      on('session.start', async ($,e,next)=>{await $.command.register({name:'hello',description:'Hello'}); return next(e);});
      on('command.run', ($,e)=>{$.ui.log('outer'); return {text:'done'};});
    }`,
    );
    expect(await runtime.runCommand('hello', '', signal())).toBe('done');
    expect(
      logs.filter((log) => log.to === 'transcript').map((log) => log.text),
    ).toEqual(['outer', 'nested-a', 'SIBLING:ancestor']);
    expect(await runtime.runCommand('hello', 'inspect', signal())).toBe(
      '{"caught":0,"siblingBudget":10000}',
    );
    expect(logs.filter((log) => log.to === 'debug')).toEqual([]);
  });

  it('does not select excluded ancestor catches when a sibling genuinely fails', async () => {
    const runtime = await group(
      `let caught = 0, recovered = 0, catchBudget; export function register(on) {
      on('ui.log', {}, ($,e,next)=>{if(e.text==='outer') $.ui.log('nested-a'); return next(e);}).catch(($,e,next)=>{caught++; return next(e);});
      on('ui.log', {text:'ancestor'}, ()=>{throw new Error('sibling failed');}).catch(($,e,next)=>{
        recovered++;
        catchBudget=next.budget.ms;
        return next({...e,text:'RECOVERED:'+e.text});
      });
      on('command.run', {args:'inspect'}, ()=>({text:JSON.stringify({caught,recovered,catchBudget})}));
    }`,
      `export function register(on) {
      on('session.start', async ($,e,next)=>{await $.command.register({name:'hello',description:'Hello'}); return next(e);});
      on('ui.log', ($,e,next)=>{if(e.text==='nested-a') $.ui.log('ancestor'); return next(e);});
      on('command.run', ($,e)=>{$.ui.log('outer'); return {text:'done'};});
    }`,
    );
    expect(await runtime.runCommand('hello', '', signal())).toBe('done');
    expect(
      logs.filter((log) => log.to === 'transcript').map((log) => log.text),
    ).toEqual(['outer', 'nested-a', 'RECOVERED:ancestor']);
    expect(await runtime.runCommand('hello', 'inspect', signal())).toBe(
      '{"caught":0,"recovered":1,"catchBudget":1000}',
    );
  });

  it.each(['while(true){}', 'await new Promise(()=>{})'])(
    'recovers from a timeout and retains the realm: %s',
    async (body) => {
      const runtime = await group(
        wrapper(
          `if(e.args==='timeout'){${body}} return next(e);`,
          `if(next.error.kind!=='timeout'||next.budget.ms!==1000||next.signal.aborted) throw new Error('bad catch metadata'); return {text:'recovered'};`,
        ),
        provider,
      );
      expect(await runtime.runCommand('hello', 'timeout', signal())).toBe(
        'recovered',
      );
      expect(await runtime.runCommand('hello', 'ok', signal())).toBe('1:ok');
      expect(effects()).toEqual(['effect:1']);
    },
    20_000,
  );
});
