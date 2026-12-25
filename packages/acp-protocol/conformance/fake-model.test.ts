/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, onTestFinished } from 'vitest';
import { reply, startFakeModel } from './fake-model.js';

it('uses the new prompt when a cancelled prompt remains in history', async () => {
  const model = await startFakeModel();
  onTestFinished(() => model.close());
  const cancelled = model.script();
  const next = model.script(reply('PONG'));

  const response = await fetch(`${model.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      messages: [
        { role: 'user', content: `Wait ${cancelled}` },
        { role: 'user', content: `PING ${next}` },
      ],
      tools: [{ type: 'function', function: { name: 'read' } }],
    }),
  });

  expect(await response.json()).toMatchObject({
    choices: [{ message: { content: 'PONG' } }],
  });
  expect(model.requests(next)).toHaveLength(1);
  expect(model.requests(cancelled)).toEqual([]);
});
