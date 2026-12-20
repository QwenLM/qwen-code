// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedSessionsPage } from './ManagedSessionsPage';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';

vi.mock('../ChatEditor', () => ({ ChatEditor: () => null }));
vi.mock('../MessageList', () => ({ MessageList: () => null }));

function summary(
  extra: Partial<ManagedAgentSessionSummary> = {},
): ManagedAgentSessionSummary {
  return {
    sessionId: 's1',
    activeTurnId: 'p1',
    title: 'Task s1',
    createdAt: 10,
    updatedAt: 20,
    admittedAt: 10,
    phase: 'completed',
    runtimeReady: true,
    runtimeState: 'ready',
    capabilities: { canSend: true, canCancel: false, modelChange: true },
    modelSelection: { modelId: 'B', revision: 2 },
    ...extra,
  };
}

function modelChangeEvent(
  revision: number,
  modelId: string,
): ManagedAgentSessionEvent {
  return {
    id: revision,
    at: 1_700_000_000_000 + revision * 1000,
    sessionId: 's1',
    turnId: 'p1',
    type: 'context_changed',
    data: { modelChanged: true, modelId, revision },
  } as unknown as ManagedAgentSessionEvent;
}

function reactOnClick(element: Element): (() => void) | undefined {
  const key = Object.keys(element).find((name) =>
    name.startsWith('__reactProps'),
  );
  if (!key) return undefined;
  const props = (
    element as unknown as Record<string, { onClick?: () => void }>
  )[key];
  return props?.onClick;
}

async function flush() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

describe('ManagedSessionsPage model history', () => {
  let container: HTMLDivElement;
  let root: Root;
  let provider: ManagedAgentProvider;
  let session: ManagedAgentSessionSummary;

  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    session = summary();
    provider = {
      storageKey: 'managed-model-history',
      canCancel: false,
      listSessions: vi.fn().mockResolvedValue({ sessions: [] }),
      getSession: vi.fn(async () => session),
      getTranscript: vi.fn().mockResolvedValue({
        events: [modelChangeEvent(1, 'A'), modelChangeEvent(2, 'B')],
        lastEventId: 2,
      }),
      subscribeEvents: vi.fn(async function* (
        _id: string,
        options: { signal: AbortSignal },
      ) {
        await new Promise<void>((resolve) => {
          if (options.signal.aborted) resolve();
          else
            options.signal.addEventListener('abort', () => resolve(), {
              once: true,
            });
        });
        yield* [];
      }),
      createSession: vi.fn(),
      submitPrompt: vi.fn(),
      cancel: vi.fn(),
      queryCancelOperation: vi.fn(),
      modelChange: {
        queryOptions: vi.fn(async () => ({
          supported: true,
          modelSelection: session.modelSelection ?? { revision: 0 },
          models: [
            { modelId: 'A', label: 'Published A' },
            { modelId: 'B', label: 'Published B' },
          ],
        })),
        submit: vi.fn(async (sessionId, request) => ({
          sessionId,
          modelSelection: {
            modelId: request.modelId,
            revision: request.expectedRevision + 1,
          },
          replayed: false,
        })),
      },
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function render() {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            sessionId="s1"
            onSelectSession={vi.fn()}
            managedAgentProvider={provider}
            interactive
          />
        </I18nProvider>,
      );
      await flush();
    });
  }

  it('renders Managed model history and routes switch-back through modelChange.submit', async () => {
    await render();
    const history = container.querySelector(
      '[data-testid="session-model-history"]',
    );
    expect(history?.textContent).toContain('Published A → Published B');
    const back = history!.querySelectorAll('button')[1] as HTMLButtonElement;
    expect(back.disabled).toBe(false);
    await act(async () => {
      back.click();
      await flush();
    });
    expect(provider.modelChange!.submit).toHaveBeenCalledWith(
      's1',
      { modelId: 'A', expectedRevision: 2 },
      expect.anything(),
    );
  });

  it.each(['approval', 'compression'] as const)(
    'blocks Managed model history switch-back while %s is pending',
    async (kind) => {
      session = summary({
        capabilities: {
          canSend: true,
          canCancel: false,
          modelChange: true,
          ...(kind === 'approval'
            ? { approvalModeChange: true }
            : { contextCompression: true }),
        },
      });
      if (kind === 'approval') {
        provider.approvalChange = {
          queryOptions: vi.fn(async () => ({
            supported: true,
            approvalMode: 'default',
            approvalRevision: 0,
            availableApprovalModes: ['default', 'yolo'],
            planModeSupported: true,
          })),
          submit: vi.fn(),
        };
        sessionStorage.setItem(
          `qwen-managed-approval:${provider.storageKey}:s1`,
          JSON.stringify({
            sessionId: 's1',
            approvalMode: 'default',
            expectedRevision: 0,
            idempotencyKey: 'intent-1',
            requestId: 'request-1',
          }),
        );
      } else {
        provider.contextCompression = { submit: vi.fn(), query: vi.fn() };
        sessionStorage.setItem(
          `qwen-managed-compression:${provider.storageKey}:s1`,
          JSON.stringify({ sessionId: 's1', operationId: 'op-1' }),
        );
      }
      await render();
      const history = container.querySelector(
        '[data-testid="session-model-history"]',
      );
      const back = history!.querySelectorAll('button')[1] as HTMLButtonElement;
      expect(back.disabled).toBe(true);
      const click = reactOnClick(back);
      expect(click).toBeTypeOf('function');
      await act(async () => {
        click?.();
        await flush();
      });
      expect(provider.modelChange!.submit).not.toHaveBeenCalled();
    },
  );
});
