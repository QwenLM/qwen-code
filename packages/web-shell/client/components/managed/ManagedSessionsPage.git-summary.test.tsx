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

const detailState = vi.hoisted(() => ({
  summary: undefined as unknown,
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
    useManagedSession: () => ({
      ...stable,
      summary: detailState.summary,
    }),
  };
});

vi.mock('../MessageList', () => ({ MessageList: () => null }));
vi.mock('../ChatEditor', () => ({ ChatEditor: () => null }));

it('keeps an open Git dialog and menu entry across a summary reload gap without terminal or auth signals', async () => {
  stubMatchMedia(true);
  const summary = makeManagedSessionSummary('s1', {
    workspace: { workspaceId: 'ws', cwdRelative: '.' },
  });
  detailState.summary = summary;
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });
  let readSignal: AbortSignal | undefined;
  const provider: ManagedAgentProvider = {
    storageKey: 'summary-gap',
    canCancel: false,
    gitDiscovery: {
      capabilities: vi.fn().mockResolvedValue({ gitInspect: false }),
      readWorkspaceGit: vi.fn().mockImplementation(
        (_req: unknown, signal: AbortSignal) =>
          new Promise(() => {
            readSignal = signal;
          }),
      ),
    },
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

  const view = () => (
    <I18nProvider language="en">
      <ManagedSessionsPage
        sessionId="s1"
        onSelectSession={vi.fn()}
        managedAgentProvider={provider}
      />
    </I18nProvider>
  );
  await act(async () => root.render(view()));
  const trigger = await vi.waitFor(() =>
    container.querySelector<HTMLElement>('[aria-label^="Session actions:"]'),
  );
  await act(async () =>
    trigger!.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    ),
  );
  const gitItem = [
    ...document.querySelectorAll<HTMLElement>('[role=menuitem]'),
  ].find((item) => item.textContent === 'Git')!;
  await act(async () => gitItem.click());
  expect(document.querySelector('[role=dialog]')).not.toBeNull();

  await act(async () => {
    detailState.summary = undefined;
    root.render(view());
    await new Promise((done) => setTimeout(done, 20));
  });

  expect(document.querySelector('[role=dialog]')).not.toBeNull();
  expect(readSignal?.aborted).toBe(false);
  const currentTrigger = container.querySelector<HTMLElement>(
    '[aria-label^="Session actions:"]',
  )!;
  await act(async () =>
    currentTrigger.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    ),
  );
  const menuItems = [...document.querySelectorAll('[role=menuitem]')].map(
    (item) => item.textContent,
  );
  expect(menuItems).toContain('Git');
});
