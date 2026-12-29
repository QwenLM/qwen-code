// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const captured = vi.hoisted(() => ({
  current: undefined as Record<string, unknown> | undefined,
}));

vi.mock('./components/panels/EnvironmentPanel', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('./components/panels/EnvironmentPanel')
    >();
  return {
    ...actual,
    EnvironmentPanel: (props: Record<string, unknown>) => {
      captured.current = props;
      return null;
    },
  };
});

import {
  flush,
  mockConnection,
  mockSessionActions,
  renderApp,
} from './test/app-fixture';

// The badge's comparison base is the session's workspace, never the checkout
// the panel happens to display: a worktree parent must not badge its own
// workspace, and a session without a workspace context still names foreign ones.
describe('App sub-session panel props', () => {
  beforeEach(() => {
    captured.current = undefined;
    mockConnection.capabilities.features = ['session_sub_session_send'];
    mockConnection.workspaceCwd = '/tmp/project';
    mockSessionActions.getTasks.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 1,
      tasks: [],
      subSessions: [
        {
          kind: 'session',
          id: 'child-1',
          sessionId: 'child-1',
          workspaceCwd: '/tmp/project',
          label: 'Investigate the flake',
          status: 'running',
          startTime: 1,
          runtimeMs: 10,
          byPerson: false,
        },
      ],
    });
  });

  afterEach(() => {
    mockConnection.sessionContext = undefined;
    mockConnection.workspaceCwd = '/tmp/project';
    window.localStorage.removeItem(
      'qwen-code-web-shell-environment-panel-open',
    );
  });

  async function mountPanel(): Promise<Record<string, unknown>> {
    const view = renderApp({
      header: { items: ['title', 'environment', 'rightPanel'] },
    });
    await flush();
    act(() => {
      view.container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
    });
    await flush();
    const props = captured.current;
    expect(props).toBeDefined();
    view.unmount();
    return props!;
  }

  it('compares locations against the workspace context cwd', async () => {
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    const props = await mountPanel();

    expect(props['subSessionWorkspaceCwd']).toBe('/tmp/project');
    expect(props['subSessions']).toHaveLength(1);
    expect(typeof props['onOpenSubSession']).toBe('function');
  });

  it('falls back to the session cwd in a live workspace context', async () => {
    mockConnection.sessionContext = { kind: 'live' };
    mockConnection.workspaceCwd = '/tmp/live-workspace';
    const props = await mountPanel();

    expect(props['subSessionWorkspaceCwd']).toBe('/tmp/live-workspace');
  });

  it('falls back to the session cwd in a standalone context', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '/tmp/standalone-session';
    const props = await mountPanel();

    expect(props['subSessionWorkspaceCwd']).toBe('/tmp/standalone-session');
  });
});
