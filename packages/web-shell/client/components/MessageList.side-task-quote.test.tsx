/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Message } from '../adapters/types';
import { I18nProvider } from '../i18n';
import { cleanupReact, flushReact, mountReact } from '../test/reactHarness';
import { MessageList } from './MessageList';
import { ModRowsProvider } from './messages/ModAssistantMessage';
import { ModRowAsker, ModRowAskerContext } from './messages/mod-rows';
import { SideTaskQuoteContext } from './reply-quote-bridge';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(cleanupReact);

const completion: Message = {
  id: 'done',
  role: 'system',
  variant: 'info',
  source: 'background_task_completed',
  content: 'Background task completed',
};

async function quoteAnswer(messages: Message[], asker?: ModRowAsker) {
  const quote = vi.fn(() => 'inserted' as const);
  const container = mountReact(
    <I18nProvider language="en">
      <SideTaskQuoteContext.Provider value={quote}>
        <ModRowAskerContext.Provider value={asker}>
          <ModRowsProvider messages={messages}>
            <MessageList messages={messages} pendingApproval={null} />
          </ModRowsProvider>
        </ModRowAskerContext.Provider>
      </SideTaskQuoteContext.Provider>
    </I18nProvider>,
  );
  await flushReact();
  const buttons = container.querySelectorAll<HTMLButtonElement>(
    'button[aria-label="Quote to main chat"]',
  );
  expect(buttons).toHaveLength(1);
  act(() => buttons[0]!.click());
  return quote.mock.calls;
}

it('joins only final answer fragments across completions and Mod logs', async () => {
  const calls = await quoteAnswer([
    { id: 'u', role: 'user', content: 'Check the build' },
    { id: 'plan', role: 'assistant', content: 'Checking…' },
    {
      id: 'tool',
      role: 'tool_group',
      tools: [
        { callId: 't', toolName: 'shell', status: 'completed', args: {} },
      ],
    },
    { id: 'a', role: 'assistant', content: 'Bu' },
    completion,
    { ...completion, id: 'log', source: 'mod_log', content: 'Diagnostics' },
    { id: 'b', role: 'assistant', content: 'ild ' },
    { ...completion, id: 'done2' },
    { id: 'c', role: 'assistant', content: 'passed.\nNext step' },
  ]);
  expect(calls).toEqual([['Build passed.\nNext step']]);
});

it('does not include a separate agent reply before a completion', async () => {
  const calls = await quoteAnswer([
    { id: 'u', role: 'user', content: 'Check the build' },
    {
      id: 'agent',
      role: 'assistant',
      agentMessage: { kind: 'agent_message', runId: 'run-1' },
      content: 'Agent update',
    },
    completion,
    { id: 'a', role: 'assistant', content: 'Build passed.' },
  ]);
  expect(calls).toEqual([['Build passed.']]);
});

it('quotes the displayed text for every rewritten fragment', async () => {
  const asker = new ModRowAsker(async ({ props }) => ({
    status: 'answered',
    props: { text: String(props['text']).toUpperCase() },
  }));
  const calls = await quoteAnswer(
    [
      { id: 'u', role: 'user', content: 'Check the build' },
      { id: 'a', role: 'assistant', content: 'Build ' },
      completion,
      { id: 'b', role: 'assistant', content: 'passed.' },
    ],
    asker,
  );
  expect(calls).toEqual([['BUILD PASSED.']]);
});
