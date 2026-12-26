// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '../adapters/types';
import { I18nProvider } from '../i18n';
import { TranscriptRenderModeProvider } from '../transcriptRenderMode';
import { copyFromLastAssistantMessage } from '../utils/copyCommand';
import type { MessageListHandle } from './MessageList';

vi.mock('../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return {
    CompactModeContext: createContext(false),
    TodoTimelineContext: createContext(new Map()),
    TodoDetailContext: createContext(new Map()),
  };
});

const { MessageList } = await import('./MessageList');

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const mounted: Array<{ root: Root; container: HTMLDivElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.unstubAllGlobals();
});

const LEAKED_CONTENT = [
  'Summary',
  '',
  '```json',
  JSON.stringify({
    verified: true,
    verification: 'passed',
    audit: 'ok',
    realEnv: 'yes',
    commits: [],
    items: [],
  }),
  '```',
].join('\n');

function autofixSessionMessages(
  overrides: Partial<Extract<Message, { role: 'assistant' }>> = {},
): Message[] {
  return [
    { id: 'u1', role: 'user', content: '/autofix-pr 42' },
    {
      id: 't1',
      role: 'tool_group',
      tools: [
        {
          callId: 'c1',
          toolName: 'run_shell_command',
          status: 'completed',
          args: { command: 'qwen autofix-pr status 42' },
        },
      ],
    },
    {
      id: 'a1',
      role: 'assistant',
      content: LEAKED_CONTENT,
      ...overrides,
    },
  ];
}

function mountMessageList(
  messages: Message[],
  options: {
    isResponding?: boolean;
    isChildSession?: boolean;
    sessionHasAutofixPr?: boolean;
    sessionKey?: string;
    ref?: React.RefObject<MessageListHandle | null>;
  } = {},
) {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  const render = (
    nextMessages: Message[] = messages,
    nextOptions: typeof options = options,
  ) => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <TranscriptRenderModeProvider value="document">
            <MessageList
              ref={nextOptions.ref}
              messages={nextMessages}
              pendingApproval={null}
              isResponding={nextOptions.isResponding ?? false}
              isChildSession={nextOptions.isChildSession}
              sessionHasAutofixPr={nextOptions.sessionHasAutofixPr}
              sessionKey={nextOptions.sessionKey}
            />
          </TranscriptRenderModeProvider>
        </I18nProvider>,
      );
    });
  };
  render();
  return { container, render, root };
}

describe('MessageList autofix-pr Answer JSON settlement', () => {
  it('strips idle-replay JSON and exposes the settled state through the transcript handle', () => {
    const ref: React.RefObject<MessageListHandle | null> = {
      current: null,
    };
    const { container } = mountMessageList(
      autofixSessionMessages({ isStreaming: true }),
      { isResponding: false, ref },
    );

    expect(container.textContent).toContain('Summary');
    expect(container.textContent).not.toContain('"verified"');
    expect(ref.current?.isMessageSettled?.('a1')).toBe(true);
  });

  it('keeps live streaming JSON while responding and settles after completion', () => {
    const ref: React.RefObject<MessageListHandle | null> = {
      current: null,
    };
    const messages = autofixSessionMessages({ isStreaming: true });
    const { container, render } = mountMessageList(messages, {
      isResponding: true,
      ref,
    });

    expect(container.textContent).toContain('"verified"');
    expect(ref.current?.isMessageSettled?.('a1')).toBe(false);

    render(messages, { isResponding: false, ref });
    expect(container.textContent).not.toContain('"verified"');
    expect(ref.current?.isMessageSettled?.('a1')).toBe(true);
  });

  it('keeps a latched replay row settled across a later responding turn', () => {
    const ref: React.RefObject<MessageListHandle | null> = {
      current: null,
    };
    const messages = autofixSessionMessages({ isStreaming: true });
    const { container, render } = mountMessageList(messages, {
      isResponding: false,
      sessionKey: 's1',
      ref,
    });
    expect(container.textContent).not.toContain('"verified"');

    render(
      [
        ...messages,
        { id: 'u2', role: 'user', content: 'follow up' },
        {
          id: 'a2',
          role: 'assistant',
          content: 'Live answer',
          isStreaming: true,
        },
      ],
      { isResponding: true, sessionKey: 's1', ref },
    );
    expect(container.textContent).not.toContain('"verified"');
    expect(ref.current?.isMessageSettled?.('a1')).toBe(true);
    expect(ref.current?.isMessageSettled?.('a2')).toBe(false);
  });

  it('copies the same settled reply text shown by the transcript for idle replay and live streaming', async () => {
    const raw = autofixSessionMessages({ isStreaming: true });
    const idleRef: React.RefObject<MessageListHandle | null> = {
      current: null,
    };
    const idle = mountMessageList(raw, {
      isResponding: false,
      ref: idleRef,
    });
    expect(idle.container.textContent).not.toContain('"verified"');

    const writeIdle = vi.fn().mockResolvedValue(undefined);
    await copyFromLastAssistantMessage(raw, '', writeIdle, {
      isResponding: false,
      isMessageSettled: (message) =>
        idleRef.current?.isMessageSettled?.(message.id),
    });
    expect(writeIdle).toHaveBeenCalledWith('Summary');

    const liveRef: React.RefObject<MessageListHandle | null> = {
      current: null,
    };
    const live = mountMessageList(raw, {
      isResponding: true,
      ref: liveRef,
    });
    expect(live.container.textContent).toContain('"verified"');

    const writeLive = vi.fn().mockResolvedValue(undefined);
    await copyFromLastAssistantMessage(raw, '', writeLive, {
      isResponding: true,
      isMessageSettled: (message) =>
        liveRef.current?.isMessageSettled?.(message.id),
    });
    expect(writeLive).toHaveBeenCalledWith(LEAKED_CONTENT);
  });

  it('preserves Answer JSON for child/subagent session transcripts', () => {
    const messages = autofixSessionMessages({ isStreaming: true });
    const { container } = mountMessageList(messages, {
      isResponding: false,
      isChildSession: true,
    });
    expect(container.textContent).toContain('Summary');
    expect(container.textContent).toContain('"verified"');
  });

  it('preserves Answer JSON for child sessions even when responding', () => {
    const messages = autofixSessionMessages({ isStreaming: false });
    const { container } = mountMessageList(messages, {
      isResponding: true,
      isChildSession: true,
    });
    expect(container.textContent).toContain('"verified"');
  });

  it('uses the session-level gate when rendering a historical page slice without the autofix-pr command', () => {
    const slice: Message[] = [
      {
        id: 'a-page',
        role: 'assistant',
        content: LEAKED_CONTENT,
        isStreaming: false,
      },
    ];
    const { container } = mountMessageList(slice, {
      isResponding: false,
      sessionHasAutofixPr: true,
    });
    expect(container.textContent).toContain('Summary');
    expect(container.textContent).not.toContain('"verified"');
  });
});
