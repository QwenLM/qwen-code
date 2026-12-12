/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { Config } from './config.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { testListedModel } from '../test-utils/listed-model.js';
import {
  HookEventName,
  HookType,
  type HookInput,
  type HookOutput,
} from '../hooks/types.js';
import { validateHookOutput } from '../hooks/hookOutputSchema.js';
import * as requests from '../utils/fetch.js';
import { switchModel, type ModelApplyResult } from './modelSwitch.js';

afterEach(() => vi.restoreAllMocks());

function fixture(onModelChange?: (model: string) => boolean) {
  const config = makeFakeConfig({ enableHooks: true, onModelChange });
  const manager = config.getModelProviderManager();
  manager.setMainModelKey('before');
  vi.spyOn(manager, 'getModel').mockResolvedValue(undefined);
  const hooks = config.getHookSystem()!;
  let count = 0;
  const register = (
    event: HookEventName,
    action: (input: HookInput) => Promise<HookOutput | void>,
    matcher?: string,
  ) => {
    hooks.registerHook(
      { type: HookType.Runtime, name: `test-${count++}`, action },
      event,
      { matcher },
    );
  };
  return { config, manager, hooks, register };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('explicit model switches', () => {
  it('keeps native Config writes unhooked with a two-argument contract', async () => {
    expectTypeOf<Parameters<Config['setModel']>>().toEqualTypeOf<[
      string, boolean?,
    ]>();
    const persist = vi.fn(() => true);
    const f = fixture(persist);
    const pre = vi.fn(async () => {});
    const post = vi.fn(async () => {});
    f.register(HookEventName.PreModelSwitch, pre);
    f.register(HookEventName.PostModelSwitch, post);
    // Untyped consumers cannot turn native writes into explicit hooked requests.
    expect(await Reflect.apply(f.config.setModel, f.config, ['after', false, 'Alias'])).toBe(true);
    expect(f.config.getModel()).toBe('after');
    expect(persist).toHaveBeenCalledExactlyOnceWith('after');
    expect(pre).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('runs Pre before writing, snapshots six input fields, and queues Post context', async () => {
    const f = fixture();
    const seen: HookInput[] = [];
    f.register(HookEventName.PreModelSwitch, async (input) => {
      expect(f.config.getModel()).toBe('before');
      seen.push(input);
    });
    f.register(HookEventName.PostModelSwitch, async (input) => {
      seen.push(input);
      return {
        hookSpecificOutput: {
          hookEventName: 'PostModelSwitch',
          additionalContext: 'model context',
        },
      };
    });
    expect(
      await switchModel(f.config, 'after'),
    ).toMatchObject({ status: 'applied', persistence: 'not_requested' });
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen[0]).toEqual({
      session_id: f.config.getSessionId(),
      transcript_path: f.config.getActiveSessionTranscriptPath(),
      cwd: f.config.getWorkingDir(),
      hook_event_name: 'PreModelSwitch',
      from_model: 'before',
      to_model: 'after',
    });
    await vi.waitFor(() =>
      expect(f.hooks.drainPendingAsyncHookAttachments()).toMatchObject([
        {
          type: 'async_hook_response',
          hookEvent: 'PostModelSwitch',
          additionalContext: 'model context',
        },
      ]),
    );
  });

  it('uses display names for both the payload and the matcher', async () => {
    const f = fixture();
    vi.spyOn(f.manager, 'listModels').mockResolvedValue([
      testListedModel('before', { display_name: 'Before Model' }),
      testListedModel('after', { display_name: 'After Model' }),
    ]);
    const pre: HookInput[] = [];
    const post: HookInput[] = [];
    const byKey = vi.fn(async () => {});
    f.register(HookEventName.PreModelSwitch, async (input) => {
      pre.push(input);
    }, 'After Model');
    f.register(HookEventName.PreModelSwitch, byKey, 'after');
    f.register(HookEventName.PostModelSwitch, async (input) => {
      post.push(input);
    });
    expect(await switchModel(f.config, 'after')).toMatchObject({
      status: 'applied',
    });
    expect(pre).toHaveLength(1);
    expect(byKey).not.toHaveBeenCalled();
    expect(pre[0]).toMatchObject({
      from_model: 'Before Model',
      to_model: 'After Model',
    });
    await vi.waitFor(() => expect(post).toHaveLength(1));
    expect(post[0]).toMatchObject({
      from_model: 'Before Model',
      to_model: 'After Model',
    });
  });

  it('falls back to the catalog key for an unlisted model', async () => {
    const f = fixture();
    vi.spyOn(f.manager, 'listModels').mockResolvedValue([
      testListedModel('before', { display_name: 'Before Model' }),
    ]);
    const pre: HookInput[] = [];
    f.register(HookEventName.PreModelSwitch, async (input) => {
      pre.push(input);
    });
    expect(await switchModel(f.config, 'after')).toMatchObject({
      status: 'applied',
    });
    expect(pre[0]).toMatchObject({
      from_model: 'Before Model',
      to_model: 'after',
    });
  });

  it('falls back to catalog keys when the catalog cannot be listed', async () => {
    const f = fixture();
    vi.spyOn(f.manager, 'listModels').mockRejectedValue(
      new Error('catalog unavailable'),
    );
    const pre: HookInput[] = [];
    f.register(
      HookEventName.PreModelSwitch,
      async (input) => {
        pre.push(input);
      },
      'after',
    );
    expect(await switchModel(f.config, 'after')).toMatchObject({
      status: 'applied',
    });
    expect(pre).toHaveLength(1);
    expect(pre[0]).toMatchObject({
      from_model: 'before',
      to_model: 'after',
    });
  });

  it('fails when a different target does not take effect', async () => {
    const f = fixture();
    const unchanged: ModelApplyResult = {
      status: 'unchanged',
      fromModel: 'before',
      toModel: 'before',
      persistence: 'not_requested',
    };
    vi.spyOn(f.config, 'setModelWithResult').mockResolvedValue(unchanged);
    const post = vi.fn(async () => {});
    f.register(HookEventName.PostModelSwitch, post);
    await expect(switchModel(f.config, 'after')).resolves.toMatchObject({
      status: 'failed',
      reason: expect.stringContaining('did not take effect'),
    });
    expect(f.config.getModel()).toBe('before');
    expect(post).not.toHaveBeenCalled();
  });

  it.each(['deny', 'ask'] as const)(
    'ignores Pre %s decisions and persists the switch',
    async (decision) => {
      const persist = vi.fn(() => true);
      const f = fixture(persist);
      const post = vi.fn(async () => {});
      f.register(HookEventName.PreModelSwitch, async () => ({
        hookSpecificOutput: {
          hookEventName: 'PreModelSwitch',
          permissionDecision: decision,
          permissionDecisionReason: 'policy',
        },
      }));
      f.register(HookEventName.PostModelSwitch, post);
      expect(
        await switchModel(f.config, 'after', { isTemporary: false }),
      ).toMatchObject({ status: 'applied', persistence: 'saved' });
      expect(f.config.getModel()).toBe('after');
      expect(persist).toHaveBeenCalledWith('after');
      expect(post).toHaveBeenCalledOnce();
    },
  );

  it.each([false, 'throw'] as const)(
    'fires Post after a committed switch even when persistence %s',
    async (failure) => {
      const f = fixture(() => {
        if (failure === 'throw') throw new Error('disk full');
        return false;
      });
      const post = vi.fn(async () => {});
      f.register(HookEventName.PostModelSwitch, post);
      expect(
        await switchModel(f.config, 'after', { isTemporary: false }),
      ).toMatchObject({ status: 'applied', persistence: 'failed' });
      expect(f.config.getModel()).toBe('after');
      await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
    },
  );

  it('awaits synchronous Post after applying the model and ignores its decision', async () => {
    const f = fixture();
    const post = deferred<HookOutput>();
    const entered = deferred<void>();
    f.register(HookEventName.PostModelSwitch, () => {
      expect(f.config.getModel()).toBe('after');
      entered.resolve();
      return post.promise;
    });
    let settled = false;
    const pending = switchModel(f.config, 'after').then((result) => {
      settled = true;
      return result;
    });
    await entered.promise;
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    post.resolve({ decision: 'deny' });
    expect(await pending).toMatchObject({ status: 'applied' });
    expect(f.config.getModel()).toBe('after');
  });

  it('does not await async Pre before applying the model', async () => {
    const f = fixture();
    f.config.updateHookDefinitions({ flagHooks: {
      PreModelSwitch: [{ hooks: [{
        type: HookType.Command,
        command: process.execPath,
        args: ['-e', 'setTimeout(()=>console.log(JSON.stringify({decision:"block"})),500)'],
        async: true,
        timeout: 5,
      }] }],
    } });
    await f.hooks.initialize();
    let settled = false;
    const pending = switchModel(f.config, 'after').then((result) => {
      settled = true;
      return result;
    });
    try {
      await new Promise((resolve) => setImmediate(resolve));
      expect(settled).toBe(true);
      expect(await pending).toMatchObject({ status: 'applied' });
      expect(f.config.getModel()).toBe('after');
    } finally {
      f.hooks.dispose();
    }
  });

  it.each([HookEventName.PreModelSwitch, HookEventName.PostModelSwitch])(
    'ignores a thrown %s hook', async (event) => {
      const f = fixture();
      f.register(event, async () => { throw new Error('hook failed'); });
      expect(await switchModel(f.config, 'after')).toMatchObject({ status: 'applied' });
      expect(f.config.getModel()).toBe('after');
    },
  );

  it('skips hooks for a same-model request but still persists it', async () => {
    const persist = vi.fn(() => true);
    const f = fixture(persist);
    const pre = vi.fn(async () => {});
    f.register(HookEventName.PreModelSwitch, pre);
    expect(
      await switchModel(f.config, 'before', { isTemporary: false }),
    ).toMatchObject({ status: 'unchanged', persistence: 'saved' });
    expect(persist).toHaveBeenCalledWith('before');
    expect(pre).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'cancels an older Pre regardless of newer hook allow=%s',
    async (acceptNew) => {
      const f = fixture();
      const gate = deferred<HookOutput>();
      const entered = deferred<void>();
      f.register(HookEventName.PreModelSwitch, async (input) => {
        if ((input as HookInput & { to_model: string }).to_model === 'slow') {
          entered.resolve();
          return gate.promise;
        }
        return { decision: acceptNew ? 'allow' : 'deny' };
      });
      const slow = switchModel(f.config, 'slow');
      await entered.promise;
      await switchModel(f.config, 'newer');
      gate.resolve({ decision: 'allow' });
      expect(await slow).toMatchObject({ status: 'cancelled' });
      expect(f.config.getModel()).toBe('newer');
    },
  );

  it('detects direct anchor changes even when the model changes away and back', async () => {
    const f = fixture();
    const gate = deferred<HookOutput>();
    const entered = deferred<void>();
    f.register(HookEventName.PreModelSwitch, async () => {
      entered.resolve();
      return gate.promise;
    });
    const pending = switchModel(f.config, 'after');
    await entered.promise;
    f.manager.setMainModelKey('fallback');
    f.manager.setMainModelKey('before');
    gate.resolve({ decision: 'allow' });
    expect(await pending).toMatchObject({ status: 'cancelled' });
    expect(f.config.getModel()).toBe('before');
  });

  it('checks the original ticket after asynchronous setModel preparation', async () => {
    const f = fixture();
    const lookup = deferred<undefined>();
    const entered = deferred<void>();
    let count = 0;
    vi.mocked(f.manager.getModel).mockImplementation(async (key) => {
      if (key === 'slow' && ++count === 2) {
        entered.resolve();
        return lookup.promise;
      }
      return undefined;
    });
    const slow = switchModel(f.config, 'slow');
    await entered.promise;
    await switchModel(f.config, 'newer');
    lookup.resolve(undefined);
    expect(await slow).toMatchObject({ status: 'cancelled' });
    expect(f.config.getModel()).toBe('newer');
  });

  it('matches the destination model and preserves an explicit auto request', async () => {
    const f = fixture();
    const pre = vi.fn(async () => ({ decision: 'deny' as const }));
    f.register(HookEventName.PreModelSwitch, pre, 'openai/gpt-4o');
    expect(await switchModel(f.config, 'auto')).toMatchObject({
      status: 'applied',
    });
    expect(pre).not.toHaveBeenCalled();
    expect(await switchModel(f.config, 'openai/gpt-4o')).toMatchObject({
      status: 'applied',
    });
    expect(pre).toHaveBeenCalledOnce();
    expect(f.config.getModel()).toBe('openai/gpt-4o');
  });

  it('accepts the new event-specific JSON schemas', () => {
    expect(
      validateHookOutput({
        hookSpecificOutput: {
          hookEventName: 'PreModelSwitch',
        },
      }).success,
    ).toBe(true);
    expect(
      validateHookOutput({
        hookSpecificOutput: {
          hookEventName: 'PostModelSwitch',
          additionalContext: 'context',
        },
      }).success,
    ).toBe(true);
  });

  it.each([
    {
      code: "process.stderr.write('policy');process.exit(2)",
      timeout: 5,
      async: false,
    },
    { code: 'setTimeout(()=>{},10000)', timeout: 0.02, async: false },
    {
      code: "setTimeout(()=>console.log(JSON.stringify({decision:'block',reason:'async policy'})),50)",
      timeout: 5,
      async: true,
    },
  ])('ignores a real command hook failure or decision: $code', async (command) => {
    const f = fixture();
    f.hooks.registerHook(
      {
        type: HookType.Command,
        command: process.execPath,
        args: ['-e', command.code],
        timeout: command.timeout,
        async: command.async,
      },
      HookEventName.PreModelSwitch,
    );
    const result = await switchModel(f.config, 'after');
    expect(result).toMatchObject({ status: 'applied' });
    expect(f.config.getModel()).toBe('after');
  });

  it('ignores a timed-out runtime hook without relying on an exit code', async () => {
    const f = fixture();
    f.hooks.registerHook(
      {
        type: HookType.Runtime,
        name: 'timeout',
        timeout: 0.01,
        action: () => new Promise(() => {}),
      },
      HookEventName.PreModelSwitch,
    );
    expect(await switchModel(f.config, 'after')).toMatchObject({
      status: 'applied',
    });
    expect(f.config.getModel()).toBe('after');
  });

  it('ignores an HTTP TimeoutError from the request deadline', async () => {
    const f = fixture();
    vi.spyOn(requests, 'unmanagedRequest').mockRejectedValueOnce(new DOMException('deadline exceeded', 'TimeoutError'));
    f.hooks.registerHook({ type: HookType.Http, url: 'https://example.invalid/policy' }, HookEventName.PreModelSwitch);
    expect(await switchModel(f.config, 'after')).toMatchObject({ status: 'applied' });
    expect(f.config.getModel()).toBe('after');
  });
});
