// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonClient,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';

vi.mock('./session-catalog-hooks', () => ({
  useWorkspaceLiveStateCoverage: () => ({
    isEnabled: () => false,
    getUserCount: () => 0,
  }),
}));

const liveStateCalls = vi.hoisted(() => [] as unknown[]);
vi.mock('./workspace-session-live-state', () => ({
  useWorkspaceSessionLiveState: (_client: unknown, options: unknown) => {
    liveStateCalls.push(options);
  },
}));

const { useAppWorkspaceLiveState } = await import(
  './use-app-workspace-live-state'
);

const workspace: DaemonWorkspaceCapability = {
  id: '/w1',
  cwd: '/w1',
  primary: true,
  trusted: true,
};

const client = {
  getWorkspaceSessionLiveState: vi.fn(),
} as unknown as DaemonClient;

const connection = {
  capabilities: {
    v: 1 as const,
    mode: 'http-bridge' as const,
    features: ['workspace_session_live_state'],
    modelServices: [],
    transports: ['rest-sse'],
  },
  sessionId: undefined,
  sessionContext: undefined,
  workspaceCwd: undefined,
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  liveStateCalls.length = 0;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function Probe({
  activePanel,
  onResult,
}: {
  activePanel: string | null;
  onResult: (value: unknown) => void;
}) {
  onResult(
    useAppWorkspaceLiveState(client, {
      connection,
      sidebarEnabled: true,
      workspaces: [workspace],
      trustedLiveWorkspaces: [],
      splitPaneWorkspaces: [],
      overviewLiveStateWorkspaceCwds: [],
      activePanel,
    }),
  );
  return null;
}

function LiveProbe({ onResult }: { onResult: (value: unknown) => void }) {
  const liveWorkspaces: DaemonWorkspaceCapability[] = [
    {
      id: 'live-a',
      cwd: '/live-a',
      primary: false,
      trusted: true,
      kind: 'live',
    },
    {
      id: 'live-b',
      cwd: '/live-b',
      primary: false,
      trusted: true,
      kind: 'live',
    },
  ];
  onResult(
    useAppWorkspaceLiveState(client, {
      connection: {
        ...connection,
        sessionId: 'live-session',
        sessionContext: { kind: 'live' as const },
      },
      sidebarEnabled: true,
      workspaces: liveWorkspaces,
      trustedLiveWorkspaces: liveWorkspaces,
      splitPaneWorkspaces: [],
      overviewLiveStateWorkspaceCwds: [],
      activePanel: null,
    }),
  );
  return null;
}

describe('useAppWorkspaceLiveState overview scope', () => {
  it('keeps live-state coverage for the monitor panel and drops it on other panels', () => {
    let result:
      | { appLiveStateEnabled: boolean; appLiveStateWorkspaceCwds: string[] }
      | undefined;
    const render = (activePanel: string | null) => {
      act(() => {
        root.render(
          <Probe
            activePanel={activePanel}
            onResult={(value) => {
              result = value as typeof result;
            }}
          />,
        );
      });
    };

    render('sessions');
    expect(result?.appLiveStateEnabled).toBe(true);
    expect(result?.appLiveStateWorkspaceCwds).toEqual(['/w1']);
    expect(liveStateCalls.at(-1)).toMatchObject({
      enabled: true,
      workspaceCwds: ['/w1'],
    });

    // Retired standalone monitor panel no longer activates app live-state.
    render('monitor');
    expect(result?.appLiveStateEnabled).toBe(false);
    expect(result?.appLiveStateWorkspaceCwds).toEqual([]);
    expect(liveStateCalls.at(-1)).toMatchObject({
      enabled: false,
      workspaceCwds: [],
    });

    render('event-inbox');
    expect(result?.appLiveStateEnabled).toBe(true);
    expect(result?.appLiveStateWorkspaceCwds).toEqual(['/w1']);
    expect(liveStateCalls.at(-1)).toMatchObject({
      enabled: true,
      workspaceCwds: ['/w1'],
    });

    render('settings');
    expect(result?.appLiveStateEnabled).toBe(false);
    expect(result?.appLiveStateWorkspaceCwds).toEqual([]);
    expect(liveStateCalls.at(-1)).toMatchObject({
      enabled: false,
      workspaceCwds: [],
    });
  });

  it('polls trusted Live connection workspaces from the App owner when the sidebar is enabled', () => {
    let result:
      | { appLiveStateEnabled: boolean; appLiveStateWorkspaceCwds: string[] }
      | undefined;
    act(() => {
      root.render(
        <LiveProbe
          onResult={(value) => {
            result = value as typeof result;
          }}
        />,
      );
    });
    expect(result?.appLiveStateEnabled).toBe(true);
    expect(result?.appLiveStateWorkspaceCwds).toEqual(['/live-a', '/live-b']);
    expect(liveStateCalls.at(-1)).toMatchObject({
      enabled: true,
      workspaceCwds: ['/live-a', '/live-b'],
    });
  });
});
