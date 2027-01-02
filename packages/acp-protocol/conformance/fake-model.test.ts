/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, onTestFinished } from 'vitest';
import {
  reply,
  startFakeModel,
  type ChatRequest,
  type FakeModel,
} from './fake-model.js';

const TOOLS = [{ type: 'function', function: { name: 'read' } }];

async function ask(
  model: FakeModel,
  messages: ChatRequest['messages'],
  tools: unknown[],
): Promise<unknown> {
  const response = await fetch(`${model.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages, tools }),
  });
  return (await response.json()).choices[0].message.content;
}

it('uses the new prompt when a cancelled prompt remains in history', async () => {
  const model = await startFakeModel();
  onTestFinished(() => model.close());
  const cancelled = model.script();
  const next = model.script(reply('PONG'));

  const answer = await ask(
    model,
    [
      { role: 'user', content: `Wait ${cancelled}` },
      { role: 'user', content: `PING ${next}` },
    ],
    TOOLS,
  );

  expect(answer).toBe('PONG');
  expect(model.requests(next)).toHaveLength(1);
  expect(model.requests(cancelled)).toEqual([]);
});

it('answers a request without tools only from a script for it', async () => {
  const model = await startFakeModel();
  onTestFinished(() => model.close());
  let text = 'ONE';
  const plain = model.scriptPlain(() => reply(text));
  const prompt = model.script(reply('PONG'));
  const messages = [
    { role: 'user', content: `PING ${plain} ${prompt}` },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: 'Sum it up.' },
  ];

  expect(await ask(model, messages, [])).toBe('ONE');
  expect(await ask(model, messages.slice(0, 1), TOOLS)).toBe('PONG');
  text = 'TWO';
  expect(await ask(model, messages, [])).toBe('TWO');
  expect(await ask(model, messages.slice(2), [])).toBe('ok');
  expect(model.requests(plain)).toHaveLength(2);
  expect(model.requests(prompt)).toHaveLength(1);
});
