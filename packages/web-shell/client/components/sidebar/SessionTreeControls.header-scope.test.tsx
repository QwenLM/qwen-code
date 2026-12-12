// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type {
  DaemonClient,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { I18nProvider, getTranslator } from '../../i18n';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';
import {
  resolveHeaderParentSession,
  resolveParentNavigationWorkspaceFacts,
  useParentSessionDetails,
} from './SessionTreeControls';
import { resolveSessionPrWorkspaceScope } from './session-pr-refresh';

const t = getTranslator('en');

function ws(
  cwd: string,
  patch: Partial<DaemonWorkspaceCapability> = {},
): DaemonWorkspaceCapability {
  return { id: cwd, cwd, primary: false, trusted: true, ...patch };
}

function makeSession(
  sessionId: string,
  patch: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    displayName: sessionId,
    ...patch,
  };
}

interface Scenario {
  name: string;
  childCwd: string;
  parentSessionId: string;
  workspaces: readonly DaemonWorkspaceCapability[];
  workspaceCatalogAdvertised: boolean;
  primaryWorkspaceCwd: string | undefined;
  lockedWorkspaceCwd: string | undefined;
  openable: boolean;
}

const parents = [
  makeSession('parent-live', {
    workspaceCwd: '/live',
    displayName: 'Live Parent',
  }),
  makeSession('parent-primary', {
    workspaceCwd: '/primary',
    displayName: 'Primary Parent',
  }),
  makeSession('parent-untrusted', {
    workspaceCwd: '/locked-out',
    displayName: 'Untrusted Parent',
  }),
  makeSession('parent-unknown', {
    workspaceCwd: '/unadvertised',
    displayName: 'Unadvertised Parent',
  }),
  makeSession('parent-b', { workspaceCwd: '/b', displayName: 'B Parent' }),
];

function makeClient(): DaemonClient {
  return {
    listWorkspaceSessionsPage: vi.fn(async (cwd: string) => ({
      sessions: parents.filter((parent) => parent.workspaceCwd === cwd),
      hasMore: false,
      total: 1,
    })),
  } as unknown as DaemonClient;
}

/**
 * Renders both production surfaces for one scenario: the sidebar details
 * resolver (`useParentSessionDetails`, wired exactly like the sidebar) and the
 * chat header resolver.
 */
function AgreementHarness({
  scenario,
  client,
}: {
  scenario: Scenario;
  client: DaemonClient;
}) {
  const getParent = useParentSessionDetails({
    client,
    knownSessions: [],
    resolveWorkspaceScope: (session) =>
      resolveSessionPrWorkspaceScope({
        sessionWorkspaceCwd: session.workspaceCwd,
        workspaces: scenario.workspaces,
        workspaceCatalogAdvertised: scenario.workspaceCatalogAdvertised,
        primaryWorkspaceCwd: scenario.primaryWorkspaceCwd,
        lockedWorkspaceCwd: scenario.lockedWorkspaceCwd,
        allowImplicitPrimaryFallback: true,
      }),
    lockedWorkspaceCwd: scenario.lockedWorkspaceCwd,
    onOpenSession: () => {},
  });
  const child = makeSession('child', {
    workspaceCwd: scenario.childCwd,
    parentSessionId: scenario.parentSessionId,
  });
  const details = getParent(child, scenario.childCwd, false);
  const header = resolveHeaderParentSession({
    enabled: true,
    sessionId: child.sessionId,
    sessionContextKind: undefined,
    currentSessionSummary: child,
    workspaceCwd: scenario.childCwd,
    client,
    workspaces: scenario.workspaces,
    workspaceCatalogAdvertised: scenario.workspaceCatalogAdvertised,
    primaryWorkspaceCwd: scenario.primaryWorkspaceCwd,
    lockedWorkspaceCwd: scenario.lockedWorkspaceCwd,
    t,
    onOpen: () => {},
  });
  return (
    <span
      data-details={details?.onOpen ? 'open' : 'closed'}
      data-header={header?.onOpen ? 'open' : 'closed'}
      data-label={header?.label}
    />
  );
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('header and details surfaces share one parent-navigation policy', () => {
  const client = makeClient();

  beforeAll(async () => {
    const parentCwds = new Set(
      parents.flatMap((parent) =>
        parent.workspaceCwd ? [parent.workspaceCwd] : [],
      ),
    );
    for (const cwd of parentCwds) {
      await getSessionCatalogStore(client).loadOnce(
        { routeKind: 'legacy', workspaceCwd: cwd, options: { pageSize: 200 } },
        { fresh: true },
      );
    }
  });

  const scenarios: Scenario[] = [
    {
      // The old header looked the parent up in the live-filtered list and
      // refused it while the details surfaces allowed navigation.
      name: 'trusted live parent',
      childCwd: '/chat',
      parentSessionId: 'parent-live',
      workspaces: [
        ws('/chat', { primary: true }),
        ws('/live', { kind: 'live' }),
      ],
      workspaceCatalogAdvertised: true,
      primaryWorkspaceCwd: '/chat',
      lockedWorkspaceCwd: undefined,
      openable: true,
    },
    {
      name: 'live parent while locked elsewhere',
      childCwd: '/chat',
      parentSessionId: 'parent-live',
      workspaces: [
        ws('/chat', { primary: true }),
        ws('/live', { kind: 'live' }),
      ],
      workspaceCatalogAdvertised: true,
      primaryWorkspaceCwd: '/chat',
      lockedWorkspaceCwd: '/chat',
      openable: false,
    },
    {
      // Catalog-less daemon: the old header refused whenever the child's cwd
      // differed from the primary cwd.
      name: 'catalog-less primary parent',
      childCwd: '/elsewhere',
      parentSessionId: 'parent-primary',
      workspaces: [],
      workspaceCatalogAdvertised: false,
      primaryWorkspaceCwd: '/primary',
      lockedWorkspaceCwd: undefined,
      openable: true,
    },
    {
      name: 'untrusted parent',
      childCwd: '/chat',
      parentSessionId: 'parent-untrusted',
      workspaces: [
        ws('/chat', { primary: true }),
        ws('/locked-out', { trusted: false }),
      ],
      workspaceCatalogAdvertised: true,
      primaryWorkspaceCwd: '/chat',
      lockedWorkspaceCwd: undefined,
      openable: false,
    },
    {
      name: 'unadvertised foreign parent',
      childCwd: '/chat',
      parentSessionId: 'parent-unknown',
      workspaces: [ws('/chat', { primary: true })],
      workspaceCatalogAdvertised: true,
      primaryWorkspaceCwd: '/chat',
      lockedWorkspaceCwd: undefined,
      openable: false,
    },
    {
      name: 'unadvertised current parent',
      childCwd: '/unadvertised',
      parentSessionId: 'parent-unknown',
      workspaces: [ws('/chat', { primary: true })],
      workspaceCatalogAdvertised: true,
      primaryWorkspaceCwd: '/chat',
      lockedWorkspaceCwd: undefined,
      openable: true,
    },
    {
      name: 'locked same-workspace parent',
      childCwd: '/b',
      parentSessionId: 'parent-b',
      workspaces: [ws('/a', { primary: true }), ws('/b')],
      workspaceCatalogAdvertised: true,
      primaryWorkspaceCwd: '/a',
      lockedWorkspaceCwd: '/b',
      openable: true,
    },
    {
      // Synthetic case: a live workspace is itself the registered primary.
      name: 'live primary parent',
      childCwd: '/other',
      parentSessionId: 'parent-live',
      workspaces: [ws('/live', { kind: 'live', primary: true })],
      workspaceCatalogAdvertised: true,
      primaryWorkspaceCwd: '/live',
      lockedWorkspaceCwd: undefined,
      openable: true,
    },
  ];

  it.each(scenarios)('agrees on "$name": navigable=$openable', (scenario) => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <AgreementHarness scenario={scenario} client={client} />
        </I18nProvider>,
      );
    });
    const expected = scenario.openable ? 'open' : 'closed';
    expect(container.firstChild?.getAttribute('data-header')).toBe(expected);
    expect(container.firstChild?.getAttribute('data-details')).toBe(expected);
  });

  it('derives workspace facts once for the app, sidebar, and overview', () => {
    // Catalog advertised only through connection capabilities: dropping this
    // term in one caller is the exact divergence class this PR closes.
    const connectionOnly = resolveParentNavigationWorkspaceFacts({
      workspaces: [],
      workspaceCapabilities: undefined,
      connectionCapabilities: { workspaces: [], workspaceCwd: '/conn-caps' },
      connectionWorkspaceCwd: '/conn',
    });
    expect(connectionOnly).toEqual({
      workspaceCatalogAdvertised: true,
      primaryWorkspaceCwd: '/conn',
    });

    expect(
      resolveParentNavigationWorkspaceFacts({
        workspaces: [ws('/primary', { primary: true }), ws('/other')],
        workspaceCapabilities: { workspaces: [], workspaceCwd: '/ws-caps' },
        connectionCapabilities: undefined,
        connectionWorkspaceCwd: '/conn',
      }),
    ).toEqual({
      workspaceCatalogAdvertised: true,
      primaryWorkspaceCwd: '/primary',
    });

    expect(
      resolveParentNavigationWorkspaceFacts({
        workspaces: [],
        workspaceCapabilities: { workspaces: [], workspaceCwd: '/ws-caps' },
        connectionCapabilities: { workspaces: [], workspaceCwd: '/conn-caps' },
        connectionWorkspaceCwd: '/conn',
      }),
    ).toEqual({
      workspaceCatalogAdvertised: true,
      primaryWorkspaceCwd: '/ws-caps',
    });

    expect(
      resolveParentNavigationWorkspaceFacts({
        workspaces: [],
        workspaceCapabilities: undefined,
        connectionCapabilities: undefined,
        connectionWorkspaceCwd: '/conn',
      }),
    ).toEqual({
      workspaceCatalogAdvertised: false,
      primaryWorkspaceCwd: '/conn',
    });

    expect(
      resolveParentNavigationWorkspaceFacts({
        workspaces: [ws('/p', { primary: true })],
      }),
    ).toEqual({
      workspaceCatalogAdvertised: true,
      primaryWorkspaceCwd: '/p',
    });
  });

  it('has every parent-navigation caller delegate to the shared helper', () => {
    const testPath = expect.getState().testPath;
    if (!testPath) {
      throw new Error('Source contract requires the absolute test file path.');
    }
    const sidebarDir = dirname(testPath);
    for (const file of [
      join(sidebarDir, '..', '..', 'App.tsx'),
      join(sidebarDir, 'WebShellSidebar.tsx'),
      join(sidebarDir, '..', 'SessionOverviewPanel.tsx'),
      join(sidebarDir, 'SessionTreeControls.tsx'),
    ]) {
      expect(existsSync(file)).toBe(true);
      const source = readFileSync(file, 'utf8');
      expect(source).toContain('resolveParentNavigationWorkspaceFacts(');
      // A reintroduced private derivation must not restore its old inline
      // `const workspaceCatalogAdvertised =\n ...` assignment.
      expect(source).not.toMatch(
        /\bconst\s+workspaceCatalogAdvertised\s*=\s*[\r\n]/,
      );
    }
    const helper = readFileSync(
      join(sidebarDir, 'SessionTreeControls.tsx'),
      'utf8',
    );
    expect(helper).toContain(
      'export function resolveParentNavigationWorkspaceFacts(',
    );
  });

  it('keeps the resolved parent label on both surfaces when navigation is refused', () => {
    const scenario = scenarios.find(
      (entry) => entry.name === 'untrusted parent',
    )!;
    act(() => {
      root.render(
        <I18nProvider language="en">
          <AgreementHarness scenario={scenario} client={client} />
        </I18nProvider>,
      );
    });
    expect(container.firstChild?.getAttribute('data-label')).toBe(
      'Untrusted Parent',
    );
  });
});
