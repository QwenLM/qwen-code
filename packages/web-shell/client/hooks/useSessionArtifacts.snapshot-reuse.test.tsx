// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import {
  useSessionArtifacts,
  type SessionArtifactsState,
} from './useSessionArtifacts';

vi.mock('../components/ToastHost', () => ({ requestToast: vi.fn() }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const sdkMock = vi.hoisted(() => ({
  ownerVersion: 0,
  blocks: [] as unknown[],
  ownerGuard: { capture: vi.fn() },
  actions: {
    loadArtifacts: vi.fn(),
    addArtifact: vi.fn(),
  },
  connection: {
    status: 'connected' as string,
    sessionId: 'session-a' as string | undefined,
    capabilities: { features: ['session_artifacts'] },
    catchingUp: false as boolean | undefined,
    restoredArtifacts: undefined as DaemonSessionArtifact[] | undefined,
    restoredArtifactsSessionId: undefined as string | undefined,
  },
  artifactsVersion: 0,
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useActions: () => sdkMock.actions,
  useConnection: () => sdkMock.connection,
  useDaemonSessionOwnerGuard: () => sdkMock.ownerGuard,
  useWorkspaceEventSignals: () => ({
    artifactsVersion: sdkMock.artifactsVersion,
  }),
}));

vi.mock('./useAnimationFrameTranscriptBlocks', () => ({
  useAnimationFrameTranscriptSnapshot: () => ({ blocks: sdkMock.blocks }),
}));

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let latestState: SessionArtifactsState | undefined;

function artifact(id: string): DaemonSessionArtifact {
  return {
    id,
    path: `reports/${id}.md`,
    kind: 'file',
    createdAt: '2026-12-19T00:00:00Z',
  };
}

function Harness() {
  latestState = useSessionArtifacts();
  return null;
}

async function renderHarness() {
  if (!container) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => {
    root!.render(<Harness />);
  });
}

describe('useSessionArtifacts load-embedded snapshot reuse', () => {
  beforeEach(() => {
    sdkMock.ownerVersion = 0;
    sdkMock.blocks = [];
    sdkMock.artifactsVersion = 0;
    sdkMock.connection = {
      status: 'connected',
      sessionId: 'session-a',
      capabilities: { features: ['session_artifacts'] },
      catchingUp: false,
      restoredArtifacts: undefined,
      restoredArtifactsSessionId: undefined,
    };
    sdkMock.actions.loadArtifacts.mockReset();
    sdkMock.actions.addArtifact.mockReset();
    sdkMock.ownerGuard.capture.mockReset().mockImplementation(() => {
      const captured = sdkMock.ownerVersion;
      return {
        isCurrent: () => sdkMock.ownerVersion === captured,
      };
    });
    latestState = undefined;
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
  });

  it('skips initial GET /artifacts when authoritative non-empty restoredArtifacts matches sessionId without catchingUp', async () => {
    sdkMock.connection = {
      ...sdkMock.connection,
      restoredArtifacts: [artifact('spec')],
      restoredArtifactsSessionId: 'session-a',
    };

    await renderHarness();

    expect(sdkMock.actions.loadArtifacts).not.toHaveBeenCalled();
    expect(latestState?.artifacts.map((item) => item.id)).toEqual(['spec']);
    expect(latestState?.hydrated).toBe(true);
    expect(latestState?.loading).toBe(false);
  });

  it('skips initial GET /artifacts when authoritative empty restoredArtifacts [] matches sessionId', async () => {
    sdkMock.connection = {
      ...sdkMock.connection,
      restoredArtifacts: [],
      restoredArtifactsSessionId: 'session-a',
    };

    await renderHarness();

    expect(sdkMock.actions.loadArtifacts).not.toHaveBeenCalled();
    expect(latestState?.artifacts).toEqual([]);
    expect(latestState?.hydrated).toBe(true);
    expect(latestState?.loading).toBe(false);
  });

  it('fetches from daemon when restoredArtifacts is absent or stamped for a different sessionId', async () => {
    sdkMock.actions.loadArtifacts.mockResolvedValue({
      artifacts: [artifact('live-a')],
    });
    sdkMock.connection = {
      ...sdkMock.connection,
      restoredArtifacts: [artifact('other-session')],
      restoredArtifactsSessionId: 'session-other',
    };

    await renderHarness();

    expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledTimes(1);
    expect(latestState?.artifacts.map((item) => item.id)).toEqual(['live-a']);
  });

  it('fetches normally on artifact SSE event, explicit refresh(), and reconnect catchingUp after initial skip', async () => {
    sdkMock.connection = {
      ...sdkMock.connection,
      restoredArtifacts: [artifact('initial')],
      restoredArtifactsSessionId: 'session-a',
    };

    await renderHarness();
    expect(sdkMock.actions.loadArtifacts).not.toHaveBeenCalled();
    expect(latestState?.artifacts.map((item) => item.id)).toEqual(['initial']);

    // 1. SSE artifact change event triggers live fetch.
    sdkMock.actions.loadArtifacts.mockResolvedValueOnce({
      artifacts: [artifact('initial'), artifact('sse-added')],
    });
    sdkMock.artifactsVersion = 1;
    await renderHarness();
    expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledTimes(1);
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'initial',
      'sse-added',
    ]);

    // 2. Unrelated re-render with a new restoredArtifacts array reference does
    // NOT clobber the live artifacts or trigger an extra fetch.
    sdkMock.connection = {
      ...sdkMock.connection,
      restoredArtifacts: [artifact('initial')],
    };
    await renderHarness();
    expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledTimes(1);
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'initial',
      'sse-added',
    ]);

    // 3. Explicit user refresh() always queries the server.
    sdkMock.actions.loadArtifacts.mockResolvedValueOnce({
      artifacts: [artifact('manual-refresh')],
    });
    await act(async () => {
      await latestState!.refresh();
    });
    expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledTimes(2);
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'manual-refresh',
    ]);

    // 4. Reconnect catchingUp (true -> false) reconciles against the server.
    sdkMock.connection = {
      ...sdkMock.connection,
      catchingUp: true,
    };
    await renderHarness();
    expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledTimes(2);

    sdkMock.actions.loadArtifacts.mockResolvedValueOnce({
      artifacts: [artifact('post-reconnect')],
    });
    sdkMock.connection = {
      ...sdkMock.connection,
      catchingUp: false,
    };
    await renderHarness();
    expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledTimes(3);
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'post-reconnect',
    ]);
  });

  it('does not skip initial fetch if an artifact SSE version arrived while still connecting', async () => {
    sdkMock.connection = {
      ...sdkMock.connection,
      status: 'connecting',
      restoredArtifacts: [artifact('from-load')],
      restoredArtifactsSessionId: 'session-a',
    };
    await renderHarness();
    expect(sdkMock.actions.loadArtifacts).not.toHaveBeenCalled();

    // SSE version bumps while still connecting (refresh is gated out).
    sdkMock.artifactsVersion = 1;
    await renderHarness();
    expect(sdkMock.actions.loadArtifacts).not.toHaveBeenCalled();

    // Once connected, the missed artifact event forces a live fetch.
    sdkMock.actions.loadArtifacts.mockResolvedValueOnce({
      artifacts: [artifact('from-load'), artifact('from-live')],
    });
    sdkMock.connection = {
      ...sdkMock.connection,
      status: 'connected',
    };
    await renderHarness();
    expect(sdkMock.actions.loadArtifacts).toHaveBeenCalledTimes(1);
    expect(latestState?.artifacts.map((item) => item.id)).toEqual([
      'from-load',
      'from-live',
    ]);
  });

  it('replaces previously cached session artifacts when revisiting a session with a fresh load snapshot', async () => {
    // First visit to session-a with snapshot v1.
    sdkMock.connection = {
      ...sdkMock.connection,
      sessionId: 'session-a',
      restoredArtifacts: [artifact('v1')],
      restoredArtifactsSessionId: 'session-a',
    };
    await renderHarness();
    expect(latestState?.artifacts.map((item) => item.id)).toEqual(['v1']);

    // Switch to session-b.
    sdkMock.ownerVersion += 1;
    sdkMock.connection = {
      ...sdkMock.connection,
      sessionId: 'session-b',
      restoredArtifacts: [artifact('b1')],
      restoredArtifactsSessionId: 'session-b',
    };
    await renderHarness();
    expect(latestState?.artifacts.map((item) => item.id)).toEqual(['b1']);

    // Return to session-a with a new owner and updated snapshot v2.
    sdkMock.ownerVersion += 1;
    sdkMock.connection = {
      ...sdkMock.connection,
      sessionId: 'session-a',
      restoredArtifacts: [artifact('v2')],
      restoredArtifactsSessionId: 'session-a',
    };
    await renderHarness();
    expect(sdkMock.actions.loadArtifacts).not.toHaveBeenCalled();
    expect(latestState?.artifacts.map((item) => item.id)).toEqual(['v2']);
  });
});
