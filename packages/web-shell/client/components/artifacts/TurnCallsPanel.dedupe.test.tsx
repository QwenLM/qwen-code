// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import {
  DaemonClient,
  type DaemonSessionTurnIndexEntry,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';

const {
  transcript,
  connection,
  workspace,
  loadCalls,
  fileActions,
  navigation,
  navigationStore,
  prompt,
} = vi.hoisted(() => ({
  transcript: { blocks: [] as unknown[] },
  connection: {
    sessionId: undefined as string | undefined,
    workspaceCwd: '/workspace' as string | undefined,
  },
  workspace: { client: undefined as unknown },
  loadCalls: vi.fn(),
  fileActions: { stat: vi.fn() },
  prompt: { status: 'idle' },
  navigationStore: {
    refreshHead: vi.fn(),
    loadOrdinal: vi.fn(),
    listeners: new Set<() => void>(),
  },
  navigation: {
    mode: 'ready',
    error: undefined as { operation: string; message: string } | undefined,
    totalTurns: 0,
    indexPages: new Map<
      number,
      { snapshot?: string; turns: DaemonSessionTurnIndexEntry[] }
    >(),
    locations: new Map<
      string,
      { turnId: string; blockId: string; view: 'live' | 'historical' }
    >(),
    provisionalTurns: [] as Array<{
      promptId: string;
      provisionalId: string;
      blockId?: string;
      label: string;
    }>,
  },
}));

vi.mock('./loadTurnCalls', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./loadTurnCalls')>()),
  loadTurnCalls: loadCalls,
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async () => {
  const { useReducer, useEffect } = await import('react');
  return {
    useTranscriptBlocks: () => transcript.blocks,
    useWorkspace: () => ({ client: workspace.client, status: 'connected' }),
    useConnection: () => connection,
    usePromptStatus: () => prompt.status,
    useTurnNavigationState: () => {
      const [, update] = useReducer((n: number) => n + 1, 0);
      useEffect(() => {
        navigationStore.listeners.add(update);
        return () => {
          navigationStore.listeners.delete(update);
        };
      }, []);
      return {
        ...navigation,
        totalTurns: navigation.totalTurns,
        effectiveTurnCount: navigation.totalTurns,
      };
    },
    useTurnNavigationStore: () => navigationStore,
  };
});

vi.mock('../../utils/workspace-context.js', () => ({
  useOptionalWorkspaceRuntime: () => ({
    client: workspace.client,
    status: 'connected',
    actions: fileActions,
  }),
}));

vi.mock('./artifact-workspace-target.js', () => ({
  useArtifactWorkspaceTargetFromRuntime: () => ({ actions: fileActions }),
}));

vi.mock('./useArtifactWorkspaceTarget', () => ({
  useArtifactWorkspaceTarget: () => ({ actions: fileActions }),
}));

const { TurnCallsPanel } = await import('./TurnCallsPanel');

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;
const clients: DaemonClient[] = [];

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  for (const client of clients.splice(0)) client.dispose();
  connection.sessionId = undefined;
  connection.workspaceCwd = '/workspace';
  workspace.client = undefined;
  vi.clearAllMocks();
});

function render(ui: ReactNode) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(<I18nProvider language="en">{ui}</I18nProvider>);
  });
  return container;
}

function createRealClient(requests: string[]): DaemonClient {
  const client = new DaemonClient({
    baseUrl: 'http://daemon.test',
    fetch: (async (input: RequestInfo | URL) => {
      requests.push(String(input));
      return new Response(
        JSON.stringify({
          v: 1,
          sessionId: 'session',
          snapshot: 'snapshot',
          start: 0,
          totalTurns: 1,
          turns: [
            {
              ordinal: 0,
              turnId: 'record-1',
              promptId: 'prompt-1',
              label: 'P1',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch,
  });
  clients.push(client);
  return client;
}

const turnIndexRequests = (requests: string[]) =>
  requests.filter((url) => url.includes('/turn-index'));

it('coalesces concurrent turn-index lookups across panels in one workspace', async () => {
  const requests: string[] = [];
  workspace.client = createRealClient(requests);
  connection.sessionId = 'session';
  connection.workspaceCwd = '/workspace';
  transcript.blocks = [];
  loadCalls.mockResolvedValue([]);

  await act(async () => {
    render(
      <>
        <TurnCallsPanel turnId="projection-a" promptId="prompt-1" />
        <TurnCallsPanel turnId="projection-b" promptId="prompt-1" />
      </>,
    );
  });

  await vi.waitFor(() => expect(loadCalls).toHaveBeenCalledTimes(2));
  const urls = turnIndexRequests(requests);
  expect(urls).toHaveLength(1);
  expect(urls[0]).toContain(
    '/workspaces/%2Fworkspace/session/session/turn-index?limit=200',
  );
});

it('does not reuse in-flight turn-index lookups across different workspaces', async () => {
  const requests: string[] = [];
  workspace.client = createRealClient(requests);
  connection.sessionId = 'session';
  connection.workspaceCwd = undefined;
  transcript.blocks = [];
  loadCalls.mockResolvedValue([]);

  await act(async () => {
    render(
      <>
        <TurnCallsPanel
          turnId="projection-a"
          promptId="prompt-1"
          workspaceCwd="/workspace-a"
        />
        <TurnCallsPanel
          turnId="projection-b"
          promptId="prompt-1"
          workspaceCwd="/workspace-b"
        />
      </>,
    );
  });

  await vi.waitFor(() => expect(loadCalls).toHaveBeenCalledTimes(2));
  const urls = turnIndexRequests(requests).sort();
  expect(urls).toHaveLength(2);
  expect(urls[0]).toContain(
    '/workspaces/%2Fworkspace-a/session/session/turn-index?limit=200',
  );
  expect(urls[1]).toContain(
    '/workspaces/%2Fworkspace-b/session/session/turn-index?limit=200',
  );
});
