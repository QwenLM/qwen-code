// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ACPToolCall } from '../../../adapters/types';
import { I18nProvider } from '../../../i18n';
import { MODEL_SHEET_QUERY } from '../../../hooks/useIsTouchComposer';
import { registerOverlay } from '../../overlays/overlay-stack';
import { WebShellPortalRootContext } from '../../../portalRoot';
import { OpenTrajectory } from '../../../trajectory/TrajectoryLink';
import { ShellDetailsProvider } from '../../../shellDetailsContext';
import {
  ToolDetailsContext,
  type ToolDetailsLoader,
} from './ToolDetailsContext';
import { MessageList } from '../../MessageList';
import { MessageItem } from '../../MessageItem';
import { ToolDetailsDrawerScope } from './ToolDetailsDrawer';

vi.mock('../../../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return {
    CompactModeContext: createContext(false),
    TodoTimelineContext: createContext(new Map()),
    TodoDetailContext: createContext(new Map()),
  };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let host: HTMLElement;
let portal: HTMLElement;
const tool: ACPToolCall = {
  callId: 'local',
  toolName: 'weather_lookup',
  args: { city: 'Paris' },
  status: 'completed',
  rawOutput: 'Clear skies',
};

beforeEach(() => {
  host = document.createElement('div');
  portal = document.createElement('div');
  document.body.append(host, portal);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  portal.remove();
});

const messageRecords = ['message'];

function render(
  tools: ACPToolCall[],
  {
    sessionId = 'one',
    workspaceCwd = '/a',
    jump,
    load,
    language = 'en',
  }: {
    language?: 'en' | 'ar';
    sessionId?: string;
    workspaceCwd?: string;
    jump?: () => void;
    load?: ToolDetailsLoader;
  } = {},
) {
  act(() =>
    root.render(
      <I18nProvider language={language}>
        <WebShellPortalRootContext.Provider value={portal}>
          <OpenTrajectory.Provider value={jump}>
            <ToolDetailsContext.Provider value={load}>
              <ToolDetailsDrawerScope
                sessionId={sessionId}
                workspaceCwd={workspaceCwd}
              >
                <MessageItem
                  message={{
                    role: 'tool_group',
                    id: 'group',
                    tools,
                    sourceRecordIds: messageRecords,
                  }}
                />
              </ToolDetailsDrawerScope>
            </ToolDetailsContext.Provider>
          </OpenTrajectory.Provider>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    ),
  );
}

const details = () =>
  host.querySelector<HTMLButtonElement>('[aria-label="Tool details"]');
const dialog = () => portal.querySelector('[role="dialog"]');

it.each(['collapse', 'moved', 'session', 'workspace', 'Escape'])(
  'returns focus only within the originating turn: %s',
  async (scenario) => {
    function transcript(done: boolean) {
      const sessionKey = done && scenario === 'session' ? 'two' : 'one';
      const workspaceCwd = done && scenario === 'workspace' ? '/b' : '/a';
      act(() =>
        root.render(
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={portal}>
              <ToolDetailsDrawerScope
                sessionId={sessionKey}
                workspaceCwd={workspaceCwd}
              >
                <MessageList
                  sessionKey={sessionKey}
                  workspaceCwd={workspaceCwd}
                  pendingApproval={null}
                  isResponding={!done}
                  messages={[
                    { role: 'user', id: 'first', content: 'previous' },
                    {
                      role: 'tool_group',
                      id: 'old',
                      tools: [{ ...tool, callId: 'old' }],
                    },
                    {
                      role: 'assistant',
                      id: 'answer',
                      content: 'previous answer',
                    },
                    { role: 'user', id: 'current', content: 'question' },
                    {
                      role: 'tool_group',
                      id: 'new',
                      tools: [done ? tool : { ...tool, status: 'in_progress' }],
                    },
                    ...(done
                      ? [
                          {
                            role: 'assistant' as const,
                            id: 'end',
                            content: 'done',
                          },
                        ]
                      : []),
                  ]}
                />
              </ToolDetailsDrawerScope>
            </WebShellPortalRootContext.Provider>
          </I18nProvider>,
        ),
      );
    }
    transcript(false);
    const trigger = details()!;
    act(() => trigger.click());
    expect(dialog()!.contains(document.activeElement)).toBe(true);
    if (scenario === 'Escape') {
      act(() => {
        document.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          }),
        );
      });
    } else {
      transcript(true);
      expect(trigger.isConnected).toBe(false);
    }
    expect(dialog()).toBeNull();
    const previous = host.querySelector(
      '[data-testid="toggle-first"]',
    )!.parentElement!;
    if (scenario === 'moved') act(() => previous.focus());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const current = host.querySelector(
      '[data-testid="toggle-current"]',
    )!.parentElement!;
    if (scenario === 'collapse') {
      expect(current.getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(current);
    } else if (scenario === 'Escape')
      expect(document.activeElement).toBe(trigger);
    else if (scenario === 'moved')
      expect(document.activeElement).toBe(previous);
    else expect(document.activeElement).toBe(document.body);
  },
);

it('keeps the original drawer through group growth and restores the group summary', async () => {
  render([tool]);
  act(() => details()!.click());
  const original = dialog()!;
  expect(original.contains(document.activeElement)).toBe(true);
  render([
    { ...tool, rawOutput: 'Updated' },
    { ...tool, callId: 'second', rawOutput: 'Other' },
  ]);
  expect(dialog()).toBe(original);
  expect(original.textContent).toContain('Updated');
  expect(original.textContent).not.toContain('Other');
  expect(original.contains(document.activeElement)).toBe(true);
  expect(details()).toBeNull();
  act(() => {
    document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(
    host.querySelector('button[aria-expanded]'),
  );
});

it('opens a scoped dialog without expanding and follows the mounted call', () => {
  render([{ ...tool, status: 'in_progress', rawOutput: undefined }]);
  const inline = host.querySelector<HTMLButtonElement>('[aria-expanded]')!;
  act(() => details()!.click());
  expect(inline.getAttribute('aria-expanded')).toBe('false');
  expect(dialog()?.textContent).toContain('Running');
  render([tool]);
  expect(dialog()?.textContent).toContain('Paris');
  expect(dialog()?.textContent).toContain('Clear skies');
  expect(dialog()?.textContent).not.toContain('Show in trajectory');
  act(() => {
    document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(dialog()).not.toBeNull();
  act(() =>
    portal.querySelector<HTMLButtonElement>('[aria-label="close"]')!.click(),
  );
  expect(dialog()).toBeNull();
  act(() => inline.click());
  expect(host.textContent).toContain('Clear skies');
});

it.each([{ sessionId: 'two' }, { workspaceCwd: '/b' }])(
  'drops the drawer even with the same call ID in %o',
  (scope) => {
    render([tool]);
    act(() => details()!.click());
    expect(dialog()).not.toBeNull();
    render([tool], scope);
    expect(dialog()).toBeNull();
    render([tool]);
    expect(dialog()).toBeNull();
  },
);

it.each([
  ['en', false, 'right'],
  ['ar', false, 'left'],
  ['ar', true, 'bottom'],
] as const)('opens %s mobile=%s from the %s', (language, mobile, direction) => {
  const match = window.matchMedia.bind(window);
  const spy = vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
    ...match(query),
    matches: mobile && query === MODEL_SHEET_QUERY,
  }));
  try {
    render([tool], { language });
    act(() =>
      host
        .querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!
        .click(),
    );
    expect(dialog()?.getAttribute('data-vaul-drawer-direction')).toBe(
      direction,
    );
  } finally {
    spy.mockRestore();
  }
});

it('delegates Escape to a modal above the drawer', () => {
  render([tool]);
  act(() => details()!.click());
  const onEscape = vi.fn();
  const unregister = registerOverlay({
    id: 'upper-modal',
    band: 'modal',
    onEscape,
  });
  try {
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onEscape).toHaveBeenCalledOnce();
    expect(dialog()).not.toBeNull();
  } finally {
    unregister();
  }
});

it.each(['provider', 'records'])(
  'follows a %s-only update in an open group drawer',
  async (field) => {
    const jump = vi.fn();
    const other = { ...tool, callId: 'other' };
    const initial = { ...tool, toolCallId: 'old', sourceRecordIds: ['before'] };
    render([initial, other], { jump });
    act(() =>
      host.querySelector<HTMLButtonElement>('[aria-expanded]')!.click(),
    );
    act(() => details()!.click());
    render(
      [
        field === 'provider'
          ? { ...initial, toolCallId: '  provider  ' }
          : { ...initial, sourceRecordIds: ['record'] },
        other,
      ],
      { jump },
    );
    const locate = Array.from(portal.querySelectorAll('button')).find((el) =>
      el.textContent?.includes('Show in trajectory'),
    );
    const trigger = details()!;
    act(() => locate!.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(trigger.isConnected).toBe(true);
    expect(document.activeElement).not.toBe(trigger);
    expect(jump).toHaveBeenCalledWith({
      callId: field === 'provider' ? 'provider' : 'old',
      records: field === 'records' ? ['record'] : ['before'],
    });
    expect(dialog()).toBeNull();
  },
);

it('shows the display path and read content, not hidden payload fields', () => {
  render([
    {
      ...tool,
      toolName: 'read_file',
      args: { file_path: '/outside/notes.txt', internal: 'hidden argument' },
      rawOutput: { text: 'visible content', internal: 'hidden output' },
    },
  ]);
  act(() => details()!.click());
  expect(dialog()?.textContent?.match(/notes\.txt/g)).toHaveLength(1);
  expect(dialog()?.textContent).toContain('visible content');
  expect(dialog()?.textContent).not.toMatch(/outside|hidden/);
});

it('only dismisses the drawer when the background shell handoff succeeds', async () => {
  const onOpen = vi
    .fn()
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true);
  const shell = {
    ...tool,
    toolName: 'run_shell_command',
    args: { command: 'watch' },
    rawOutput: 'Background shell bg_demo started.',
  };
  act(() =>
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portal}>
          <ShellDetailsProvider onOpen={onOpen} getTask={() => undefined}>
            <ToolDetailsDrawerScope sessionId="one">
              <MessageItem
                message={{ role: 'tool_group', id: 'group', tools: [shell] }}
              />
            </ToolDetailsDrawerScope>
          </ShellDetailsProvider>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    ),
  );
  const trigger = details()!;
  act(() => trigger.click());
  const open = dialog()!.querySelector<HTMLButtonElement>(
    '[data-testid="bg-shell-card"] button',
  )!;
  await act(async () => open.click());
  expect(onOpen).toHaveBeenCalledWith({ taskId: 'bg_demo' });
  expect(dialog()!.contains(document.activeElement)).toBe(true);
  await act(async () => open.click());
  expect(onOpen).toHaveBeenCalledTimes(2);
  expect(dialog()).toBeNull();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(trigger.isConnected).toBe(true);
  expect(document.activeElement).not.toBe(trigger);
});

it('retains the workspace-relative edit path', () => {
  render([
    {
      ...tool,
      toolName: 'edit',
      args: {
        file_path: '/a/src/demo.ts',
        old_string: 'before',
        new_string: 'after',
      },
    },
  ]);
  act(() => details()!.click());
  expect(dialog()?.textContent).toContain('src/demo.ts');
  expect(dialog()?.textContent).not.toContain('/a/');
});

it.each(['cancelled', 'canceled'])(
  'keeps partial output but never displays the %s input dump',
  (status) => {
    const reason = '{"file_path":"/outside/notes.txt"}';
    const read = {
      ...tool,
      toolName: 'read_file',
      args: { file_path: '/outside/notes.txt' },
      wasCancelled: true,
      status: 'failed' as const,
    };
    render([{ ...read, rawOutput: { status, reason, text: reason } }]);
    act(() => details()!.click());
    expect(dialog()?.textContent).toContain('Cancelled');
    expect(dialog()?.textContent).not.toContain('/outside/');
    render([
      {
        ...read,
        rawOutput: { status, reason, text: 'partial read' },
      },
    ]);
    expect(dialog()?.textContent).toContain('partial read');
    expect(dialog()?.textContent).not.toContain('/outside/');
  },
);

it('never substitutes cancelled input echoes for output', () => {
  render([
    {
      ...tool,
      wasCancelled: true,
      rawOutput: { text: 'input echo', reason: 'input echo' },
    },
  ]);
  act(() => details()!.click());
  expect(dialog()?.textContent).toContain('Cancelled');
  expect(dialog()?.textContent).not.toContain('input echo');
});

it('does not load missing fields or opt managed rows in', () => {
  const empty = { ...tool, args: undefined, rawOutput: undefined };
  const load = vi.fn<ToolDetailsLoader>();
  render([empty], { load });
  expect(details()).toBeNull();
  expect(load).not.toHaveBeenCalled();
  render([empty]);
  act(() => details()!.click());
  expect(dialog()?.textContent).toContain('weather_lookup · Completed');
  expect(dialog()?.textContent).toContain('Call ID: local');
  expect(dialog()?.textContent).toContain('Output is unavailable');
});

it.each([false, true])(
  'returns focus to the summary when an MCP app replaces running details (grouped: %s)',
  async (grouped) => {
    const others = grouped ? [{ ...tool, callId: 'other' }] : [];
    render([
      { ...tool, status: 'in_progress', rawOutput: undefined },
      ...others,
    ]);
    if (grouped)
      act(() =>
        host.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click(),
      );
    act(() => details()!.click());
    expect(dialog()!.contains(document.activeElement)).toBe(true);
    render([
      {
        ...tool,
        rawOutput: {
          type: 'mcp_app',
          serverName: 'demo',
          resourceUri: 'ui://demo',
          html: '',
          fallbackText: 'demo',
          toolResult: {},
          toolArguments: {},
        },
      },
      ...others,
    ]);
    expect(host.querySelectorAll('[aria-label="Tool details"]')).toHaveLength(
      others.length,
    );
    expect(dialog()).toBeNull();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.activeElement).toBe(
      host.querySelector('button[aria-expanded]'),
    );
  },
);

it.each([
  'agent',
  'Monitor',
  'ask_user_question',
  'todo_write',
  'video_gen',
  'workflow',
])('keeps the dedicated %s interaction', (toolName) => {
  render([{ ...tool, toolName }]);
  expect(details()).toBeNull();
});
