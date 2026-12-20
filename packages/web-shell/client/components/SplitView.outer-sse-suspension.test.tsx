// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DaemonSessionEventStreamSuspensionProvider } from '../daemon/session/session-event-stream.js';
import { I18nProvider } from '../i18n';
import { SplitView } from './SplitView';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/* eslint-disable @typescript-eslint/no-explicit-any */
let outerConnection: any;
let paneConnection: any;
let sessionsState: any[];
const PaneSessionContext = React.createContext<string | undefined>(undefined);
const client = { getStandaloneSession: vi.fn() };

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonSessionProvider: (props: any) => (
    <PaneSessionContext.Provider value={props.sessionId}>
      <div data-session={props.sessionId}>{props.children}</div>
    </PaneSessionContext.Provider>
  ),
  useConnection: () => outerConnection,
  useWorkspace: () => ({
    client,
    capabilities: outerConnection.capabilities,
    workspaceCwd: outerConnection.workspaceCwd,
  }),
  useSession: () => ({
    connection: {
      ...paneConnection,
      sessionId: React.useContext(PaneSessionContext),
    },
  }),
  useSessions: () => ({
    sessions: sessionsState,
    reload: async () => sessionsState,
  }),
}));

vi.mock('./ChatPane', () => ({
  ChatPane: (props: any) => {
    const sessionId = React.useContext(PaneSessionContext);
    // Force a render crash to exercise the per-pane ErrorBoundary path.
    if (props.title === 'BOOM') throw new Error('pane exploded');
    return <div data-testid="chat-pane" data-session={sessionId} />;
  },
}));

vi.mock('../hooks/useScopedSessions', () => ({
  useScopedSessions: () => {
    const [settled, setSettled] = React.useState(false);
    React.useEffect(() => {
      void Promise.resolve().then(() => setSettled(true));
    }, []);
    return {
      sessions: sessionsState,
      reload: async () => sessionsState,
      data: settled ? sessionsState : undefined,
    };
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

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let suspended = false;

function render(sessionIds: string[]): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <I18nProvider language="en">
        <DaemonSessionEventStreamSuspensionProvider
          value={(next: boolean) => {
            suspended = next;
          }}
        >
          <SplitView onExit={() => {}} sessionIds={sessionIds} />
        </DaemonSessionEventStreamSuspensionProvider>
      </I18nProvider>,
    ),
  );
}

function rerender(sessionIds: string[]): void {
  act(() =>
    root!.render(
      <I18nProvider language="en">
        <DaemonSessionEventStreamSuspensionProvider
          value={(next: boolean) => {
            suspended = next;
          }}
        >
          <SplitView onExit={() => {}} sessionIds={sessionIds} />
        </DaemonSessionEventStreamSuspensionProvider>
      </I18nProvider>,
    ),
  );
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe('SplitView outer SSE suspension', () => {
  beforeEach(() => {
    suspended = false;
    sessionsState = [
      { sessionId: 's1', displayName: 'Outer' },
      { sessionId: 's2', displayName: 'Other' },
    ];
    outerConnection = {
      status: 'connected',
      sessionId: 's1',
      workspaceCwd: '/wsA',
      loadingTranscript: false,
      catchingUp: false,
      error: undefined,
      capabilities: {
        workspaces: [{ id: 'a', cwd: '/wsA', primary: true, trusted: true }],
      },
    };
    paneConnection = { status: 'connected', error: undefined };
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
  });

  // Pausing an unsettled outer stream strands it in that transient state and
  // latches the sidebar's session-transition gate, stalling unrelated loaders.
  it.each([
    ['connecting', { status: 'connecting' }, false],
    ['loading transcript', { loadingTranscript: true }, false],
    ['catching up', { catchingUp: true }, false],
    ['settled', {}, true],
  ])('outer session %s -> suspended=%s', async (_label, patch, expected) => {
    Object.assign(outerConnection, patch);
    render(['s1', 's2']);
    await flush();
    expect(suspended).toBe(expected);
  });

  it('suspends only while the outer session has a pane, and resumes when that pane is removed or SplitView unmounts', async () => {
    // Outer session absent from the split -> outer stream stays live.
    render(['s2']);
    await flush();
    expect(suspended).toBe(false);

    // Outer session present and settled -> duplicate outer stream pauses.
    rerender(['s1', 's2']);
    await flush();
    expect(suspended).toBe(true);

    // Removing the outer pane resumes immediately (no full reload).
    rerender(['s2']);
    await flush();
    expect(suspended).toBe(false);

    // Re-adding pauses again; unmounting SplitView lifts suspension.
    rerender(['s1', 's2']);
    await flush();
    expect(suspended).toBe(true);
    act(() => root!.unmount());
    root = null;
    expect(suspended).toBe(false);
  });

  it('resumes the outer stream when the connected outer pane disconnects and reconnects', async () => {
    render(['s1', 's2']);
    await flush();
    expect(suspended).toBe(true);

    paneConnection.status = 'disconnected';
    rerender(['s1', 's2']);
    await flush();
    expect(suspended).toBe(false);

    paneConnection.status = 'connected';
    rerender(['s1', 's2']);
    await flush();
    expect(suspended).toBe(true);
  });

  it('resumes the outer stream when the outer pane crashes into its ErrorBoundary', async () => {
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    try {
      render(['s1', 's2']);
      await flush();
      expect(suspended).toBe(true);

      // The pane's reporter unmounts inside the boundary, so the outer stream
      // must resume rather than stay parked behind a crashed pane.
      sessionsState = [
        { sessionId: 's1', displayName: 'BOOM' },
        { sessionId: 's2', displayName: 'Other' },
      ];
      rerender(['s1', 's2']);
      await flush();
      expect(container!.querySelector('[role="alert"]')).not.toBeNull();
      expect(suspended).toBe(false);
    } finally {
      consoleError.mockRestore();
    }
  });
});
