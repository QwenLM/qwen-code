/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { AcpDispatcher } from './dispatch.js';

const extract = (configOptions: unknown[] | undefined) =>
  (
    Object.create(AcpDispatcher.prototype) as unknown as {
      extractModelState(options: unknown[] | undefined): unknown;
    }
  ).extractModelState(configOptions);

describe('ACP dispatch model state', () => {
  it('forwards model option _meta and omits it when absent', () => {
    const channelKey = 'a'.repeat(64);
    const model = {
      id: 'model',
      category: 'model',
      currentValue: 'm2',
      options: [
        { value: 'm1', _meta: { channelKey } },
        { value: 'm2', name: 'No meta' },
      ],
    };
    expect(extract([model])).toEqual({
      currentModelId: 'm2',
      availableModels: [{ id: 'm1', _meta: { channelKey } }, { id: 'm2' }],
    });
  });
  it('returns undefined without configOptions or a model option', () => {
    expect(extract(undefined)).toBeUndefined();
    expect(
      extract([{ id: 'mode', category: 'mode', options: [] }]),
    ).toBeUndefined();
  });
});
