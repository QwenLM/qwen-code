/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, forwardRef, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';

const captured = vi.hoisted(() => ({
  editorProps: undefined as
    | ComponentProps<(typeof import('../ChatEditor'))['ChatEditor']>
    | undefined,
  messageListProps: undefined as unknown,
}));

vi.mock('../MessageList', () => ({
  MessageList: (props: unknown) => {
    captured.messageListProps = props;
    return null;
  },
}));
vi.mock('../ChatEditor', () => ({
  ChatEditor: forwardRef(
    (
      props: ComponentProps<(typeof import('../ChatEditor'))['ChatEditor']>,
      _ref,
    ) => {
      captured.editorProps = props;
      return (
        <div
          data-testid="mock-chat-editor"
          data-managed-composer-scope={props.composerScopeKey}
        />
      );
    },
  ),
}));

import { ManagedSessionsPage } from './ManagedSessionsPage';

function makeSummary(
  sessionId = 's1',
  extra: Partial<ManagedAgentSessionSummary> = {},
): ManagedAgentSessionSummary {
  return {
    sessionId,
    activeTurnId: 'p1',
    title: `Task ${sessionId}`,
    createdAt: 10,
    updatedAt: 20,
    admittedAt: 10,
    phase: 'completed',
    runtimeReady: true,
    runtimeState: 'ready',
    capabilities: { canSend: true, canCancel: false },
    ...extra,
  };
}

async function flush() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

describe('ManagedSessionsPage composer queue and permission rules consolidation', () => {
  let root: Root;
  let container: HTMLDivElement;
  let portal: HTMLDivElement;

  beforeEach(() => {
    vi.clearAllMocks();
    captured.editorProps = undefined;
    sessionStorage.clear();
    localStorage.clear();
    container = document.createElement('div');
    portal = document.createElement('div');
    document.body.append(container, portal);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    portal.remove();
  });

  async function renderPage(provider: ManagedAgentProvider) {
    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <ManagedSessionsPage
              sessionId="s1"
              onSelectSession={vi.fn()}
              managedAgentProvider={provider}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
      await flush();
    });
  }

  function makeProvider(
    overrides: Partial<ManagedAgentProvider>,
    session: ManagedAgentSessionSummary,
  ): ManagedAgentProvider {
    return {
      storageKey: 'managed-composer-consolidation-test',
      canCancel: true,
      listSessions: vi.fn().mockResolvedValue({ sessions: [session] }),
      getSession: vi.fn().mockResolvedValue(session),
      getTranscript: vi.fn().mockResolvedValue({ events: [], lastEventId: 0 }),
      subscribeEvents: vi.fn().mockImplementation(async function* (
        _id: string,
        opts: { signal: AbortSignal },
      ) {
        await new Promise<void>((resolve) => {
          if (opts.signal.aborted) resolve();
          else
            opts.signal.addEventListener('abort', () => resolve(), {
              once: true,
            });
        });
        yield* [];
      }),
      createSession: vi.fn(),
      submitPrompt: vi.fn(),
      cancel: vi.fn(),
      queryCancelOperation: vi.fn(),
      ...overrides,
    };
  }

  it('renders ManagedUserMessageQueue in ComposerStatusStack above the composer with a non-stretched Resume button', async () => {
    const command = vi.fn().mockResolvedValue({ paused: false, messages: [] });
    const provider = makeProvider(
      {
        userMessages: {
          query: vi.fn().mockResolvedValue({
            paused: true,
            messages: [
              {
                id: 'umsg_1',
                sequence: 1,
                revision: 1,
                state: 'queued',
                input: [{ type: 'text', text: 'Follow-up after review' }],
              },
            ],
          }),
          command,
        },
      },
      makeSummary('s1'),
    );

    await renderPage(provider);

    const stack = container.querySelector<HTMLElement>(
      '[data-testid="composer-status-stack"][data-has-queued="true"]',
    );
    const queue = stack?.querySelector<HTMLElement>(
      'section[data-web-shell-queued-prompts]',
    );
    const editor = container.querySelector<HTMLElement>(
      '[data-testid="mock-chat-editor"]',
    );
    expect(stack).not.toBeNull();
    expect(queue).not.toBeNull();
    expect(editor).not.toBeNull();
    expect(
      stack!.compareDocumentPosition(editor!) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(stack!.parentElement?.className).not.toContain('flex-col');

    const resumeBtn = [...queue!.querySelectorAll('button')].find(
      (btn) => btn.textContent === 'Continue sending',
    );
    expect(resumeBtn).toBeDefined();
    expect(resumeBtn?.dataset.variant).toBe('secondary');
    expect(resumeBtn?.dataset.size).toBe('xs');
    expect(resumeBtn?.parentElement).not.toBe(queue);

    await act(async () => {
      resumeBtn!.click();
      await flush();
    });
    expect(command).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ action: 'resume' }),
      expect.anything(),
    );
  });

  it('exposes permission rules via approvalMenuAction instead of a standalone footer button and supports save/clear', async () => {
    let currentRules = { allow: ['Read'], ask: [], deny: [] };
    let currentRevision = 0;
    const submitApproval = vi.fn(async (_id, request) => {
      currentRevision += 1;
      currentRules = request.permissionRules ?? currentRules;
      return {
        sessionId: 's1',
        approvalMode: request.approvalMode,
        approvalRevision: currentRevision,
        permissionRules: currentRules,
        replayed: false,
      };
    });
    const session = () =>
      makeSummary('s1', {
        approvalMode: 'default',
        approvalRevision: currentRevision,
        capabilities: {
          canSend: true,
          canCancel: false,
          approvalModeChange: true,
        },
      });
    const provider = makeProvider(
      {
        getSession: vi.fn(async () => session()),
        approvalChange: {
          queryOptions: vi.fn(async () => ({
            supported: true,
            approvalMode: 'default',
            approvalRevision: currentRevision,
            availableApprovalModes: ['default', 'auto-edit', 'yolo'],
            permissionRulesSupported: true,
            permissionRules: currentRules,
          })),
          submit: submitApproval,
        },
      },
      session(),
    );

    await renderPage(provider);

    expect(
      [...container.querySelectorAll('button')].find(
        (btn) => btn.textContent === 'Permission rules',
      ),
    ).toBeUndefined();
    expect(captured.editorProps?.approvalMenuAction).toMatchObject({
      label: 'Permission rules',
      badge: 1,
      disabled: false,
    });

    await act(async () => {
      captured.editorProps!.approvalMenuAction!.onSelect();
      await flush();
    });

    const dialog = portal.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const denyPreset = dialog!.querySelector<HTMLButtonElement>(
      '[data-quick-preset="deny:Bash(rm -rf *)"]',
    )!;
    expect(denyPreset).not.toBeNull();
    await act(async () => {
      denyPreset.click();
    });
    await act(async () => {
      dialog!
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      await flush();
    });

    expect(submitApproval).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        approvalMode: 'default',
        expectedRevision: 0,
        permissionRules: {
          allow: ['Read'],
          ask: [],
          deny: ['Bash(rm -rf *)'],
        },
      }),
      expect.anything(),
    );
    expect(portal.querySelector('[role="dialog"]')).toBeNull();
    expect(captured.editorProps?.approvalMenuAction?.badge).toBe(2);
  });

  it('refuses a running-turn attachment without queue support and keeps the draft', async () => {
    const session = makeSummary('s1', {
      phase: 'agent_running',
      capabilities: {
        canSend: true,
        canCancel: false,
        inputAttachments: true,
      },
    });
    const provider = makeProvider({}, session);
    await renderPage(provider);
    expect(captured.editorProps?.attachmentsEnabled).toBe(true);
    const commit = vi.fn();
    await act(async () => {
      captured.editorProps!.onSubmit(
        'Review',
        undefined,
        [{ name: 'notes.txt', media_type: 'text/plain', text: 'hello' }],
        commit,
        { draftText: 'Review' },
      );
      await flush();
    });
    expect(JSON.stringify(captured.messageListProps)).toContain(
      'Wait for the current Turn to finish before sending attachments.',
    );
    expect(provider.submitPrompt).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });
});
