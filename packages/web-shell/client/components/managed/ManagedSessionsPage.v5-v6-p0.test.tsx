// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { Message } from '../../adapters/types';
import type {
  ManagedAgentPendingAction,
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';

const hoisted = vi.hoisted(() => ({
  touchComposer: false,
  coarsePointer: false,
  lastMessageListProps: undefined as
    | {
        messages: Message[];
        showRetryHint?: boolean;
        onRetryClick?: () => void;
      }
    | undefined,
  lastChatEditorProps: undefined as
    | {
        isRunning?: boolean;
        cancelArmed?: boolean;
        onCancel?: () => void;
        onInputTextChange?: (text: string) => void;
        onAttachmentsChange?: (hasAttachments: boolean) => void;
        onImageIngestionNotice?: (
          tone: 'warning' | 'error',
          message: string,
        ) => void;
      }
    | undefined,
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ capabilities: { features: [] } }),
  isAgentTool: () => false,
}));

vi.mock('../../hooks/useIsTouchComposer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../hooks/useIsTouchComposer')>()),
  useIsTouchComposer: () => hoisted.touchComposer,
  isCoarsePointerDevice: () => hoisted.coarsePointer,
}));

vi.mock('../MessageList', () => ({
  MessageList: (props: {
    messages: Message[];
    showRetryHint?: boolean;
    onRetryClick?: () => void;
  }) => {
    hoisted.lastMessageListProps = props;
    return (
      <div data-testid="mock-message-list">
        {props.messages.map((m) => (
          <div
            key={m.id}
            data-msg-id={m.id}
            data-msg-role={m.role}
            data-msg-source={m.role === 'system' ? (m.source ?? '') : ''}
            data-msg-retryable={
              m.role === 'system' ? String(Boolean(m.retryable)) : ''
            }
          >
            {m.role === 'system' || m.role === 'user' || m.role === 'assistant'
              ? m.content
              : ''}
          </div>
        ))}
        {props.showRetryHint && props.onRetryClick && (
          <button
            type="button"
            data-testid="mock-retry-btn"
            onClick={props.onRetryClick}
          >
            Retry failed turn
          </button>
        )}
      </div>
    );
  },
}));

vi.mock('../ChatEditor', async () => {
  const { forwardRef, useImperativeHandle, useState } = await import('react');
  return {
    ChatEditor: forwardRef(
      (
        props: {
          isRunning?: boolean;
          cancelArmed?: boolean;
          onCancel?: () => void;
          onInputTextChange?: (text: string) => void;
          onAttachmentsChange?: (hasAttachments: boolean) => void;
          onSubmit?: (
            text: string,
            images?: unknown,
            files?: unknown,
            commit?: unknown,
            metadata?: unknown,
          ) => boolean | void;
        },
        ref,
      ) => {
        const [value, setValue] = useState('');
        const [hasAttachments, setHasAttachments] = useState(false);
        hoisted.lastChatEditorProps = props;
        useImperativeHandle(ref, () => ({
          focus: () => {},
          clear: () => setValue(''),
          getText: () => value,
          setText: (next: string) => {
            setValue(next);
            props.onInputTextChange?.(next);
          },
        }));
        return (
          <div
            data-testid="mock-chat-editor"
            data-is-running={String(Boolean(props.isRunning))}
            data-cancel-armed={String(Boolean(props.cancelArmed))}
          >
            <textarea
              data-testid="mock-composer-input"
              value={value}
              onChange={(event) => {
                setValue(event.target.value);
                props.onInputTextChange?.(event.target.value);
              }}
            />
            <button
              type="button"
              data-testid="mock-composer-attach"
              onClick={() => {
                setHasAttachments(true);
                props.onAttachmentsChange?.(true);
              }}
            >
              Attach
            </button>
            <button
              type="button"
              data-testid="mock-composer-send"
              onClick={() => props.onSubmit?.(value)}
            >
              Send
            </button>
            {props.isRunning &&
              props.onCancel &&
              !value.trim() &&
              !hasAttachments && (
                <button
                  type="button"
                  data-testid="mock-composer-stop"
                  onClick={props.onCancel}
                >
                  {props.cancelArmed ? 'Press Esc again to stop' : 'Stop turn'}
                </button>
              )}
            {props.isRunning &&
              props.onCancel &&
              hoisted.touchComposer &&
              (Boolean(value.trim()) || hasAttachments) && (
                <button
                  type="button"
                  data-testid="mock-composer-stop"
                  onClick={props.onCancel}
                >
                  Stop turn
                </button>
              )}
          </div>
        );
      },
    ),
  };
});

import { ManagedSessionsPage } from './ManagedSessionsPage';
import { getManagedClientId } from './managed-session-storage';
import { ManagedAgentWebShell } from '../../ManagedAgentWebShell';
import {
  emptyManagedEventStream,
  makeManagedSessionSummary,
  makeManagedSessionTranscript,
} from './managed-sessions-page.test-helpers';
import { stubMatchMedia } from './managed-right-panel.test-helpers';

async function flush(ticks = 4) {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function renderManaged(root: Root, provider: ManagedAgentProvider) {
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <ManagedSessionsPage
          managedAgentProvider={provider}
          sessionId="s1"
          onSelectSession={vi.fn()}
        />
      </I18nProvider>,
    );
    await flush();
  });
}

async function typeComposer(input: HTMLTextAreaElement, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )?.set?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await flush(2);
  });
}

function makeRunningSummary(
  sessionId = 's1',
  overrides: Partial<ManagedAgentSessionSummary> = {},
): ManagedAgentSessionSummary {
  return makeManagedSessionSummary(sessionId, {
    phase: 'agent_running',
    activeTurnId: 't-active',
    capabilities: { canSend: true, canCancel: true },
    ...overrides,
  });
}

function makeProvider(
  summary: ManagedAgentSessionSummary,
  overrides: Partial<ManagedAgentProvider> = {},
): ManagedAgentProvider {
  return {
    storageKey: 'test-v5-v6-p0',
    canCancel: true,
    listSessions: vi.fn().mockResolvedValue({
      sessions: [summary],
      nextCursor: undefined,
      hasMore: false,
    }),
    getSession: vi.fn().mockResolvedValue(summary),
    getTranscript: vi
      .fn()
      .mockResolvedValue(makeManagedSessionTranscript(summary.sessionId)),
    subscribeEvents: vi.fn().mockImplementation(emptyManagedEventStream),
    createSession: vi.fn(),
    submitPrompt: vi.fn().mockResolvedValue({
      sessionId: summary.sessionId,
      turnId: 't-retry',
    }),
    cancel: vi.fn().mockResolvedValue({
      sessionId: summary.sessionId,
      turnId: 't-active',
      operationId: 'op-cancel-1',
    }),
    queryCancelOperation: vi.fn().mockResolvedValue({
      operationId: 'op-cancel-1',
      sessionId: summary.sessionId,
      type: 'cancel',
      status: 'completed',
      admissionStage: 'harness_confirmed',
      deliveryState: 'confirmed',
      replayed: false,
    }),
    ...overrides,
  } as unknown as ManagedAgentProvider;
}

describe('Managed V5/V6 P0 parity regressions', () => {
  let root: Root;
  let container: HTMLDivElement;
  const originalVisualViewport = Object.getOwnPropertyDescriptor(
    window,
    'visualViewport',
  );
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    hoisted.touchComposer = false;
    hoisted.coarsePointer = false;
    hoisted.lastMessageListProps = undefined;
    hoisted.lastChatEditorProps = undefined;
    stubMatchMedia(true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    if (originalVisualViewport) {
      Object.defineProperty(window, 'visualViewport', originalVisualViewport);
    } else {
      delete (window as { visualViewport?: unknown }).visualViewport;
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  it('P0-A: enables composer stop button and two-press Escape in standalone mode without duplicate external button', async () => {
    const summary = makeRunningSummary('s1');
    const provider = makeProvider(summary);
    await renderManaged(root, provider);
    // Standalone (!home) exposes the standard composer stop button.
    const composerStop = container.querySelector<HTMLButtonElement>(
      '[data-testid="mock-composer-stop"]',
    );
    expect(composerStop).not.toBeNull();
    // No duplicate external Cancel turn button while input is empty.
    expect(
      [...container.querySelectorAll('button')].some(
        (b) => b.textContent === 'Cancel turn',
      ),
    ).toBe(false);
    // First Escape arms cancelArmed without invoking cancel.
    await act(async () => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
      await flush(2);
    });
    expect(provider.cancel).not.toHaveBeenCalled();
    expect(
      container
        .querySelector('[data-testid="mock-chat-editor"]')
        ?.getAttribute('data-cancel-armed'),
    ).toBe('true');
    // Second Escape within the confirmation window cancels the turn.
    await act(async () => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
      await flush(4);
    });
    expect(provider.cancel).toHaveBeenCalledOnce();
  });
  it('P0-A: clicking the composer stop button cancels a running standalone Turn', async () => {
    const summary = makeRunningSummary('s1', { activeTurnId: 't-click' });
    const provider = makeProvider(summary, { storageKey: 'test-v5-v6-click' });
    await renderManaged(root, provider);
    const composerStop = container.querySelector<HTMLButtonElement>(
      '[data-testid="mock-composer-stop"]',
    );
    expect(composerStop).not.toBeNull();
    await act(async () => {
      composerStop!.click();
      await flush(4);
    });
    expect(provider.cancel).toHaveBeenCalledOnce();
  });
  it('P0-A: omits external Cancel turn button on touch devices when typing a queued follow-up', async () => {
    hoisted.touchComposer = true;
    const summary = makeRunningSummary('s1');
    const provider = makeProvider(summary);
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            managedAgentProvider={provider}
            sessionId="s1"
            onSelectSession={vi.fn()}
            navigationTarget={null}
          />
        </I18nProvider>,
      );
      await flush();
    });
    const textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="mock-composer-input"]',
    )!;
    await typeComposer(textarea, 'Queued follow-up');
    // Touch composer renders its own inline stop button; ManagedSessionsPage
    // must not render a second external Cancel turn button.
    expect(
      [...container.querySelectorAll('button')].some(
        (b) => b.textContent === 'Cancel turn',
      ),
    ).toBe(false);
    expect(
      container.querySelectorAll('[data-testid="mock-composer-stop"]').length,
    ).toBe(1);
  });
  it('P0-A: marks failed turn errors with source turn_error and supports click and Ctrl+Y retry', async () => {
    const summary = makeManagedSessionSummary('s1', {
      phase: 'failed',
      capabilities: { canSend: true, canCancel: false },
      failure: {
        code: 'model_request_timeout',
        message: 'Upstream model timed out',
      },
    });
    const provider = makeProvider(summary, {
      // Also give each event a distinct itemId so React keys are unique.
      getTranscript: vi.fn().mockResolvedValue({
        ...makeManagedSessionTranscript('s1'),
        events: [
          {
            id: 1,
            sessionId: 's1',
            turnId: 't1',
            type: 'accepted',
            at: 1000,
            data: { prompt: [{ type: 'text', text: 'Verify release build' }] },
          },
          {
            id: 2,
            sessionId: 's1',
            turnId: 't1',
            type: 'failed',
            at: 2000,
            data: { message: 'Upstream model timed out' },
          },
        ],
      }),
    });
    await renderManaged(root, provider);
    const errRows = [
      ...container.querySelectorAll('[data-msg-source="turn_error"]'),
    ];
    expect(errRows.length).toBeGreaterThan(0);
    expect(
      errRows[errRows.length - 1]?.getAttribute('data-msg-retryable'),
    ).toBe('true');
    const retryBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="mock-retry-btn"]',
    );
    expect(retryBtn).not.toBeNull();
    await act(async () => {
      retryBtn!.click();
      await flush();
    });
    expect(provider.submitPrompt).toHaveBeenCalledOnce();
    expect(provider.submitPrompt).toHaveBeenCalledWith(
      's1',
      { text: 'Verify release build' },
      expect.any(Object),
    );
  });
  it('P0-A: does not mark a non-failed summary failure as a retryable Turn error', async () => {
    const summary = makeManagedSessionSummary('s1', {
      phase: 'created',
      capabilities: { canSend: true, canCancel: false },
      failure: {
        code: 'model_request_timeout',
        message: 'Environment is unavailable',
      },
    });
    const provider = makeProvider(summary);
    await renderManaged(root, provider);
    expect(
      container.querySelector('[data-msg-source="turn_error"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="mock-retry-btn"]'),
    ).toBeNull();
  });
  it('P0-A: restores the retry affordance when a retry submission is rejected and allows retrying again', async () => {
    const summary = makeManagedSessionSummary('s1', {
      phase: 'failed',
      capabilities: { canSend: true, canCancel: false },
      failure: {
        code: 'model_request_timeout',
        message: 'Upstream model timed out',
      },
    });
    const submitPrompt = vi
      .fn()
      .mockRejectedValueOnce(new Error('Temporary service unavailable'))
      .mockResolvedValueOnce({ sessionId: 's1', turnId: 't-retry-2' });
    const provider = makeProvider(summary, {
      submitPrompt,
      getTranscript: vi.fn().mockResolvedValue({
        ...makeManagedSessionTranscript('s1'),
        events: [
          {
            id: 1,
            sessionId: 's1',
            turnId: 't1',
            type: 'accepted',
            at: 1000,
            data: { prompt: [{ type: 'text', text: 'Retry after failure' }] },
          },
          {
            id: 2,
            sessionId: 's1',
            turnId: 't1',
            type: 'failed',
            at: 2000,
            data: { message: 'Upstream model timed out' },
          },
        ],
      }),
    });
    await renderManaged(root, provider);
    const firstRetry = container.querySelector<HTMLButtonElement>(
      '[data-testid="mock-retry-btn"]',
    );
    expect(firstRetry).not.toBeNull();
    await act(async () => {
      firstRetry!.click();
      await flush();
    });
    expect(submitPrompt).toHaveBeenCalledTimes(1);
    // The failed retry must keep a retry affordance available rather than
    // leaving it hidden behind the previously attempted error id.
    await act(async () => {
      await flush();
    });
    const secondRetry = container.querySelector<HTMLButtonElement>(
      '[data-testid="mock-retry-btn"]',
    );
    expect(secondRetry).not.toBeNull();
    await act(async () => {
      secondRetry!.click();
      await flush();
    });
    expect(submitPrompt).toHaveBeenCalledTimes(2);
    expect(submitPrompt).toHaveBeenLastCalledWith(
      's1',
      { text: 'Retry after failure' },
      expect.any(Object),
    );
  });
  it('P0-A: supports Ctrl+Y shortcut to retry a failed Turn', async () => {
    const summary = makeManagedSessionSummary('s1', {
      phase: 'failed',
      capabilities: { canSend: true, canCancel: false },
      failure: {
        code: 'model_request_timeout',
        message: 'Upstream model timed out',
      },
    });
    const provider = makeProvider(summary, {
      getTranscript: vi.fn().mockResolvedValue({
        ...makeManagedSessionTranscript('s1'),
        events: [
          {
            id: 1,
            sessionId: 's1',
            turnId: 't1',
            type: 'accepted',
            at: 1000,
            data: { prompt: [{ type: 'text', text: 'Retry via keyboard' }] },
          },
          {
            id: 2,
            sessionId: 's1',
            turnId: 't1',
            type: 'failed',
            at: 2000,
            data: { message: 'Upstream model timed out' },
          },
        ],
      }),
    });
    await renderManaged(root, provider);
    const input = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="mock-composer-input"]',
    )!;
    input.addEventListener('keydown', (event) => event.preventDefault(), {
      once: true,
    });
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'y',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await flush();
    });
    expect(provider.submitPrompt).toHaveBeenCalledOnce();
    expect(provider.submitPrompt).toHaveBeenCalledWith(
      's1',
      { text: 'Retry via keyboard' },
      expect.any(Object),
    );
  });
  it('P0-B: hides the composer while an approval card is active and mounts bounded decision sheet', async () => {
    const pendingAction: ManagedAgentPendingAction = {
      actionId: 'act-1',
      sessionId: 's1',
      turnId: 't-active',
      functionCallId: 'fc-1',
      toolName: 'run_shell_command',
      inputRevision: 1,
      policyRevision: 'hosted-tool-approval/1',
      createdAt: Date.now() - 1000,
      expiresAt: Date.now() + 60_000,
      options: [
        { id: 'deny', label: 'Deny' },
        { id: 'allow', label: 'Allow once' },
      ],
    };
    const summary = makeRunningSummary('s1', {
      capabilities: { canSend: false, canCancel: true, actions: true },
    });
    const provider = makeProvider(summary, {
      actions: {
        listPending: vi.fn().mockResolvedValue([pendingAction]),
        respond: vi.fn().mockResolvedValue(undefined),
      },
    });
    await renderManaged(root, provider);
    const approval = container.querySelector(
      '[data-testid="managed-approval"]',
    );
    expect(approval).not.toBeNull();
    // ChatSurface hides the composer slot via its composerHidden class while a
    // decision card is active so the transcript keeps readable height.
    const composerHost = container.querySelector(
      '[data-testid="mock-chat-editor"]',
    )?.parentElement;
    expect(composerHost?.className).toContain('composerHidden');
  });
  it('P0-C: standalone ManagedAgentWebShell sets data-compact-sidebar and syncs visualViewport inset', async () => {
    const summary = makeManagedSessionSummary('s1');
    const provider = makeProvider(summary);
    let vpHeight = 844;
    const listeners = new Map<string, Set<EventListener>>();
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: {
        get height() {
          return vpHeight;
        },
        get width() {
          return 390;
        },
        get offsetTop() {
          return 0;
        },
        get offsetLeft() {
          return 0;
        },
        get pageTop() {
          return 0;
        },
        get pageLeft() {
          return 0;
        },
        get scale() {
          return 1;
        },
        addEventListener(type: string, fn: EventListener) {
          const s = listeners.get(type) ?? new Set();
          s.add(fn);
          listeners.set(type, s);
        },
        removeEventListener(type: string, fn: EventListener) {
          listeners.get(type)?.delete(fn);
        },
      },
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 844,
      left: 0,
      right: 390,
      width: 390,
      height: 844,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    await act(async () => {
      root.render(
        <ManagedAgentWebShell
          managedAgentProvider={provider}
          sessionId="s1"
          language="en"
        />,
      );
      await flush();
    });
    const shellRoot = container.querySelector<HTMLElement>(
      '[data-web-shell-root]',
    );
    expect(shellRoot).not.toBeNull();
    expect(shellRoot?.hasAttribute('data-compact-sidebar')).toBe(true);
    expect(
      shellRoot?.style.getPropertyValue(
        '--web-shell-visual-viewport-inset-bottom',
      ),
    ).toBe('0px');
    await act(async () => {
      vpHeight = 437.5;
      for (const listener of listeners.get('resize') ?? []) {
        listener(new Event('resize'));
      }
      await flush(2);
    });
    expect(
      shellRoot?.style.getPropertyValue(
        '--web-shell-visual-viewport-inset-bottom',
      ),
    ).toBe('406.5px');
    expect(shellRoot?.hasAttribute('data-visual-viewport-occluded')).toBe(true);
  });
  it('R1-1: retrying a failed turn preserves an identical composer draft', async () => {
    const summary = makeManagedSessionSummary('s1', {
      phase: 'failed',
      capabilities: { canSend: true, canCancel: false },
      failure: {
        code: 'model_request_timeout',
        message: 'Upstream model timed out',
      },
    });
    const provider = makeProvider(summary, {
      storageKey: 'test-v5-v6-draft',
      getTranscript: vi.fn().mockResolvedValue({
        ...makeManagedSessionTranscript('s1'),
        events: [
          {
            id: 1,
            sessionId: 's1',
            turnId: 't1',
            type: 'accepted',
            at: 1000,
            data: { prompt: [{ type: 'text', text: 'Turn one prompt' }] },
          },
          {
            id: 2,
            sessionId: 's1',
            turnId: 't1',
            type: 'failed',
            at: 2000,
            data: { message: 'Upstream model timed out' },
          },
        ],
      }),
    });
    await renderManaged(root, provider);
    const input = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="mock-composer-input"]',
    )!;
    await typeComposer(input, 'Turn one prompt');
    const retryBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="mock-retry-btn"]',
    )!;
    await act(async () => {
      retryBtn.click();
      await flush();
    });
    expect(provider.submitPrompt).toHaveBeenCalledWith(
      's1',
      { text: 'Turn one prompt' },
      expect.any(Object),
    );
    expect(input.value).toBe('Turn one prompt');
  });
  it('R1-4: failed-send retry keeps mutually exclusive affordance and submits the composer draft', async () => {
    const summary = makeManagedSessionSummary('s1', {
      phase: 'failed',
      capabilities: { canSend: true, canCancel: false },
      failure: {
        code: 'model_request_timeout',
        message: 'Upstream model timed out',
      },
    });
    const submitPrompt = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('Rejected input'), { status: 400 }),
      )
      .mockResolvedValueOnce({ sessionId: 's1', turnId: 't-retry' });
    const provider = makeProvider(summary, {
      storageKey: 'test-v5-v6-two-rows',
      submitPrompt,
      getTranscript: vi.fn().mockResolvedValue({
        ...makeManagedSessionTranscript('s1'),
        events: [
          {
            id: 1,
            sessionId: 's1',
            turnId: 't1',
            type: 'accepted',
            at: 1000,
            data: { prompt: [{ type: 'text', text: 'Turn A prompt' }] },
          },
          {
            id: 2,
            sessionId: 's1',
            turnId: 't1',
            type: 'failed',
            at: 2000,
            data: { message: 'Upstream model timed out' },
          },
        ],
      }),
    });
    await renderManaged(root, provider);
    const input = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="mock-composer-input"]',
    )!;
    await typeComposer(input, 'Draft B');
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="mock-composer-send"]')!
        .click();
      await flush();
    });
    expect(submitPrompt).toHaveBeenCalledWith(
      's1',
      { text: 'Draft B' },
      expect.any(Object),
    );
    const retryableRows = [
      ...container.querySelectorAll('[data-msg-retryable="true"]'),
    ];
    expect(retryableRows.length).toBe(1);
    const turnErrorRows = [
      ...container.querySelectorAll('[data-msg-source="turn_error"]'),
    ];
    expect(
      turnErrorRows.every(
        (row) => row.getAttribute('data-msg-retryable') === 'false',
      ),
    ).toBe(true);
    const retryBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="mock-retry-btn"]',
    );
    expect(retryBtn).not.toBeNull();
    await act(async () => {
      retryBtn!.click();
      await flush();
    });
    expect(submitPrompt).toHaveBeenCalledTimes(2);
    expect(submitPrompt).toHaveBeenLastCalledWith(
      's1',
      { text: 'Draft B' },
      expect.any(Object),
    );
  });
  it('R1-8: suppresses retry while another session owns an unconfirmed pending send', async () => {
    const summary = makeManagedSessionSummary('s1', {
      phase: 'failed',
      capabilities: { canSend: true, canCancel: false },
      failure: {
        code: 'model_request_timeout',
        message: 'Upstream model timed out',
      },
    });
    const provider = makeProvider(summary, {
      storageKey: 'test-v5-v6-pending-elsewhere',
      getTranscript: vi.fn().mockResolvedValue({
        ...makeManagedSessionTranscript('s1'),
        events: [
          {
            id: 1,
            sessionId: 's1',
            turnId: 't1',
            type: 'accepted',
            at: 1000,
            data: { prompt: [{ type: 'text', text: 'Retry when free' }] },
          },
          {
            id: 2,
            sessionId: 's1',
            turnId: 't1',
            type: 'failed',
            at: 2000,
            data: { message: 'Upstream model timed out' },
          },
        ],
      }),
    });
    const pendingKey = `qwen-managed-pending:${provider.storageKey}:${getManagedClientId(provider.storageKey)}`;
    window.sessionStorage.setItem(
      pendingKey,
      JSON.stringify({
        idempotencyKey: 'other-pending',
        text: 'Other session pending',
        queued: false,
        sessionId: 'other-session',
      }),
    );
    await renderManaged(root, provider);
    expect(
      container.querySelector('[data-testid="mock-retry-btn"]'),
    ).toBeNull();
    await act(async () => {
      hoisted.lastMessageListProps?.onRetryClick?.();
      await flush();
    });
    expect(provider.submitPrompt).not.toHaveBeenCalled();
  });
  it('R1-9: renders a reachable stop control when a decision card hides the composer', async () => {
    const pendingAction: ManagedAgentPendingAction = {
      actionId: 'act-card-stop',
      sessionId: 's1',
      turnId: 't-active',
      functionCallId: 'fc-card-stop',
      toolName: 'run_shell_command',
      inputRevision: 1,
      policyRevision: 'hosted-tool-approval/1',
      createdAt: Date.now() - 1000,
      expiresAt: Date.now() + 60_000,
      options: [
        { id: 'deny', label: 'Deny' },
        { id: 'allow', label: 'Allow once' },
      ],
    };
    const summary = makeRunningSummary('s1', {
      capabilities: { canSend: false, canCancel: true, actions: true },
    });
    const provider = makeProvider(summary, {
      storageKey: 'test-v5-v6-card-stop',
      actions: {
        listPending: vi.fn().mockResolvedValue([pendingAction]),
        respond: vi.fn().mockResolvedValue(undefined),
      },
    });
    await renderManaged(root, provider);
    const stopButtons = [...container.querySelectorAll('button')].filter(
      (button) => button.textContent === 'Cancel turn',
    );
    expect(stopButtons.length).toBe(1);
    expect(stopButtons[0]!.closest('[class*="composerHidden"]')).toBeNull();
    await act(async () => {
      stopButtons[0]!.click();
      await flush();
    });
    expect(provider.cancel).toHaveBeenCalledOnce();
  });
  it('R1-9/R1-13: attachment-only draft replaces the hidden composer stop with the footer Cancel turn', async () => {
    const summary = makeRunningSummary('s1');
    const provider = makeProvider(summary, {
      storageKey: 'test-v5-v6-attach-stop',
    });
    await renderManaged(root, provider);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="mock-composer-attach"]',
        )!
        .click();
      await flush(2);
    });
    expect(
      container.querySelectorAll('[data-testid="mock-composer-stop"]').length,
    ).toBe(0);
    const cancelButtons = [...container.querySelectorAll('button')].filter(
      (button) => button.textContent === 'Cancel turn',
    );
    expect(cancelButtons.length).toBe(1);
  });
  it('R1-13: non-touch typed draft shows exactly the footer Cancel turn as stop control', async () => {
    const summary = makeRunningSummary('s1');
    const provider = makeProvider(summary, {
      storageKey: 'test-v5-v6-typed-stop',
    });
    await renderManaged(root, provider);
    const input = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="mock-composer-input"]',
    )!;
    await typeComposer(input, 'Queued follow-up');
    expect(
      container.querySelectorAll('[data-testid="mock-composer-stop"]').length,
    ).toBe(0);
    const cancelButtons = [...container.querySelectorAll('button')].filter(
      (button) => button.textContent === 'Cancel turn',
    );
    expect(cancelButtons.length).toBe(1);
  });
  it('R1-7: coarse-pointer wide shell keeps the visualViewport inset even with the editor override', async () => {
    hoisted.coarsePointer = true;
    hoisted.touchComposer = false;
    const summary = makeManagedSessionSummary('s1');
    const provider = makeProvider(summary, {
      storageKey: 'test-v5-v6-coarse',
    });
    let vpHeight = 844;
    const listeners = new Map<string, Set<EventListener>>();
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: {
        get height() {
          return vpHeight;
        },
        get width() {
          return 834;
        },
        get offsetTop() {
          return 0;
        },
        get offsetLeft() {
          return 0;
        },
        get pageTop() {
          return 0;
        },
        get pageLeft() {
          return 0;
        },
        get scale() {
          return 1;
        },
        addEventListener(type: string, fn: EventListener) {
          const s = listeners.get(type) ?? new Set();
          s.add(fn);
          listeners.set(type, s);
        },
        removeEventListener(type: string, fn: EventListener) {
          listeners.get(type)?.delete(fn);
        },
      },
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 844,
      left: 0,
      right: 834,
      width: 834,
      height: 844,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    await act(async () => {
      root.render(
        <ManagedAgentWebShell
          managedAgentProvider={provider}
          sessionId="s1"
          language="en"
        />,
      );
      await flush();
    });
    const shellRoot = container.querySelector<HTMLElement>(
      '[data-web-shell-root]',
    )!;
    expect(shellRoot.hasAttribute('data-compact-sidebar')).toBe(false);
    await act(async () => {
      vpHeight = 437.5;
      for (const listener of listeners.get('resize') ?? []) {
        listener(new Event('resize'));
      }
      await flush(2);
    });
    expect(
      shellRoot.style.getPropertyValue(
        '--web-shell-visual-viewport-inset-bottom',
      ),
    ).toBe('406.5px');
    expect(shellRoot.hasAttribute('data-visual-viewport-occluded')).toBe(true);
  });
  it('R1-11: task cancel live status stays mounted outside the hideable standalone meta row', async () => {
    const summary = makeRunningSummary('s1');
    const provider = makeProvider(summary, {
      storageKey: 'test-v5-v6-task-status',
      tasks: {
        list: vi.fn().mockResolvedValue({ data: [], hasMore: false }),
        get: vi.fn(),
        listEvents: vi.fn(),
        cancel: {
          submit: vi.fn(),
          query: vi.fn().mockResolvedValue({
            operationId: 'op-task-1',
            sessionId: 's1',
            taskId: 'task-1',
            type: 'task_cancel',
            status: 'failed',
            failureCode: 'task_forbidden',
          }),
        },
      },
    });
    const cancelKey = `qwen-managed-task-cancel:${JSON.stringify([provider.storageKey, 's1'])}`;
    window.sessionStorage.setItem(
      cancelKey,
      JSON.stringify({
        'task-1': {
          sessionId: 's1',
          taskId: 'task-1',
          idempotencyKey: 'idem-task-1',
          operationId: 'op-task-1',
          accepted: false,
        },
      }),
    );
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            managedAgentProvider={provider}
            sessionId="s1"
            onSelectSession={vi.fn()}
          />
        </I18nProvider>,
      );
      await flush(8);
    });
    const statusSpans = [
      ...container.querySelectorAll('[role="status"]'),
    ].filter((span) => span.textContent === 'Cancellation request failed.');
    expect(statusSpans.length).toBeGreaterThan(0);
    expect(
      statusSpans.every(
        (span) => span.closest('[data-testid="chat-context-header"]') === null,
      ),
    ).toBe(true);
  });
  it('R2-1: standalone renders exactly one right-panel open button in the header actions', async () => {
    const summary = makeRunningSummary('s1');
    const provider = makeProvider(summary, {
      storageKey: 'test-v5-v6-rightpanel',
    });
    await renderManaged(root, provider);
    const rightPanelButtons = [
      ...container.querySelectorAll('button[aria-label="Toggle right panel"]'),
    ];
    expect(rightPanelButtons.length).toBe(1);
    expect(
      rightPanelButtons[0]!.closest('[data-testid="chat-context-header"]'),
    ).not.toBeNull();
  });
  it('R2-2: hidden-composer fallback and header stop stay mutually exclusive when an approval is active', async () => {
    const pendingAction: ManagedAgentPendingAction = {
      actionId: 'act-ws-stop',
      sessionId: 's1',
      turnId: 't-active',
      functionCallId: 'fc-ws-stop',
      toolName: 'run_shell_command',
      inputRevision: 1,
      policyRevision: 'hosted-tool-approval/1',
      createdAt: Date.now() - 1000,
      expiresAt: Date.now() + 60_000,
      options: [
        { id: 'deny', label: 'Deny' },
        { id: 'allow', label: 'Allow once' },
      ],
    };
    const summary = makeRunningSummary('s1', {
      workspace: {
        workspaceId: 'ws-1',
        cwdRelative: 'packages/demo',
        state: 'ready',
      },
      capabilities: {
        canSend: false,
        canCancel: true,
        actions: true,
        workspaceTurns: false,
      },
    });
    const provider = makeProvider(summary, {
      storageKey: 'test-v5-v6-ws-stop',
      actions: {
        listPending: vi.fn().mockResolvedValue([pendingAction]),
        respond: vi.fn().mockResolvedValue(undefined),
      },
    });
    await renderManaged(root, provider);
    const cancelButtons = [...container.querySelectorAll('button')].filter(
      (button) => button.textContent === 'Cancel turn',
    );
    expect(cancelButtons.length).toBe(1);
  });
  it('R1-1b: rejected retry preserves an unrelated draft and retries the historical prompt', async () => {
    const summary = makeManagedSessionSummary('s1', {
      phase: 'failed',
      capabilities: { canSend: true, canCancel: false },
      failure: {
        code: 'model_request_timeout',
        message: 'Upstream model timed out',
      },
    });
    let rejectFirst!: (error: Error) => void;
    const submitPrompt = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockResolvedValueOnce({ sessionId: 's1', turnId: 't-retry-2' });
    const provider = makeProvider(summary, {
      storageKey: 'test-v5-v6-reject-draft',
      submitPrompt,
      getTranscript: vi.fn().mockResolvedValue({
        ...makeManagedSessionTranscript('s1'),
        events: [
          {
            id: 1,
            sessionId: 's1',
            turnId: 't1',
            type: 'accepted',
            at: 1000,
            data: { prompt: [{ type: 'text', text: 'Turn one prompt' }] },
          },
          {
            id: 2,
            sessionId: 's1',
            turnId: 't1',
            type: 'failed',
            at: 2000,
            data: { message: 'Upstream model timed out' },
          },
        ],
      }),
    });
    await renderManaged(root, provider);
    const input = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="mock-composer-input"]',
    )!;
    await typeComposer(input, 'keep my draft');
    const firstRetry = container.querySelector<HTMLButtonElement>(
      '[data-testid="mock-retry-btn"]',
    )!;
    await act(async () => {
      firstRetry.click();
      await flush();
    });
    expect(submitPrompt).toHaveBeenNthCalledWith(
      1,
      's1',
      { text: 'Turn one prompt' },
      expect.any(Object),
    );
    // While the retry is in flight, its pending snapshot must not replace the
    // unrelated draft in the composer.
    expect(input.value).toBe('keep my draft');
    await act(async () => {
      rejectFirst(Object.assign(new Error('Rejected input'), { status: 400 }));
      await flush();
    });
    // The rejected retry resubmitted the historical prompt, so the unrelated
    // composer draft must survive the rejection-path restore untouched.
    expect(input.value).toBe('keep my draft');
    const secondRetry = container.querySelector<HTMLButtonElement>(
      '[data-testid="mock-retry-btn"]',
    );
    expect(secondRetry).not.toBeNull();
    await act(async () => {
      secondRetry!.click();
      await flush();
    });
    expect(submitPrompt).toHaveBeenCalledTimes(2);
    expect(submitPrompt).toHaveBeenLastCalledWith(
      's1',
      { text: 'Turn one prompt' },
      expect.any(Object),
    );
    expect(input.value).toBe('keep my draft');
  });
  it('keeps the draft while an ordinary managed submit is pending and clears it on success', async () => {
    let resolveSubmit!: (value: { sessionId: string; turnId: string }) => void;
    const provider = makeProvider(makeManagedSessionSummary('s1'), {
      submitPrompt: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveSubmit = resolve;
          }),
      ),
    });
    await renderManaged(root, provider);
    const input = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="mock-composer-input"]',
    )!;
    await typeComposer(input, 'hello');
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="mock-composer-send"]')!
        .click();
      await flush();
    });
    expect(provider.submitPrompt).toHaveBeenCalledTimes(1);
    expect(input.value).toBe('hello');
    await act(async () => {
      resolveSubmit({ sessionId: 's1', turnId: 't-ok' });
      await flush();
    });
    expect(input.value).toBe('');
  });
  it('R1-3a: a standing stoppedReason is never restamped as a retryable turn error', async () => {
    const summary = makeManagedSessionSummary('s1', {
      phase: 'failed',
      capabilities: { canSend: true, canCancel: false },
      // No summary.failure: the only failure text is the transcript-leg
      // standing verdict, which is transport state, not a failed Turn.
    });
    const provider = makeProvider(summary, {
      storageKey: 'test-v5-v6-stopped-reason',
      getTranscript: vi
        .fn()
        .mockResolvedValueOnce({
          ...makeManagedSessionTranscript('s1'),
          events: [
            {
              id: 1,
              sessionId: 's1',
              turnId: 't1',
              type: 'accepted',
              at: 1000,
              data: { prompt: [{ type: 'text', text: 'Original prompt' }] },
            },
          ],
          lastEventId: 1,
        })
        .mockRejectedValue(
          Object.assign(new Error('history pruned'), { status: 404 }),
        ),
      // The gap forces a resync whose definite 404 books the standing
      // transcript verdict while the bootstrapped prompt stays visible.
      subscribeEvents: vi.fn().mockImplementation(async function* () {
        yield { id: 2, sessionId: 's1', type: 'stream_gap', at: 3000 };
      }),
    });
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            managedAgentProvider={provider}
            sessionId="s1"
            onSelectSession={vi.fn()}
          />
        </I18nProvider>,
      );
      await flush(8);
    });
    const systemRows = [
      ...container.querySelectorAll('[data-msg-role="system"]'),
    ];
    expect(systemRows.some((row) => row.textContent === 'history pruned')).toBe(
      true,
    );
    expect(
      container.querySelector('[data-msg-source="turn_error"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="mock-retry-btn"]'),
    ).toBeNull();
    expect(
      container.querySelectorAll('[data-msg-retryable="true"]').length,
    ).toBe(0);
    const input = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="mock-composer-input"]',
    )!;
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'y',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await flush();
    });
    expect(provider.submitPrompt).not.toHaveBeenCalled();
  });
  it('R2-3: home header provides the only Cancel turn while an approval hides the composer', async () => {
    const pendingAction: ManagedAgentPendingAction = {
      actionId: 'act-home-stop',
      sessionId: 's1',
      turnId: 't-active',
      functionCallId: 'fc-home-stop',
      toolName: 'run_shell_command',
      inputRevision: 1,
      policyRevision: 'hosted-tool-approval/1',
      createdAt: Date.now() - 1000,
      expiresAt: Date.now() + 60_000,
      options: [
        { id: 'deny', label: 'Deny' },
        { id: 'allow', label: 'Allow once' },
      ],
    };
    const summary = makeRunningSummary('s1', {
      capabilities: { canSend: false, canCancel: true, actions: true },
    });
    const provider = makeProvider(summary, {
      storageKey: 'test-v5-v6-home-stop',
      actions: {
        listPending: vi.fn().mockResolvedValue([pendingAction]),
        respond: vi.fn().mockResolvedValue(undefined),
      },
    });
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            managedAgentProvider={provider}
            sessionId="s1"
            hostSessionOnly
            onSelectSession={vi.fn()}
          />
        </I18nProvider>,
      );
      await flush();
    });
    const stopButtons = [...container.querySelectorAll('button')].filter(
      (button) => button.textContent === 'Cancel turn',
    );
    expect(stopButtons.length).toBe(1);
    await act(async () => {
      stopButtons[0]!.click();
      await flush();
    });
    expect(provider.cancel).toHaveBeenCalledOnce();
  });
  it('renders the Managed header phase badge shrinkable and truncated inside chat-header-location', async () => {
    const summary = makeRunningSummary('s-badge', {
      title: 'Very Long Managed Session Title For Header Overlap Check',
      lifecycleStatus: 'archived',
    });
    const provider = makeProvider(summary, {
      storageKey: 'test-v5-v6-header-badge',
    });
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            managedAgentProvider={provider}
            sessionId="s-badge"
            hostSessionOnly
            onSelectSession={vi.fn()}
          />
        </I18nProvider>,
      );
      await flush();
    });
    const locationSlot = container.querySelector(
      '[data-testid="chat-header-location"]',
    );
    expect(locationSlot).not.toBeNull();
    const badge = locationSlot?.querySelector('[data-slot="badge"]');
    expect(badge).not.toBeNull();
    const badgeTokens = badge?.className.split(/\s+/) ?? [];
    expect(badgeTokens).toContain('min-w-0');
    expect(badgeTokens).toContain('max-w-full');
    expect(badgeTokens).toContain('shrink');
    expect(badgeTokens).not.toContain('shrink-0');
    const textNode = badge?.querySelector('.truncate');
    expect(textNode).not.toBeNull();
    expect(textNode?.textContent).toBe(
      'Thinking / responding · Archived · read only',
    );
    expect(badge?.getAttribute('title')).toBe(textNode?.textContent);
  });
  it('surfaces managed composer notices as visible status text', async () => {
    const provider = makeProvider(makeManagedSessionSummary('s1'));
    await renderManaged(root, provider);
    act(() =>
      hoisted.lastChatEditorProps?.onImageIngestionNotice?.(
        'warning',
        'Up to 10 quotes',
      ),
    );
    expect(container.textContent).toContain('Up to 10 quotes');
  });
  it('restores the pending draft snapshot on mount and clears it after retry', async () => {
    const provider = makeProvider(makeManagedSessionSummary('s1'), {
      storageKey: 'test-v5-v6-pending-snapshot',
    });
    const pendingKey = `qwen-managed-pending:${provider.storageKey}:${getManagedClientId(provider.storageKey)}`;
    sessionStorage.setItem(
      pendingKey,
      JSON.stringify({
        idempotencyKey: 'p',
        text: 'Pending body',
        draftText: 'Pending body',
        draftQuotes: [],
        sessionId: 's1',
      }),
    );
    await renderManaged(root, provider);
    const input = () =>
      container.querySelector<HTMLTextAreaElement>(
        '[data-testid="mock-composer-input"]',
      )?.value;
    expect(input()).toBe('Pending body');
    await act(async () => {
      hoisted.lastMessageListProps?.onRetryClick?.();
      await flush();
    });
    expect(provider.submitPrompt).toHaveBeenCalledWith(
      's1',
      { text: 'Pending body' },
      expect.any(Object),
    );
    expect(input()).toBe('');
  });
  it('keeps a refreshed historical retry on its own prompt even with a slash draft', async () => {
    const summary = makeManagedSessionSummary('s1', {
      phase: 'failed',
      capabilities: { canSend: true, canCancel: false },
      failure: {
        code: 'model_request_timeout',
        message: 'Upstream model timed out',
      },
    });
    const submitPrompt = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('Unconfirmed'), { status: 503 }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error('Rejected input'), { status: 400 }),
      )
      .mockResolvedValueOnce({ sessionId: 's1', turnId: 't-retry-3' });
    const provider = makeProvider(summary, {
      storageKey: 'test-v5-v6-refreshed-retry',
      submitPrompt,
      getTranscript: vi.fn().mockResolvedValue({
        ...makeManagedSessionTranscript('s1'),
        events: [
          {
            id: 1,
            sessionId: 's1',
            turnId: 't1',
            type: 'accepted',
            at: 1000,
            data: { prompt: [{ type: 'text', text: '/btw Turn one prompt' }] },
          },
          {
            id: 2,
            sessionId: 's1',
            turnId: 't1',
            type: 'failed',
            at: 2000,
            data: { message: 'Upstream model timed out' },
          },
        ],
      }),
    });
    await renderManaged(root, provider);
    const input = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="mock-composer-input"]',
    )!;
    await typeComposer(input, '/btw keep my draft');
    const retryBtn = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-testid="mock-retry-btn"]',
      )!;
    await act(async () => {
      retryBtn().click();
      await flush();
    });
    expect(submitPrompt).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    root = createRoot(container);
    await renderManaged(root, provider);
    for (let attempt = 2; attempt <= 3; attempt += 1) {
      await act(async () => {
        retryBtn().click();
        await flush();
      });
      expect(submitPrompt).toHaveBeenCalledTimes(attempt);
      expect(submitPrompt).toHaveBeenLastCalledWith(
        's1',
        { text: '/btw Turn one prompt' },
        expect.any(Object),
      );
    }
    expect(
      container.querySelector<HTMLTextAreaElement>(
        '[data-testid="mock-composer-input"]',
      )?.value,
    ).toBe('/btw keep my draft');
  });
});
