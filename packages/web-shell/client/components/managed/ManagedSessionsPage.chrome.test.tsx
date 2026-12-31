// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { ToolbarModeMenuAction } from '../ToolbarPopover';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import { stubMatchMedia } from './managed-right-panel.test-helpers';
import {
  makeManagedSessionSummary as makeSummary,
  makeManagedSessionTranscript as makeTranscript,
} from './managed-sessions-page.test-helpers';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ capabilities: { features: [] } }),
  isAgentTool: () => false,
}));

const captured = vi.hoisted(() => ({
  editorProps: undefined as
    | {
        modeMenuAction?: ToolbarModeMenuAction;
        modeControlsDisabled?: boolean;
      }
    | undefined,
}));

vi.mock('../MessageList', () => ({
  MessageList: () => <div data-testid="mock-message-list" />,
}));

vi.mock('../ChatEditor', async () => {
  const { forwardRef } = await import('react');
  return {
    ChatEditor: forwardRef((props: Record<string, unknown>, _ref) => {
      captured.editorProps = props as typeof captured.editorProps;
      return <div data-testid="mock-chat-editor" />;
    }),
  };
});

import { ManagedSessionsPage } from './ManagedSessionsPage';

async function flush() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function makeProvider(
  session: ManagedAgentSessionSummary,
  overrides: Partial<ManagedAgentProvider> = {},
  transcriptOverrides: { olderCursor?: string } = {},
): ManagedAgentProvider {
  return {
    storageKey: 'managed-chrome-test',
    listSessions: vi.fn().mockResolvedValue({ sessions: [session] }),
    getSession: vi.fn().mockResolvedValue(session),
    createSession: vi.fn(),
    getTranscript: vi.fn().mockResolvedValue({
      ...makeTranscript(session.sessionId),
      ...transcriptOverrides,
    }),
    submitPrompt: vi.fn(),
    subscribeEvents: vi.fn().mockImplementation(async function* () {}),
    ...overrides,
  };
}

describe('ManagedSessionsPage unified header and composer chrome', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    stubMatchMedia(true);
    window.localStorage.clear();
    captured.editorProps = undefined;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('docks ManagedUserMessageQueue inside ComposerStatusStack above the composer and exposes Permission rules via modeMenuAction', async () => {
    const session = makeSummary('s1', {
      activeTurnId: undefined,
      approvalMode: 'default',
      approvalRevision: 0,
      capabilities: {
        canSend: true,
        canCancel: false,
        approvalModeChange: true,
        userMessages: true,
      },
    });
    const provider = makeProvider(session, {
      userMessages: {
        query: vi.fn().mockResolvedValue({
          paused: true,
          messages: [
            {
              id: 'umsg_1',
              sequence: 1,
              revision: 1,
              state: 'queued',
              input: [{ type: 'text', text: 'Follow up after this turn' }],
            },
          ],
        }),
        command: vi.fn().mockResolvedValue(undefined),
      },
      approvalChange: {
        queryOptions: vi.fn().mockResolvedValue({
          supported: true,
          approvalMode: 'default',
          approvalRevision: 0,
          availableApprovalModes: ['default', 'auto-edit'],
          permissionRulesSupported: true,
          permissionRules: { allow: ['Read'], ask: [], deny: ['Bash(rm *)'] },
        }),
        submit: vi.fn().mockResolvedValue({
          sessionId: 's1',
          approvalMode: 'default',
          approvalRevision: 1,
          permissionRules: { allow: ['Read'], ask: [], deny: ['Bash(rm *)'] },
          replayed: false,
        }),
      },
    });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            sessionId="s1"
            onSelectSession={vi.fn()}
            managedAgentProvider={provider}
          />
        </I18nProvider>,
      );
      await flush();
    });

    const stack = container.querySelector<HTMLElement>(
      '[data-testid="composer-status-stack"]',
    );
    const editor = container.querySelector<HTMLElement>(
      '[data-testid="mock-chat-editor"]',
    );
    expect(stack).not.toBeNull();
    expect(stack?.getAttribute('data-has-queued')).toBe('true');
    expect(stack?.textContent).toContain('Follow up after this turn');
    expect(stack?.textContent).toContain('Continue sending');
    expect(
      Boolean(
        stack &&
          editor &&
          stack.compareDocumentPosition(editor) &
            Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);

    expect(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Permission rules',
      ),
    ).toBeUndefined();
    expect(captured.editorProps?.modeMenuAction?.label).toBe(
      'Permission rules',
    );
    expect(captured.editorProps?.modeMenuAction?.count).toBe(2);
    expect(captured.editorProps?.modeMenuAction?.disabled).toBe(false);

    await act(async () => {
      captured.editorProps?.modeMenuAction?.onSelect();
      await flush();
    });
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Permission rules');
    expect(dialog?.querySelectorAll('textarea')[0]?.value).toBe('Read');
    expect(dialog?.querySelectorAll('textarea')[2]?.value).toBe('Bash(rm *)');
  });

  it('moves Managed capabilities, BTW, and Recap into the header overflow menu and aligns the loaded-window todo notice', async () => {
    const session = makeSummary('s1', {
      workspace: { workspaceId: 'ws-a', cwdRelative: 'services/api' },
      capabilities: {
        canSend: true,
        canCancel: false,
        btw: true,
        recap: true,
      },
    });
    const provider = makeProvider(
      session,
      {
        sideQueries: {
          context: vi.fn().mockResolvedValue({
            supported: true,
            latestRecapContentVersion: null,
            activeCount: 0,
          }),
          list: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
          create: vi.fn(),
          get: vi.fn(),
          stream: vi.fn().mockImplementation(async function* () {}),
          cancel: vi.fn(),
        },
      },
      { olderCursor: '1' },
    );

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            sessionId="s1"
            onSelectSession={vi.fn()}
            managedAgentProvider={provider}
          />
        </I18nProvider>,
      );
      await flush();
    });

    expect(
      container.querySelector('[data-testid="chat-context-header"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-managed-workspace-binding]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-managed-surface-decisions-trigger]'),
    ).toBeNull();
    expect(
      [...container.querySelectorAll('button')].some(
        (btn) => btn.textContent === 'BTW' || btn.textContent === 'Recap',
      ),
    ).toBe(false);

    const loadedNotice = [...container.querySelectorAll('p')].find((p) =>
      p.textContent?.includes('From the loaded session transcript.'),
    );
    expect(loadedNotice).toBeDefined();
    expect(loadedNotice!.className).toContain('footer');

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-context-header"] button[aria-haspopup="menu"]',
    )!;
    await act(async () => {
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    const labels = [...document.querySelectorAll('[role="menuitem"]')].map(
      (item) => item.textContent,
    );
    expect(labels).toContain('BTW');
    expect(labels).toContain('Recap');
    expect(labels).toContain('Managed capabilities');
  });

  it('folds standalone workspace binding details into ChatContextHeader tooltip', async () => {
    vi.useFakeTimers();
    try {
      const session = makeSummary('bound', {
        workspace: { workspaceId: 'ws-a', cwdRelative: 'services/api' },
      });
      const provider = makeProvider(session);

      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <ManagedSessionsPage
              sessionId="bound"
              onSelectSession={vi.fn()}
              managedAgentProvider={provider}
            />
          </I18nProvider>,
        );
        await flush();
      });

      expect(
        container.querySelector('[data-managed-workspace-binding]'),
      ).toBeNull();
      const workspaceIcon = container.querySelector<HTMLElement>(
        '[data-testid="chat-header-workspace"]',
      )!;
      expect(workspaceIcon).not.toBeNull();
      expect(workspaceIcon.getAttribute('aria-label')).toContain('ws-a');
      await act(async () => {
        workspaceIcon.dispatchEvent(
          new Event('pointermove', { bubbles: true }),
        );
        vi.advanceTimersByTime(350);
      });
      const tooltip = document.querySelector('[role="tooltip"]');
      expect(tooltip?.textContent).toContain('ws-a');
      expect(tooltip?.textContent).toContain('services/api');
    } finally {
      vi.useRealTimers();
    }
  });
});
