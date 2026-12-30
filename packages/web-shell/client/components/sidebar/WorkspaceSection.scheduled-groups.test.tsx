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
} as DaemonSessionSummary;
const runChild = {
  sessionId: 'run-child',
  displayName: 'Review one PR',
  sourceType: 'default',
  parentSessionId: 'run',
} as DaemonSessionSummary;

let root: Root;
let container: HTMLDivElement;

async function render(sessions: DaemonSessionSummary[], searchQuery = '') {
  const client = {
    workspaceByCwd: () => ({
      listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
      listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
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
          sourceType="default"
          searchQuery={searchQuery}
          renderSession={(session, options) => (
            <div key={session.sessionId} data-task={options?.taskLabel}>
              {session.sessionId}
            </div>
          )}
        />
      </I18nProvider>,
    );
  });
}

const rows = () =>
  Array.from(container.querySelectorAll('div'))
    .filter((node) => node.childElementCount === 0)
    .map((node) => node.textContent)
    .filter((text) => ['own', 'run', 'run-child'].includes(text ?? ''));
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

  it('keeps a sub-session of a run out of the own sessions', async () => {
    await render([runChild, run, own]);
    expect(rows()).toEqual(['own']);
    expect(header().textContent).toBe('Review PRs· 1');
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
