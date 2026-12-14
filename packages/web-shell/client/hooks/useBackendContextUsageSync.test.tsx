// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonConnectionState,
  DaemonSessionActions,
  DaemonSessionOwnerGuard,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { useAppContextUsageRegistry } from './useBackendContextUsageSync';
import type { WebShellBackendCapabilities } from '../customization';
import type { ContextUsageControls } from './useContextUsageControls';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => act(() => roots.splice(0).forEach((root) => root.unmount())));

const SYNC_READ = {
  detail: false,
  silent: true,
  syncCounters: true,
  syncContextWindow: true,
};

function mount(options?: {
  backendCapabilities?: WebShellBackendCapabilities;
  commands?: DaemonConnectionState['commands'];
  getTranscriptBlocks?: () => readonly DaemonTranscriptBlock[];
  sendPrompt?: DaemonSessionActions['sendPrompt'];
}) {
  const getContextUsage = vi.fn().mockResolvedValue({
    v: 1,
    sessionId: 'session-a',
    usage: { totalTokens: 30, contextWindowSize: 100 },
  });
  const sendPrompt =
    options?.sendPrompt ??
    vi.fn().mockResolvedValue({ stopReason: 'end_turn' });
  const sessionActions = {
    getContextUsage,
    sendPrompt,
  } as unknown as DaemonSessionActions;
  const sessionOwnerGuard = {
    capture: () => ({ isCurrent: () => true }),
  } as unknown as DaemonSessionOwnerGuard;
  const connection: DaemonConnectionState = {
    sessionId: 'session-a',
    workspaceCwd: '/workspace',
    status: 'connected',
    goalState: { v: 2, goal: null, activity: 'idle' },
    commands: options?.commands ?? [
      { name: 'compress', description: '', source: 'builtin-command' },
    ],
  };
  let busy = true;
  let latestControls: ContextUsageControls | undefined;
  function Probe() {
    const { primaryContextControls } = useAppContextUsageRegistry({
      connection,
      sessionActions,
      sessionOwnerGuard,
      onBeforeCompress: () => undefined,
      busy,
      writeBlocked: false,
      backendCapabilities: options?.backendCapabilities,
      supportsContextUsage: true,
      blocks: [],
      getTranscriptBlocks: options?.getTranscriptBlocks ?? (() => []),
      mainView: 'chat',
      splitSessionIds: [],
    });
    latestControls = primaryContextControls;
    return null;
  }
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  const render = () =>
    act(() =>
      root.render(
        <StrictMode>
          <Probe />
        </StrictMode>,
      ),
    );
  render();
  return {
    getContextUsage,
    sendPrompt,
    get controls() {
      return latestControls;
    },
    settleTurn() {
      busy = false;
      render();
    },
  };
}

describe('useAppContextUsageRegistry context usage sync', () => {
  it('issues no context usage read for the default daemon capabilities', () => {
    const h = mount();
    h.settleTurn();
    expect(h.getContextUsage).not.toHaveBeenCalled();
  });

  it('reads context usage after a settled turn once the backend opts in', () => {
    const h = mount({ backendCapabilities: { contextUsageSync: true } });
    expect(h.getContextUsage).not.toHaveBeenCalled();
    h.settleTurn();
    expect(h.getContextUsage).toHaveBeenCalledWith(SYNC_READ);
  });

  it('forwards the supplied transcript reader so fast noop settles without a usage read', async () => {
    let blocks: DaemonTranscriptBlock[] = [
      { id: 'baseline', kind: 'assistant', text: '' } as DaemonTranscriptBlock,
    ];
    const sendPrompt = vi.fn().mockImplementation(async () => {
      blocks = [
        blocks[0],
        {
          id: 'fast-noop',
          kind: 'assistant',
          text: '',
          meta: { contextCompression: { phase: 'noop' } },
        } as DaemonTranscriptBlock,
      ];
      return { stopReason: 'end_turn' };
    });
    const h = mount({
      commands: [
        { name: 'compress', description: '', source: 'builtin-command' },
        { name: 'compress-fast', description: '', source: 'builtin-command' },
      ],
      getTranscriptBlocks: () => blocks,
      sendPrompt: sendPrompt as unknown as DaemonSessionActions['sendPrompt'],
    });
    h.settleTurn();
    expect(h.controls?.canFastCompress).toBe(true);
    h.getContextUsage.mockClear();
    await act(async () => {
      await h.controls!.compress({ mode: 'fast' });
    });
    expect(sendPrompt).toHaveBeenCalledExactlyOnceWith('/compress-fast', {
      suppressInputHistory: true,
    });
    expect(h.controls?.result).toEqual({ kind: 'noop' });
    expect(h.getContextUsage).not.toHaveBeenCalled();
  });
});
