/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { deriveSessionCards } from './overview-model';
import {
  inspectModel,
  previewStatus,
  runSwitch,
  type ModelRow,
} from './overview-model-switch';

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
        workspaceCwd: '/repo',
        modelSwitchGuard: undefined,
      }),
    });
    expect(legacy.status).toBe('unsupported');
    expect(legacy.current?.model).toBe('source');
  });
});
