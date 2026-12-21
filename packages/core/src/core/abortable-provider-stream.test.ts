/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getEventListeners } from 'node:events';
import { expect, it } from 'vitest';
import { abortableProviderStream } from './abortable-provider-stream.js';
import { modelChunk } from '../test-utils/model-fixtures.js';

it.each([
  { provider: 'stalled', expected: 'user cancelled' },
  { provider: 'failing', expected: 'provider failed' },
])(
  'settles a read that starts after an abort at a yielded chunk ($provider provider)',
  async ({ provider, expected }) => {
    const controller = new AbortController();
    const source = (async function* () {
      yield modelChunk([{ text: 'first' }]);
      if (provider === 'failing') throw new Error('provider failed');
      await new Promise(() => {});
    })();
    const stream = await abortableProviderStream(
      Promise.resolve(source),
      controller.signal,
    );

    await stream.next();
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);
    controller.abort(new Error('user cancelled'));

    await expect(stream.next()).rejects.toThrow(expected);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  },
);
