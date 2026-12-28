/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { MOD_MAX_BYTES } from './types.js';
import {
  setupRuntimeTests,
  createModRuntimeHelpers,
  turnEnd,
  fixture,
  signal,
} from './runtime-test-fixtures.js';

describe('ModRuntime with the real QuickJS worker', () => {
  const { runtimes, logs } = setupRuntimeTests();
  const { createTurns } = createModRuntimeHelpers(runtimes, logs);

  it('carries a prompt and an answer as long as the session lets them be', async () => {
    const runtime = await createTurns([
      `export function register(on) {
        on('turn.start', ($, e, next) => {
          $.ui.log('start ' + e.text.length + ' ' + e.isTextTruncated);
          return next(e);
        });
        on('turn.complete', ($, e, next) => {
          $.ui.log('complete ' + e.answer.length + ' ' + e.isAnswerTruncated);
          return next(e);
        });
      }`,
    ]);
    // The session fits each text into half a payload, quotes included.
    const text = 'x'.repeat(MOD_MAX_BYTES / 2 - 2);
    await runtime.startTurn(
      { text, turnId: 'turn-1', isTextTruncated: true },
      signal(),
    );
    expect(
      await runtime.completeTurn(
        { ...turnEnd, answer: text, isAnswerTruncated: true },
        signal(),
      ),
    ).toBe(text);
    expect(logs.map((log) => log.text)).toEqual([
      `start ${text.length} true`,
      `complete ${text.length} true`,
    ]);
  });

  it('takes a turn.complete answer naming its plugins and cache writes, and drops the names', async () => {
    const runtime = await createTurns([
      `export function register(on) {
        on('turn.complete', async ($, e, next) => {
          const heard = await next(e);
          $.ui.log('heard ' + Object.keys(heard).join(','));
          return heard;
        });
      }`,
      `export function register(on) {
        on('turn.complete', ($, e) => ({
          text: 'Note',
          by: ['mod-1'],
          usage: {...e.usage, ephemeral_5m_input_tokens: 3, ephemeral_1h_input_tokens: 0},
        }));
      }`,
    ]);
    expect(await runtime.completeTurn(turnEnd, signal())).toBe('Note');
    expect(logs.map((log) => log.text)).toEqual(['heard text,usage']);
  });

  it('names the plugins whose hooks hear the turn events', async () => {
    const runtime = await createTurns([
      `export function register(on) { on('turn.start', ($, e, next) => next(e)); }`,
      `export function register(on) { on('turn.*', ($, e, next) => next(e)); }`,
      `export function register(on) { on('!session.*', ($, e, next) => next(e)); }`,
      `export function register(on) { on('tool.call', ($, e, next) => next(e)); }`,
    ]);
    expect(runtime.turnHooks).toEqual({
      start: true,
      complete: ['mod-1', 'mod-2'],
    });
    const none = await createTurns([fixture()]);
    expect(none.turnHooks).toEqual({ start: false, complete: [] });
  });

  it('runs turn.start and turn.complete with pinned input and returns the answer or a text', async () => {
    const runtime = await createTurns([
      `export function register(on) {
        on('turn.start', async ($, e, next) => {
          const echoed = await next(e);
          $.ui.log('start:' + JSON.stringify(e) + ':' + JSON.stringify(echoed));
          return {turnId: 'ignored'};
        });
        on('turn.complete', async ($, e, next) => {
          $.ui.log('complete:' + JSON.stringify(e));
          try { await next({...e, answer: 'rewritten'}); } catch (error) { $.ui.log(String(error)); }
          return next(e);
        });
      }`,
      `export function register(on) {
        on('turn.complete', {reason: 'answer'}, ($, e) => ({text: 'TL;DR ' + e.answer.length}));
      }`,
    ]);
    const { usage: _usage, ...aborted } = {
      ...turnEnd,
      reason: 'aborted' as const,
      isAborted: true,
    };
    await runtime.startTurn({ text: 'Fix it', turnId: 'turn-1' }, signal());
    expect(await runtime.completeTurn(turnEnd, signal())).toBe('TL;DR 5');
    expect(await runtime.completeTurn(aborted, signal())).toBe('Done.');
    expect(logs.map((log) => log.text)).toEqual([
      'start:{"text":"Fix it","turnId":"turn-1"}:{"turnId":"turn-1"}',
      `complete:${JSON.stringify(turnEnd)}`,
      expect.stringContaining('changed pinned event fields'),
      `complete:${JSON.stringify(aborted)}`,
      expect.stringContaining('changed pinned event fields'),
    ]);
  });

  it('refuses a turn.complete answer of the wrong shape and keeps the answer', async () => {
    const runtime = await createTurns([
      `export function register(on) {
        on('turn.complete', ($, e) => e.durationMs === 1
          ? {text: 'x', usage: {...e.usage, input_tokens: 1.5}}
          : {text: 7});
      }`,
    ]);
    for (const durationMs of [1, 2])
      expect(
        await runtime.completeTurn({ ...turnEnd, durationMs }, signal()),
      ).toBe('Done.');
  });

  it('asks the host to end the running turn and rejects with its reason', async () => {
    const asked: string[] = [];
    const source = `export function register(on) {
      on('turn.start', async ($, e, next) => {
        const results = [];
        for (const input of [{turnId: e.turnId}, {turnId: 'turn-0'}, {}, 'turn-1']) {
          try { results.push(String(await $.turn.abort(input))); }
          catch (error) { results.push(String(error)); }
        }
        $.ui.log(JSON.stringify(results));
        return next(e);
      });
    }`;
    const runtime = await createTurns([source], (turnId) => {
      asked.push(turnId);
      if (turnId !== 'turn-1')
        throw new Error(`$.turn.abort: ${turnId} is not the running turn`);
    });
    await runtime.startTurn({ text: '', turnId: 'turn-1' }, signal());
    expect(asked).toEqual(['turn-1', 'turn-0']);
    expect(JSON.parse(logs.at(-1)!.text)).toEqual([
      'undefined',
      expect.stringContaining('$.turn.abort: turn-0 is not the running turn'),
      expect.stringContaining('takes { turnId } (the id turn.start carried)'),
      expect.stringContaining('Invalid Mod event input'),
    ]);
    const unhosted = await createTurns([source]);
    await unhosted.startTurn({ text: '', turnId: 'turn-1' }, signal());
    expect(JSON.parse(logs.at(-1)!.text)[0]).toContain(
      '$.turn.abort: no turn is running (asked for turn-1)',
    );
  });

  it('settles a $.turn.abort its own turn ending leaves unanswered', async () => {
    const turn = new AbortController();
    const runtime = await createTurns(
      [
        `let state = 'unasked';
        export function register(on) {
          on('turn.start', async ($, e, next) => {
            state = 'pending';
            await $.turn.abort({turnId: e.turnId}).then(
              () => { state = 'resolved'; },
              (error) => { state = String(error); });
            return next(e);
          });
          on('turn.complete', ($, e) => ({text: state}));
        }`,
      ],
      // As a session does, ending the turn ends the dispatch that asked.
      () => turn.abort(),
    );
    // The answer is lost, so only the dispatch's end can settle the call.
    const post = runtime['post'].bind(runtime);
    vi.spyOn(runtime as never, 'post').mockImplementation(((
      request: Parameters<typeof post>[0],
      root: number,
    ) => {
      if (request.type !== 'turn-abort-result') post(request, root);
    }) as never);
    await runtime
      .startTurn({ text: '', turnId: 'turn-1' }, turn.signal)
      .catch(() => {});
    // The next dispatch runs; the abandoned hook never resumed.
    expect(await runtime.completeTurn(turnEnd, signal())).toBe('pending');
  });

  it('lets another plugin deny or rewrite $.turn.abort', async () => {
    const asked: string[] = [];
    const runtime = await createTurns(
      [
        `export function register(on) {
          on('turn.abort', ($, e, next) =>
            e.turnId === 'keep' ? {deny: 'kept by mod-0'} : next({turnId: e.turnId + '!'}));
        }`,
        `export function register(on) {
          on('turn.start', async ($, e, next) => {
            const results = [];
            for (const turnId of ['keep', 'turn-1'])
              results.push(await $.turn.abort({turnId}).then(String, String));
            $.ui.log(JSON.stringify(results));
            return next(e);
          });
        }`,
      ],
      (turnId) => void asked.push(turnId),
    );
    await runtime.startTurn({ text: '', turnId: 'turn-1' }, signal());
    expect(asked).toEqual(['turn-1!']);
    expect(JSON.parse(logs.at(-1)!.text)).toEqual([
      expect.stringContaining('kept by mod-0'),
      'undefined',
    ]);
  });

  const prompt = {
    text: 'Fix it',
    wait: false,
    origin: { kind: 'composer' as const },
  };

  it('names the plugins whose hooks hear prompt.submit', async () => {
    const runtime = await createTurns([
      `export function register(on) { on('prompt.submit', ($, e, next) => next(e)); }`,
      `export function register(on) { on('turn.start', ($, e, next) => next(e)); }`,
      `export function register(on) { on('prompt.*', ($, e, next) => next(e)); }`,
    ]);
    expect(runtime.promptHooks).toEqual(['mod-0', 'mod-2']);
    expect((await createTurns([fixture()])).promptHooks).toEqual([]);
    // A host that raises no prompt.submit skips its hooks and says so.
    const terminal = await createTerminal([
      `export function register(on) { on('prompt.submit', ($, e, next) => next(e)); }`,
    ]);
    expect(terminal.promptHooks).toEqual([]);
    expect(logs.at(-1)?.text).toBe(
      'Hooks for unsupported events will not run: prompt.submit',
    );
  });

  it('enters the prompt and the context that arrive beneath the hooks', async () => {
    const runtime = await createTurns([
      `export function register(on) {
        on('prompt.submit', async ($, e, next) => {
          $.ui.log('top:' + JSON.stringify(e));
          const entered = await next({...e, text: e.text + '!', context: ['a']});
          $.ui.log('entered:' + JSON.stringify(entered));
          // What a hook answers after its next resolved changes nothing.
          return {...entered, text: 'later', context: ['late']};
        });
      }`,
      `export function register(on) {
        on('prompt.submit', ($, e, next) =>
          next({...e, text: e.text.toUpperCase(), context: [...e.context, 'b']}));
      }`,
    ]);
    expect(await runtime.submitPrompt(prompt, signal())).toEqual({
      text: 'FIX IT!',
      context: ['a', 'b'],
    });
    expect(logs.map((log) => log.text)).toEqual([
      'top:{"text":"Fix it","wait":false,"origin":{"kind":"composer"}}',
      'entered:{"text":"FIX IT!","context":["a","b"],"origin":{"kind":"composer"}}',
    ]);
  });

  it('drops a prompt for a hook, and for one that does not pass it on', async () => {
    const runtime = await createTurns([
      `export function register(on) {
        on('prompt.submit', async ($, e, next) => {
          if (e.text === 'answer') return {text: 'mine'};
          const below = await next(e);
          $.ui.log('below:' + JSON.stringify(below));
          return below;
        });
      }`,
      `export function register(on) {
        on('prompt.submit', ($, e, next) =>
          e.text.includes('secret') ? {drop: 'it holds a secret'} : next(e));
      }`,
    ]);
    expect(
      await runtime.submitPrompt({ ...prompt, text: 'a secret' }, signal()),
    ).toEqual({ drop: 'it holds a secret', byHook: true });
    expect(
      await runtime.submitPrompt({ ...prompt, text: 'answer' }, signal()),
    ).toEqual({
      drop: 'a hook answered without passing the prompt on',
      byHook: false,
    });
    expect(logs.map((log) => log.text)).toEqual([
      'below:{"drop":"it holds a secret"}',
    ]);
  });

  it.each([false, true])(
    'retains a downstream drop after a text answer (same plugin: %s)',
    async (samePlugin) => {
      const handlers = [
        `on('prompt.submit', async ($, e, next) => {
          await next(e);
          return {text: e.text};
        });`,
        `on('prompt.*', () => ({drop: 'secret guard'}));`,
      ];
      const runtime = await createTurns(
        (samePlugin ? [handlers.join('\n')] : handlers).map(
          (handler) => `export function register(on) { ${handler} }`,
        ),
      );

      expect(await runtime.submitPrompt(prompt, signal())).toEqual({
        drop: 'secret guard',
        byHook: true,
      });
      expect(logs).toEqual([]);
    },
  );

  it.each([false, true])(
    'retains a downstream drop after a catch answers (next already called: %s)',
    async (called) => {
      const runtime = await createTurns([
        `export function register(on) {
          on('prompt.submit', async ($, e, next) => {
            ${called ? 'await next(e);' : ''}
            throw new Error('broken');
          }).catch(async ($, e, next) => {
            if (!next.called) await next(e);
            return {text: e.text};
          });
        }`,
        `export function register(on) {
          on('prompt.submit', () => ({drop: 'secret guard'}));
        }`,
      ]);

      expect(await runtime.submitPrompt(prompt, signal())).toEqual({
        drop: 'secret guard',
        byHook: true,
      });
      expect(logs).toEqual([]);
    },
  );

  it.each([false, true])(
    'retains the downstream outcome when rejecting a late drop (same plugin: %s)',
    async (samePlugin) => {
      const handlers = [
        `on('prompt.submit', async ($, e, next) => {
          await next(e);
          return {drop: 'too late'};
        });`,
        `on('prompt.*', ($, e) =>
          e.text === 'drop' ? {drop: 'secret guard'} : {text: 'held'});`,
      ];
      const runtime = await createTurns(
        (samePlugin ? [handlers.join('\n')] : handlers).map(
          (handler) => `export function register(on) { ${handler} }`,
        ),
      );

      expect(
        await runtime.submitPrompt({ ...prompt, text: 'drop' }, signal()),
      ).toEqual({ drop: 'secret guard', byHook: true });
      expect(
        await runtime.submitPrompt({ ...prompt, text: 'answer' }, signal()),
      ).toEqual({
        drop: 'a hook answered without passing the prompt on',
        byHook: false,
      });
      expect(logs.map((log) => log.text)).toEqual([
        expect.stringContaining('a drop after its next(e) was answered'),
        expect.stringContaining('a drop after its next(e) was answered'),
      ]);
    },
  );

  it.each([false, true])(
    'retains the latest local next after catching a late drop (first reaches host: %s)',
    async (reachesHost) => {
      const runtime = await createTurns([
        `export function register(on) {
          on('prompt.submit', async ($, e, next) => {
            try { await next({...e, text: 'first'}); }
            catch (error) { $.ui.log(error.message); }
            return next({...e, text: 'second'});
          });
          on('prompt.*', async ($, e, next) => {
            const below = await next(e);
            return e.text === 'first' ? {drop: 'too late'} : below;
          });
          on('*', {text: /^(first|second)$/}, ($, e, next) => {
            $.ui.log('guard:' + e.text);
            ${reachesHost ? "if (e.text === 'first') return next(e);" : ''}
            return {drop: e.text + ' guard'};
          });
        }`,
      ]);

      expect(await runtime.submitPrompt(prompt, signal())).toEqual({
        drop: 'second guard',
        byHook: true,
      });
      expect(logs.map((log) => log.text)).toEqual([
        'guard:first',
        'a drop after its next(e) was answered',
        'guard:second',
      ]);
    },
  );

  it.each([false, true])(
    'retains a local drop after an earlier host next when rejecting a late drop (catch replays: %s)',
    async (caught) => {
      const runtime = await createTurns([
        `export function register(on) {
          on('prompt.submit', async ($, e, next) => {
            $.ui.log('first:' + JSON.stringify(await next({...e, text: 'first'})));
            $.ui.log('second:' + JSON.stringify(await next({...e, text: 'second'})));
            return {drop: 'too late'};
          })${
            caught
              ? `.catch(($, e, next) => {
                  $.ui.log('called:' + next.called);
                  return next(e);
                })`
              : ''
          };
          on('prompt.*', ($, e, next) =>
            e.text === 'second' ? {drop: 'second guard'} : next(e));
        }`,
      ]);

      expect(await runtime.submitPrompt(prompt, signal())).toEqual({
        drop: 'second guard',
        byHook: true,
      });
      expect(logs.map((log) => log.text)).toEqual([
        'first:{"text":"first","origin":{"kind":"composer"}}',
        'second:{"drop":"second guard"}',
        caught
          ? 'called:true'
          : expect.stringContaining('a drop after its next(e) was answered'),
      ]);
    },
  );

  it('keeps next.called false for a late drop within one plugin', async () => {
    const runtime = await createTurns([
      `export function register(on) {
        on('prompt.submit', async ($, e, next) => {
          await next(e);
          return {drop: 'too late'};
        }).catch(($, e, next) => {
          $.ui.log('called:' + next.called);
          return {text: e.text};
        });
        on('prompt.*', () => ({drop: 'secret guard'}));
      }`,
    ]);

    expect(await runtime.submitPrompt(prompt, signal())).toEqual({
      drop: 'a hook answered without passing the prompt on',
      byHook: false,
    });
    expect(logs.map((log) => log.text)).toEqual(['called:false']);
  });

  it('takes any answer after next from a hook that only watches', async () => {
    const runtime = await createTurns([
      `export function register(on) {
        on('prompt.submit', async ($, e, next) => {
          const entered = await next(e);
          if (e.text === 'nothing') return undefined;
          if (e.text === 'spread') return {...e, ...entered};
          return {text: 'x'.repeat(300000)};
        });
      }`,
      `export function register(on) {
        on('prompt.submit', ($, e, next) => next({...e, text: e.text + '!'}));
      }`,
    ]);
    const texts = ['nothing', 'spread', 'large'];
    const entered = [];
    for (const text of texts)
      entered.push(await runtime.submitPrompt({ ...prompt, text }, signal()));
    expect(entered).toEqual(texts.map((text) => ({ text: text + '!' })));
    expect(logs).toEqual([]);
  });

  it('skips a hook that fails, drops after its next or changes what is pinned', async () => {
    const runtime = await createTurns([
      `export function register(on) {
        on('prompt.submit', async ($, e, next) => {
          if (e.text === 'late') { await next(e); return {drop: 'too late'}; }
          if (e.text === 'origin') return next({...e, origin: {kind: 'sdk'}});
          if (e.text === 'wait') return next({...e, wait: true});
          if (e.text === 'context') return next({...e, context: 'one'});
          if (e.text === 'answer') return {text: 'x', origin: {kind: 'sdk'}};
          throw new Error('broken');
        });
      }`,
    ]);
    const texts = ['late', 'origin', 'wait', 'context', 'answer', 'other'];
    const entered = [];
    for (const text of texts)
      entered.push(await runtime.submitPrompt({ ...prompt, text }, signal()));
    expect(entered).toEqual(texts.map((text) => ({ text })));
    expect(logs.map((log) => log.text)).toEqual([
      expect.stringContaining('a drop after its next(e) was answered'),
      ...Array.from({ length: 3 }, () =>
        expect.stringContaining('origin, wait and turnId are pinned'),
      ),
      expect.stringContaining('Unsupported prompt.submit result fields'),
      expect.stringContaining('broken'),
    ]);
  });
});
