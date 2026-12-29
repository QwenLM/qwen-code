// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { ManagedAgentProvider } from './managed-agent-provider';
import type { ManagedFleetPendingItem } from './managed-fleet-adapter';
import {
  ManagedLocalOpsContext,
  ManagedLocalOpsOpenContext,
} from './ManagedStandaloneSidebar';
import { ManagedGatewayNavigation } from './ManagedGatewayNavigation';

const pendingProps: {
  current?: { onOpenSession: (item: ManagedFleetPendingItem) => void };
} = {};

vi.mock('./ManagedPendingInbox', () => ({
  ManagedPendingInbox: (props: {
    onOpenSession: (item: ManagedFleetPendingItem) => void;
  }) => {
    pendingProps.current = props;
    return <div data-testid="pending-inbox" />;
  },
}));

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  pendingProps.current = undefined;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

function renderNav(
  props: Partial<Parameters<typeof ManagedGatewayNavigation>[0]> = {},
  options: { localOpsRender?: () => ReactNode; openLocalOps?: () => void } = {},
) {
  const mergedProps: Parameters<typeof ManagedGatewayNavigation>[0] = {
    clientId: 'client-1',
    workspace: { workspaceId: 'ws-1' },
    workspaceLabels: new Map([['ws-1', 'Workspace One']]),
    onHome: vi.fn(),
    onSessions: vi.fn(),
    onCloseSidebar: vi.fn(),
    onOpenSession: vi.fn(),
    onFocusInboxItem: vi.fn(),
    onOpenArtifactLibrary: vi.fn(),
    ...props,
    provider: {
      workspaceBinding: {
        list: vi.fn().mockResolvedValue({
          data: [],
          supported: true,
          artifactLibrary: true,
        }),
      },
      ...props.provider,
    } as unknown as ManagedAgentProvider,
  };
  return act(async () =>
    root.render(
      <I18nProvider language="en">
        <ManagedLocalOpsContext.Provider value={options.localOpsRender}>
          <ManagedLocalOpsOpenContext.Provider value={options.openLocalOps}>
            <ManagedGatewayNavigation {...mergedProps} />
          </ManagedLocalOpsOpenContext.Provider>
        </ManagedLocalOpsContext.Provider>
      </I18nProvider>,
    ),
  );
}

describe('ManagedGatewayNavigation', () => {
  it('routes pending items from other sessions to openSession and keeps focus intent', async () => {
    const onOpenSession = vi.fn();
    const onCloseSidebar = vi.fn();
    const onFocusInboxItem = vi.fn();
    const provider = {
      actions: {},
    } as unknown as ManagedAgentProvider;

    await renderNav({
      provider,
      sessionId: 'session-current',
      onOpenSession,
      onCloseSidebar,
      onFocusInboxItem,
    });

    const other = {
      ownerSessionId: 'session-other',
    } as ManagedFleetPendingItem;
    const current = {
      ownerSessionId: 'session-current',
    } as ManagedFleetPendingItem;
    await act(async () => pendingProps.current!.onOpenSession(other));
    expect(onOpenSession).toHaveBeenCalledWith('session-other');
    expect(onCloseSidebar).not.toHaveBeenCalled();
    expect(onFocusInboxItem).toHaveBeenCalledWith(other);

    await act(async () => pendingProps.current!.onOpenSession(current));
    expect(onCloseSidebar).toHaveBeenCalledOnce();
    expect(onFocusInboxItem).toHaveBeenCalledWith(current);
    expect(onOpenSession).toHaveBeenCalledTimes(1);
  });

  it('opens workspace-scoped PR and Artifact Library using label map and cwdRelative', async () => {
    const openPullRequests = vi.fn();
    const onOpenArtifactLibrary = vi.fn();
    const onCloseSidebar = vi.fn();
    const provider = {
      workspaceArtifacts: {},
      toolResults: {},
      githubPrs: {},
    } as unknown as ManagedAgentProvider;

    await renderNav({
      provider,
      workspace: { workspaceId: 'ws-1', cwdRelative: 'packages/web' },
      workspaceLabels: new Map([['ws-1', 'Web workspace']]),
      openPullRequests,
      artifactLibrary: true,
      onOpenArtifactLibrary,
      onCloseSidebar,
    });
    await act(async () => {});

    await act(async () =>
      host
        .querySelector<HTMLButtonElement>(
          '[data-managed-primary-nav-item="pull-requests"]',
        )!
        .click(),
    );
    expect(openPullRequests).toHaveBeenCalledWith(
      'ws-1',
      'Web workspace',
      'packages/web',
    );
    expect(onCloseSidebar).toHaveBeenCalledTimes(1);

    await act(async () =>
      host
        .querySelector<HTMLButtonElement>(
          '[data-managed-primary-nav-item="artifacts"]',
        )!
        .click(),
    );
    expect(onOpenArtifactLibrary).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      label: 'Web workspace',
    });
    expect(onCloseSidebar).toHaveBeenCalledTimes(2);
  });

  it('opens Local Ops only when the local ops context is available', async () => {
    const openLocalOps = vi.fn();
    await renderNav(
      {},
      {
        localOpsRender: () => <div>ops</div>,
        openLocalOps,
      },
    );
    const button = host.querySelector<HTMLButtonElement>(
      '[data-managed-primary-nav-item="local-ops"]',
    );
    expect(button).not.toBeNull();
    await act(async () => button!.click());
    expect(openLocalOps).toHaveBeenCalledOnce();
  });

  it('hides artifact library when server artifactLibrary capability is false', async () => {
    await renderNav({
      provider: {
        workspaceArtifacts: {},
        toolResults: {},
        workspaceBinding: {
          list: vi.fn().mockResolvedValue({
            data: [],
            supported: true,
            artifactLibrary: false,
          }),
        },
      } as unknown as ManagedAgentProvider,
      workspace: { workspaceId: 'ws-1' },
      artifactLibrary: true,
    });
    await act(async () => {});
    expect(
      host.querySelector('[data-managed-primary-nav-item="artifacts"]'),
    ).toBeNull();
  });

  it('hides artifact library when outer client capability is false even if server supports it', async () => {
    await renderNav({
      provider: {
        workspaceArtifacts: {},
        toolResults: {},
      } as unknown as ManagedAgentProvider,
      workspace: { workspaceId: 'ws-1' },
      artifactLibrary: false,
    });
    await act(async () => {});
    expect(
      host.querySelector('[data-managed-primary-nav-item="artifacts"]'),
    ).toBeNull();
  });

  it('hides workspace entries when client capabilities or open handler are missing', async () => {
    await renderNav({
      provider: {} as ManagedAgentProvider,
      workspace: { workspaceId: 'ws-1' },
      artifactLibrary: true,
      openPullRequests: undefined,
    });

    expect(
      host.querySelector('[data-managed-primary-nav-item="pull-requests"]'),
    ).toBeNull();
    expect(
      host.querySelector('[data-managed-primary-nav-item="artifacts"]'),
    ).toBeNull();
    expect(
      host.querySelector('[data-managed-primary-nav-item="local-ops"]'),
    ).toBeNull();
    expect(host.querySelector('[data-testid="pending-inbox"]')).toBeNull();
  });
});
