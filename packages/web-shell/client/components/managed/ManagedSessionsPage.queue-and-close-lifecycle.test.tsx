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
  ManagedLifecycleOperation,
} from './managed-agent-provider';

vi.mock('../ChatEditor', () => ({
  ChatEditor: forwardRef(
    (
      props: ComponentProps<(typeof import('../ChatEditor'))['ChatEditor']>,
      _ref,
    ) => (
      <div
        data-testid="mock-chat-editor"
        data-disabled={props.disabled ? 'true' : 'false'}
      />
    ),
  ),
}));

import { ManagedSessionsPage } from './ManagedSessionsPage';

const CLOSED_EXPLANATION =
  'The original Session is closed. Review the retained records, or continue in a new Session.';

function makeSummary(
  extra: Partial<ManagedAgentSessionSummary> = {},
): ManagedAgentSessionSummary {
  return {
    sessionId: 's1',
    activeTurnId: 'p1',
    title: 'External workspace test session',
    createdAt: 10,
    updatedAt: 20,
    admittedAt: 10,
    lastSequence: 2,
    phase: 'cancelled',
    runtimeReady: true,
    runtimeState: 'ready',
    lifecycleStatus: 'active',
    capabilities: {
      canSend: true,
      canCancel: false,
      sessionClose: true,
    },
    ...extra,
  };
}

function nonActiveRecovery(): NonNullable<
  ManagedAgentSessionSummary['recovery']
> {
  return {
    state: 'operator_required',
    reasonCode: 'session_not_active',
    turnId: 'p1',
    nextTurnAllowed: false,
    actions: {
      recheck: false,
      cancel: false,
      continueInNewSession: true,
    },
  };
}

function lifecycleOp(
  status: ManagedLifecycleOperation['status'],
  failureCode?: string,
  operationId = 'op-close-1',
): ManagedLifecycleOperation {
  return {
    operationId,
    sessionId: 's1',
    type: 'close',
    status,
    admissionStage: 'java_durable',
    deliveryState: status === 'completed' ? 'confirmed' : 'pending',
    replayed: false,
    ...(failureCode ? { failureCode } : {}),
  };
}

async function flush(rounds = 10) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

describe('ManagedSessionsPage cancelled queue and close lifecycle consistency', () => {
  let root: Root;
  let container: HTMLDivElement;
  let portal: HTMLDivElement;

  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    localStorage.clear();
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    portal = document.createElement('div');
    document.body.append(container, portal);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    portal.remove();
    vi.useRealTimers();
  });

  async function renderPage(
    provider: ManagedAgentProvider,
    options?: { navigationTarget?: HTMLElement | null },
  ) {
    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <ManagedSessionsPage
              sessionId="s1"
              onSelectSession={vi.fn()}
              managedAgentProvider={provider}
              navigationTarget={options?.navigationTarget}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
      await flush();
    });
  }

  function makeProvider(
    getSummary: () => ManagedAgentSessionSummary,
    overrides: Partial<ManagedAgentProvider> = {},
  ): ManagedAgentProvider {
    return {
      storageKey: 'managed-queue-close-consistency-test',
      canCancel: true,
      listSessions: vi.fn(async () => ({ sessions: [getSummary()] })),
      getSession: vi.fn(async () => getSummary()),
      getTranscript: vi.fn().mockResolvedValue({ events: [], lastEventId: 2 }),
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

  it('distinguishes an empty paused queue after cancel from queued messages and preserves resume control', async () => {
    let queueSnapshot: {
      paused: boolean;
      messages: Array<{
        id: string;
        sequence: number;
        revision: number;
        state: 'queued';
        input: Array<{ type: 'text'; text: string }>;
      }>;
    } = { paused: true, messages: [] };
    const command = vi.fn(async () => {
      queueSnapshot = { paused: false, messages: [] };
      return queueSnapshot;
    });
    const summary = makeSummary({ phase: 'cancelled' });
    const provider = makeProvider(() => summary, {
      userMessages: {
        query: vi.fn(async () => queueSnapshot),
        command,
      },
    });

    await renderPage(provider, { navigationTarget: null });

    const queue = container.querySelector<HTMLElement>(
      'section[data-web-shell-queued-prompts]',
    );
    expect(queue).not.toBeNull();
    expect(queue?.textContent).toContain('Message queue · Paused');
    expect(queue?.textContent).toContain(
      'No messages queued. New messages will stay paused in the queue until you resume it.',
    );
    expect(queue?.textContent).not.toContain('Continue sending');

    const resumeBtn = [...queue!.querySelectorAll('button')].find(
      (btn) => btn.textContent === 'Resume queue',
    );
    expect(resumeBtn).toBeDefined();
    await act(async () => {
      resumeBtn!.click();
      await flush();
    });
    expect(command).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ action: 'resume' }),
      expect.anything(),
    );
    expect(
      container.querySelector('section[data-web-shell-queued-prompts]'),
    ).toBeNull();
  });

  it.each([
    { label: 'standalone', navigationTarget: undefined },
    {
      label: 'combined host-home (navigationTarget=null)',
      navigationTarget: null,
    },
  ])(
    'keeps closing, failed close with workspace_busy, reload, retry, and confirmed closed distinct in $label',
    async ({ navigationTarget }) => {
      let currentSummary = makeSummary({
        lifecycleStatus: 'closing',
        capabilities: { canSend: false, canCancel: false, sessionClose: true },
        recovery: nonActiveRecovery(),
        lifecycleOperation: {
          operationId: 'op-close-1',
          type: 'close',
          status: 'running',
        },
      });
      const submit =
        vi.fn<NonNullable<ManagedAgentProvider['lifecycle']>['submit']>();
      const query = vi
        .fn<NonNullable<ManagedAgentProvider['lifecycle']>['query']>()
        .mockResolvedValue(lifecycleOp('running'));
      const provider = makeProvider(() => currentSummary, {
        userMessages: {
          query: vi.fn().mockResolvedValue({ paused: true, messages: [] }),
          command: vi.fn(),
        },
        lifecycle: {
          submit,
          query,
          unarchive: vi.fn(),
        },
      });

      // 1. Pending close: header shows Closing, conversation pane shows closing notice,
      // transcript must NOT claim closed, and empty paused queue banner stays hidden.
      await renderPage(provider, { navigationTarget });

      const pane = () =>
        container.querySelector<HTMLElement>(
          'section[aria-label="Managed conversation"]',
        )!;
      expect(pane().textContent).toContain('Closing');
      expect(pane().textContent).toContain(
        'Closing this session… New messages are disabled until closing is confirmed.',
      );
      expect(pane().textContent).not.toContain(CLOSED_EXPLANATION);
      expect(
        container.querySelector('section[data-web-shell-queued-prompts]'),
      ).toBeNull();

      // 2. Failed close (workspace_busy): reload with fresh storage AND same-tab storage
      // must show Close failed + workspace_busy + Retry operation, and still NOT claim closed.
      currentSummary = makeSummary({
        lifecycleStatus: 'closing',
        capabilities: { canSend: false, canCancel: false, sessionClose: true },
        recovery: nonActiveRecovery(),
        lifecycleOperation: {
          operationId: 'op-close-1',
          type: 'close',
          status: 'failed',
          failureCode: 'workspace_busy',
        },
      });
      await act(async () => root.unmount());
      sessionStorage.clear();
      root = createRoot(container);
      await renderPage(provider, { navigationTarget });

      const assertFailedClose = () => {
        const banner = pane().querySelector<HTMLElement>(
          '[data-managed-lifecycle-status="failed"]',
        );
        expect(banner).not.toBeNull();
        expect(banner?.getAttribute('role')).toBe('alert');
        expect(pane().textContent).toContain('Close failed');
        expect(banner?.textContent).toContain(
          'Closing this session failed. The session is not closed yet.',
        );
        expect(banner?.textContent).toContain('workspace_busy');
        expect(pane().textContent).not.toContain(CLOSED_EXPLANATION);
        const retryBtn = [...banner!.querySelectorAll('button')].find(
          (btn) => btn.textContent === 'Retry operation',
        );
        expect(retryBtn).toBeDefined();
        return retryBtn!;
      };
      assertFailedClose();

      // Same-tab reload (sessionStorage retained) must show the exact same failed-close UI.
      await act(async () => root.unmount());
      root = createRoot(container);
      await renderPage(provider, { navigationTarget });
      const retryBtn = assertFailedClose();

      // 3. Explicit retry completes -> server confirms closed -> now transcript shows closed.
      submit.mockImplementationOnce(async () => {
        currentSummary = makeSummary({
          lifecycleStatus: 'closed',
          capabilities: {
            canSend: false,
            canCancel: false,
            sessionArchive: true,
          },
          recovery: nonActiveRecovery(),
          lifecycleOperation: undefined,
        });
        return lifecycleOp('completed', undefined, 'op-close-2');
      });
      await act(async () => {
        retryBtn.click();
        await flush(16);
      });

      expect(submit).toHaveBeenCalledWith(
        'close',
        's1',
        expect.objectContaining({ idempotencyKey: expect.any(String) }),
      );
      expect(
        pane().querySelector('[data-managed-lifecycle-status]'),
      ).toBeNull();
      expect(pane().textContent).toContain('Closed · read only');
      expect(pane().textContent).toContain(CLOSED_EXPLANATION);

      // 4. Reload after confirmed close produces the exact same closed state.
      await act(async () => root.unmount());
      root = createRoot(container);
      await renderPage(provider, { navigationTarget });
      expect(
        pane().querySelector('[data-managed-lifecycle-status]'),
      ).toBeNull();
      expect(pane().textContent).toContain('Closed · read only');
      expect(pane().textContent).toContain(CLOSED_EXPLANATION);
    },
  );

  it.each(['recovery_blocked', 'failed'] as const)(
    'lets a close that is %s continue after the owner confirms the lost Worker',
    async (status) => {
      const closing = (offered: boolean) =>
        makeSummary({
          lifecycleStatus: 'closing',
          capabilities: {
            canSend: false,
            canCancel: false,
            sessionClose: true,
          },
          recovery: {
            ...nonActiveRecovery(),
            actions: {
              ...nonActiveRecovery().actions,
              confirmReattach: offered,
            },
          },
          lifecycleOperation: {
            operationId: 'op-close-1',
            type: 'close',
            status,
            failureCode: 'workspace_close_identity_unverified',
          },
        });
      let currentSummary = closing(true);
      const submit = vi
        .fn<NonNullable<ManagedAgentProvider['lifecycle']>['submit']>()
        .mockResolvedValue(lifecycleOp('running', undefined, 'op-close-2'));
      const confirmReattach = vi.fn(async () => {
        currentSummary = closing(false);
        return {
          sessionId: 's1',
          state: 'reattached' as const,
          clearedBindingIds: ['binding-1'],
          replayed: false,
        };
      });
      const provider = makeProvider(() => currentSummary, {
        lifecycle: {
          submit,
          query: vi
            .fn()
            .mockResolvedValue(
              lifecycleOp(status, 'workspace_close_identity_unverified'),
            ),
          unarchive: vi.fn(),
        },
        recovery: {
          query: vi.fn(async () => currentSummary.recovery!),
          recheck: vi.fn(),
          confirmReattach,
        },
      });
      await renderPage(provider);

      const trigger = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-external-reattach-trigger]',
      )!;
      expect(trigger.textContent).toBe('Confirm device restart');
      await act(async () => trigger.click());
      expect(submit).not.toHaveBeenCalled();
      const confirm = portal.querySelector<HTMLButtonElement>(
        '[data-web-shell-external-reattach-confirm]',
      )!;
      expect(confirm.textContent).toBe('Confirm and continue');
      await act(async () => {
        confirm.click();
        await flush(20);
      });

      expect(confirmReattach).toHaveBeenCalledTimes(1);
      expect(submit).toHaveBeenCalledTimes(status === 'failed' ? 1 : 0);
      expect(
        container.querySelector('[data-web-shell-external-reattach-success]')
          ?.textContent,
      ).toContain('The Session now finishes closing');
      expect(
        container.querySelector('[data-web-shell-external-reattach-trigger]'),
      ).toBeNull();
    },
  );
});
