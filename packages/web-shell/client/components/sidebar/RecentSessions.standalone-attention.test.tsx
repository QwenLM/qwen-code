// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';
import { RecentSessions } from './RecentSessions';

const { t } = vi.hoisted(() => ({ t: vi.fn((key: string) => key) }));
vi.mock('../../i18n', () => ({ useI18n: () => ({ t }) }));
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
let listWorkspaceSessionsPage: ReturnType<typeof vi.fn>;
let listStandaloneSessionsPage: ReturnType<typeof vi.fn>;
let listSessionsCatalog: ReturnType<typeof vi.fn>;
let client: DaemonClient;

async function render(extra: {
  liveStateChangeToken?: number;
  onStandaloneSessionsChange: (
    sessions: readonly DaemonSessionSummary[] | null,
  ) => void;
  consumeLiveStateDirtyWorkspaces: () => ReadonlySet<string> | undefined;
}) {
  await act(async () =>
    root.render(
      <RecentSessions
        client={client}
        onNewSession={() => {}}
        newSessionDisabled={false}
        workspaces={[
          { id: 'p', cwd: '/project', primary: true, trusted: true },
        ]}
        includeStandalone
        sourceMetadataEnabled
        organizationEnabled
        currentSessionId="standalone"
        liveStateChangeToken={extra.liveStateChangeToken}
        onStandaloneSessionsChange={extra.onStandaloneSessionsChange}
        consumeLiveStateDirtyWorkspaces={extra.consumeLiveStateDirtyWorkspaces}
        renderSession={(entry) => (
          <button title={entry.session.displayName}>
            {entry.session.displayName}
          </button>
        )}
      />,
    ),
  );
}

beforeEach(() => {
  t.mockClear();
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  listWorkspaceSessionsPage = vi.fn().mockResolvedValue({ sessions: [] });
  listStandaloneSessionsPage = vi.fn().mockResolvedValue({ sessions: [] });
  listSessionsCatalog = vi.fn().mockResolvedValue({ v: 1, workspaces: [] });
  client = {
    listWorkspaceSessionsPage,
    listStandaloneSessionsPage,
    listSessionsCatalog,
  } as unknown as DaemonClient;
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('recent sessions standalone attention reporting', () => {
  it('never republishes archived or deleted standalone waits on workspace wakes', async () => {
    const wait = { sessionId: 'wait', isWaitingForPermission: true };
    listStandaloneSessionsPage.mockResolvedValue({ sessions: [wait] });
    const report = vi.fn();
    const extra = {
      onStandaloneSessionsChange: report,
      consumeLiveStateDirtyWorkspaces: () => new Set(['/project']),
    };
    await render(extra);
    expect(report).toHaveBeenLastCalledWith([wait]);
    const store = getSessionCatalogStore(client);
    report.mockClear();
    act(() => store.markSessionsArchived(['wait'], '/project'));
    expect(report).not.toHaveBeenCalled();
    act(() => store.markSessionsArchived(['wait']));
    expect(report).toHaveBeenLastCalledWith([]);
    await render({ ...extra, liveStateChangeToken: 1 });
    expect(report).toHaveBeenCalledTimes(1);
    act(() => store.unmarkSessionsArchived(['wait']));
    expect(report).toHaveBeenLastCalledWith([wait]);
    act(() => store.markStandaloneSessionsDeleted(['wait']));
    expect(report).toHaveBeenLastCalledWith([]);
    expect(listStandaloneSessionsPage).toHaveBeenCalledTimes(1);
  });

  it('keeps reporting null on a targeted reload after a rejected standalone fetch', async () => {
    const reports: Array<readonly DaemonSessionSummary[] | null> = [];
    let dirty: ReadonlySet<string> = new Set(['/project']);
    const extra = {
      onStandaloneSessionsChange: (
        sessions: readonly DaemonSessionSummary[] | null,
      ) => {
        reports.push(sessions);
      },
      consumeLiveStateDirtyWorkspaces: () => dirty,
    };
    listStandaloneSessionsPage.mockRejectedValue(new Error('unavailable'));
    await render(extra);
    expect(reports.at(-1)).toBeNull();

    // A live-state wake refetches only the dirty workspaces, so the emptied
    // standalone cache stays invalid and must still not be reported as real.
    await render({ ...extra, liveStateChangeToken: 1 });
    expect(reports.at(-1)).toBeNull();

    // The next full poll succeeds, which is what makes the cache valid again.
    listStandaloneSessionsPage.mockResolvedValue({ sessions: [] });
    dirty = new Set();
    await render({ ...extra, liveStateChangeToken: 2 });
    expect(reports.at(-1)).toEqual([]);
  });
});
