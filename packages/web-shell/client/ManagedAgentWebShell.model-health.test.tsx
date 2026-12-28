// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebShellModelRouteHealth } from './components/model-health';
import type {
  ManagedAgentProvider,
  ManagedModelHealthSnapshot,
} from './components/managed/managed-agent-provider';

interface CapturedEditorProps {
  modelHealthById?: ReadonlyMap<string, WebShellModelRouteHealth>;
  onRefreshModelHealth?: () => void | Promise<void>;
}

const capturedEditorProps: CapturedEditorProps[] = [];

vi.mock('./components/ChatEditor', () => ({
  ChatEditor: (props: CapturedEditorProps) => {
    capturedEditorProps.push(props);
    return <div data-testid="managed-host-chat-editor" />;
  },
}));

vi.mock('./components/MessageList', () => ({
  MessageList: () => <div data-testid="managed-host-message-list" />,
}));

import { ManagedAgentWebShell } from './ManagedAgentWebShell';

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
      outputTokensPerSec: 94.5,
      ttftP50Ms: 390,
      ttftP95Ms: 820,
      errorRate: 0,
      retryRate: 0,
      cacheReadRate: 0.65,
      requests: 8,
      errors: 0,
      retries: 0,
      consecutiveErrors: 0,
      sampleCount: 8,
      activeSessions: 2,
      updatedAt: 1_749_999_990_000,
    },
  ],
};

function createProvider(query: ReturnType<typeof vi.fn>): ManagedAgentProvider {
  return {
    storageKey: 'test-managed-host-model-health',
    canCancel: true,
    listSessions: vi.fn().mockResolvedValue({
      sessions: [],
    }),
    getSession: vi.fn().mockResolvedValue({
      sessionId: 'sess-host-1',
      phase: 'completed',
      modelId: 'qwen3-coder-plus',
      capabilities: { canSend: true, canCancel: false },
    }),
    getTranscript: vi.fn().mockResolvedValue({
      events: [],
      lastEventId: 0,
    }),
    subscribeEvents: vi.fn().mockReturnValue(() => {}),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
    modelHealth: {
      query,
    },
  };
}

describe('ManagedAgentWebShell showModelHealth entry wiring', () => {
  let container: HTMLDivElement;
  let root: Root;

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

  it('defaults to disabled and sends zero Managed model-health requests even when the picker opens', async () => {
    const query = vi.fn().mockResolvedValue(SAMPLE_SNAPSHOT);
    const provider = createProvider(query);

    await act(async () => {
      root.render(
        <ManagedAgentWebShell
          managedAgentProvider={provider}
          sessionId="sess-host-1"
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const latestProps = capturedEditorProps.at(-1);
    expect(latestProps).toBeDefined();
    await act(async () => {
      await latestProps?.onRefreshModelHealth?.();
    });

    expect(query).not.toHaveBeenCalled();
    expect(capturedEditorProps.at(-1)?.modelHealthById?.size).toBe(0);
  });

  it('stays passive on mount when showModelHealth={true} and queries once when the picker opens', async () => {
    const query = vi.fn().mockResolvedValue(SAMPLE_SNAPSHOT);
    const provider = createProvider(query);

    await act(async () => {
      root.render(
        <ManagedAgentWebShell
          managedAgentProvider={provider}
          sessionId="sess-host-1"
          showModelHealth={true}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Passive on mount: zero requests before user opens the model picker.
    expect(query).not.toHaveBeenCalled();

    const latestProps = capturedEditorProps.at(-1);
    expect(latestProps?.onRefreshModelHealth).toBeTypeOf('function');

    await act(async () => {
      await latestProps?.onRefreshModelHealth?.();
    });

    expect(query).toHaveBeenCalledTimes(1);
    expect(
      capturedEditorProps.at(-1)?.modelHealthById?.get('qwen3-coder-plus'),
    ).toMatchObject({
      status: 'healthy',
      outputTokensPerSec: 94.5,
      ttftP50Ms: 390,
      ttftP95Ms: 820,
      cacheReadRate: 0.65,
      activeSessions: 2,
    });
  });
});
