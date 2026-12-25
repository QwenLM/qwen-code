/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  disposeSessionRecap,
  handleSessionRecap,
} from './session-recap-ext.js';

it('scopes reuse to the live session even across runtimes with identical IDs and dialog', async () => {
  const generateText = vi.fn(async () => ({ text: '<recap>OK</recap>' }));
  const session = () => ({
    assertHistoryContextAvailable: vi.fn(),
    getConfig: () =>
      ({
        getModel: () => 'model',
        getBaseLlmClient: () => ({ generateText }),
        getLlmClient: () => ({
          getHistoryShallow: () => [
            { role: 'user', parts: [{ text: 'goal' }] },
            { role: 'model', parts: [{ text: 'next' }] },
          ],
        }),
      }) as unknown as Config,
  });
  const a = session();
  const b = session();
  const run = (live: typeof a, params: Record<string, unknown> = {}) =>
    handleSessionRecap(
      { sessionOrThrow: () => live },
      { sessionId: 'shared', trigger: 'automatic', ...params },
    );
  const results = await Promise.all([run(a), run(b), run(a)]);
  expect(results[0]).toMatchObject({
    sessionId: 'shared',
    recap: 'OK',
    outcome: 'success',
  });
  expect(generateText).toHaveBeenCalledTimes(2);
  // Absent or non-automatic trigger must treat the call as manual and bypass completed cache.
  await handleSessionRecap(
    { sessionOrThrow: () => a },
    { sessionId: 'shared' },
  );
  expect(generateText).toHaveBeenCalledTimes(3);
  await run(a, { trigger: 'manual' });
  expect(generateText).toHaveBeenCalledTimes(4);
  disposeSessionRecap(a);
  await run(a);
  await run(b);
  expect(generateText).toHaveBeenCalledTimes(5);
  a.assertHistoryContextAvailable.mockImplementation(() => {
    throw new Error('deleted');
  });
  await expect(run(a)).rejects.toThrow('deleted');
  expect(generateText).toHaveBeenCalledTimes(5);
});
