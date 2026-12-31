// @vitest-environment jsdom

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
    workspaceCwd: '/w',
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
  targetCwd?: string;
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
  onOpenSession,
  onOpenHeader,
}: {
  scenario: Scenario;
  client: DaemonClient;
  onOpenSession?: (
    sessionId: string,
    workspaceCwd: string | undefined,
    artifactCount?: number,
  ) => void;
  onOpenHeader?: typeof onOpenSession;
}) {
  const parentOptions = {
    client,
    resolveWorkspaceScope: (session: DaemonSessionSummary) =>
      resolveSessionPrWorkspaceScope({
        sessionWorkspaceCwd: session.workspaceCwd,
        workspaces: scenario.workspaces,
        workspaceCatalogAdvertised: scenario.workspaceCatalogAdvertised,
        primaryWorkspaceCwd: scenario.primaryWorkspaceCwd,
        lockedWorkspaceCwd: scenario.lockedWorkspaceCwd,
        allowImplicitPrimaryFallback: true,
      }),
    lockedWorkspaceCwd: scenario.lockedWorkspaceCwd,
    onOpenSession: onOpenSession ?? (() => {}),
  };
  const getParent = useParentSessionDetails({
    ...parentOptions,
    knownSessions: [],
  });
  const getKnownParent = useParentSessionDetails({
    ...parentOptions,
    knownSessions: parents,
  });
  const child = makeSession('child', {
    workspaceCwd: scenario.childCwd,
    parentSessionId: scenario.parentSessionId,
  });
  const childScope = parentOptions.resolveWorkspaceScope(child);
  const normalizedChildCwd = childScope.cwd || scenario.childCwd;
  // Mirrors the sidebar: an untrusted child workspace is read-only.
  const readOnlyChild = childScope.kind === 'untrusted';
  const details = getParent(child, normalizedChildCwd, readOnlyChild);
  const knownDetails = getKnownParent(child, normalizedChildCwd, readOnlyChild);
  const readOnlyKnownDetails = getKnownParent(child, normalizedChildCwd, true);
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
    onOpen: onOpenHeader ?? (() => {}),
  });
  return (
    <span
      data-details={details?.onOpen ? 'open' : 'closed'}
      data-known-details={knownDetails?.onOpen ? 'open' : 'closed'}
      data-readonly-details={readOnlyKnownDetails?.onOpen ? 'open' : 'closed'}
      data-header={header?.onOpen ? 'open' : 'closed'}
      data-label={header?.label}
      data-details-label={details?.label}
      data-known-details-label={knownDetails?.label}
    >
      <button type="button" data-details-open onClick={details?.onOpen} />
      <button
        type="button"
        data-known-details-open
        onClick={knownDetails?.onOpen}
      />
      <button type="button" data-header-open onClick={header?.onOpen} />
    </span>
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
      targetCwd: '/live',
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
      targetCwd: '/primary',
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
      targetCwd: '/unadvertised',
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
      targetCwd: '/b',
    },
    {
      name: 'locked same-workspace uncached parent',
      childCwd: '/b',
      parentSessionId: 'parent-uncached-b',
      workspaces: [ws('/a', { primary: true }), ws('/b')],
      workspaceCatalogAdvertised: true,
      primaryWorkspaceCwd: '/a',
      lockedWorkspaceCwd: '/b',
      openable: true,
      targetCwd: '/b',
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
      targetCwd: '/live',
    },
  ];

  it.each(scenarios)('agrees on "$name": navigable=$openable', (scenario) => {
    const onOpenSession = vi.fn();
    const onOpenHeader = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <AgreementHarness
            scenario={scenario}
            client={client}
            onOpenSession={onOpenSession}
            onOpenHeader={onOpenHeader}
          />
        </I18nProvider>,
      );
    });
    const surface = container.firstElementChild!;
    const expected = scenario.openable ? 'open' : 'closed';
    expect(surface.getAttribute('data-header')).toBe(expected);
    expect(surface.getAttribute('data-details')).toBe(expected);
    expect(surface.getAttribute('data-known-details')).toBe(expected);
    expect(surface.getAttribute('data-readonly-details')).toBe('closed');

    act(() => {
      surface.querySelector<HTMLButtonElement>('[data-header-open]')!.click();
      surface.querySelector<HTMLButtonElement>('[data-details-open]')!.click();
      surface
        .querySelector<HTMLButtonElement>('[data-known-details-open]')!
        .click();
    });
    if (scenario.openable) {
      expect(scenario.targetCwd).toBeDefined();
      expect(onOpenHeader).toHaveBeenCalledExactlyOnceWith(
        scenario.parentSessionId,
        scenario.targetCwd,
        undefined,
      );
      expect(onOpenSession).toHaveBeenCalledTimes(2);
      expect(onOpenSession).toHaveBeenNthCalledWith(
        1,
        scenario.parentSessionId,
        scenario.targetCwd,
        undefined,
      );
      expect(onOpenSession).toHaveBeenNthCalledWith(
        2,
        scenario.parentSessionId,
        scenario.targetCwd,
        undefined,
      );
    } else {
      expect(onOpenHeader).not.toHaveBeenCalled();
      expect(onOpenSession).not.toHaveBeenCalled();
    }
  });

  it('derives the details readonly gate from an untrusted child workspace', () => {
    const scenario: Scenario = {
      name: 'untrusted child with a trusted parent',
      childCwd: '/locked-child',
      parentSessionId: 'parent-b',
      workspaces: [
        ws('/b'),
        ws('/locked-child', { primary: false, trusted: false }),
      ],
      workspaceCatalogAdvertised: true,
      primaryWorkspaceCwd: '/locked-child',
      lockedWorkspaceCwd: undefined,
      openable: true,
    };
    act(() => {
      root.render(<AgreementHarness scenario={scenario} client={client} />);
    });
    // The parent is trusted in its own catalog entry, so the header opens it;
    // the untrusted child makes the sidebar details read-only in production.
    expect(container.firstElementChild?.getAttribute('data-header')).toBe(
      'open',
    );
    expect(container.firstElementChild?.getAttribute('data-details')).toBe(
      'closed',
    );
    expect(
      container.firstElementChild?.getAttribute('data-known-details'),
    ).toBe('closed');
  });

  it('normalizes an empty child cwd consistently before resolving an uncached parent', () => {
    const onOpenSession = vi.fn();
    const onOpenHeader = vi.fn();
    const scenario: Scenario = {
      name: 'empty cwd with uncached parent',
      childCwd: '',
      parentSessionId: 'parent-not-cached',
      workspaces: [],
      workspaceCatalogAdvertised: false,
      primaryWorkspaceCwd: '/primary',
      lockedWorkspaceCwd: undefined,
      openable: true,
    };
    act(() => {
      root.render(
        <I18nProvider language="en">
          <AgreementHarness
            scenario={scenario}
            client={client}
            onOpenSession={onOpenSession}
            onOpenHeader={onOpenHeader}
          />
        </I18nProvider>,
      );
    });
    const surface = container.firstElementChild!;
    expect(surface.getAttribute('data-details-label')).toBe('Parent session');
    expect(surface.getAttribute('data-known-details-label')).toBe(
      'Parent session',
    );
    expect(surface.getAttribute('data-label')).toBe('Parent session');
    expect(surface.getAttribute('data-details')).toBe('open');
    act(() => {
      surface.querySelector<HTMLButtonElement>('[data-details-open]')!.click();
    });
    expect(onOpenSession).toHaveBeenCalledWith(
      'parent-not-cached',
      '/primary',
      undefined,
    );
    expect(surface.getAttribute('data-header')).toBe('open');
    act(() => {
      surface.querySelector<HTMLButtonElement>('[data-header-open]')!.click();
    });
    expect(onOpenHeader).toHaveBeenCalledWith(
      'parent-not-cached',
      '/primary',
      undefined,
    );
  });

  it('uses the current child cwd for catalog-less parent navigation', () => {
    const child = makeSession('child', {
      workspaceCwd: '/child-other',
      parentSessionId: 'parent-not-advertised',
    });
    const onOpen = vi.fn();
    const header = resolveHeaderParentSession({
      enabled: true,
      sessionId: child.sessionId,
      sessionContextKind: 'workspace',
      currentSessionSummary: child,
      workspaceCwd: '/primary',
      client: undefined,
      workspaces: [],
      workspaceCatalogAdvertised: false,
      primaryWorkspaceCwd: '/primary',
      lockedWorkspaceCwd: undefined,
      t,
      onOpen,
    });

    expect(header?.onOpen).toBeTypeOf('function');
    header?.onOpen?.();
    expect(onOpen).toHaveBeenCalledWith(
      'parent-not-advertised',
      '/child-other',
      undefined,
    );
  });

  it('derives workspace facts once for the app, sidebar, and overview', () => {
    // Catalog advertised only through connection capabilities: dropping this
    // term in one caller is the exact divergence class this PR closes.
    const connectionOnly = resolveParentNavigationWorkspaceFacts({
      workspaces: [],
      workspaceCapabilities: undefined,
      connectionCapabilities: { workspaces: [] },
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
        connectionCapabilities: undefined,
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
        workspaces: [],
        workspaceCapabilities: undefined,
        connectionCapabilities: { workspaceCwd: '/conn-caps' },
        connectionWorkspaceCwd: undefined,
      }),
    ).toEqual({
      workspaceCatalogAdvertised: false,
      primaryWorkspaceCwd: '/conn-caps',
    });

    expect(
      resolveParentNavigationWorkspaceFacts({
        workspaces: [ws('/p', { primary: true })],
        workspaceCapabilities: undefined,
        connectionCapabilities: undefined,
        connectionWorkspaceCwd: undefined,
      }),
    ).toEqual({
      workspaceCatalogAdvertised: true,
      primaryWorkspaceCwd: '/p',
    });
  });

  it('resolves capability and primary cwd from raw workspace and connection inputs', () => {
    expect(
      resolveParentNavigationWorkspaceFacts({
        workspaces: [],
        workspace: { capabilities: undefined },
        connection: {
          capabilities: { workspaces: [] },
          workspaceCwd: '/conn-raw',
        },
      }),
    ).toEqual({
      workspaceCatalogAdvertised: true,
      primaryWorkspaceCwd: '/conn-raw',
    });
    expect(
      resolveParentNavigationWorkspaceFacts({
        workspaces: [],
        workspace: {
          capabilities: { workspaces: [], workspaceCwd: '/ws' },
        },
        connection: {
          capabilities: undefined,
          workspaceCwd: '/conn',
        },
      }),
    ).toEqual({
      workspaceCatalogAdvertised: true,
      primaryWorkspaceCwd: '/ws',
    });
    expect(
      resolveParentNavigationWorkspaceFacts({
        workspaces: [],
        workspace: { workspaceCwd: '/child-only' },
        connection: {},
      }),
    ).toEqual({
      workspaceCatalogAdvertised: false,
      primaryWorkspaceCwd: undefined,
    });
    expect(
      resolveParentNavigationWorkspaceFacts({
        workspaces: [],
        workspace: { capabilities: undefined },
        connection: { capabilities: { workspaceCwd: '/conn-raw-caps' } },
      }),
    ).toEqual({
      workspaceCatalogAdvertised: false,
      primaryWorkspaceCwd: '/conn-raw-caps',
    });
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
    expect(container.firstElementChild?.getAttribute('data-label')).toBe(
      'Untrusted Parent',
    );
    expect(
      container.firstElementChild?.getAttribute('data-details-label'),
    ).toBe('Untrusted Parent');
    expect(
      container.firstElementChild?.getAttribute('data-known-details-label'),
    ).toBe('Untrusted Parent');
  });
});
