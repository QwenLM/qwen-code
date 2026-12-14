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
import { useAppContextUsageRegistry } from './useBackendContextUsageSync';
import type { WebShellBackendCapabilities } from '../customization';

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
}) {
  const getContextUsage = vi.fn().mockResolvedValue({
    v: 1,
    sessionId: 'session-a',
    usage: { totalTokens: 30, contextWindowSize: 100 },
  });
  const sessionActions = { getContextUsage } as unknown as DaemonSessionActions;
  const sessionOwnerGuard = {
    capture: () => ({ isCurrent: () => true }),
  } as unknown as DaemonSessionOwnerGuard;
  const connection: DaemonConnectionState = {
    sessionId: 'session-a',
    workspaceCwd: '/workspace',
    status: 'connected',
    goalState: { v: 2, goal: null, activity: 'idle' },
    commands: [
      { name: 'compress', description: '', source: 'builtin-command' },
    ],
  };
  let busy = true;
  function Probe() {
    useAppContextUsageRegistry({
      connection,
      sessionActions,
      sessionOwnerGuard,
      onBeforeCompress: () => undefined,
      busy,
      writeBlocked: false,
      backendCapabilities: options?.backendCapabilities,
      supportsContextUsage: true,
      blocks: [],
      mainView: 'chat',
      splitSessionIds: [],
    });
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
});
