// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import type { Message } from '../adapters/types';

vi.mock('../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return { CompactModeContext: createContext(false) };
});

vi.mock('./messages/AssistantMessage', async () => {
  const React = await import('react');
  return {
    AssistantMessage: (props: { content: string }) =>
      React.createElement(
        'div',
        { 'data-testid': 'assistant-content' },
        props.content,
      ),
    ThinkingMessage: () => null,
  };
});

import { MessageItem } from './MessageItem';

const roots: Root[] = [];

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop();
    act(() => root?.unmount());
  }
  document.body.innerHTML = '';
});

function mount(element: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(element));
  return { root, container };
}

const LEAKED_CONTENT = [
  '本轮无代码改动，审计与真实环境验证均通过。',
  '',
  '```json',
  JSON.stringify(
    {
      verified: true,
      verification: 'all checks passed',
      audit: '2 clean passes',
      realEnv: 'harness 29/29 PASS',
      commits: [],
      items: [],
    },
    null,
    2,
  ),
  '```',
].join('\n');

describe('MessageItem autofix-pr Answer JSON display guard', () => {
  it('strips leaked trailing Answer JSON on completed main-session replies and reacts to prop toggles', () => {
    const message: Message = {
      id: 'a1',
      role: 'assistant',
      content: LEAKED_CONTENT,
      isStreaming: false,
      timestamp: 0,
    };

    const { root, container } = mount(
      <I18nProvider language="en">
        <MessageItem message={message} stripAutofixAnswerJson={false} />
      </I18nProvider>,
    );
    expect(
      container.querySelector('[data-testid="assistant-content"]')?.textContent,
    ).toBe(LEAKED_CONTENT);

    act(() =>
      root.render(
        <I18nProvider language="en">
          <MessageItem message={message} stripAutofixAnswerJson={true} />
        </I18nProvider>,
      ),
    );
    expect(
      container.querySelector('[data-testid="assistant-content"]')?.textContent,
    ).toBe('本轮无代码改动，审计与真实环境验证均通过。');
  });

  it('preserves Answer JSON while streaming, for subagent replies, and for workspace-agent replies', () => {
    const streaming: Message = {
      id: 'a-stream',
      role: 'assistant',
      content: LEAKED_CONTENT,
      isStreaming: true,
      timestamp: 0,
    };
    const subagent: Message = {
      id: 'a-sub',
      role: 'assistant',
      content: LEAKED_CONTENT,
      parentToolCallId: 'call-agent-1',
      isStreaming: false,
      timestamp: 0,
    };
    const workspaceAgent: Message = {
      id: 'a-agent',
      role: 'assistant',
      content: LEAKED_CONTENT,
      agentMessage: { kind: 'agent_message', status: 'completed' },
      isStreaming: false,
      timestamp: 0,
    };

    for (const msg of [streaming, subagent, workspaceAgent]) {
      const { container } = mount(
        <I18nProvider language="en">
          <MessageItem message={msg} stripAutofixAnswerJson={true} />
        </I18nProvider>,
      );
      expect(
        container.querySelector('[data-testid="assistant-content"]')
          ?.textContent,
      ).toBe(LEAKED_CONTENT);
    }
  });
});
