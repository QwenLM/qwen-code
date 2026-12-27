// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { RecentSessions, type RecentSessionEntry } from './RecentSessions';

const { t } = vi.hoisted(() => ({ t: vi.fn((key: string) => key) }));
vi.mock('../../i18n', () => ({ useI18n: () => ({ t }) }));
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const session = (
  sessionId: string,
  updatedAt: string,
  extra: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary => ({
  sessionId,
  workspaceCwd: '/project',
  displayName: sessionId,
  updatedAt,
  ...extra,
});

let root: Root;
let container: HTMLDivElement;
let listWorkspaceSessionsPage: ReturnType<typeof vi.fn>;
let listStandaloneSessionsPage: ReturnType<typeof vi.fn>;

async function renderRecent(
  renderSession: (entry: RecentSessionEntry, ambiguousId: boolean) => ReactNode,
) {
  const client = {
    listWorkspaceSessionsPage,
    listStandaloneSessionsPage,
  } as unknown as DaemonClient;
  await act(async () =>
    root.render(
      <RecentSessions
        client={client}
        onNewSession={() => {}}
        newSessionDisabled={false}
        workspaces={[
          { id: 'p', cwd: '/project', primary: true, trusted: true },
          { id: 'other', cwd: '/other', primary: false, trusted: true },
        ]}
        includeStandalone
        sourceMetadataEnabled
        organizationEnabled
        refreshKey={0}
        refreshPaused={false}
        renderSession={renderSession}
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
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    get: () => false,
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('RecentSessions ambiguousId detection', () => {
  it('flags bare IDs shared by workspace and standalone rows', async () => {
    listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [session('same', '2026-10-20')],
    });
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        session('same', '2026-10-20'),
        session('unique', '2026-10-21'),
      ],
    });
    await renderRecent((entry, ambiguousId) => (
      <span>{`${entry.workspaceCwd ?? 'standalone'}:${entry.session.sessionId}:${ambiguousId}`}</span>
    ));
    expect(
      Array.from(
        container.querySelectorAll('span'),
        (node) => node.textContent,
      ),
    ).toEqual(
      expect.arrayContaining([
        '/project:same:true',
        '/other:same:true',
        'standalone:same:true',
        'standalone:unique:false',
      ]),
    );
  });

  it('flags bare IDs whose cross-scope twin is truncated past the 20-row Recent window', async () => {
    const newer = Array.from({ length: 21 }, (_, index) =>
      session(
        `new-${index}`,
        `2026-10-25T${String(index).padStart(2, '0')}:00:00Z`,
      ),
    );
    listWorkspaceSessionsPage.mockImplementation(async (cwd: string) => ({
      sessions:
        cwd === '/project'
          ? [
              session('twin', '2026-10-26T12:00:00Z'),
              session('solo', '2026-10-26T11:00:00Z'),
              ...newer.slice(0, 10),
            ]
          : newer.slice(10),
    }));
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        ...newer
          .slice(0, 20)
          .map((_item, idx) =>
            session(
              `st-new-${idx}`,
              `2026-10-25T23:${String(idx).padStart(2, '0')}:00Z`,
            ),
          ),
        session('twin', '2026-10-01T00:00:00Z'),
      ],
    });
    await renderRecent((entry, ambiguousId) => (
      <span>{`${entry.workspaceCwd ?? 'standalone'}:${entry.session.sessionId}:${ambiguousId}`}</span>
    ));
    const rows = Array.from(
      container.querySelectorAll('span'),
      (node) => node.textContent,
    );
    expect(rows).toContain('/project:twin:true');
    expect(rows).toContain('/project:solo:false');
    expect(rows).not.toContain('standalone:twin:true');
  });
});
