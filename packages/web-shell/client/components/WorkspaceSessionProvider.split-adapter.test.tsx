// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  appProps: [] as Array<Record<string, unknown>>,
}));

vi.mock('../App', () => ({
  App: (props: Record<string, unknown>) => {
    mocks.appProps.push(props);
    return null;
  },
}));

vi.mock('../ManagedAgentWebShell', () => ({
  ManagedAgentWebShell: () => null,
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonSessionProvider: ({ children }: { children: ReactNode }) => children,
  useWorkspace: () => ({
    capabilities: {
      workspaceCwd: '/work/a',
      features: [],
      workspaces: [{ id: 'a', cwd: '/work/a', primary: true, trusted: true }],
    },
  }),
  useWorkspaceActions: () => ({}),
}));

import { WorkspaceSessionProvider } from './WorkspaceSessionProvider';

describe('WorkspaceSessionProvider adapter propagation', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mocks.appProps.length = 0;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('keeps the adapter identity when forwarding its host to split creation gates', async () => {
    const adapter = {
      supportsWorkspace: true,
      createClient: vi.fn(),
      create: vi.fn(),
      load: vi.fn(),
      submitPrompt: vi.fn(),
    };
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="session-a"
          workspaceCwd="/work/a"
          webShellProps={{}}
          sessionAdapter={adapter}
        />,
      );
    });
    expect(mocks.appProps.at(-1)?.['sessionAdapter']).toBe(adapter);
  });
});
