// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { DaemonSessionShellTaskStatus } from '@qwen-code/sdk/daemon';
import type { ACPToolCall, Message } from '../../adapters/types';
import { I18nProvider } from '../../i18n';
import {
  ShellDetailsOpenerProvider,
  type ShellDetailsOpener,
} from '../../shellDetailsContext';

const {
  connection,
  messages,
  shellTask,
  actions,
  ownerGuard,
  sessionArtifactsState,
  workspaceClient,
  workspaceActions,
  latestMessageListProps,
} = vi.hoisted(() => {
  const shellTask: DaemonSessionShellTaskStatus = {
    kind: 'shell',
    id: 'bg_tail',
    label: 'Watch logs',
    description: 'Watch logs',
    command: 'tail -f app.log',
    cwd: '/work/project',
    status: 'running',
    startTime: 10_000,
    runtimeMs: 5_000,
    pid: 4321,
  };
  return {
    shellTask,
    connection: {
      status: 'connected',
      sessionId: 'subagent-session',
      workspaceCwd: '/work/project',
      loadingTranscript: false,
      catchingUp: false,
      capabilities: undefined,
      supportedCommands: undefined,
    },
    messages: [
      {
        id: 'tools-1',
        role: 'tool_group',
        tools: [
          {
            callId: 'bg-call-1',
            toolName: 'run_shell_command',
            title: 'Watch logs',
            status: 'in_progress',
            args: {
              command: 'tail -f app.log',
              description: 'Watch logs',
              is_background: true,
            },
            rawOutput: 'Background shell bg_tail started (pid 4321).',
          },
        ],
      },
    ] as Message[],
    actions: {
      addArtifact: vi.fn(async () => ({})),
      getTasks: vi.fn(async () => ({
        sessionId: 'subagent-session',
        tasks: [shellTask],
      })),
    },
    ownerGuard: { capture: () => ({ isCurrent: () => true }) },
    sessionArtifactsState: {
      artifacts: [],
      hydrated: false,
      refresh: async () => {},
    },
    workspaceClient: {
      sessionStatus: vi.fn().mockResolvedValue({}),
      workspaceByCwd: vi.fn(),
      resolveSubagentSession: vi.fn(),
      cancelSubagentSession: vi.fn(),
    },
    workspaceActions: {
      readFile: vi.fn(),
      stat: vi.fn().mockResolvedValue({ type: 'file' }),
    },
    latestMessageListProps: {
      current: undefined as Record<string, unknown> | undefined,
    },
  };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonSessionProvider: ({ children }: { children: ReactNode }) => children,
  useConnection: () => connection,
  useActions: () => actions,
  useDaemonSessionOwnerGuard: () => ownerGuard,
  useWorkspace: () => ({
    client: workspaceClient,
    status: 'connected',
    capabilities: { features: [] },
  }),
  useWorkspaceActions: () => workspaceActions,
}));

vi.mock('../../hooks/useMessages', () => ({
  useMessagesFromBlocks: () => messages,
}));

vi.mock('../../hooks/useAnimationFrameTranscriptBlocks', () => ({
  useAnimationFrameTranscriptSnapshot: () => ({
    blocks: [{ id: 'frame-block' }],
  }),
}));

vi.mock('../../hooks/useSessionArtifacts', () => ({
  useSessionArtifacts: () => sessionArtifactsState,
}));

vi.mock('../MessageList', async () => {
  const React = await import('react');
  const { BackgroundShellCard } = await import(
    '../messages/BackgroundShellCard'
  );
  return {
    MessageList: (props: Record<string, unknown>) => {
      latestMessageListProps.current = props;
      const firstMessage = (props['messages'] as Message[] | undefined)?.[0];
      const tool =
        firstMessage?.role === 'tool_group' ? firstMessage.tools[0] : undefined;
      return React.createElement(
        'div',
        { 'data-testid': 'subagent-transcript' },
        tool ? React.createElement(BackgroundShellCard, { tool }) : null,
      );
    },
  };
});

const { SubagentDetail } = await import('./SubagentDetail');

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
  latestMessageListProps.current = undefined;
  actions.getTasks.mockClear();
  workspaceClient.resolveSubagentSession.mockReset();
});

function makeRootTool(): ACPToolCall {
  return {
    callId: 'agent-1',
    toolName: 'agent',
    title: 'agent: investigate',
    status: 'running',
    startTime: 10_000,
    args: { description: 'Investigate failure' },
  };
}

async function renderDetail(onOpenShell?: ShellDetailsOpener) {
  workspaceClient.resolveSubagentSession.mockResolvedValue({
    sessionId: 'subagent-target',
    taskId: 'task-1',
    status: 'running',
    title: 'Investigate',
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const detail = (
    <SubagentDetail
      sessionId="parent-session"
      rootToolCallId="agent-1"
      initialRootTool={makeRootTool()}
      workspaceCwd="/work/project"
    />
  );
  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        {onOpenShell ? (
          <ShellDetailsOpenerProvider onOpenShell={onOpenShell}>
            {detail}
          </ShellDetailsOpenerProvider>
        ) : (
          detail
        )}
      </I18nProvider>,
    );
  });
  return container;
}

it('provides subagent shell tasks so the transcript card shows live status and opens details', async () => {
  const onOpenShell = vi.fn();
  const view = await renderDetail(onOpenShell);

  await vi.waitFor(() => {
    expect(
      view.querySelector('[data-testid="bg-shell-status-badge"]')?.textContent,
    ).toContain('Running');
  });
  expect(
    view
      .querySelector('[data-testid="bg-shell-card"]')
      ?.getAttribute('data-bg-shell-status'),
  ).toBe('running');
  expect(actions.getTasks).toHaveBeenCalled();

  const openButton = view.querySelector<HTMLButtonElement>(
    '[data-testid="bg-shell-open-details"]',
  );
  expect(openButton).not.toBeNull();
  await act(async () => {
    openButton!.click();
  });
  expect(onOpenShell).toHaveBeenCalledWith(
    shellTask,
    'subagent-session',
    actions,
  );
});

it('keeps live status without a dead open button when no opener is provided', async () => {
  const view = await renderDetail();

  await vi.waitFor(() => {
    expect(
      view.querySelector('[data-testid="bg-shell-status-badge"]')?.textContent,
    ).toContain('Running');
  });
  expect(
    view.querySelector('[data-testid="bg-shell-open-details"]'),
  ).toBeNull();
});
