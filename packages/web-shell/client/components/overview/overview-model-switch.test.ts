/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { deriveSessionCards } from './overview-model';
import {
  grade,
  inspectModel,
  previewStatus,
  runSwitch,
  type ModelRow,
} from './overview-model-switch';
import { mergeModelSnapshots, projectModelRow } from './use-overview-models';

function option(
  modelId: string,
  baseModelId: string,
  baseUrl = 'https://one.example/v1',
) {
  return {
    modelId,
    _meta: { authType: 'openai', baseUrl, baseModelId, envKey: 'MODEL_KEY' },
  };
}
function context(sessionId: string, workspaceCwd = '/repo') {
  return {
    v: 1 as const,
    sessionId,
    workspaceCwd: '/repo/.worktrees/child',
    modelSwitchGuard: { workspaceCwd, token: `guard-${sessionId}` },
    state: {
      models: {
        currentModelId: 'a',
        availableModels: [
          option('a', 'source'),
          option(`route-${sessionId}`, 'target'),
        ],
      },
    },
  };
}

describe('overview model switch', () => {
  it('limits a nine-session batch, verifies the live selector, and retries only explicit failures', async () => {
    const ids = [
      'idle',
      'child',
      'busy',
      'sleep',
      'failed',
      'pending',
      'moved',
      'channel',
      'same',
    ];
    const cards = deriveSessionCards(
      ids.map((sessionId) => ({
        sessionId,
        workspaceCwd: '/repo',
        clientCount: sessionId === 'sleep' ? 0 : 1,
        hasActivePrompt: sessionId === 'busy',
        parentSessionId: sessionId === 'child' ? 'idle' : undefined,
      })),
      undefined,
    );
    const switched = new Set<string>();
    let active = 0,
      peak = 0,
      fail = true;
    const client = {
      sessionContext: vi.fn(async (id: string) => {
        const value = context(id, id === 'moved' ? '/other' : '/repo');
        if (switched.has(id) || id === 'same')
          value.state.models.currentModelId = `route-${id}`;
        if (id === 'channel')
          value.state.models.availableModels[1] = option(
            'route-idle',
            'target',
            'https://two.example/v1',
          );
        return value;
      }),
      setSessionModel: vi.fn(async (id: string) => {
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        active--;
        if (id === 'failed' && fail)
          throw Object.assign(new Error(), { status: 400 });
        if (id !== 'pending') switched.add(id);
        return {};
      }),
    };
    const rows = await Promise.all(
      cards.map((card) => inspectModel(card, client)),
    );
    expect(client.sessionContext).not.toHaveBeenCalledWith('sleep');
    const key = rows.find((row) => row.card.sessionId === 'idle')!.routes[1]!
      .key;
    const results = new Map<string, ModelRow>();
    const update = (row: ModelRow) => results.set(row.card.sessionId, row);
    rows.forEach((row) => update({ ...row, status: previewStatus(row, key) }));
    expect(client.setSessionModel).not.toHaveBeenCalled();
    await runSwitch(
      [...results.values()].filter((row) => row.status === 'ready'),
      key,
      client,
      update,
    );
    expect(peak).toBe(3);
    expect(ids.map((id) => results.get(id)?.status)).toEqual([
      'applied',
      'applied',
      'busy',
      'offline',
      'failed',
      'pending',
      'changed',
      'unavailable',
      'unchanged',
    ]);
    expect(results.get('changed')?.guard).toBeUndefined();
    expect(results.get('changed')?.current).toBeUndefined();
    expect(results.get('failed')?.guard).toBe('guard-failed');
    expect(client.setSessionModel).toHaveBeenCalledTimes(4);
    for (const id of ['idle', 'child', 'failed', 'pending'])
      expect(client.setSessionModel).toHaveBeenCalledWith(
        id,
        `route-${id}`,
        undefined,
        { persistDefault: false, modelSwitchGuard: `guard-${id}` },
      );
    fail = false;
    await runSwitch([...results.values()], key, client, update);
    expect(client.setSessionModel).toHaveBeenCalledTimes(5);
    expect(client.setSessionModel.mock.calls.at(-1)?.[0]).toBe('failed');
    expect(results.get('failed')?.status).toBe('applied');
  });
  it('fails closed on missing guards, duplicate channels, unsupported targets and rejected writes', async () => {
    const [card] = deriveSessionCards(
      [{ sessionId: 's', workspaceCwd: '/repo', clientCount: 1 }],
      undefined,
    );
    const value = context('s');
    const client = {
      sessionContext: async () => value,
      setSessionModel: vi.fn(),
    };
    const row = await inspectModel(card!, client);
    const key = row.routes[1]!.key;
    client.setSessionModel
      .mockRejectedValueOnce({ status: 409 })
      .mockRejectedValueOnce({ status: 504 });
    const results: ModelRow[] = [];
    for (let i = 0; i < 2; i++)
      await runSwitch([row], key, client, (result) => results.push(result));
    expect(results.map((r) => r.status)).toEqual(['changed', 'pending']);
    expect(results.map((r) => r.guard)).toEqual([undefined, undefined]);
    expect(results.map((r) => r.current)).toEqual([undefined, undefined]);
    value.state.models.availableModels.push(
      option('other', 'target'),
      option('secret', 'key', 'https://example/v1?key=hidden'),
      {
        modelId: 'sub',
        _meta: {
          ...option('sub', 'subscription')._meta,
          authType: 'qwen-subscription',
        },
      },
    );
    const ambiguous = await inspectModel(card!, client);
    expect(previewStatus(ambiguous, key)).toBe('unavailable');
    expect(ambiguous.routes.map((r) => r.id)).toEqual([
      'a',
      'route-s',
      'other',
    ]);
    const legacy = await inspectModel(card!, {
      ...client,
      sessionContext: async () => ({
        ...value,
        workspaceCwd: '/repo/.worktrees/child',
        modelSwitchGuard: undefined,
      }),
    });
    expect(legacy.status).toBe('unsupported');
    expect(legacy.current?.model).toBe('source');
  });

  it('shows subscription and runtime current models but switches only to safe targets', async () => {
    const [card] = deriveSessionCards(
      [{ sessionId: 's', workspaceCwd: '/repo', clientCount: 1 }],
      undefined,
    );
    const subscription = option('sub', 'source');
    subscription._meta = {
      ...subscription._meta,
      authType: 'qwen-subscription',
    };
    const value = context('s');
    value.state.models.availableModels = [
      subscription,
      option('safe', 'target'),
    ];
    value.state.models.currentModelId = 'sub';
    const client = {
      sessionContext: vi.fn(async () => value),
      setSessionModel: vi.fn(async () => {
        value.state.models.currentModelId = 'safe';
        return {};
      }),
    };
    const row = await inspectModel(card!, client);
    expect(row.status).toBe('ready');
    expect(row.current?.model).toBe('source');
    expect(row.routes.map((item) => item.id)).toEqual(['safe']);
    const result: ModelRow[] = [];
    await runSwitch([row], row.routes[0]!.key, client, (item) =>
      result.push(item),
    );
    expect(client.setSessionModel).toHaveBeenCalledWith(
      's',
      'safe',
      undefined,
      { persistDefault: false, modelSwitchGuard: 'guard-s' },
    );
    expect(result[0]?.status).toBe('applied');
    value.state.models.availableModels = [subscription];
    value.state.models.currentModelId = 'sub';
    const onlySubscription = await inspectModel(card!, client);
    expect(onlySubscription.status).toBe('unavailable');
    expect(onlySubscription.current?.model).toBe('source');
    expect(onlySubscription.guard).toBeUndefined();
    value.state.models.currentModelId = 'sub';
    const runtimeOption = {
      ...option('sub', 'source', 'https://runtime.example/v1'),
      _meta: {
        ...option('sub', 'source', 'https://runtime.example/v1')._meta,
        isRuntime: true,
      },
    };
    value.state.models.availableModels = [
      runtimeOption,
      option('safe', 'target'),
    ];
    const runtime = await inspectModel(card!, client);
    expect(runtime.status).toBe('unsupported');
    expect(runtime.current?.model).toBe('source');
  });

  it('keeps terminal or pending outcomes out of the next ready preview', () => {
    const [card] = deriveSessionCards(
      [{ sessionId: 's', workspaceCwd: '/repo', clientCount: 1 }],
      undefined,
    );
    const snapshot: ModelRow = {
      card: card!,
      routes: [],
      guard: 'guard-s',
      status: 'ready',
    };
    for (const status of ['pending', 'failed', 'changed'] as const)
      expect(projectModelRow(card!, { ...snapshot, status }).status).toBe(
        status,
      );
    expect(
      projectModelRow(card!, { ...snapshot, status: 'applied' }).status,
    ).toBe('ready');
  });

  it('keeps an explicit readback failure instead of reporting pending', async () => {
    const [card] = deriveSessionCards(
      [{ sessionId: 's', workspaceCwd: '/repo', clientCount: 1 }],
      undefined,
    );
    const value = context('s');
    type ContextValue = ReturnType<typeof context>;
    const readbacks: Array<[string, () => ContextValue]> = [
      [
        'offline',
        () => {
          throw { status: 404 };
        },
      ],
      [
        'unavailable',
        () => {
          throw { status: 500 };
        },
      ],
      [
        'changed',
        () => ({
          ...value,
          modelSwitchGuard: { workspaceCwd: '/other', token: 'guard-s' },
        }),
      ],
      [
        'unsupported',
        () => {
          const withoutGuard = { ...value };
          delete (withoutGuard as { modelSwitchGuard?: unknown })
            .modelSwitchGuard;
          return withoutGuard as ContextValue;
        },
      ],
    ];
    for (const [expected, readback] of readbacks) {
      let calls = 0;
      const client = {
        sessionContext: vi.fn(async () => {
          if (calls++ === 0) return value;
          return readback();
        }),
        setSessionModel: vi.fn(async () => ({})),
      };
      const row = await inspectModel(card!, client);
      const result: ModelRow[] = [];
      await runSwitch([row], row.routes[1]!.key, client, (item) =>
        result.push(item),
      );
      expect(result[0]?.status).toBe(expected);
      expect(result[0]?.guard).toBeUndefined();
      expect(result[0]?.routes).toHaveLength(2);
      expect(result[0]?.current?.id).toBe('a');
    }
  });

  it('fails closed for mismatched sessions, duplicate routes and rejection mappings', async () => {
    const [card] = deriveSessionCards(
      [{ sessionId: 's', workspaceCwd: '/repo', clientCount: 1 }],
      undefined,
    );
    const value = context('s');
    const baseClient = {
      sessionContext: vi.fn(async () => value),
      setSessionModel: vi.fn(),
    };
    const mismatch = await inspectModel(card!, {
      ...baseClient,
      sessionContext: vi.fn(async () => ({ ...value, sessionId: 'other' })),
    });
    expect(mismatch.status).toBe('changed');
    const duplicate = context('s');
    duplicate.state.models.availableModels.push(option('a', 'source'));
    expect(
      (
        await inspectModel(card!, {
          ...baseClient,
          sessionContext: vi.fn(async () => duplicate),
        })
      ).status,
    ).toBe('unsupported');
    expect(
      (
        await inspectModel(card!, {
          ...baseClient,
          sessionContext: vi.fn(async () => {
            throw { status: 404 };
          }),
        })
      ).status,
    ).toBe('offline');
    expect(
      (
        await inspectModel(card!, {
          ...baseClient,
          sessionContext: vi.fn(async () => {
            throw { status: 500 };
          }),
        })
      ).status,
    ).toBe('unavailable');
    expect(grade({ ...card!, status: 'active' })).toBe('busy');
    expect(grade({ ...card!, status: 'running' })).toBe('busy');
    expect(grade({ ...card!, hasActivePrompt: true })).toBe('busy');
    expect(grade({ ...card!, pendingPromptCount: 1 })).toBe('busy');
    expect(grade({ ...card!, hasRunningBackgroundTasks: true })).toBe('busy');
  });

  it('drops unsafe advertised routes from selectable targets', async () => {
    const [card] = deriveSessionCards(
      [{ sessionId: 's', workspaceCwd: '/repo', clientCount: 1 }],
      undefined,
    );
    const value = context('s');
    const raw = (id: string, meta: Record<string, unknown>) => ({
      modelId: id,
      _meta: { authType: 'openai', baseModelId: id, ...meta },
    });
    value.state.models.availableModels.push(
      raw('proto', { baseUrl: 'javascript:alert(1)' }) as never,
      raw('creds', { baseUrl: 'https://u:p@x.example/v1' }) as never,
      raw('hash', { baseUrl: 'https://x.example/v1#x' }) as never,
      raw('bad-env', {
        baseUrl: 'https://x.example/v1',
        envKey: 'bad-key',
      }) as never,
      raw('runtime', { baseUrl: 'https://x.example/v1', isRuntime: true }),
      { ...option('trim ', 'source') } as never,
    );
    const row = await inspectModel(card!, {
      sessionContext: vi.fn(async () => value),
      setSessionModel: vi.fn(),
    });
    expect(row.routes.map((route) => route.id)).toEqual(['a', 'route-s']);
  });

  it('distinguishes retryable failures from pending and offline outcomes', async () => {
    const [card] = deriveSessionCards(
      [{ sessionId: 's', workspaceCwd: '/repo', clientCount: 1 }],
      undefined,
    );
    const value = context('s');
    const row = await inspectModel(card!, {
      sessionContext: vi.fn(async () => value),
      setSessionModel: vi.fn(),
    });
    const key = row.routes[1]!.key;
    const cases = [
      [{ status: 500 }, 'failed', true],
      [{ status: 408 }, 'pending', false],
      [{}, 'pending', false],
      [{ status: 404 }, 'offline', false],
    ] as const;
    for (const [error, expected, keepsGuard] of cases) {
      const result: ModelRow[] = [];
      await runSwitch(
        [row],
        key,
        {
          sessionContext: vi.fn(async () => value),
          setSessionModel: vi.fn(async () => {
            throw error;
          }),
        },
        (item) => result.push(item),
      );
      expect(result[0]?.status).toBe(expected);
      expect(!!result[0]?.guard).toBe(keepsGuard);
    }
  });

  it('keeps a completed result over a concurrent full reload', () => {
    const [card] = deriveSessionCards(
      [{ sessionId: 's', workspaceCwd: '/repo', clientCount: 1 }],
      undefined,
    );
    const oldRow: ModelRow = { card: card!, routes: [], status: 'ready' };
    const appliedRow: ModelRow = {
      ...oldRow,
      guard: 'fresh',
      status: 'applied',
    };
    const fetched = new Map([['s:/repo', oldRow]]);
    const updates = new Map([['s:/repo', { row: appliedRow, revision: 2 }]]);
    expect(
      mergeModelSnapshots(fetched, updates, 1).get('s:/repo')?.status,
    ).toBe('applied');
    expect(
      mergeModelSnapshots(fetched, updates, 2).get('s:/repo')?.status,
    ).toBe('ready');
  });
});
