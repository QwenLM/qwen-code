// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../i18n';
import { WebShellPortalRootContext } from '../../../portalRoot';
import { RemoteComputeNodesCard } from './RemoteComputeNodesCard';
import { WorkerPairingDialog } from './WorkerPairingDialog';
import { WorkerWorkspaceBindDialog } from './WorkerWorkspaceBindDialog';
import {
  createWorkerGatewayClient,
  type PersonalWorkspaceRecord,
  type WorkerGatewayNode,
} from './worker-gateway-client';

const writeClipboardMock = vi.fn(async () => undefined);

vi.mock('../../../utils/clipboard', () => ({
  writeClipboardText: (...args: unknown[]) => writeClipboardMock(...args),
  warnClipboardWriteFailure: vi.fn(),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeNode(
  overrides: Partial<WorkerGatewayNode> = {},
): WorkerGatewayNode {
  return {
    nodeId: 'node-alpha',
    displayName: 'Alpha Workstation',
    status: 'ACTIVE',
    onlineState: 'ONLINE',
    online: true,
    tokenGeneration: 1,
    protocolVersion: 1,
    clientVersion: '0.31.0',
    platform: 'linux',
    capabilities: ['git', 'docker'],
    allowedRoots: ['/srv/repos', '/tmp/sandbox'],
    lastHeartbeatAt: Date.now(),
    revokedAt: null,
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now(),
    cpuCores: 16,
    memoryFreeBytes: 32 * 1024 * 1024 * 1024,
    diskFreeBytes: 250 * 1024 * 1024 * 1024,
    activeSessions: 2,
    maxSessions: 16,
    activeTurns: 1,
    maxTurns: 8,
    weight: 100,
    draining: false,
    ...overrides,
  };
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  );
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function findButtonByText(
  root: ParentNode,
  label: string,
): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(
    (button) => button.textContent?.trim() === label,
  );
}

describe('RemoteComputeNodesCard & Pairing/Workspace flows', () => {
  let container: HTMLDivElement;
  let portalRoot: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    portalRoot = document.createElement('div');
    portalRoot.setAttribute('data-web-shell-portal-root', '');
    document.body.appendChild(container);
    document.body.appendChild(portalRoot);
    root = createRoot(container);
    writeClipboardMock.mockClear();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => {
      root.unmount();
    });
    container.remove();
    portalRoot.remove();
    vi.clearAllMocks();
  });

  const renderWithShell = async (
    element: React.ReactElement,
    language: 'en' | 'zh-CN' = 'en',
  ) => {
    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <I18nProvider language={language}>{element}</I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });
  };

  it('hides cleanly when worker-gateway returns 404 or non-gateway response', async () => {
    const request404 = vi.fn(
      async () => new Response('Not Found', { status: 404 }),
    );
    await renderWithShell(<RemoteComputeNodesCard request={request404} />);
    await vi.waitFor(() => {
      expect(request404).toHaveBeenCalledTimes(1);
    });
    expect(
      container.querySelector('[data-testid="remote-compute-nodes-card"]'),
    ).toBeNull();

    const requestNonGateway = vi.fn(async () => jsonResponse({ ok: true }));
    await renderWithShell(
      <RemoteComputeNodesCard request={requestNonGateway} />,
    );
    await vi.waitFor(() => {
      expect(requestNonGateway).toHaveBeenCalledTimes(1);
    });
    expect(
      container.querySelector('[data-testid="remote-compute-nodes-card"]'),
    ).toBeNull();
  });

  it('renders node states, optional capacity summary, Probe/Drain/Enable/Remove, and placement preview', async () => {
    let alpha = makeNode();
    const beta = makeNode({
      nodeId: 'node-beta',
      displayName: 'Beta Minimal',
      online: false,
      onlineState: 'OFFLINE',
      cpuCores: undefined,
      memoryFreeBytes: undefined,
      diskFreeBytes: undefined,
      activeSessions: undefined,
      maxSessions: undefined,
      activeTurns: undefined,
      maxTurns: undefined,
      weight: undefined,
      draining: undefined,
    });

    const request = vi.fn(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (path === '/v1/personal-workers/nodes' && method === 'GET') {
        return jsonResponse({ nodes: [alpha, beta] });
      }
      if (path === '/v1/personal-workers/workspaces' && method === 'GET') {
        return jsonResponse({ workspaces: [] });
      }
      if (
        path === '/v1/personal-workers/nodes/node-alpha/probe' &&
        method === 'POST'
      ) {
        alpha = { ...alpha, cpuCores: 24, activeSessions: 3 };
        return jsonResponse(alpha);
      }
      if (
        path === '/v1/personal-workers/nodes/node-alpha/drain' &&
        method === 'POST'
      ) {
        alpha = { ...alpha, draining: true };
        return jsonResponse(alpha);
      }
      if (
        path === '/v1/personal-workers/nodes/node-alpha/enable' &&
        method === 'POST'
      ) {
        alpha = { ...alpha, draining: false };
        return jsonResponse(alpha);
      }
      if (
        path === '/v1/personal-workers/nodes/node-beta' &&
        method === 'DELETE'
      ) {
        return jsonResponse({ ...beta, status: 'REVOKED' });
      }
      if (
        path === '/v1/personal-workers/placement:preview' &&
        method === 'POST'
      ) {
        return jsonResponse({
          selectedNodeId: 'node-alpha',
          candidates: [
            {
              nodeId: 'node-alpha',
              displayName: 'Alpha Workstation',
              eligible: true,
              score: 0.915,
              activeSessions: 3,
              maxSessions: 16,
              weight: 100,
            },
            {
              nodeId: 'node-beta',
              displayName: 'Beta Minimal',
              eligible: false,
              ineligibleReason: 'node_offline',
            },
          ],
        });
      }
      return jsonResponse({}, 404);
    });

    const cardRef = React.createRef<HTMLDivElement>();
    await renderWithShell(
      <RemoteComputeNodesCard ref={cardRef} request={request} />,
    );

    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="compute-node-row-node-alpha"]'),
      ).not.toBeNull();
    });

    // React 18/19 forwardRef compatibility
    expect(cardRef.current).toBeInstanceOf(HTMLDivElement);
    expect(cardRef.current?.getAttribute('data-remote-compute-nodes')).toBe(
      'true',
    );

    // Capacity telemetry rendered for alpha; graceful fallback for beta without capacity fields
    const alphaCap = container.querySelector(
      '[data-testid="compute-node-capacity-node-alpha"]',
    );
    expect(alphaCap?.textContent).toContain('16c');
    expect(alphaCap?.textContent).toContain('32.0 GiB RAM');
    expect(alphaCap?.textContent).toContain('250 GiB disk');
    expect(alphaCap?.textContent).toContain('2/16 sessions');
    expect(alphaCap?.textContent).toContain('1/8 turns');
    expect(alphaCap?.textContent).toContain('w=100');

    const betaRow = container.querySelector(
      '[data-testid="compute-node-row-node-beta"]',
    )!;
    expect(betaRow.textContent).toContain('Offline');
    expect(betaRow.textContent).toContain('/srv/repos');

    // Probe updates capacity live
    const alphaRow = container.querySelector(
      '[data-testid="compute-node-row-node-alpha"]',
    )!;
    await act(async () => {
      findButtonByText(alphaRow, 'Probe')!.click();
    });
    expect(alphaCap?.textContent).toContain('24c');
    expect(alphaCap?.textContent).toContain('3/16 sessions');

    // Drain -> Draining -> Enable -> Online
    await act(async () => {
      findButtonByText(alphaRow, 'Drain')!.click();
    });
    expect(alphaRow.textContent).toContain('Draining');
    expect(findButtonByText(alphaRow, 'Enable')).toBeDefined();

    await act(async () => {
      findButtonByText(alphaRow, 'Enable')!.click();
    });
    expect(alphaRow.textContent).toContain('Online');

    // Remove requires inline confirmation before calling DELETE
    await act(async () => {
      findButtonByText(betaRow, 'Remove')!.click();
    });
    expect(findButtonByText(betaRow, 'Confirm remove')).toBeDefined();
    await act(async () => {
      findButtonByText(betaRow, 'Confirm remove')!.click();
    });
    expect(
      container.querySelector('[data-testid="compute-node-row-node-beta"]'),
    ).toBeNull();

    // Expand Placement preview and inspect selected node + candidate scores/reasons
    const previewToggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="placement-preview-toggle"]',
    )!;
    await act(async () => {
      previewToggle.click();
    });
    const previewBtn = findButtonByText(container, 'Preview placement')!;
    await act(async () => {
      previewBtn.click();
    });
    const previewResult = container.querySelector(
      '[data-testid="placement-preview-result"]',
    );
    expect(previewResult?.textContent).toContain('Selected node: node-alpha');
    expect(previewResult?.textContent).toContain('score 0.915');
    expect(previewResult?.textContent).toContain('ineligible: node_offline');
  });

  it('gracefully degrades when Step 2b probe, drain, and placement:preview routes return 404', async () => {
    const node = makeNode({
      cpuCores: undefined,
      memoryFreeBytes: undefined,
      diskFreeBytes: undefined,
      maxSessions: undefined,
      maxTurns: undefined,
      weight: undefined,
      draining: undefined,
    });
    const request = vi.fn(async (path: string) => {
      if (path === '/v1/personal-workers/nodes') {
        return jsonResponse({ nodes: [node] });
      }
      if (path === '/v1/personal-workers/workspaces') {
        return jsonResponse({ workspaces: [] });
      }
      return jsonResponse(
        { error: { code: 'not_found', message: 'Endpoint not found.' } },
        404,
      );
    });

    await renderWithShell(<RemoteComputeNodesCard request={request} />);
    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="compute-node-row-node-alpha"]'),
      ).not.toBeNull();
    });

    const row = container.querySelector(
      '[data-testid="compute-node-row-node-alpha"]',
    )!;
    await act(async () => {
      findButtonByText(row, 'Probe')!.click();
    });
    expect(
      container.querySelector('[data-testid="compute-nodes-notice"]')
        ?.textContent,
    ).toContain('Probe is not enabled');

    await act(async () => {
      findButtonByText(row, 'Drain')!.click();
    });
    expect(
      container.querySelector('[data-testid="compute-nodes-notice"]')
        ?.textContent,
    ).toContain('Drain is not enabled');

    // Open placement preview and trigger 404 degradation
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="placement-preview-toggle"]',
        )!
        .click();
    });
    await act(async () => {
      findButtonByText(container, 'Preview placement')!.click();
    });
    expect(
      container.querySelector('[data-testid="placement-preview-unsupported"]')
        ?.textContent,
    ).toContain('Placement preview is not enabled');
    // Node row remains intact
    expect(
      container.querySelector('[data-testid="compute-node-row-node-alpha"]'),
    ).not.toBeNull();
  });

  it('completes Device Code pairing (start, countdown, approve/deny, poll) and Enrollment Token generation inside WebShell portal root', async () => {
    let nodes: WorkerGatewayNode[] = [];
    let pollState: 'pending' | 'approved' | 'denied' = 'pending';

    const request = vi.fn(async (path: string, init?: RequestInit) => {
      const body =
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      if (path === '/v1/personal-workers/nodes') {
        return jsonResponse({ nodes });
      }
      if (path === '/v1/personal-workers/workspaces') {
        return jsonResponse({ workspaces: [] });
      }
      if (path === '/v1/personal-workers/device-codes') {
        return jsonResponse({
          pairingId: 'pair-100',
          deviceCode: 'dc-100',
          userCode: 'QWEN-2026',
          verificationPath: '/personal-workers/pair?code=QWEN-2026',
          pollIntervalSeconds: 5,
          expiresAt: Date.now() + 120_000,
        });
      }
      if (path === '/v1/personal-workers/device-codes/approve') {
        pollState = 'approved';
        nodes = [
          makeNode({
            nodeId: 'node-paired-1',
            displayName: String(body['displayName'] || 'Paired Mac'),
          }),
        ];
        return jsonResponse({
          pairingId: 'pair-100',
          displayName: 'Paired Mac',
          status: 'approved',
        });
      }
      if (path === '/v1/personal-workers/device-codes/deny') {
        pollState = 'denied';
        return jsonResponse({ status: 'denied' });
      }
      if (path === '/v1/personal-workers/device-codes/poll') {
        return jsonResponse({
          status: pollState,
          ...(pollState === 'approved' ? { nodeId: 'node-paired-1' } : {}),
          displayName: 'Paired Mac',
          expiresAt: Date.now() + 120_000,
        });
      }
      if (path === '/v1/personal-workers/enrollment-tokens') {
        return jsonResponse({
          pairingId: 'pair-200',
          enrollmentToken: 'qw_enr_token_xyz',
          displayName: String(body['displayName'] || 'CI Runner'),
          expiresAt: Date.now() + 900_000,
        });
      }
      return jsonResponse({}, 404);
    });

    await renderWithShell(
      <RemoteComputeNodesCard
        request={request}
        gatewayOrigin="https://gw.example.com"
      />,
    );
    await vi.waitFor(() => {
      expect(findButtonByText(container, 'Pair device')).toBeDefined();
    });

    // Open pairing dialog and confirm portal renders into portalRoot
    await act(async () => {
      findButtonByText(container, 'Pair device')!.click();
    });
    const dialog = portalRoot.querySelector(
      '[data-testid="worker-pairing-dialog"]',
    );
    expect(dialog).not.toBeNull();

    // Test Deny on manual code input
    const codeInput = dialog!.querySelector<HTMLInputElement>(
      '#worker-pairing-user-code',
    )!;
    await act(async () => {
      setInputValue(codeInput, 'DENY-0001');
    });
    await act(async () => {
      findButtonByText(dialog!, 'Deny')!.click();
    });
    expect(dialog!.textContent).toContain('Pairing request denied.');

    // Generate browser-monitored device code session
    await act(async () => {
      findButtonByText(dialog!, 'Generate device code')!.click();
    });
    expect(
      dialog!.querySelector('[data-testid="device-code-value"]')?.textContent,
    ).toBe('QWEN-2026');
    expect(
      dialog!.querySelector('[data-testid="device-code-countdown"]')
        ?.textContent,
    ).toMatch(/Expires in \d{2}:\d{2}/);

    // Approve directly from session panel -> triggers poll -> refreshes node list
    const sessionPanel = dialog!.querySelector(
      '[data-testid="device-code-session-panel"]',
    )!;
    await act(async () => {
      findButtonByText(sessionPanel, 'Approve')!.click();
    });
    await vi.waitFor(() => {
      expect(
        dialog!.querySelector('[data-testid="device-code-paired-result"]')
          ?.textContent,
      ).toContain('node-paired-1');
    });
    await vi.waitFor(() => {
      expect(
        container.querySelector(
          '[data-testid="compute-node-row-node-paired-1"]',
        ),
      ).not.toBeNull();
    });

    // Switch to Enrollment token tab and generate + copy command
    const enrollTab = Array.from(
      dialog!.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((tab) => tab.textContent?.trim() === 'Enrollment token')!;
    await act(async () => {
      enrollTab.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
      enrollTab.click();
    });
    await vi.waitFor(() => {
      expect(
        findButtonByText(dialog!, 'Generate enrollment token'),
      ).toBeDefined();
    });
    await act(async () => {
      findButtonByText(dialog!, 'Generate enrollment token')!.click();
    });
    expect(
      dialog!.querySelector('[data-testid="enrollment-token-value"]')
        ?.textContent,
    ).toBe('qw_enr_token_xyz');
    expect(
      dialog!.querySelector('[data-testid="enrollment-command-value"]')
        ?.textContent,
    ).toBe(
      'qwen worker connect --server https://gw.example.com --token qw_enr_token_xyz --root <path> --start',
    );
    await act(async () => {
      findButtonByText(dialog!, 'Copy command')!.click();
    });
    expect(writeClipboardMock).toHaveBeenCalledWith(
      'qwen worker connect --server https://gw.example.com --token qw_enr_token_xyz --root <path> --start',
    );
  });

  it('probes a remote directory and materializes an external workspace from the node action', async () => {
    const workspaces: PersonalWorkspaceRecord[] = [];
    const onWorkspaceCreated = vi.fn();
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      const body =
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      if (path === '/v1/personal-workers/nodes') {
        return jsonResponse({ nodes: [makeNode()] });
      }
      if (
        path === '/v1/personal-workers/workspaces' &&
        init?.method === 'GET'
      ) {
        return jsonResponse({ workspaces });
      }
      if (path === '/v1/personal-workers/probe-directory') {
        if (body['path'] === '/etc/secret') {
          return jsonResponse({
            exists: true,
            isDirectory: true,
            allowed: false,
            reason: 'outside_allowed_roots',
          });
        }
        return jsonResponse({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: '/srv/repos/app',
        });
      }
      if (
        path === '/v1/personal-workers/workspaces' &&
        init?.method === 'POST'
      ) {
        const created: PersonalWorkspaceRecord = {
          workspaceId: 'ws-remote-9',
          nodeId: String(body['nodeId']),
          canonicalRoot: String(body['path']),
          virtualMountRoot: '/mnt/ws-remote-9',
          aliasPath: '/mnt/ws-remote-9',
          displayName: String(body['displayName'] || 'app'),
          isolationClass:
            body['isolationClass'] === 'workspace' ? 'workspace' : 'session',
        };
        workspaces.push(created);
        return jsonResponse(created);
      }
      return jsonResponse({}, 404);
    });

    await renderWithShell(
      <RemoteComputeNodesCard
        request={request}
        onWorkspaceCreated={onWorkspaceCreated}
      />,
    );
    await vi.waitFor(() => {
      expect(findButtonByText(container, 'Bind workspace')).toBeDefined();
    });

    await act(async () => {
      findButtonByText(container, 'Bind workspace')!.click();
    });
    const dialog = portalRoot.querySelector(
      '[data-testid="worker-workspace-bind-dialog"]',
    )!;
    expect(dialog).not.toBeNull();

    // Probe blocked path
    const pathInput = dialog.querySelector<HTMLInputElement>(
      '#worker-workspace-path',
    )!;
    await act(async () => {
      setInputValue(pathInput, '/etc/secret');
    });
    await act(async () => {
      findButtonByText(dialog, 'Probe directory')!.click();
    });
    expect(
      dialog.querySelector('[data-testid="directory-probe-result"]')
        ?.textContent,
    ).toContain('outside_allowed_roots');

    // Probe valid path & create workspace with workspace isolation
    await act(async () => {
      setInputValue(pathInput, '/srv/repos/app');
    });
    await act(async () => {
      findButtonByText(dialog, 'Probe directory')!.click();
    });
    expect(
      dialog.querySelector('[data-testid="directory-probe-result"]')
        ?.textContent,
    ).toContain('/srv/repos/app');

    await act(async () => {
      findButtonByText(dialog, 'workspace')!.click();
    });
    await act(async () => {
      findButtonByText(dialog, 'Create workspace')!.click();
    });

    await vi.waitFor(() => {
      expect(
        dialog.querySelector('[data-testid="workspace-created-result"]')
          ?.textContent,
      ).toContain('ws-remote-9');
    });
    expect(onWorkspaceCreated).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws-remote-9',
        isolationClass: 'workspace',
      }),
    );
    expect(
      container.querySelector('[data-testid="bound-external-workspaces"]')
        ?.textContent,
    ).toContain('/srv/repos/app');
  });

  it('renders localized Chinese copy cleanly and keeps responsive narrow-viewport layout classes', async () => {
    const request = vi.fn(async (path: string) => {
      if (path === '/v1/personal-workers/nodes') {
        return jsonResponse({ nodes: [makeNode({ draining: true })] });
      }
      if (path === '/v1/personal-workers/workspaces') {
        return jsonResponse({ workspaces: [] });
      }
      return jsonResponse({}, 404);
    });

    // Simulate narrow 390px viewport container
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 390,
    });
    container.style.width = '390px';

    await renderWithShell(
      <RemoteComputeNodesCard request={request} />,
      'zh-CN',
    );
    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="remote-compute-nodes-card"]'),
      ).not.toBeNull();
    });

    const cardText = container.textContent ?? '';
    expect(cardText).toContain('远端计算节点');
    expect(cardText).toContain('配对设备');
    expect(cardText).toContain('排空中');
    expect(cardText).toContain('容量选机预览');

    const row = container.querySelector(
      '[data-testid="compute-node-row-node-alpha"]',
    )!;
    // Flex-col on mobile (<sm) prevents clipping/overlapping at 390px width.
    expect(row.className).toContain('flex-col');
    expect(row.className).toContain('sm:flex-row');
    // Primary actions remain directly visible without hover classes.
    expect(findButtonByText(row, '探活')).toBeDefined();
    expect(findButtonByText(row, '启用')).toBeDefined();
    expect(findButtonByText(row, '移除')).toBeDefined();
  });

  it('forwards refs on standalone pairing and workspace dialogs for React 18/19 compatibility', async () => {
    const client = createWorkerGatewayClient({
      fetch: vi.fn(async () => jsonResponse({})),
    });
    const pairRef = React.createRef<HTMLDivElement>();
    const bindRef = React.createRef<HTMLDivElement>();

    await renderWithShell(
      <>
        <WorkerPairingDialog
          ref={pairRef}
          open={true}
          onOpenChange={() => {}}
          client={client}
        />
        <WorkerWorkspaceBindDialog
          ref={bindRef}
          open={true}
          onOpenChange={() => {}}
          node={makeNode()}
          client={client}
        />
      </>,
    );

    expect(pairRef.current).toBeInstanceOf(HTMLDivElement);
    expect(bindRef.current).toBeInstanceOf(HTMLDivElement);
    expect(portalRoot.contains(pairRef.current)).toBe(true);
    expect(portalRoot.contains(bindRef.current)).toBe(true);
  });

  it('auto-polls a started device code session on pollIntervalSeconds until approved and stops polling', async () => {
    vi.useFakeTimers();
    let pollCalls = 0;
    const onNodePaired = vi.fn();
    const client = createWorkerGatewayClient({
      fetch: vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/v1/personal-workers/device-codes')) {
          return jsonResponse({
            pairingId: 'pair-auto',
            deviceCode: 'dc-auto',
            userCode: 'AUTO-9999',
            verificationPath: '/personal-workers/pair?code=AUTO-9999',
            pollIntervalSeconds: 3,
            expiresAt: Date.now() + 60_000,
          });
        }
        if (url.endsWith('/v1/personal-workers/device-codes/poll')) {
          pollCalls += 1;
          if (pollCalls === 1) {
            return jsonResponse({
              status: 'pending',
              displayName: 'Auto Host',
              expiresAt: Date.now() + 60_000,
            });
          }
          return jsonResponse({
            status: 'approved',
            nodeId: 'node-auto-1',
            displayName: 'Auto Host',
            expiresAt: Date.now() + 60_000,
          });
        }
        return jsonResponse({}, 404);
      }),
    });

    await renderWithShell(
      <WorkerPairingDialog
        open={true}
        onOpenChange={() => {}}
        client={client}
        onNodePaired={onNodePaired}
      />,
    );

    const dialog = portalRoot.querySelector(
      '[data-testid="worker-pairing-dialog"]',
    )!;
    await act(async () => {
      findButtonByText(dialog, 'Generate device code')!.click();
    });

    // Advance 1s at a time (flushing countdown re-renders each second) so
    // any bug that resets the 3s poll interval on countdown ticks would fail.
    for (let sec = 0; sec < 3; sec += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
    }
    expect(pollCalls).toBe(1);
    expect(onNodePaired).not.toHaveBeenCalled();

    for (let sec = 0; sec < 3; sec += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
    }
    expect(pollCalls).toBe(2);
    expect(onNodePaired).toHaveBeenCalledWith('node-auto-1');

    // No further polling after approval
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_000);
    });
    expect(pollCalls).toBe(2);
  });

  it('refetches when refreshKey increments and surfaces gateway errors when alwaysVisible is set', async () => {
    let calls = 0;
    const request = vi.fn(async (path: string) => {
      if (path === '/v1/personal-workers/nodes') {
        calls += 1;
        if (calls === 1) {
          return jsonResponse(
            {
              error: {
                code: 'management_unauthorized',
                message: 'Unauthorized',
              },
            },
            401,
          );
        }
        return jsonResponse({ nodes: [makeNode()] });
      }
      if (path === '/v1/personal-workers/workspaces') {
        return jsonResponse({ workspaces: [] });
      }
      return jsonResponse({}, 404);
    });

    await renderWithShell(
      <RemoteComputeNodesCard
        request={request}
        refreshKey={0}
        alwaysVisible={true}
      />,
    );
    await vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'Management authentication is required',
      );
    });

    await renderWithShell(
      <RemoteComputeNodesCard
        request={request}
        refreshKey={1}
        alwaysVisible={true}
      />,
    );
    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="compute-node-row-node-alpha"]'),
      ).not.toBeNull();
    });
    expect(calls).toBe(2);
  });
});
