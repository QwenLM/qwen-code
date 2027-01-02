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
  DaemonSessionClient,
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

const restoreWorktreeSession = vi.fn();

const mockClient = {
  deleteSessionsData: vi.fn(),
  archiveSessionsData: vi.fn(),
  deleteStandaloneSessions: vi.fn(),
  archiveStandaloneSessions: vi.fn(),
  workspaceByCwd: vi.fn(),
  cancel: vi.fn(),
  closeSession: vi.fn(),
  detachSession: vi.fn(),
};

const mockCapabilities: DaemonCapabilities = {
  features: ['session_worktree_restore_v1'],
  workspaceCwd: '/w',
  workspaces: [{ id: 'w-p', cwd: '/w', primary: true, trusted: true }],
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ client: mockClient }),
  useConnection: () => ({
    sessionId: 'other',
    workspaceCwd: '/w',
    capabilities: mockCapabilities,
  }),
  useActions: () => ({ restoreWorktreeSession }),
}));

const { useInboxBatch } = await import('./useInboxBatch');

const session: DaemonSessionSummary = {
  sessionId: 's1',
  workspaceCwd: '/w',
  displayName: 'Sleeping session',
  clientCount: 0,
  updatedAt: '2026-01-01T00:00:00Z',
  worktree: {
    slug: 'gone',
    path: '/w/.qwen/worktrees/gone',
    branch: '',
    worktreeRemoved: { archiveKey: 'snap' },
    canRestore: true,
  },
};

const [card] = deriveSessionCards([session], undefined, []);
const key = getSessionIdentity(card!);
const item: EventInboxItem = {
  id: 'item-1',
  kind: 'idle',
  entityKey: key,
  sessionId: 's1',
  workspaceCwd: '/w',
  title: 'Sleeping session',
  summary: '',
  updatedAt: '2026-01-01T00:00:00Z',
  card: card!,
};

function Harness({
  onOpenSession,
  onReady,
}: {
  onOpenSession: Parameters<typeof useInboxBatch>[0]['onOpenSession'];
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
    onOpenSession,
  });
  onReady(api);
  return <>{api.dialog}</>;
}

describe('useInboxBatch restore handoff', () => {
  let container: HTMLDivElement | null = null;
  let portalRoot: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    restoreWorktreeSession.mockReset();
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

  function makeRestored() {
    return {
      sessionId: 's1',
      workspaceCwd: '/w',
      detach: vi.fn(async () => undefined),
    } as unknown as DaemonSessionClient & { detach: ReturnType<typeof vi.fn> };
  }

  function renderHarness(
    onOpenSession: Parameters<typeof useInboxBatch>[0]['onOpenSession'],
  ) {
    let latestApi: ReturnType<typeof useInboxBatch> | undefined;
    act(() => {
      root!.render(
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <I18nProvider initialLanguage="en">
            <Harness
              onOpenSession={onOpenSession}
              onReady={(api) => {
                latestApi = api;
              }}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });
    return () => latestApi!;
  }

  async function triggerRestore(
    getApi: () => ReturnType<typeof useInboxBatch>,
  ) {
    act(() => {
      getApi().request(item, 'restore');
    });
    const confirm = portalRoot!.querySelector<HTMLButtonElement>(
      '[data-testid="event-inbox-confirm"]',
    );
    expect(confirm).not.toBeNull();
    await act(async () => {
      confirm!.click();
    });
  }

  it('detaches the restored client when navigation is refused', async () => {
    const restored = makeRestored();
    restoreWorktreeSession.mockResolvedValueOnce(restored);
    const onOpenSession = vi.fn();
    const getApi = renderHarness(onOpenSession);

    await triggerRestore(getApi);

    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(
      's1',
      '/w',
      undefined,
      restored,
      { onRestoreAccepted: expect.any(Function) },
    );
    expect(restored.detach).toHaveBeenCalledOnce();
  });

  it('skips detach once onOpenSession accepts ownership', async () => {
    const restored = makeRestored();
    restoreWorktreeSession.mockResolvedValueOnce(restored);
    const onOpenSession = vi.fn(
      async (
        _id: string,
        _cwd?: string,
        _ctx?: unknown,
        _client?: DaemonSessionClient,
        options?: { onRestoreAccepted?: () => void },
      ) => {
        options?.onRestoreAccepted?.();
      },
    );
    const getApi = renderHarness(onOpenSession);

    await triggerRestore(getApi);

    expect(onOpenSession).toHaveBeenCalledOnce();
    expect(restored.detach).not.toHaveBeenCalled();
  });

  it('detaches the restored client if unmounted before restore settles', async () => {
    const restored = makeRestored();
    let resolveRestore!: (value: DaemonSessionClient) => void;
    restoreWorktreeSession.mockReturnValueOnce(
      new Promise<DaemonSessionClient>((resolve) => {
        resolveRestore = resolve;
      }),
    );
    const onOpenSession = vi.fn();
    const getApi = renderHarness(onOpenSession);

    act(() => {
      getApi().request(item, 'restore');
    });
    act(() => {
      portalRoot!
        .querySelector<HTMLButtonElement>(
          '[data-testid="event-inbox-confirm"]',
        )!
        .click();
    });
    act(() => {
      root!.unmount();
      root = null;
    });
    await act(async () => {
      resolveRestore(restored);
      await Promise.resolve();
    });

    expect(onOpenSession).not.toHaveBeenCalled();
    expect(restored.detach).toHaveBeenCalledOnce();
  });

  it('swallows a detach rejection after declined navigation without surfacing raw batch errors', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const restored = makeRestored();
      restored.detach.mockRejectedValueOnce(new Error('raw detach rpc detail'));
      restoreWorktreeSession.mockResolvedValueOnce(restored);
      const onOpenSession = vi.fn();
      const getApi = renderHarness(onOpenSession);

      await triggerRestore(getApi);

      expect(restored.detach).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(
        '[web-shell] inbox restore detach failed:',
        expect.objectContaining({ message: 'raw detach rpc detail' }),
      );
      expect(portalRoot!.textContent).not.toContain('raw detach rpc detail');
      expect(
        portalRoot!.querySelector('[data-testid="event-inbox-retry"]'),
      ).toBeNull();
    } finally {
      warn.mockRestore();
    }
  });

  it('preserves the original open error when detach also rejects before acceptance', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const restored = makeRestored();
      restored.detach.mockRejectedValueOnce(
        new Error('detach secondary error'),
      );
      restoreWorktreeSession.mockResolvedValueOnce(restored);
      const onOpenSession = vi.fn(async () => {
        throw new Error('open primary error');
      });
      const getApi = renderHarness(onOpenSession);

      await triggerRestore(getApi);

      expect(restored.detach).toHaveBeenCalledOnce();
      expect(portalRoot!.textContent).toContain('open primary error');
      expect(portalRoot!.textContent).not.toContain('detach secondary error');
    } finally {
      warn.mockRestore();
    }
  });
});
