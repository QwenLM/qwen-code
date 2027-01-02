// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonClient,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@qwen-code/web-shell/daemon-react-sdk')
  >()),
  useWorkspace: () => ({ client: {}, capabilities: { features: [] } }),
}));

const { I18nProvider } = await import('../../i18n');
const { WorkspaceSection } = await import('./WorkspaceSection');

const workspace: DaemonWorkspaceCapability = {
  id: 'secondary',
  cwd: '/tmp/secondary',
  primary: false,
  trusted: true,
};
const own = {
  sessionId: 'own',
  displayName: 'Own session',
  sourceType: 'default',
} as DaemonSessionSummary;
const run = {
  sessionId: 'run',
  displayName: 'Review PRs · 08-31 09:30',
  sourceType: 'default',
  sourceId: 'scheduled_task_run:task-1',
  parentSessionId: 'controller',
} as DaemonSessionSummary;
const runChild = {
  sessionId: 'run-child',
  displayName: 'Review one PR',
  sourceType: 'workspace_send',
  parentSessionId: 'run',
} as DaemonSessionSummary;

let root: Root;
let container: HTMLDivElement;

async function render(
  sessions: DaemonSessionSummary[],
  searchQuery = '',
  editingSessionId?: string,
  groups: Array<{ id: string; name: string; color: 'blue' }> = [],
) {
  const client = {
    workspaceByCwd: () => ({
      listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
      listSessionGroups: vi.fn().mockResolvedValue({ groups }),
    }),
    searchWorkspaceSessions: vi.fn().mockResolvedValue({ results: [] }),
  } as unknown as DaemonClient;
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <WorkspaceSection
          workspace={workspace}
          client={client}
          reloadToken={0}
          expanded
          organizationEnabled={groups.length > 0}
          ungroupedLabel="Ungrouped"
          sourceType="default"
          searchQuery={searchQuery}
          editingSessionId={editingSessionId}
          renderSession={(session, options) => (
            <div
              key={session.sessionId}
              data-row-id={session.sessionId}
              data-parent-id={session.parentSessionId}
              data-depth={options?.tree?.depth}
              data-task={options?.taskLabel}
            >
              {session.sessionId}
              {options?.tree?.childCount ? (
                <button
                  type="button"
                  aria-label="Toggle sub-sessions"
                  onClick={options.tree.onToggle}
                />
              ) : null}
            </div>
          )}
        />
      </I18nProvider>,
    );
  });
}

const rows = () =>
  Array.from(
    container.querySelectorAll<HTMLElement>('[data-row-id]'),
    (row) => row.dataset.rowId,
  );
const header = () =>
  container.querySelector<HTMLButtonElement>(
    'section[aria-label="Review PRs"] button[aria-expanded]',
  )!;

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
});

describe('WorkspaceSection scheduled tasks', () => {
  it('starts folded below own sessions and remembers being opened', async () => {
    await render([run, own]);
    expect(rows()).toEqual(['own']);

    act(() => header().click());
    expect(rows()).toEqual(['own', 'run']);
    expect(
      container.querySelector('[data-task="Review PRs"]')?.textContent,
    ).toBe('run');

    act(() => root.unmount());
    root = createRoot(container);
    await render([run, own]);
    expect(rows()).toEqual(['own', 'run']);
  });

  it('nests a sub-session under its run without counting it as another run', async () => {
    await render([runChild, run, own]);
    expect(rows()).toEqual(['own']);
    expect(header().textContent).toBe('Review PRs· 1');

    act(() => header().click());
    expect(rows()).toEqual(['own', 'run']);
    const runRow = container.querySelector('[data-row-id="run"]')!;
    expect(runRow.getAttribute('data-parent-id')).toBe('controller');

    act(() => runRow.querySelector('button')!.click());
    expect(rows()).toEqual(['own', 'run', 'run-child']);
    expect(runRow.nextElementSibling?.getAttribute('data-depth')).toBe('1');
  });

  it('shows the approval from a scheduled child in a collapsed named group', async () => {
    const groups = [{ id: 'g', name: 'Reviews', color: 'blue' as const }];
    await render(
      [
        { ...runChild, isWaitingForPermission: true },
        { ...run, groupId: 'g' },
        own,
      ],
      '',
      '',
      groups,
    );
    const members = (label: string) =>
      Array.from(
        container.querySelectorAll<HTMLElement>(
          `section[aria-label="${label}"] [data-row-id]`,
        ),
        (row) => row.dataset.rowId,
      );
    expect(members('Reviews')).toEqual(['run']);
    expect(members('Ungrouped')).toEqual(['own']);

    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-row-id="run"] button')!
        .click(),
    );
    expect(members('Reviews')).toEqual(['run', 'run-child']);

    const groupHeader = container.querySelector<HTMLButtonElement>(
      'section[aria-label="Reviews"] button[aria-expanded]',
    )!;
    act(() => groupHeader.click());
    expect(members('Reviews')).toEqual([]);
    expect(groupHeader.textContent).toBe('Reviews1 Approval· 1');
  });

  it('temporarily shows the run and its child during rename', async () => {
    const sessions = [run, runChild, own];
    await render(sessions, '', runChild.sessionId);
    expect(rows()).toEqual(['own', 'run', 'run-child']);

    await render(sessions);
    expect(rows()).toEqual(['own']);
    act(() => header().click());
    expect(rows()).toEqual(['own', 'run']);
  });

  it('shows matching runs during a search without opening the task', async () => {
    await render([run, own], 'Review');
    expect(rows()).toEqual(['run']);

    act(() => header().click());
    expect(rows()).toEqual(['run']);

    await render([run, own]);
    expect(rows()).toEqual(['own']);
  });
});
