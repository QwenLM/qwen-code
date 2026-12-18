/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { AcpDispatcher } from './dispatch.js';

type ModelStateExtractor = {
  extractModelState(
    configOptions: unknown[] | undefined,
  ): { currentModelId: string; availableModels: unknown[] } | undefined;
};

const extractModelState = (configOptions: unknown[] | undefined) =>
  (
    Object.create(AcpDispatcher.prototype) as unknown as ModelStateExtractor
  ).extractModelState(configOptions);

describe('ACP dispatch model state', () => {
  it('forwards model option _meta and omits it when absent', () => {
    const channelKey = 'a'.repeat(64);
    expect(
      extractModelState([
        {
          id: 'model',
          category: 'model',
          currentValue: 'm2',
          options: [
            { value: 'm1', _meta: { channelKey } },
            { value: 'm2', name: 'No meta' },
          ],
        },
      ]),
    ).toEqual({
      currentModelId: 'm2',
      availableModels: [{ id: 'm1', _meta: { channelKey } }, { id: 'm2' }],
    });
  });

  it('returns undefined without configOptions or a model option', () => {
    expect(extractModelState(undefined)).toBeUndefined();
    expect(
      extractModelState([{ id: 'mode', category: 'mode', options: [] }]),
    ).toBeUndefined();
  });
});
