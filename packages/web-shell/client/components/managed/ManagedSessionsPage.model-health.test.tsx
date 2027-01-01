// @vitest-environment jsdom

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ModelHealthEnabledContext } from '../../ModelHealthEnabledContext';
import type { WebShellModelRouteHealth } from '../model-health';
import { ManagedSessionsPage } from './ManagedSessionsPage';
import type {
  ManagedAgentProvider,
  ManagedModelHealthSnapshot,
} from './managed-agent-provider';

interface CapturedEditorProps {
  modelHealthById?: ReadonlyMap<string, WebShellModelRouteHealth>;
  onRefreshModelHealth?: () => void;
}

const capturedEditorProps: CapturedEditorProps[] = [];

vi.mock('../ChatEditor', () => ({
  ChatEditor: (props: CapturedEditorProps) => {
    capturedEditorProps.push(props);
    return <div data-testid="mock-chat-editor" />;
  },
}));
vi.mock('../MessageList', () => ({ MessageList: () => null }));

const SAMPLE_SNAPSHOT: ManagedModelHealthSnapshot = {
  v: 1,
  generatedAt: 1_750_000_000_000,
  windowMs: 900_000,
  activeSessionWindowMs: 300_000,
  routes: [
    {
      routeKey: 'qwen3-coder-plus',
      authType: 'managed',
      modelId: 'qwen3-coder-plus',
      source: 'local',
      status: 'healthy',
      outputTokensPerSec: 96.4,
      ttftP50Ms: 380,
      errorRate: 0,
      requests: 8,
      errors: 0,
      retries: 0,
      consecutiveErrors: 0,
      sampleCount: 8,
      activeSessions: 2,
      updatedAt: 1_749_999_995_000,
    },
  ],
};

describe('ManagedSessionsPage model health wiring', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    capturedEditorProps.length = 0;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  function createProvider(queryModelHealth = vi.fn()) {
    const provider: ManagedAgentProvider = {
      storageKey: 'managed-model-health-test',
      canCancel: true,
      modelHealth: {
        query: queryModelHealth,
      },
      listSessions: vi.fn().mockResolvedValue({ sessions: [] }),
      getSession: vi.fn().mockResolvedValue({
        sessionId: 's1',
        phase: 'completed',
        modelId: 'qwen3-coder-plus',
        capabilities: { canSend: true, canCancel: false },
      }),
      getTranscript: vi.fn().mockResolvedValue({ events: [], lastEventId: 0 }),
      subscribeEvents: vi.fn().mockReturnValue(() => {}),
      createSession: vi.fn(),
      submitPrompt: vi.fn(),
      cancel: vi.fn(),
      queryCancelOperation: vi.fn(),
    };
    return provider;
  }

  async function renderPage(
    contextEnabled: boolean,
    provider: ManagedAgentProvider,
    props?: Partial<ComponentProps<typeof ManagedSessionsPage>>,
  ) {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ModelHealthEnabledContext.Provider value={contextEnabled}>
            <ManagedSessionsPage
              managedAgentProvider={provider}
              onSelectSession={vi.fn()}
              sessionId="s1"
              {...props}
            />
          </ModelHealthEnabledContext.Provider>
        </I18nProvider>,
      );
    });
  }

  it('sends no requests when ModelHealthEnabledContext is false', async () => {
    const query = vi.fn().mockResolvedValue(SAMPLE_SNAPSHOT);
    const provider = createProvider(query);

    await renderPage(false, provider);
    const latestProps = capturedEditorProps.at(-1);
    expect(latestProps).toBeDefined();
    expect(latestProps?.modelHealthById?.size).toBe(0);

    await act(async () => {
      latestProps?.onRefreshModelHealth?.();
    });
    expect(query).not.toHaveBeenCalled();
    expect(capturedEditorProps.at(-1)?.modelHealthById?.size).toBe(0);
  });

  it('fetches on demand when onRefreshModelHealth fires and passes mapped routes to ChatEditor', async () => {
    const query = vi.fn().mockResolvedValue(SAMPLE_SNAPSHOT);
    const provider = createProvider(query);

    await renderPage(true, provider);
    // Passive before model picker opens
    expect(query).not.toHaveBeenCalled();
    const initialProps = capturedEditorProps.at(-1);
    expect(initialProps?.onRefreshModelHealth).toBeTypeOf('function');

    await act(async () => {
      await initialProps?.onRefreshModelHealth?.();
    });

    expect(query).toHaveBeenCalledTimes(1);
    const updatedProps = capturedEditorProps.at(-1);
    expect(
      updatedProps?.modelHealthById?.get('qwen3-coder-plus'),
    ).toMatchObject({
      status: 'healthy',
      outputTokensPerSec: 96.4,
      ttftP50Ms: 380,
      activeSessions: 2,
    });
  });

  it('scopes the model health query to the bound workspace', async () => {
    const query = vi.fn().mockResolvedValue(SAMPLE_SNAPSHOT);
    const provider = createProvider(query);

    await renderPage(true, provider, { workspaceId: 'ws-bound' });
    const initialProps = capturedEditorProps.at(-1);
    expect(initialProps?.onRefreshModelHealth).toBeTypeOf('function');

    await act(async () => {
      await initialProps?.onRefreshModelHealth?.();
    });

    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(
      { workspaceId: 'ws-bound' },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it('prefers the session workspace over the page workspace for model health queries', async () => {
    const query = vi.fn().mockResolvedValue(SAMPLE_SNAPSHOT);
    const provider = createProvider(query);
    provider.getSession = vi.fn().mockResolvedValue({
      sessionId: 's1',
      phase: 'completed',
      modelId: 'qwen3-coder-plus',
      capabilities: { canSend: true, canCancel: false, workspaceTurns: true },
      workspace: { workspaceId: 'ws-session', cwdRelative: '.' },
    });

    await renderPage(true, provider, { workspaceId: 'ws-bound' });
    await act(async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    const initialProps = capturedEditorProps.at(-1);
    expect(initialProps?.onRefreshModelHealth).toBeTypeOf('function');

    await act(async () => {
      await initialProps?.onRefreshModelHealth?.();
    });

    expect(provider.getSession).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(
      { workspaceId: 'ws-session' },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it('forwards modelHealthById and onRefreshModelHealth through WorkspaceBindingCreator for new sessions', async () => {
    const query = vi.fn().mockResolvedValue(SAMPLE_SNAPSHOT);
    const provider: ManagedAgentProvider = {
      ...createProvider(query),
      workspaceBinding: {
        agentId: 'qwen-code',
        list: vi.fn().mockResolvedValue({
          data: [
            {
              workspaceId: 'ws-a',
              displayName: 'Project A',
              state: 'active',
              canCreateSession: true,
            },
          ],
          supported: true,
          artifactLibrary: false,
        }),
        get: vi.fn(),
        createEmpty: vi.fn(),
        createSession: vi.fn(),
      },
    };

    await renderPage(true, provider, { sessionId: undefined });
    expect(
      container.querySelector('[data-managed-standard-chat]'),
    ).not.toBeNull();
    const creatorEditorProps = capturedEditorProps.at(-1);
    expect(creatorEditorProps?.onRefreshModelHealth).toBeTypeOf('function');
    expect(creatorEditorProps?.modelHealthById?.size).toBe(0);

    await act(async () => {
      await creatorEditorProps?.onRefreshModelHealth?.();
    });

    expect(query).toHaveBeenCalledTimes(1);
    expect(
      capturedEditorProps.at(-1)?.modelHealthById?.get('qwen3-coder-plus'),
    ).toMatchObject({
      status: 'healthy',
      outputTokensPerSec: 96.4,
      ttftP50Ms: 380,
    });
  });
});
