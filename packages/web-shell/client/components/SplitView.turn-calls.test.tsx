// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import { useOpenTurnCalls } from '../turnCallsContext';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/* eslint-disable @typescript-eslint/no-explicit-any */
// Split out of the oversized SplitView suite with the same mock seams that
// suite uses, trimmed to what the turn-calls provider test needs.
let connectionState: any;
let sessionsState: any[];
let workspaceClient: { getStandaloneSession: ReturnType<typeof vi.fn> };
const PaneSessionContext = React.createContext<string | undefined>(undefined);

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonSessionProvider: (props: any) => (
    <PaneSessionContext.Provider value={props.sessionId}>
      <div data-session={props.sessionId}>{props.children}</div>
    </PaneSessionContext.Provider>
  ),
  useConnection: () => connectionState,
  useWorkspace: () => ({
    client: workspaceClient,
    capabilities: connectionState.capabilities,
    workspaceCwd: connectionState.workspaceCwd,
  }),
  useSession: () => {
    const sessionId = React.useContext(PaneSessionContext);
    return { connection: { status: 'connected', sessionId, error: undefined } };
  },
  useSessions: () => {
    const [sessions, setSessions] = React.useState<any[]>(() => sessionsState);
    const reload = React.useCallback(async () => {
      setSessions([...sessionsState]);
      return sessionsState;
    }, []);
    return { sessions, reload };
  },
}));

vi.mock('../hooks/useScopedSessions', () => ({
  useScopedSessions: (workspaceCwd: string | undefined) => {
    const [settled, setSettled] = React.useState(false);
    const [sessions, setSessions] = React.useState<any[]>(() =>
      workspaceCwd ? [] : sessionsState,
    );
    React.useEffect(() => {
      let cancelled = false;
      void Promise.resolve().then(() => {
        if (cancelled) return;
        setSettled(true);
      });
      return () => {
        cancelled = true;
      };
    }, [workspaceCwd]);
    const reload = React.useCallback(async () => {
      const next = workspaceCwd ? [] : sessionsState;
      setSessions([...next]);
      return next;
    }, [workspaceCwd]);
    return { sessions, reload, data: settled ? sessions : undefined };
  },
}));

vi.mock('../hooks/useOtherWorkspaceSessions', () => ({
  useOtherWorkspaceSessions: () => ({
    sessions: [],
    loading: false,
    queriedCwds: [],
    notReadyCwds: [],
    reload: async () => {},
  }),
}));

vi.mock('./ChatPane', () => ({
  ChatPane: (props: any) => {
    const sessionId = React.useContext(PaneSessionContext);
    const openTurnCalls = useOpenTurnCalls();
    return (
      <div data-testid="chat-pane">
        {openTurnCalls && (
          <button
            data-testid="pane-open-turn-calls"
            onClick={() =>
              openTurnCalls('turn-1', 'rec-1', undefined, 'Prompt', {
                sessionId,
                workspaceCwd: props.workspaceCwd,
              })
            }
          >
            turn-calls
          </button>
        )}
      </div>
    );
  },
}));

const { SplitView } = await import('./SplitView');

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  connectionState = {
    sessionId: 's3',
    capabilities: { features: [] },
    workspaceCwd: '/w',
  };
  sessionsState = [
    { sessionId: 's1', workspaceCwd: '/w', displayName: 'One' },
    { sessionId: 's2', workspaceCwd: '/w', displayName: 'Two' },
    { sessionId: 's3', workspaceCwd: '/w', displayName: 'Three' },
  ];
  workspaceClient = { getStandaloneSession: vi.fn() };
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

async function flushAsync(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function render(props: Record<string, unknown> = {}): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <I18nProvider language="en">
        <SplitView onExit={() => {}} {...props} />
      </I18nProvider>,
    ),
  );
}

function rerender(props: Record<string, unknown> = {}): void {
  act(() =>
    root!.render(
      <I18nProvider language="en">
        <SplitView onExit={() => {}} {...props} />
      </I18nProvider>,
    ),
  );
}

describe('SplitView', () => {
  it('provides TurnCallsProvider with onOpenTurnCalls to every pane', async () => {
    const onOpenTurnCalls = vi.fn();
    render({ sessionIds: ['s1', 's2'], onOpenTurnCalls });
    await flushAsync();

    const s1Button = container!.querySelector<HTMLButtonElement>(
      '[data-session="s1"] [data-testid="pane-open-turn-calls"]',
    );
    const s2Button = container!.querySelector<HTMLButtonElement>(
      '[data-session="s2"] [data-testid="pane-open-turn-calls"]',
    );
    expect(s1Button).not.toBeNull();
    expect(s2Button).not.toBeNull();

    act(() => s1Button?.click());
    act(() => s2Button?.click());
    expect(onOpenTurnCalls).toHaveBeenNthCalledWith(
      1,
      'turn-1',
      'rec-1',
      undefined,
      'Prompt',
      { sessionId: 's1', workspaceCwd: '/w' },
    );
    expect(onOpenTurnCalls).toHaveBeenNthCalledWith(
      2,
      'turn-1',
      'rec-1',
      undefined,
      'Prompt',
      { sessionId: 's2', workspaceCwd: '/w' },
    );

    rerender({ sessionIds: ['s1', 's2'], onOpenTurnCalls: undefined });
    expect(
      container!.querySelector('[data-testid="pane-open-turn-calls"]'),
    ).toBeNull();
  });
});
