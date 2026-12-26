// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ACPToolCall, Message } from '../adapters/types';
import { WebShellCustomizationProvider } from '../customization';
import { I18nProvider } from '../i18n';
import type { DisplayItem } from '../components/MessageList';
import type { ChatNoiseMode } from './chat-noise-mode';
import { applyChatNoiseMode } from './chat-noise-filter';

vi.mock('../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return {
    TodoTimelineContext: createContext(new Map()),
    TodoDetailContext: createContext(new Map()),
  };
});

const { ToolGroup } = await import('../components/messages/ToolGroup');

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

const MCP_APP_OUTPUT = {
  type: 'mcp_app',
  serverName: 'dashboard',
  resourceUri: 'ui://dashboard/index.html',
  html: '<div>dashboard</div>',
  fallbackText: 'Dashboard fallback summary',
  toolResult: { content: [] },
  toolArguments: { view: 'all' },
  requiredFeature: 'generated-ui',
};

function toolCall(
  callId: string,
  overrides?: Partial<ACPToolCall>,
): ACPToolCall {
  return { callId, toolName: 'read_file', status: 'completed', ...overrides };
}

function userMsg(): Message {
  return { id: 'u1', role: 'user', content: 'prompt', timestamp: 1_000 };
}

function toolGroupMsg(
  tools: ACPToolCall[],
  extra?: Partial<Extract<Message, { role: 'tool_group' }>>,
): Message {
  return {
    id: 'tg-1',
    role: 'tool_group',
    tools,
    timestamp: 1_200,
    ...extra,
  };
}

function itemOf(message: Message): DisplayItem {
  return { type: 'message', key: message.id, message };
}

function renderToolGroup(
  tools: ACPToolCall[],
  thoughts?: Extract<Message, { role: 'tool_group' }>['thoughts'],
): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellCustomizationProvider value={{}}>
          <ToolGroup tools={tools} thoughts={thoughts} compactSummary />
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );
  });
  mounted.push({ root, container });
  return container;
}

function getFilteredToolGroup(
  source: readonly DisplayItem[],
  mode: ChatNoiseMode,
  extra?: {
    revealedTargets?: Array<{
      messageId?: string;
      callId?: string;
      records?: readonly string[];
    }>;
  },
): Extract<Message, { role: 'tool_group' }> {
  const out = applyChatNoiseMode(source, {
    mode,
    sourceItems: source,
    isResponding: false,
    ...extra,
  });
  const group = out.find(
    (
      item,
    ): item is Extract<DisplayItem, { type: 'message' }> & {
      message: Extract<Message, { role: 'tool_group' }>;
    } => item.type === 'message' && item.message.role === 'tool_group',
  );
  expect(group).toBeDefined();
  return group!.message;
}

describe('chat noise real component regressions', () => {
  it('renders the MCP App result card in all hiding modes', () => {
    const source: DisplayItem[] = [
      itemOf(userMsg()),
      itemOf(
        toolGroupMsg([
          toolCall('mcp-1', {
            toolName: 'mcp__dashboard__open',
            rawOutput: MCP_APP_OUTPUT,
          }),
          toolCall('ok-1'),
        ]),
      ),
    ];

    for (const mode of [
      'hide-successful',
      'hide-all',
      'zen',
    ] as ChatNoiseMode[]) {
      const group = getFilteredToolGroup(source, mode);
      expect(group.tools.map((tool) => tool.callId)).toEqual(['mcp-1']);
      const container = renderToolGroup(group.tools, group.thoughts);
      expect(
        container.querySelector('iframe') !== null ||
          container.textContent?.includes('Dashboard'),
      ).toBe(true);
    }
  });

  it('shows a retained thought reattached to the next remaining tool once expanded', () => {
    const source: DisplayItem[] = [
      itemOf(userMsg()),
      itemOf(
        toolGroupMsg(
          [toolCall('ok-1'), toolCall('err-1', { status: 'failed' })],
          {
            thoughts: [
              {
                id: 'th-1',
                content: 'THOUGHT_BEFORE_OK',
                beforeToolCallId: 'ok-1',
              },
            ],
          },
        ),
      ),
    ];
    const group = getFilteredToolGroup(source, 'hide-successful');
    expect(group.thoughts?.[0]?.beforeToolCallId).toBe('err-1');
    const container = renderToolGroup(group.tools, group.thoughts);
    const groupButton = container.querySelector('button')!;
    act(() => groupButton.click());
    const thoughtButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="compact-thinking-summary"]',
    );
    expect(thoughtButton).not.toBeNull();
    act(() => thoughtButton!.click());
    expect(container.textContent).toContain('THOUGHT_BEFORE_OK');
  });

  it('shows a located folded thought text in zen after expanding the revealed group', () => {
    const source: DisplayItem[] = [
      itemOf(userMsg()),
      itemOf(
        toolGroupMsg([toolCall('fail-1', { status: 'failed' })], {
          thoughts: [
            {
              id: 'thought-1',
              content: 'FOLDED_THOUGHT_TEXT',
              sourceRecordIds: ['rec-thought'],
              beforeToolCallId: 'fail-1',
            },
          ],
        }),
      ),
    ];
    const group = getFilteredToolGroup(source, 'zen', {
      revealedTargets: [{ messageId: 'thought-1', records: ['rec-thought'] }],
    });
    expect(group.thoughts?.map((thought) => thought.id)).toEqual(['thought-1']);
    const container = renderToolGroup(group.tools, group.thoughts);
    const groupButton = container.querySelector('button')!;
    act(() => groupButton.click());
    const thoughtButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="compact-thinking-summary"]',
    );
    expect(thoughtButton).not.toBeNull();
    act(() => thoughtButton!.click());
    expect(container.textContent).toContain('FOLDED_THOUGHT_TEXT');
  });
});
