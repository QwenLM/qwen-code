// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonCapabilities,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import {
  deriveSessionCards,
  getSessionIdentity,
} from '../overview/overview-model';
import type { EventInboxItem } from './event-inbox-types';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const deleteSessionsData = vi.fn();
const archiveSessionsData = vi.fn();
let currentSessionId = 'other';

const mockClient = {
  deleteSessionsData,
  archiveSessionsData,
  deleteStandaloneSessions: vi.fn(),
  archiveStandaloneSessions: vi.fn(),
  workspaceByCwd: vi.fn(),
  cancel: vi.fn(),
  closeSession: vi.fn(),
  detachSession: vi.fn(),
};

const mockCapabilities: DaemonCapabilities = {
  features: [
    'session_archive',
    'session_archive_idle_guard',
    'session_delete_idle_guard',
  ],
  workspaceCwd: '/w',
  workspaces: [{ id: 'w-p', cwd: '/w', primary: true, trusted: true }],
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ client: mockClient }),
  useConnection: () => ({
    sessionId: currentSessionId,
    workspaceCwd: '/w',
    capabilities: mockCapabilities,
  }),
  useActions: () => ({}),
}));

const { useInboxBatch } = await import('./useInboxBatch');

const session: DaemonSessionSummary = {
  sessionId: 's1',
  workspaceCwd: '/w',
  displayName: 'Session 1',
  clientCount: 0,
  updatedAt: '2026-01-01T00:00:00Z',
};

const [card] = deriveSessionCards([session], undefined, []);
const key = getSessionIdentity(card!);
const item: EventInboxItem = {
  id: 'item-1',
  kind: 'idle',
  entityKey: key,
  sessionId: 's1',
  workspaceCwd: '/w',
  title: 'Session 1',
  summary: '',
  updatedAt: '2026-01-01T00:00:00Z',
  card: card!,
};

function Harness({
  onSessionsDeleted,
  onCurrentSessionRemoved,
  onReady,
}: {
  onSessionsDeleted: (ids: readonly string[]) => void;
  onCurrentSessionRemoved?: (session: {
    sessionId: string;
    workspaceCwd: string;
  }) => void;
  onReady: (api: ReturnType<typeof useInboxBatch>) => void;
}) {
  const api = useInboxBatch({
    cards: [card!],
    sessions: new Map([[key, session]]),
    visible: [item],
    primary: '/w',
    ready: () => true,
    duplicate: new Set(),
    refresh: vi.fn(),
    closeTarget: vi.fn(),
    acknowledge: vi.fn(),
    setError: vi.fn(),
    onOpenSession: vi.fn(),
    onCurrentSessionRemoved,
    onSessionsDeleted,
  });
  onReady(api);
  return <>{api.dialog}</>;
}

describe('useInboxBatch delete pruning', () => {
  let container: HTMLDivElement | null = null;
  let portalRoot: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    deleteSessionsData.mockReset();
    archiveSessionsData.mockReset();
    currentSessionId = 'other';
    container = document.createElement('div');
    portalRoot = document.createElement('div');
    document.body.append(container, portalRoot);
    root = createRoot(container);
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    portalRoot?.remove();
    container = null;
    portalRoot = null;
  });

  it('prunes deleted sessions even if the panel unmounts before the delete resolves', async () => {
    let settleDelete: (value: unknown) => void = () => {};
    deleteSessionsData.mockReturnValue(
      new Promise((resolve) => {
        settleDelete = resolve;
      }),
    );
    const onSessionsDeleted = vi.fn();
    let latestApi: ReturnType<typeof useInboxBatch> | undefined;

    act(() => {
      root!.render(
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <I18nProvider initialLanguage="en">
            <Harness
              onSessionsDeleted={onSessionsDeleted}
              onReady={(api) => {
                latestApi = api;
              }}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });

    act(() => {
      latestApi!.request(item, 'delete');
    });

    const confirmBtn = portalRoot!.querySelector<HTMLButtonElement>(
      '[data-testid="event-inbox-confirm"]',
    );
    expect(confirmBtn).not.toBeNull();
    act(() => {
      confirmBtn!.click();
    });
    expect(deleteSessionsData).toHaveBeenCalledTimes(1);

    // Unmount while the daemon delete request is still in flight.
    act(() => {
      root!.unmount();
      root = null;
    });

    await act(async () => {
      settleDelete({ removed: ['s1'], notFound: [], errors: [] });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onSessionsDeleted).toHaveBeenCalledTimes(1);
    expect(onSessionsDeleted).toHaveBeenCalledWith(['s1']);
  });

  it('prunes sessions reported as removed even when the daemon also returns a maintenance error', async () => {
    deleteSessionsData.mockResolvedValue({
      removed: ['s1'],
      notFound: [],
      errors: [
        {
          sessionId: 's1',
          error: 'Scheduled task lifecycle update failed.',
        },
      ],
    });
    const onSessionsDeleted = vi.fn();
    let latestApi: ReturnType<typeof useInboxBatch> | undefined;

    act(() => {
      root!.render(
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <I18nProvider initialLanguage="en">
            <Harness
              onSessionsDeleted={onSessionsDeleted}
              onReady={(api) => {
                latestApi = api;
              }}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });

    act(() => {
      latestApi!.request(item, 'delete');
    });

    const confirmBtn = portalRoot!.querySelector<HTMLButtonElement>(
      '[data-testid="event-inbox-confirm"]',
    );
    expect(confirmBtn).not.toBeNull();
    await act(async () => {
      confirmBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onSessionsDeleted).toHaveBeenCalledTimes(1);
    expect(onSessionsDeleted).toHaveBeenCalledWith(['s1']);
    // Retry dialog still surfaces the maintenance error.
    expect(portalRoot!.textContent).toContain(
      'Scheduled task lifecycle update failed.',
    );
  });

  it('does not call onSessionsDeleted when archiving sessions', async () => {
    archiveSessionsData.mockResolvedValue({
      archived: ['s1'],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    });
    const onSessionsDeleted = vi.fn();
    let latestApi: ReturnType<typeof useInboxBatch> | undefined;

    act(() => {
      root!.render(
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <I18nProvider initialLanguage="en">
            <Harness
              onSessionsDeleted={onSessionsDeleted}
              onReady={(api) => {
                latestApi = api;
              }}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });

    act(() => {
      latestApi!.request(item, 'archive');
    });

    const confirmBtn = portalRoot!.querySelector<HTMLButtonElement>(
      '[data-testid="event-inbox-confirm"]',
    );
    expect(confirmBtn).not.toBeNull();
    await act(async () => {
      confirmBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(archiveSessionsData).toHaveBeenCalledTimes(1);
    expect(onSessionsDeleted).not.toHaveBeenCalled();
  });

  it('hands off the current session when deleted with a maintenance error', async () => {
    currentSessionId = 's1';
    deleteSessionsData.mockResolvedValue({
      removed: ['s1'],
      notFound: [],
      errors: [
        {
          sessionId: 's1',
          error: 'Scheduled task lifecycle update failed.',
        },
      ],
    });
    const onSessionsDeleted = vi.fn();
    const onCurrentSessionRemoved = vi.fn();
    let latestApi: ReturnType<typeof useInboxBatch> | undefined;

    act(() => {
      root!.render(
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <I18nProvider initialLanguage="en">
            <Harness
              onSessionsDeleted={onSessionsDeleted}
              onCurrentSessionRemoved={onCurrentSessionRemoved}
              onReady={(api) => {
                latestApi = api;
              }}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });

    act(() => {
      latestApi!.request(item, 'delete');
    });
    const confirmBtn = portalRoot!.querySelector<HTMLButtonElement>(
      '[data-testid="event-inbox-confirm"]',
    );
    expect(confirmBtn).not.toBeNull();
    await act(async () => {
      confirmBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onSessionsDeleted).toHaveBeenCalledWith(['s1']);
    expect(onCurrentSessionRemoved).toHaveBeenCalledTimes(1);
    expect(onCurrentSessionRemoved).toHaveBeenCalledWith({
      sessionId: 's1',
      workspaceCwd: '/w',
    });
  });

  it('does not hand off or prune the current session when deletion fails without removing it', async () => {
    currentSessionId = 's1';
    deleteSessionsData.mockResolvedValue({
      removed: [],
      notFound: [],
      errors: [{ sessionId: 's1', error: 'busy' }],
    });
    const onSessionsDeleted = vi.fn();
    const onCurrentSessionRemoved = vi.fn();
    let latestApi: ReturnType<typeof useInboxBatch> | undefined;

    act(() => {
      root!.render(
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <I18nProvider initialLanguage="en">
            <Harness
              onSessionsDeleted={onSessionsDeleted}
              onCurrentSessionRemoved={onCurrentSessionRemoved}
              onReady={(api) => {
                latestApi = api;
              }}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });

    act(() => {
      latestApi!.request(item, 'delete');
    });
    const confirmBtn = portalRoot!.querySelector<HTMLButtonElement>(
      '[data-testid="event-inbox-confirm"]',
    );
    expect(confirmBtn).not.toBeNull();
    await act(async () => {
      confirmBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onSessionsDeleted).not.toHaveBeenCalled();
    expect(onCurrentSessionRemoved).not.toHaveBeenCalled();
  });
});
