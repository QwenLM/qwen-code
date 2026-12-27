// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { transcriptBlocksToDaemonMessages } from '../adapters/transcriptToMessages';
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

const page = vi.hoisted(() => ({
  history: undefined as Message[] | undefined,
}));
vi.mock('../hooks/useTranscriptViewport', () => ({
  useTranscriptViewport: (messages: Message[]) => ({
    historical: !!page.history,
    messages: page.history ?? messages,
    viewKey: page.history ? 'history' : 'live',
    loading: false,
    navigation: { mode: 'idle', effectiveTurnCount: 0 },
    blocks: [],
    toolSources: new Map(),
  }),
}));
vi.mock('../daemon/session/DaemonSessionProvider', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../daemon/session/DaemonSessionProvider')
  >()),
  useDaemonConnection: () => ({ sessionId: 's1' }),
  useOptionalDaemonHistoryNavigationStore: () => ({}),
}));
vi.mock('../hooks/useMessageDeletion', () => ({
  useMessageDeletion: () => undefined,
}));

const { MessageList, getSessionTimelineEntries } = await import(
  './MessageList'
);
const { DaemonTranscriptViewport } = await import('./DaemonTranscriptViewport');

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const mounted: Array<{ root: Root; container: HTMLDivElement }> = [];

afterEach(() => {
  page.history = undefined;
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.unstubAllGlobals();
});

const ANSWER_JSON = JSON.stringify({
  verified: true,
  verification: 'passed',
  audit: 'ok',
  realEnv: 'yes',
  commits: [],
  items: [],
});
const LEAKED_CONTENT = ['Summary', '', '```json', ANSWER_JSON, '```'].join(
  '\n',
);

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
    viewport?: boolean;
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
  const List = options.viewport ? DaemonTranscriptViewport : MessageList;
  mounted.push({ root, container });
  const render = (
    nextMessages: Message[] = messages,
    nextOptions: typeof options = options,
  ) => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <TranscriptRenderModeProvider value="document">
            <List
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
  it('keeps a trailing JSON example in an ordinary conversation', async () => {
    const messages: Message[] = [
      { id: 'u', role: 'user', content: 'Show the report format.' },
      { id: 'a', role: 'assistant', content: LEAKED_CONTENT },
    ];
    const { container } = mountMessageList(messages);
    expect(container.textContent).toContain('"verified"');
    const write = vi.fn().mockResolvedValue(undefined);
    await copyFromLastAssistantMessage(messages, '', write);
    expect(write).toHaveBeenCalledWith(LEAKED_CONTENT);
  });

  it('preserves a JSON example when the only command was denied', async () => {
    const command = 'qwen autofix-pr status 42';
    const denied = transcriptBlocksToDaemonMessages([
      {
        id: 'permission',
        kind: 'permission',
        requestId: 'request',
        sessionId: 'session',
        title: command,
        options: [],
        toolCall: {
          toolCallId: 'shell',
          kind: 'execute',
          _meta: { toolName: 'run_shell_command' },
          rawInput: { command },
        },
        preview: { kind: 'generic' },
        resolved: 'selected:cancel',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 2,
      },
    ]);
    expect(denied).toMatchObject([
      { role: 'tool_group', tools: [{ status: 'failed', args: { command } }] },
    ]);
    const messages: Message[] = [
      { id: 'u', role: 'user', content: 'Show the report format.' },
      ...denied,
      { id: 'a', role: 'assistant', content: LEAKED_CONTENT },
    ];
    const { container } = mountMessageList(messages);
    expect(container.textContent).toContain('"verified"');
    const write = vi.fn().mockResolvedValue(undefined);
    await copyFromLastAssistantMessage(messages, '', write);
    expect(write).toHaveBeenCalledWith(LEAKED_CONTENT);
    await copyFromLastAssistantMessage(messages, 'code', write);
    expect(write).toHaveBeenNthCalledWith(2, ANSWER_JSON);
  });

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

  it('strips Answer JSON from session timeline details', () => {
    const entries = getSessionTimelineEntries(
      autofixSessionMessages({ isStreaming: false }),
    );
    const details = entries.map((entry) => entry.detail).join('\n');
    expect(details).toContain('Summary');
    expect(details).not.toContain('verified');
  });

  it('reads the viewport session gate from a history slice when live messages lack autofix-pr', () => {
    page.history = [
      { id: 'u-history', role: 'user', content: '/autofix-pr 42' },
      { id: 'a-history', role: 'assistant', content: LEAKED_CONTENT },
    ];
    const liveOrdinary: Message[] = [
      { id: 'u-live', role: 'user', content: 'Show report.' },
      { id: 'a-live', role: 'assistant', content: 'Ordinary reply.' },
    ];
    const { container } = mountMessageList(liveOrdinary, {
      viewport: true,
      isResponding: false,
      sessionKey: 's1',
    });
    expect(container.textContent).toContain('Summary');
    expect(container.textContent).not.toContain('"verified"');
  });

  it('uses the live responsiveness fallback for history copy without a latched row', async () => {
    page.history = [
      { id: 'older', role: 'assistant', content: 'Earlier prose.' },
    ];
    const live = autofixSessionMessages({ isStreaming: false });
    const ref = createRef<MessageListHandle>();
    mountMessageList(live, {
      viewport: true,
      isResponding: false,
      sessionKey: 's1',
      ref,
    });
    expect(ref.current?.isMessageSettled?.('a1')).toBe(true);
    const write = vi.fn().mockResolvedValue(undefined);
    await copyFromLastAssistantMessage(live, '', write, {
      isResponding: false,
      isMessageSettled: (message) =>
        ref.current?.isMessageSettled?.(message.id),
    });
    expect(write).toHaveBeenCalledWith('Summary');
  });

  it('caches per-message gates across fresh message array copies', () => {
    let commandReads = 0;
    const countedArgs = {
      get command() {
        commandReads++;
        return 'git grep "qwen autofix-pr round-begin" packages/';
      },
    };
    const messages: Message[] = [
      { id: 'u', role: 'user', content: 'hello' },
      {
        id: 't1',
        role: 'tool_group',
        tools: [
          {
            callId: 'c1',
            toolName: 'run_shell_command',
            status: 'completed',
            args: countedArgs,
          },
        ],
      },
      { id: 'a', role: 'assistant', content: 'Reply' },
    ];
    const { render } = mountMessageList(messages);
    expect(commandReads).toBeGreaterThan(0);
    const readsAfterFirstRender = commandReads;
    render([...messages]);
    render([...messages]);
    expect(commandReads).toBe(readsAfterFirstRender);
  });

  it('keeps the live reply settled across history navigation without settling new streams', async () => {
    const ref = createRef<MessageListHandle>();
    const messages = autofixSessionMessages({ isStreaming: true });
    const options = { viewport: true, sessionKey: 's1', ref };
    const { render, container } = mountMessageList(messages, options);
    const followUp: Message = { id: 'u2', role: 'user', content: 'Next?' };
    const live = [...messages, followUp];
    const responding = { ...options, isResponding: true };
    render(live, responding);
    expect(ref.current?.isMessageSettled?.('a1')).toBe(true);

    page.history = [
      {
        id: 'older',
        role: 'assistant',
        content: 'Earlier ' + LEAKED_CONTENT,
        isStreaming: true,
      },
    ];
    render(live, responding);
    expect(container.textContent).toContain('Earlier Summary');
    expect(container.textContent).not.toContain('"verified"');
    const write = vi.fn().mockResolvedValue(undefined);
    await copyFromLastAssistantMessage(live, '', write, {
      isResponding: true,
      isMessageSettled: (message) =>
        ref.current?.isMessageSettled?.(message.id),
    });
    expect(write).toHaveBeenCalledWith('Summary');

    page.history = undefined;
    render(live, responding);
    expect(container.textContent).not.toContain('"verified"');
    expect(ref.current?.isMessageSettled?.('a1')).toBe(true);

    page.history = [
      { id: 'a1', role: 'assistant', content: 'Unrelated', isStreaming: true },
    ];
    render(
      autofixSessionMessages({ isStreaming: true, content: 'New reply' }),
      responding,
    );
    expect(ref.current?.isMessageSettled?.('a1')).toBe(false);
    render(live, { ...responding, sessionKey: 's2' });
    expect(ref.current?.isMessageSettled?.('a1')).toBe(false);
  });
});
