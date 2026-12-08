// @vitest-environment jsdom

import type { ReactNode } from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const seen = vi.hoisted(() => ({
  workspace: [] as Array<Record<string, unknown>>,
  session: [] as Array<Record<string, unknown>>,
  pane: [] as Array<Record<string, unknown>>,
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonWorkspaceProvider: ({
    children,
    ...props
  }: { children: ReactNode } & Record<string, unknown>) => {
    seen.workspace.push(props);
    return children;
  },
  DaemonSessionProvider: ({
    children,
    ...props
  }: { children: ReactNode } & Record<string, unknown>) => {
    seen.session.push(props);
    return children;
  },
}));
vi.mock('../ChatPane', () => ({
  ChatPane: (props: Record<string, unknown>) => {
    seen.pane.push(props);
    return null;
  },
}));
vi.mock('../../config/daemon', () => ({
  getDaemonToken: (origin?: string) => `token-for:${origin}`,
}));

import { SessionPanel } from './SessionPanel';

function render(remote?: { origin: string; workspaceGeneration: string }) {
  const container = document.createElement('div');
  const root = createRoot(container);
  act(() => {
    root.render(
      <SessionPanel
        tabId="tab"
        sessionId="child"
        workspaceCwd="/srv/ws-b"
        title="child"
        remote={remote}
        onRightPanelOpen={() => {}}
        onArtifactsChange={() => {}}
      />,
    );
  });
  act(() => root.unmount());
}

afterEach(() => {
  seen.workspace.length = 0;
  seen.session.length = 0;
  seen.pane.length = 0;
});

describe('SessionPanel', () => {
  it("opens a remote session over the browser's own connection to its daemon", () => {
    render({ origin: 'https://devbox.example', workspaceGeneration: 'gen-b' });
    expect(seen.workspace.at(-1)).toMatchObject({
      baseUrl: 'https://devbox.example',
      token: 'token-for:https://devbox.example',
      workspaceCwd: '/srv/ws-b',
    });
    expect(seen.session.at(-1)).toMatchObject({
      sessionId: 'child',
      workspaceGeneration: 'gen-b',
    });
    // Previews would read the page's daemon, not this one.
    expect(seen.pane.at(-1)?.['onRightPanelOpen']).toBeUndefined();
    expect(seen.pane.at(-1)?.['onPaneArtifactsChange']).toBeUndefined();
  });

  it("keeps a local session on the page's connection", () => {
    render();
    expect(seen.workspace).toEqual([]);
    expect(seen.session.at(-1)?.['workspaceGeneration']).toBeUndefined();
    expect(seen.pane.at(-1)?.['onRightPanelOpen']).toBeTypeOf('function');
  });
});
