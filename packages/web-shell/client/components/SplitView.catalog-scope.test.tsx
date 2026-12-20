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
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/* eslint-disable @typescript-eslint/no-explicit-any */
// The source scopes Split View reads its picker catalog under, split out of the
// oversized SplitView suite with the same mock seams that suite uses.
let connectionState: any;
let sessionsState: any[];
let workspaceClient: { getStandaloneSession: ReturnType<typeof vi.fn> };
// The effective source scopes Split View asked the catalog for, using the real
// hooks' mapping: an omitted `sourceType` means `default`, and `null` means an
// unfiltered read.
let scopedSourceRequests: Set<string | null>;
let fanOutSourceRequests: Set<string | null>;

function effectiveSourceScope(sourceType: string | null | undefined) {
  return sourceType === null ? null : (sourceType ?? 'default');
}

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonSessionProvider: (props: any) => (
    <div data-session={props.sessionId}>{props.children}</div>
  ),
  useConnection: () => connectionState,
  useWorkspace: () => ({
    client: workspaceClient,
    capabilities: connectionState.capabilities,
    workspaceCwd: connectionState.workspaceCwd,
  }),
  useSession: () => ({ connection: { status: 'connected', error: undefined } }),
  useSessions: () => ({ sessions: sessionsState, reload: async () => [] }),
}));

vi.mock('../hooks/useScopedSessions', () => ({
  useScopedSessions: (
    workspaceCwd: string | undefined,
    options?: { sourceType?: string | null },
  ) => {
    const sourceScope = effectiveSourceScope(options?.sourceType);
    scopedSourceRequests.add(sourceScope);
    const isTaskQuery = sourceScope === 'scheduled_task';
    const [settled, setSettled] = React.useState(false);
    React.useEffect(() => {
      let cancelled = false;
      void Promise.resolve().then(() => {
        if (cancelled) return;
        setSettled(true);
      });
      return () => {
        cancelled = true;
      };
    }, []);
    const sessions = isTaskQuery ? [] : workspaceCwd ? [] : sessionsState;
    return {
      sessions,
      reload: async () => sessions,
      data: settled ? sessions : undefined,
    };
  },
}));

vi.mock('../hooks/useOtherWorkspaceSessions', () => ({
  useOtherWorkspaceSessions: (
    _enabled = true,
    _pollIntervalMs?: number,
    _shouldPollWorkspace?: (workspaceCwd: string) => boolean,
    sourceType?: string | null,
  ) => {
    fanOutSourceRequests.add(effectiveSourceScope(sourceType));
    return {
      sessions: [],
      loading: false,
      queriedCwds: [],
      notReadyCwds: [],
      reload: async () => undefined,
    };
  },
}));

vi.mock('./ChatPane', () => ({
  ChatPane: (props: any) => (
    <div data-testid="chat-pane" data-pane-workspace={props.workspaceCwd} />
  ),
}));

const { SplitView } = await import('./SplitView');

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  scopedSourceRequests = new Set();
  fanOutSourceRequests = new Set();
  connectionState = {
    sessionId: 's1',
    capabilities: { features: [] },
    workspaceCwd: '/w',
  };
  sessionsState = [{ sessionId: 's1', workspaceCwd: '/w', displayName: 'One' }];
  workspaceClient = {
    getStandaloneSession: vi.fn(async () => {
      throw new DaemonHttpError(
        404,
        {
          error: 'standalone session not found',
          code: 'standalone_session_not_found',
        },
        'standalone session not found',
      );
    }),
  };
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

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

describe('SplitView catalog source scope', () => {
  it('reads the scheduled-task catalog as its own source-scoped page', () => {
    render({ sessionIds: ['s1'] });
    // The daemon clamps every list to 100 rows, so a single unfiltered page
    // lets newer excluded rows (channel, side-task) hide the eligible sessions
    // behind them and never follows `nextCursor`. Both the primary catalog and
    // the other-workspace fan-out must stay source-scoped: `null` is the
    // regression this pins.
    expect(scopedSourceRequests).toEqual(
      new Set(['default', 'scheduled_task']),
    );
    expect(fanOutSourceRequests).toEqual(
      new Set(['default', 'scheduled_task']),
    );
  });
});
