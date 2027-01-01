/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, onTestFinished, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedSessionsPage } from './ManagedSessionsPage';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { stubMatchMedia } from './managed-right-panel.test-helpers';
import {
  makeManagedSessionSummary,
  makeManagedSessionTranscript,
} from './managed-sessions-page.test-helpers';

const captured = vi.hoisted(() => ({
  props: undefined as { onClearWorkspace?: () => void } | undefined,
}));

vi.mock('./ManagedWorkspaceNavigation', () => ({
  ManagedWorkspaceNavigation: (props: { onClearWorkspace?: () => void }) => {
    captured.props = props;
    return null;
  },
}));

vi.mock('./use-managed-session', () => {
  const stable = {
    signals: {},
    events: [],
    loading: false,
    loadingOlder: false,
    olderCursor: null,
    error: undefined,
    stoppedReason: undefined,
    summaryRequestSeq: 0,
    summaryTurnConflict: undefined,
    summaryTurnConflictRef: { current: null },
    applyPrs: [],
    deliverablesVersion: 0,
    applyTitle: () => {},
    loadOlder: () => {},
    markSessionClosed: () => {},
    refreshSummary: () => {},
    reload: () => {},
  };
  return {
    useManagedSession: () => ({ ...stable, summary: undefined }),
  };
});

vi.mock('../MessageList', () => ({ MessageList: () => null }));
vi.mock('../ChatEditor', () => ({ ChatEditor: () => null }));

it('passes a stable onClearWorkspace callback from the page that clears via onSessionWorkspaceChange(null)', async () => {
  stubMatchMedia(true);
  captured.props = undefined;
  const summary = makeManagedSessionSummary('s1', {
    workspace: { workspaceId: 'ws', cwdRelative: '.' },
  });
  const slot = document.body.appendChild(document.createElement('div'));
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    container.remove();
    slot.remove();
    vi.unstubAllGlobals();
  });
  const provider: ManagedAgentProvider = {
    storageKey: 'clear-workspace-page',
    canCancel: false,
    workspaceBinding: { agentId: 'agent' },
    listSessions: vi.fn().mockResolvedValue({ sessions: [summary] }),
    getSession: vi.fn().mockResolvedValue(summary),
    getTranscript: vi
      .fn()
      .mockResolvedValue(makeManagedSessionTranscript('s1')),
    subscribeEvents: vi.fn(),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
  } as unknown as ManagedAgentProvider;
  const onSessionWorkspaceChange = vi.fn();

  const view = () => (
    <I18nProvider language="en">
      <ManagedSessionsPage
        navigationTarget={slot}
        sessionId="s1"
        workspaceId="ws"
        onSelectSession={vi.fn()}
        onSessionWorkspaceChange={onSessionWorkspaceChange}
        managedAgentProvider={provider}
      />
    </I18nProvider>
  );
  await act(async () => root.render(view()));
  await vi.waitFor(() =>
    expect(captured.props?.onClearWorkspace).toBeTypeOf('function'),
  );
  const first = captured.props!.onClearWorkspace;
  await act(async () => root.render(view()));
  expect(captured.props!.onClearWorkspace).toBe(first);

  onSessionWorkspaceChange.mockClear();
  await act(async () => captured.props!.onClearWorkspace!());
  expect(onSessionWorkspaceChange).toHaveBeenCalledTimes(1);
  expect(onSessionWorkspaceChange).toHaveBeenCalledWith(null);
});
