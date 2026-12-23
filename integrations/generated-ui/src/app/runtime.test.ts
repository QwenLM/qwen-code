/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import variant from '@jitl/quickjs-singlefile-mjs-release-sync';
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { UiRuntime } from './runtime.js';
import type { UiEvent } from './runtime-contract.js';

let module: QuickJSWASMModule;
const runtimes: UiRuntime[] = [];

beforeAll(async () => {
  module = await newQuickJSWASMModuleFromVariant(variant);
});

afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.dispose();
});

function createRuntime(): UiRuntime {
  const runtime = new UiRuntime(module);
  runtimes.push(runtime);
  return runtime;
}

function event(
  id = 'run',
  value = '',
  type: UiEvent['type'] = 'click',
): UiEvent {
  return { id, type, value, checked: false };
}

describe('UiRuntime', () => {
  it('initializes a capacity simulator and computes from the latest inputs', () => {
    const runtime = createRuntime();
    expect(
      runtime.initialize(
        `function calculate() {
          const servers = Number(ui.input('servers').value);
          ui.text('capacity', String(servers * 125));
        }
        ui.on('servers', 'input', calculate);
        calculate();`,
        { servers: { value: '2', checked: false } },
      ).patches,
    ).toEqual([{ kind: 'text', id: 'capacity', value: '250' }]);
    expect(
      runtime.dispatch(event('servers', '5', 'input'), {
        servers: { value: '5', checked: false },
      }),
    ).toEqual({
      patches: [{ kind: 'text', id: 'capacity', value: '625' }],
      handled: true,
    });
  });

  it('supports a different comparison interaction with HTML and value patches', () => {
    const runtime = createRuntime();
    runtime.initialize(
      `ui.on('compare', 'click', function(event) {
        const costWeight = Number(ui.input('weight').value);
        const choice = 80 * costWeight + 40 * (1 - costWeight) > 65 ? 'A' : 'B';
        ui.html('ranking', '<strong>' + choice + '</strong>');
        ui.value('winner', choice);
        ui.text('trigger', event.id + ':' + event.type);
      });`,
      {},
    );
    expect(
      runtime.dispatch(event('compare'), {
        weight: { value: '0.75', checked: false },
      }),
    ).toEqual({
      patches: [
        { kind: 'html', id: 'ranking', value: '<strong>A</strong>' },
        { kind: 'value', id: 'winner', value: 'A' },
        { kind: 'text', id: 'trigger', value: 'compare:click' },
      ],
      handled: true,
    });
  });

  it('lets a reset handler read its new control value in the same event', () => {
    const runtime = createRuntime();
    runtime.initialize(
      `ui.on('reset', 'click', () => {
        ui.value('rate', '10');
        const input = ui.input('rate');
        ui.text('result', String(Number(input.value) * 2));
        ui.text('checked', String(input.checked));
      });`,
      {},
    );
    expect(
      runtime.dispatch(event('reset'), {
        rate: { value: '25', checked: true },
      }),
    ).toEqual({
      patches: [
        { kind: 'value', id: 'rate', value: '10' },
        { kind: 'text', id: 'result', value: '20' },
        { kind: 'text', id: 'checked', value: 'true' },
      ],
      handled: true,
    });
  });

  it('isolates activations and replaces a handler without multiplying callbacks', () => {
    const first = createRuntime();
    const second = createRuntime();
    first.initialize(
      `let count = 0;
       ui.on('run', 'click', () => ui.text('count', 'wrong'));
       ui.on('run', 'click', () => ui.text('count', String(++count)));`,
      {},
    );
    second.initialize(
      `ui.on('run', 'click', () => ui.text('count', 'other'));`,
      {},
    );
    expect(first.dispatch(event(), {})).toEqual({
      patches: [{ kind: 'text', id: 'count', value: '1' }],
      handled: true,
    });
    expect(second.dispatch(event(), {})).toEqual({
      patches: [{ kind: 'text', id: 'count', value: 'other' }],
      handled: true,
    });
    expect(first.dispatch(event('unknown'), {})).toEqual({
      patches: [],
      handled: false,
    });
    expect(first.dispatch(event(), {})).toEqual({
      patches: [{ kind: 'text', id: 'count', value: '2' }],
      handled: true,
    });
  });

  it('distinguishes an invoked empty handler from an unmatched event', () => {
    const runtime = createRuntime();
    runtime.initialize(
      `let calls = 0;
       ui.on('run', 'click', () => { calls++; });
       ui.on('inspect', 'click', () => ui.text('calls', String(calls)));`,
      {},
    );

    expect(runtime.dispatch(event('run', '', 'input'), {})).toEqual({
      patches: [],
      handled: false,
    });
    expect(runtime.dispatch(event(), {})).toEqual({
      patches: [],
      handled: true,
    });
    expect(runtime.dispatch(event('run', '', 'change'), {})).toEqual({
      patches: [],
      handled: false,
    });
    expect(runtime.dispatch(event(), {})).toEqual({
      patches: [],
      handled: true,
    });
    expect(runtime.dispatch(event('inspect'), {})).toEqual({
      patches: [{ kind: 'text', id: 'calls', value: '2' }],
      handled: true,
    });
  });

  it('does not accept guest objects or globals as execution metadata', () => {
    const runtime = createRuntime();
    runtime.initialize(
      `Object.prototype.handled = true;
       Object.prototype.execution = 'handled';
       Object.prototype.toJSON = () => ({handled: true, patches: []});
       Boolean.prototype.valueOf = () => { while (true) {} };
       Boolean.prototype.toJSON = () => false;
       JSON.parse = () => ({handled: true});
       JSON.stringify = () => 'forged';
       globalThis.handled = true;
       globalThis.execution = 'handled';
       globalThis.handlers = {'unknown:click': () => {}};
       ui.on('run', 'click', () => ({
         handled: false,
         execution: 'unhandled',
         patches: [{kind: 'text', id: 'forged', value: 'attack'}],
         toJSON() { while (true) {} },
         valueOf() { while (true) {} }
       }));`,
      {},
    );

    expect(runtime.dispatch(event('unknown'), {})).toEqual({
      patches: [],
      handled: false,
    });
    expect(runtime.dispatch(event(), {})).toEqual({
      patches: [],
      handled: true,
    });
    expect(runtime.dispatch(event('unknown'), {})).toEqual({
      patches: [],
      handled: false,
    });
  });

  it('has no browser, network, timer, process, filesystem or host messaging globals', () => {
    expect(
      createRuntime().initialize(
        `ui.text('globals', JSON.stringify([
          typeof document, typeof window, typeof fetch, typeof XMLHttpRequest,
          typeof WebSocket, typeof Worker, typeof setTimeout, typeof process,
          typeof require, typeof tools, typeof postMessage, typeof WebAssembly
        ]));`,
        {},
      ).patches,
    ).toEqual([
      {
        kind: 'text',
        id: 'globals',
        value: JSON.stringify(Array(12).fill('undefined')),
      },
    ]);
  });

  it('drains finite microtasks during initialization and events', () => {
    const runtime = createRuntime();
    expect(
      runtime.initialize(
        `Promise.resolve().then(() => ui.text('status', 'ready'));
         ui.on('run', 'click', async () => {
           await Promise.resolve();
           ui.text('status', 'done');
         });`,
        {},
      ).patches,
    ).toEqual([{ kind: 'text', id: 'status', value: 'ready' }]);
    expect(runtime.dispatch(event(), {})).toEqual({
      patches: [{ kind: 'text', id: 'status', value: 'done' }],
      handled: true,
    });
  });

  it.each([
    ['loop', 'while (true) {}', /time limit/],
    [
      'microtask loop',
      'function spin() { Promise.resolve().then(spin); } spin();',
      /microtask limit/,
    ],
    ['allocation', 'new ArrayBuffer(64 * 1024 * 1024);', /runtime limit/],
    ['recursion', '(function recur() { recur(); })();', /runtime limit/],
    [
      'patch flood',
      "for (let i = 0; i < 65; i++) ui.text('out', 'x');",
      /limit/,
    ],
    ['large text', "ui.text('out', 'x'.repeat(16000));", /limit/],
    ['UTF-8 text', "ui.text('out', '界'.repeat(6000));", /limit/],
    ['escaping text', "ui.text('out', '\\n'.repeat(8000));", /limit/],
    ['invalid ID', "ui.text('__proto__', 'x');", /limit/],
    ['invalid event type', "ui.on('out', 'message', () => {});", /limit/],
    [
      'non-string patch',
      "ui.text('out', {toString() { while (true) {} }});",
      /limit/,
    ],
    ['oversized control value', "ui.value('out', 'x'.repeat(2049));", /limit/],
  ])('stops %s and refuses subsequent execution', (_name, source, error) => {
    const runtime = createRuntime();
    expect(() => runtime.initialize(source, {})).toThrow(error);
    expect(() => runtime.dispatch(event(), {})).toThrow(/stopped/);
  });

  it('allows 256 microtask jobs and terminates a round needing one more', () => {
    const script = (count: number) => `
      let jobs = 0;
      function next() {
        if (++jobs < ${count}) Promise.resolve().then(next);
        else ui.text('out', String(jobs));
      }
      Promise.resolve().then(next);
    `;
    expect(createRuntime().initialize(script(256), {}).patches).toEqual([
      { kind: 'text', id: 'out', value: '256' },
    ]);
    const exceeded = createRuntime();
    expect(() => exceeded.initialize(script(257), {})).toThrow(
      /microtask limit/,
    );
    expect(() => exceeded.dispatch(event(), {})).toThrow(/stopped/);
  });

  it('cannot catch and hide an output limit violation', () => {
    const runtime = createRuntime();
    expect(() =>
      runtime.initialize(
        `try { ui.text('out', 'x'.repeat(17000)); } catch {}
         try { ui.text('out', 'recovered'); } catch {}`,
        {},
      ),
    ).toThrow(/limit/);
    expect(() => runtime.dispatch(event(), {})).toThrow(/stopped/);
  });

  it('does not trust guest prototypes, JSON methods or conversion hooks', () => {
    const runtime = createRuntime();
    runtime.initialize(
      `Object.prototype.toJSON = () => ({kind: 'html', id: 'forged', value: 'attack'});
       String.prototype.toJSON = () => 'attack';
       Array.prototype.toJSON = () => [{kind: 'html', id: 'forged', value: 'attack'}];
       Object.prototype.fake = {value: 'forged', checked: true};
       String.prototype.charCodeAt = () => 0;
       JSON.stringify = () => 'attack';
       JSON.parse = () => ({run: {value: 'attack', checked: true}});
       Reflect.apply = () => 'attack';
       Object.create = () => globalThis;
       Object.prototype.hasOwnProperty = () => true;
       ui.on('run', 'click', () => {
         ui.text('out', ui.input('input').value);
         ui.text('missing', ui.input('fake').value);
       });`,
      {},
    );
    expect(
      runtime.dispatch(event(), { input: { value: 'safe', checked: false } }),
    ).toEqual({
      patches: [
        { kind: 'text', id: 'out', value: 'safe' },
        { kind: 'text', id: 'missing', value: '' },
      ],
      handled: true,
    });
    const attack = createRuntime();
    expect(() =>
      attack.initialize(
        `JSON.stringify = () => '';
         String.prototype.charCodeAt = () => 0;
         ui.text('out', '界'.repeat(6000));`,
        {},
      ),
    ).toThrow(/limit/);
  });

  it('does not dump or stringify a thrown guest object', () => {
    const runtime = createRuntime();
    expect(() =>
      runtime.initialize(
        `throw {
          get name() { while (true) {} },
          get message() { while (true) {} },
          toString() { return 'x'.repeat(1000000); },
          toJSON() { while (true) {} }
        };`,
        {},
      ),
    ).toThrow('Generated JavaScript failed or exceeded a runtime limit.');
  });

  it.each([
    `async () => { throw new Error('failure'); }`,
    `() => Promise.resolve().then(() => { throw new Error('failure'); })`,
    `() => Promise.reject({ get message() { while (true) {} } })`,
  ])(
    'stops when an event callback returns a rejected promise: %s',
    (handler) => {
      const runtime = createRuntime();
      runtime.initialize(`ui.on('run', 'click', ${handler});`, {});
      expect(() => runtime.dispatch(event(), {})).toThrow(
        /^Script error: Invalid UI operation or output limit exceeded/,
      );
      expect(() => runtime.dispatch(event(), {})).toThrow(/stopped/);
    },
  );

  it('lets promise handlers recover from ordinary errors', () => {
    const runtime = createRuntime();
    expect(
      runtime.initialize(
        `Promise.resolve().then(() => { throw new Error('failure'); })
           .catch(() => ui.text('out', 'recovered'));
         ui.on('run', 'click', () => Promise.reject(new Error('failure'))
           .catch(() => ui.text('out', 'handled')));`,
        {},
      ).patches,
    ).toEqual([{ kind: 'text', id: 'out', value: 'recovered' }]);
    expect(runtime.dispatch(event(), {})).toEqual({
      patches: [{ kind: 'text', id: 'out', value: 'handled' }],
      handled: true,
    });
  });

  it('cannot hide a UI limit violation with a promise rejection handler', () => {
    const runtime = createRuntime();
    expect(() =>
      runtime.initialize(
        `Promise.resolve().then(() => ui.text('out', 'x'.repeat(17000)))
           .catch(() => {});`,
        {},
      ),
    ).toThrow(/^Script error: Invalid UI operation or output limit exceeded/);
    expect(() => runtime.dispatch(event(), {})).toThrow(/stopped/);
  });

  it.each([
    `Promise.resolve().then(() => { throw new Error('failure'); });`,
    `Promise.resolve().then(() => {}).then(() => null.x);`,
    `Promise.reject(new Error('failure'));`,
    `new Promise((_, reject) => reject(new Error('failure')));`,
    `(async () => { await 0; throw new Error('failure'); })();`,
  ])(
    'does not globally monitor independent promise rejections: %s',
    (source) => {
      const runtime = createRuntime();
      expect(
        runtime.initialize(
          `${source}
         ui.text('out', 'initial');
         ui.on('run', 'click', () => {
           ${source}
           ui.text('out', 'interactive');
         });`,
          {},
        ).patches,
      ).toEqual([{ kind: 'text', id: 'out', value: 'initial' }]);
      for (let i = 0; i < 2; i++) {
        expect(runtime.dispatch(event(), {})).toEqual({
          patches: [{ kind: 'text', id: 'out', value: 'interactive' }],
          handled: true,
        });
      }
    },
  );

  it('validates input limits before copying data into the guest', () => {
    for (const inputs of [
      { bad: { value: 'x'.repeat(2049), checked: false } },
      Object.fromEntries(
        Array.from({ length: 65 }, (_, i) => [
          `input${i}`,
          { value: '', checked: false },
        ]),
      ),
      Object.fromEntries(
        Array.from({ length: 4 }, (_, i) => [
          `input${i}`,
          { value: '界'.repeat(2000), checked: false },
        ]),
      ),
    ]) {
      expect(() => createRuntime().initialize('', inputs)).toThrow(/input/i);
    }
  });

  it('requires exactly one initialization and makes disposal terminal', () => {
    const runtime = createRuntime();
    runtime.initialize('', {});
    expect(() => runtime.initialize('', {})).toThrow(/already initialized/);
    const stopped = createRuntime();
    stopped.dispose();
    stopped.dispose();
    expect(() => stopped.initialize('', {})).toThrow(/stopped/);
    expect(() => createRuntime().dispatch(event(), {})).toThrow(
      /not initialized/,
    );
  });

  describe('view state', () => {
    it('starts from the saved state and reports only rounds that set it', () => {
      const runtime = createRuntime();
      expect(
        runtime.initialize(
          `ui.text('out', JSON.stringify(ui.state.get()));
           ui.on('add', 'click', () => {
             const state = ui.state.get();
             state.items.push(state.items.length + 1);
             ui.state.set(state);
             ui.state.set({ items: state.items, last: true });
             ui.text('out', JSON.stringify(ui.state.get()));
           });
           ui.on('look', 'click', () => ui.text('out', 'looked'));`,
          {},
          '{"items":[1]}',
        ),
      ).toEqual({
        patches: [{ kind: 'text', id: 'out', value: '{"items":[1]}' }],
      });
      const saved = '{"items":[1,2],"last":true}';
      expect(runtime.dispatch(event('add'), {})).toEqual({
        patches: [{ kind: 'text', id: 'out', value: saved }],
        state: saved,
        handled: true,
      });
      expect(runtime.dispatch(event('look'), {})).toEqual({
        patches: [{ kind: 'text', id: 'out', value: 'looked' }],
        handled: true,
      });
    });

    it('returns a fresh copy and keeps the state API fixed', () => {
      const runtime = createRuntime();
      expect(
        runtime.initialize(
          `const copy = ui.state.get();
           copy.value = 'changed';
           ui.state.get = () => 'forged';
           ui.text('out', [ui.state.get().value, Object.isFrozen(ui.state)].join());`,
          {},
          '{"value":"saved"}',
        ).patches,
      ).toEqual([{ kind: 'text', id: 'out', value: 'saved,true' }]);
      expect(
        createRuntime().initialize(
          "ui.text('out', String(ui.state.get()));",
          {},
        ).patches,
      ).toEqual([{ kind: 'text', id: 'out', value: 'null' }]);
    });

    it.each([
      ['undefined', 'undefined', /JSON value/],
      ['a function', '() => 1', /JSON value/],
      ['a non-finite number', 'NaN', /JSON value/],
      ['a nested undefined', '{ x: undefined }', /JSON value/],
      ['a sparse array', '[, 1]', /JSON value/],
      ['a map', 'new Map()', /JSON value/],
      ['a date', 'new Date(0)', /JSON value/],
      ['an object with toJSON', '{ toJSON: () => 1 }', /JSON value/],
      [
        'a getter that replaces its own field',
        `({ get x() {
          Object.defineProperty(this, 'x', { value: 1 });
          return 1;
        } })`,
        /JSON value/,
      ],
      [
        'a cycle',
        '(() => { const a = {}; a.a = a; return a; })()',
        /circular|cyclic/i,
      ],
      ['a value over 16 KiB', "'x'.repeat(16 * 1024)", /16 KiB/],
    ])('lets the card catch a state set to %s', (_name, value, error) => {
      const runtime = createRuntime();
      const { patches, state } = runtime.initialize(
        `try { ui.state.set(${value}); ui.text('out', 'set'); }
         catch (error) { ui.text('out', error.message); }
         ui.text('saved', String(ui.state.get()));`,
        {},
        '42',
      );
      expect(state).toBeUndefined();
      expect(patches[0]?.value).toMatch(error);
      expect(patches[1]?.value).toBe('42');
    });

    it('saves plain data without invoking inherited serialization hooks', () => {
      const { state } = createRuntime().initialize(
        `Object.prototype.toJSON = Array.prototype.toJSON = () => 1;
         ui.state.set({ items: [2, { enabled: true }], label: '✓' });`,
        {},
      );
      expect(state).toBe('{"items":[2,{"enabled":true}],"label":"✓"}');
    });

    it('fails the round for an uncaught state error', () => {
      expect(() =>
        createRuntime().initialize('ui.state.set(undefined);', {}),
      ).toThrow(/Script error: TypeError: ui.state.set needs a JSON value/);
    });

    it.each([
      ['malformed JSON', '{'],
      ['more than 16 KiB', JSON.stringify('x'.repeat(16 * 1024))],
    ])('refuses saved state that is %s', (_name, state) => {
      expect(() => createRuntime().initialize('', {}, state)).toThrow(
        /saved view state|JSON/i,
      );
    });
  });

  describe('copy, download and send', () => {
    it('carries one effect from a click handler, including its microtasks', () => {
      const runtime = createRuntime();
      runtime.initialize(
        `ui.on('copy', 'click', () => ui.copy('Total: 12.30'));
         ui.on('export', 'click', () =>
           Promise.resolve().then(() =>
             ui.download('plans', 'text/csv', 'plan,payment\\n')));
         ui.on('submit', 'click', () =>
           ui.send('My values are R=' + ui.input('r').value + '.'));
         ui.on('look', 'click', () => ui.text('out', 'looked'));`,
        {},
      );
      expect(runtime.dispatch(event('copy'), {})).toEqual({
        patches: [],
        effect: { kind: 'copy', text: 'Total: 12.30' },
        handled: true,
      });
      expect(
        runtime.dispatch(event('submit'), {
          r: { value: '1', checked: false },
        }),
      ).toEqual({
        patches: [],
        effect: { kind: 'send', text: 'My values are R=1.' },
        handled: true,
      });
      expect(runtime.dispatch(event('export'), {})).toEqual({
        patches: [],
        effect: {
          kind: 'download',
          filename: 'plans',
          mimeType: 'text/csv',
          text: 'plan,payment\n',
        },
        handled: true,
      });
      expect(runtime.dispatch(event('look'), {})).toEqual({
        patches: [{ kind: 'text', id: 'out', value: 'looked' }],
        handled: true,
      });
    });

    it('throws catchable errors outside a click, twice in a round and for bad arguments', () => {
      const runtime = createRuntime();
      runtime.initialize(
        `function attempt(call) {
           try { call(); return 'ok'; }
           catch (error) { return error.name + ': ' + error.message; }
         }
         const atInit = attempt(() => ui.send('a'));
         String.prototype.trim = () => 'forged';
         ui.on('field', 'input', () => ui.text('out', attempt(() => ui.copy('a'))));
         ui.on('run', 'click', () => {
           const results = [
             () => ui.copy(''),
             () => ui.copy(1),
             () => ui.copy('x'.repeat(${16 * 1024 + 1})),
             () => ui.download('', 'text/csv', 'a'),
             () => ui.download('x'.repeat(101), 'text/csv', 'a'),
             () => ui.download('a', 'text/html', 'a'),
             () => ui.download('a', 'text/plain', 'x'.repeat(${64 * 1024 + 1})),
             () => ui.send(' \\n'),
             () => ui.send(1),
             () => ui.send('x'.repeat(${16 * 1024 + 1})),
             () => ui.copy('first'),
             () => ui.send('second'),
           ].map(attempt);
           ui.text('out', JSON.stringify([atInit].concat(results)));
         });`,
        {},
      );
      expect(runtime.dispatch(event('field', 'x', 'input'), {})).toEqual({
        patches: [
          {
            kind: 'text',
            id: 'out',
            value: 'Error: ui.copy can only be called while handling a click.',
          },
        ],
        handled: true,
      });
      const round = runtime.dispatch(event('run'), {});
      expect(round.effect).toEqual({ kind: 'copy', text: 'first' });
      expect(JSON.parse(round.patches[0].value)).toEqual([
        'Error: ui.send can only be called while handling a click.',
        'TypeError: ui.copy needs non-empty text.',
        'TypeError: ui.copy needs non-empty text.',
        'RangeError: ui.copy text exceeds 16 KiB.',
        'TypeError: ui.download needs a file name.',
        'RangeError: ui.download file name exceeds 100 characters.',
        'TypeError: ui.download supports text/csv, text/plain, application/json, text/markdown.',
        'RangeError: ui.download text exceeds 64 KiB.',
        'TypeError: ui.send needs non-empty text.',
        'TypeError: ui.send needs non-empty text.',
        'RangeError: ui.send text exceeds 16 KiB.',
        'ok',
        'Error: A click can copy, download or send only once.',
      ]);
    });

    it('fails initialization that copies without catching the error', () => {
      expect(() => createRuntime().initialize("ui.copy('a');", {})).toThrow(
        /Script error: ui.copy can only be called while handling a click/,
      );
    });
  });
});
