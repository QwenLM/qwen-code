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
  type WorkerGatewayRequester,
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

  it('approves or denies device codes and keeps enrollment usable on older gateways', async () => {
    let nodes: WorkerGatewayNode[] = [];
    const requestedPaths: string[] = [];

    const request = vi.fn(async (path: string, init?: RequestInit) => {
      requestedPaths.push(`${init?.method ?? 'GET'} ${path}`);
      if (path === '/managed/local/ops/status') {
        return jsonResponse({
          workerGateway: {
            enabled: true,
            publicUrl: 'https://gw.example.com/',
          },
        });
      }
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
      if (path === '/v1/personal-workers/device-codes/approve') {
        return jsonResponse({
          pairingId: 'pair-100',
          displayName: String(body['displayName'] || 'Paired Mac'),
          status: 'approved',
        });
      }
      if (path === '/v1/personal-workers/device-codes/deny') {
        return jsonResponse({ status: 'denied' });
      }
      if (path === '/v1/personal-workers/enrollment-tokens') {
        return jsonResponse({
          pairingId: 'pair-200',
          enrollmentToken: 'qw_enr_token_xyz',
          displayName: String(body['displayName'] || 'CI Runner'),
          expiresAt: Date.now() + 900_000,
        });
      }
      if (path === '/v1/personal-workers/pairings/pair-200/node') {
        return jsonResponse({ error: { code: 'not_found' } }, 404);
      }
      return jsonResponse({}, 404);
    });

    await renderWithShell(
      <RemoteComputeNodesCard
        request={request}
        gatewayOrigin="http://127.0.0.1:4170"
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
    expect(
      dialog!.querySelector('[aria-current="step"]')?.textContent,
    ).toContain('Set up');
    const deviceTab = findButtonByText(dialog!, 'Device code')!;
    await act(async () => {
      deviceTab.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
      deviceTab.click();
    });
    expect(dialog!.textContent).toContain('qwen worker connect --server');
    // The browser never initiates or polls a device-code session; the CLI owns that flow.
    expect(findButtonByText(dialog!, 'Generate device code')).toBeUndefined();

    const codeInput = dialog!.querySelector<HTMLInputElement>(
      '#worker-pairing-user-code',
    )!;
    const displayNameInput = dialog!.querySelector<HTMLInputElement>(
      '#worker-pairing-display-name',
    )!;

    // Approve the code shown by the worker CLI
    await act(async () => {
      setInputValue(codeInput, 'qwen-2026');
      setInputValue(displayNameInput, 'Paired Mac');
    });
    expect(codeInput.value).toBe('QWEN-2026');
    await act(async () => {
      findButtonByText(dialog!, 'Approve')!.click();
    });
    expect(
      dialog!.querySelector('[data-testid="pairing-approval-feedback"]')
        ?.textContent,
    ).toContain('Approved pairing for "Paired Mac".');
    // No browser-initiated start or poll endpoint may be called.
    expect(
      requestedPaths.some(
        (entry) =>
          entry.endsWith('/v1/personal-workers/device-codes') ||
          entry.endsWith('/v1/personal-workers/device-codes/poll'),
      ),
    ).toBe(false);

    // Deny another CLI-shown code
    await act(async () => {
      setInputValue(codeInput, 'DENY-0001');
    });
    await act(async () => {
      findButtonByText(dialog!, 'Deny')!.click();
    });
    expect(
      dialog!.querySelector('[data-testid="pairing-approval-feedback"]')
        ?.textContent,
    ).toContain('Pairing request denied.');

    // Simulate the CLI claiming the approved pairing and refreshing nodes.
    nodes = [makeNode({ nodeId: 'node-paired-1', displayName: 'Paired Mac' })];
    await act(async () => {
      findButtonByText(container, 'Refresh nodes')!.click();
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
      setInputValue(
        dialog!.querySelector<HTMLInputElement>('#worker-enrollment-root')!,
        '/srv/repos',
      );
    });
    await act(async () => {
      findButtonByText(dialog!, 'Generate enrollment token')!.click();
    });
    expect(dialog!.textContent).toContain('bind manually');
    await act(async () => findButtonByText(dialog!, 'Copy token')!.click());
    expect(writeClipboardMock).toHaveBeenCalledWith('qw_enr_token_xyz');
    expect(
      dialog!.querySelector('[data-testid="enrollment-command-value"]')
        ?.textContent,
    ).toBe(
      "printf '%s' 'qw_enr_token_xyz' | qwen worker connect --server https://gw.example.com --root /srv/repos --token-stdin --start",
    );
    await act(async () => {
      findButtonByText(dialog!, 'Copy command')!.click();
    });
    expect(writeClipboardMock).toHaveBeenCalledWith(
      "printf '%s' 'qw_enr_token_xyz' | qwen worker connect --server https://gw.example.com --root /srv/repos --token-stdin --start",
    );
  });

  it('waits for this pairing, not a same-name node, then opens binding with the reported root', async () => {
    let checks = 0;
    let pairedReady = false;
    let resolveNodes: ((response: Response) => void) | undefined;
    const request = vi.fn(async (path: string) => {
      if (path.endsWith('/pairings/pair-1/node')) {
        checks++;
        if (checks === 1) return jsonResponse({ node: null });
        if (checks === 2)
          return jsonResponse({
            node: makeNode({
              nodeId: 'new',
              online: false,
              onlineState: 'OFFLINE',
            }),
          });
      }
      if (path.endsWith('/nodes')) {
        if (pairedReady) {
          return new Promise<Response>((resolve) => {
            resolveNodes = resolve;
          });
        }
        return jsonResponse({ nodes: [makeNode()] });
      }
      if (path.endsWith('/enrollment-tokens'))
        return jsonResponse({
          pairingId: 'pair-1',
          enrollmentToken: 'once',
          expiresAt: Date.now() + 1000,
        });
      if (path.endsWith('/pairings/pair-1/node')) {
        pairedReady = true;
        return jsonResponse({
          node: makeNode({ nodeId: 'new', allowedRoots: ['/srv/new'] }),
        });
      }
      return jsonResponse({ workspaces: [] });
    });
    await renderWithShell(
      <RemoteComputeNodesCard
        request={request}
        gatewayOrigin="https://gw.example.com"
      />,
    );
    await act(async () => findButtonByText(container, 'Pair device')!.click());
    const input = portalRoot.querySelector<HTMLInputElement>(
      '#worker-enrollment-root',
    )!;
    await act(async () => setInputValue(input, 'relative'));
    await act(async () =>
      findButtonByText(portalRoot, 'Generate enrollment token')!.click(),
    );
    expect(portalRoot.querySelector('[role="alert"]')).not.toBeNull();
    expect(
      request.mock.calls.some(([url]) => url.endsWith('/enrollment-tokens')),
    ).toBe(false);
    await act(async () => setInputValue(input, '/srv/requested'));
    const server = portalRoot.querySelector<HTMLInputElement>(
      '#worker-enrollment-server',
    )!;
    await act(async () => setInputValue(server, 'http://gw.example.com'));
    await act(async () =>
      findButtonByText(portalRoot, 'Generate enrollment token')!.click(),
    );
    expect(
      request.mock.calls.some(([url]) => url.endsWith('/enrollment-tokens')),
    ).toBe(false);
    await act(async () => setInputValue(server, 'https://gw.example.com?'));
    await act(async () =>
      findButtonByText(portalRoot, 'Generate enrollment token')!.click(),
    );
    expect(
      request.mock.calls.some(([url]) => url.endsWith('/enrollment-tokens')),
    ).toBe(false);
    await act(async () => setInputValue(server, 'https://gw.example.com'));
    await act(async () => setInputValue(server, 'https://gw.example.com/a\tx'));
    await act(async () =>
      findButtonByText(portalRoot, 'Generate enrollment token')!.click(),
    );
    expect(
      request.mock.calls.some(([url]) => url.endsWith('/enrollment-tokens')),
    ).toBe(false);
    await act(async () => setInputValue(server, 'https://gw.example.com'));
    await act(async () => setInputValue(input, '/srv/bad\tpath'));
    await act(async () =>
      findButtonByText(portalRoot, 'Generate enrollment token')!.click(),
    );
    expect(
      request.mock.calls.some(([url]) => url.endsWith('/enrollment-tokens')),
    ).toBe(false);
    for (const unsafeWindowsRoot of [
      'C:\\Projects\\$repo',
      'C:\\Projects\\%USER%\\repo',
      'C:\\Projects\\`repo',
      'C:\\x"; calc; echo "',
      '\\\\server\\$share\\repo',
    ]) {
      await act(async () => setInputValue(input, unsafeWindowsRoot));
      await act(async () =>
        findButtonByText(portalRoot, 'Generate enrollment token')!.click(),
      );
      expect(
        request.mock.calls.some(([url]) => url.endsWith('/enrollment-tokens')),
      ).toBe(false);
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect(portalRoot.querySelector('[role="alert"]')?.textContent).toContain(
        'Windows enrollment arguments',
      );
    }
    await act(async () => setInputValue(server, 'https://gw.example.com/$gw'));
    await act(async () => setInputValue(input, 'C:\\Projects\\ok'));
    await act(async () =>
      findButtonByText(portalRoot, 'Generate enrollment token')!.click(),
    );
    expect(
      request.mock.calls.some(([url]) => url.endsWith('/enrollment-tokens')),
    ).toBe(false);
    await act(async () => setInputValue(server, 'https://gw.example.com'));
    await act(async () => setInputValue(input, '/srv/requested'));
    vi.useFakeTimers();
    await act(async () =>
      findButtonByText(portalRoot, 'Generate enrollment token')!.click(),
    );
    expect(
      portalRoot.querySelector('[aria-current="step"]')?.textContent,
    ).toContain('2.');
    expect(request).toHaveBeenLastCalledWith(
      '/v1/personal-workers/pairings/pair-1/node',
      expect.objectContaining({ method: 'GET' }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(portalRoot.textContent).toContain('Registered. Waiting');
    expect(findButtonByText(portalRoot, 'Copy command')).toBeUndefined();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(
      portalRoot.querySelector('[aria-current="step"]')?.textContent,
    ).toContain('3.');
    expect(findButtonByText(portalRoot, 'Create workspace')!.disabled).toBe(
      true,
    );
    expect(
      portalRoot.querySelector<HTMLInputElement>('#worker-workspace-path')
        ?.value,
    ).toBe('/srv/new');
    expect(
      container.querySelector('[data-testid="compute-node-row-new"]'),
    ).not.toBeNull();
    expect(findButtonByText(portalRoot, 'Probe directory')!.disabled).toBe(
      false,
    );
    expect(resolveNodes).toBeDefined();
    await act(async () => {
      resolveNodes!(
        jsonResponse({
          nodes: [
            makeNode(),
            makeNode({ nodeId: 'new', allowedRoots: ['/srv/new'] }),
          ],
        }),
      );
      await Promise.resolve();
    });
    expect(findButtonByText(portalRoot, 'Probe directory')!.disabled).toBe(
      false,
    );
  });

  const startEnrollment = async (request: WorkerGatewayRequester) => {
    await renderWithShell(
      <RemoteComputeNodesCard
        request={request}
        gatewayOrigin="https://gw.example.com"
      />,
    );
    await act(async () => findButtonByText(container, 'Pair device')!.click());
    await act(async () =>
      setInputValue(
        portalRoot.querySelector<HTMLInputElement>('#worker-enrollment-root')!,
        '/srv/requested',
      ),
    );
    await act(async () =>
      findButtonByText(portalRoot, 'Generate enrollment token')!.click(),
    );
  };

  it('expires a pending command and aborts an outstanding status request', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | null | undefined;
    const request = async (path: string, init?: RequestInit) => {
      if (path.endsWith('/nodes')) return jsonResponse({ nodes: [] });
      if (path.endsWith('/enrollment-tokens'))
        return jsonResponse({
          pairingId: 'p',
          enrollmentToken: 'once',
          expiresAt: Date.now() + 1000,
        });
      if (path.endsWith('/pairings/p/node')) {
        if (signal) return jsonResponse({}, 404);
        signal = init?.signal;
        return new Promise<Response>(() => {});
      }
      return jsonResponse({ workspaces: [] });
    };
    await startEnrollment(request);
    expect(signal?.aborted).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(signal?.aborted).toBe(true);
    expect(portalRoot.textContent).toContain('Expired');
    expect(
      portalRoot.querySelector('[data-testid="enrollment-command-value"]'),
    ).toBeNull();
  });

  it('keeps polling after local expiry while the gateway still reports pending', async () => {
    vi.useFakeTimers();
    let checks = 0;
    const request = async (path: string) => {
      if (path.endsWith('/nodes')) return jsonResponse({ nodes: [] });
      if (path.endsWith('/enrollment-tokens'))
        return jsonResponse({
          pairingId: 'pair-skew',
          enrollmentToken: 'once',
          expiresAt: Date.now() + 1000,
        });
      if (path.endsWith('/pairings/pair-skew/node')) {
        checks++;
        if (checks <= 2) return jsonResponse({ node: null });
        return jsonResponse({
          node: makeNode({
            nodeId: 'new-skew',
            online: true,
            onlineState: 'ONLINE',
            allowedRoots: ['/srv/new'],
          }),
        });
      }
      return jsonResponse({ workspaces: [] });
    };
    await startEnrollment(request);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(portalRoot.textContent).toContain('Expired');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(
      portalRoot.querySelector('[aria-current="step"]')?.textContent,
    ).toContain('3.');
  });

  it('keeps the workspace binding dialog open while creation is in flight', async () => {
    let resolveCreate!: (response: Response) => void;
    const createResponse = new Promise<Response>((resolve) => {
      resolveCreate = resolve;
    });
    const onOpenChange = vi.fn();
    const onWorkspaceCreated = vi.fn();
    const client = createWorkerGatewayClient({
      request: async (path: string, init?: RequestInit) => {
        if (path.endsWith('/probe-directory')) {
          return jsonResponse({
            exists: true,
            isDirectory: true,
            allowed: true,
            canonicalPath: '/srv/repos',
          });
        }
        if (path.endsWith('/workspaces') && init?.method === 'POST') {
          return createResponse;
        }
        return jsonResponse({}, 404);
      },
    });
    await renderWithShell(
      <WorkerWorkspaceBindDialog
        open
        onOpenChange={onOpenChange}
        node={makeNode()}
        client={client}
        onWorkspaceCreated={onWorkspaceCreated}
        fromWizard
      />,
    );
    const dialog = portalRoot.querySelector(
      '[data-testid="worker-workspace-bind-dialog"]',
    )!;
    expect(
      dialog.querySelector('[data-testid="workspace-create-summary"]'),
    ).toBeNull();
    await act(async () => {
      findButtonByText(dialog, 'Probe directory')!.click();
    });
    await vi.waitFor(() => {
      expect(findButtonByText(dialog, 'Create workspace')!.disabled).toBe(
        false,
      );
    });
    await act(async () => {
      findButtonByText(dialog, 'Create workspace')!.click();
    });
    const closeButton = dialog.querySelector<HTMLButtonElement>(
      '[data-slot="dialog-close"]',
    )!;
    await act(async () => closeButton.click());
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(
      portalRoot.querySelector('[data-testid="worker-workspace-bind-dialog"]'),
    ).not.toBeNull();
    await act(async () => {
      resolveCreate(
        jsonResponse({
          workspaceId: 'ws-busy',
          nodeId: 'node-alpha',
          canonicalRoot: '/srv/repos',
          virtualMountRoot: '/mnt/ws-busy',
          aliasPath: '/mnt/ws-busy',
          displayName: 'repo',
          isolationClass: 'session',
        }),
      );
    });
    await vi.waitFor(() => {
      expect(onWorkspaceCreated).toHaveBeenCalledTimes(1);
    });
    await vi.waitFor(() => {
      expect(
        dialog.querySelector('[data-testid="workspace-created-result"]'),
      ).not.toBeNull();
    });
    expect(
      dialog.querySelector('[data-testid="workspace-create-summary"]'),
    ).toBeNull();
  });

  it('stops waiting when the registered worker is revoked', async () => {
    vi.useFakeTimers();
    let checks = 0;
    const request = async (path: string) => {
      if (path.endsWith('/nodes')) return jsonResponse({ nodes: [] });
      if (path.endsWith('/enrollment-tokens'))
        return jsonResponse({
          pairingId: 'pair-revoked',
          enrollmentToken: 'once',
          expiresAt: Date.now() + 60_000,
        });
      if (path.endsWith('/pairings/pair-revoked/node')) {
        checks++;
        if (checks === 1)
          return jsonResponse({
            node: makeNode({ online: false, onlineState: 'OFFLINE' }),
          });
        return jsonResponse(
          { error: { code: 'personal_worker_pairing_not_found' } },
          404,
        );
      }
      return jsonResponse({ workspaces: [] });
    };
    await startEnrollment(request);
    expect(portalRoot.textContent).toContain('Registered. Waiting');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(7500);
    });
    expect(checks).toBe(2);
    expect(portalRoot.textContent).toContain('pair again');
    expect(findButtonByText(portalRoot, 'Retry')).toBeUndefined();
    expect(findButtonByText(portalRoot, 'Copy command')).toBeUndefined();
  });

  it('can start a new pairing after the gateway invalidates an unused token', async () => {
    vi.useFakeTimers();
    let issued = 0;
    const request = async (path: string) => {
      if (path.endsWith('/nodes')) return jsonResponse({ nodes: [] });
      if (path.endsWith('/enrollment-tokens')) {
        issued++;
        return jsonResponse({
          pairingId: `pair-${issued}`,
          enrollmentToken: `token-${issued}`,
          expiresAt: Date.now() + 60_000,
        });
      }
      if (path.endsWith('/pairings/pair-1/node')) return jsonResponse({}, 410);
      if (path.endsWith('/pairings/pair-2/node'))
        return jsonResponse({ node: makeNode() });
      return jsonResponse({ workspaces: [] });
    };
    await startEnrollment(request);
    expect(portalRoot.textContent).toContain('Expired');
    expect(findButtonByText(portalRoot, 'Copy command')).toBeUndefined();
    expect(findButtonByText(portalRoot, 'Retry')).toBeUndefined();
    await act(async () =>
      findButtonByText(portalRoot, 'Back to setup')!.click(),
    );
    await act(async () =>
      findButtonByText(portalRoot, 'Generate enrollment token')!.click(),
    );
    expect(issued).toBe(2);
    expect(
      portalRoot.querySelector('[aria-current="step"]')?.textContent,
    ).toContain('3.');
  });

  it('keeps retry working after expiry when the last pairing query fails transiently', async () => {
    vi.useFakeTimers();
    let pairingChecks = 0;
    let tokenCalls = 0;
    const request = vi.fn(async (path: string) => {
      if (path.endsWith('/nodes')) return jsonResponse({ nodes: [] });
      if (path.endsWith('/enrollment-tokens')) {
        tokenCalls += 1;
        return jsonResponse({
          pairingId: 'pair-expiry',
          enrollmentToken: 'once',
          expiresAt: Date.now() + 1000,
        });
      }
      if (path.endsWith('/pairings/pair-expiry/node')) {
        pairingChecks += 1;
        if (pairingChecks === 1) return jsonResponse({ node: null });
        if (pairingChecks === 2) return jsonResponse({}, 503);
        return jsonResponse({
          node: makeNode({
            nodeId: 'new-online',
            status: 'ACTIVE',
            online: true,
            onlineState: 'ONLINE',
            allowedRoots: ['/srv/new'],
          }),
        });
      }
      return jsonResponse({ workspaces: [] });
    });
    await startEnrollment(request);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(portalRoot.textContent).toContain(
      'Cannot check registration. Retry or close',
    );
    expect(findButtonByText(portalRoot, 'Retry')).toBeDefined();
    expect(
      portalRoot.querySelector('[data-testid="enrollment-command-value"]'),
    ).toBeNull();
    await act(async () => {
      findButtonByText(portalRoot, 'Retry')!.click();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(
      portalRoot.querySelector('[aria-current="step"]')?.textContent,
    ).toContain('3.');
    expect(findButtonByText(portalRoot, 'Copy command')).toBeUndefined();
    expect(tokenCalls).toBe(1);
  });

  it('times out a hung pairing status query and allows retry to continue polling', async () => {
    vi.useFakeTimers();
    let pairingChecks = 0;
    const request = vi.fn(async (path: string) => {
      if (path.endsWith('/nodes')) return jsonResponse({ nodes: [] });
      if (path.endsWith('/enrollment-tokens')) {
        return jsonResponse({
          pairingId: 'pair-hang',
          enrollmentToken: 'once',
          expiresAt: Date.now() + 60_000,
        });
      }
      if (path.endsWith('/pairings/pair-hang/node')) {
        pairingChecks += 1;
        if (pairingChecks <= 2) {
          return jsonResponse({
            node: makeNode({
              nodeId: 'new-hang',
              online: false,
              onlineState: 'OFFLINE',
            }),
          });
        }
        if (pairingChecks === 3) return new Promise<Response>(() => {});
        return jsonResponse({
          node: makeNode({
            nodeId: 'new-hang',
            status: 'ACTIVE',
            online: true,
            onlineState: 'ONLINE',
            allowedRoots: ['/srv/new'],
          }),
        });
      }
      return jsonResponse({ workspaces: [] });
    });
    await startEnrollment(request);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(pairingChecks).toBe(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(65_000);
    });
    expect(pairingChecks).toBe(3);
    expect(portalRoot.textContent).toContain('Cannot check registration.');
    expect(findButtonByText(portalRoot, 'Retry')).toBeDefined();
    await act(async () => {
      findButtonByText(portalRoot, 'Retry')!.click();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(pairingChecks).toBe(4);
    expect(
      portalRoot.querySelector('[aria-current="step"]')?.textContent,
    ).toContain('3.');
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
          diskFreeBytes: 0,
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
    ).toContain('outside the worker’s allowed roots');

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
    expect(dialog.textContent).toContain('Folder: 0 KiB free · Low resources');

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
      dialog.querySelector('[data-testid="workspace-create-summary"]'),
    ).toBeNull();
    expect(findButtonByText(dialog, 'Create workspace')!.disabled).toBe(true);
    expect(
      container.querySelector('[data-testid="bound-external-workspaces"]')
        ?.textContent,
    ).toContain('/srv/repos/app');
  });

  it('ignores a stale delayed directory probe response and submits the current input path when creating a workspace', async () => {
    let resolveProbe!: (response: Response) => void;
    const probeResponse = new Promise<Response>((resolve) => {
      resolveProbe = resolve;
    });
    const createBodies: Array<Record<string, unknown>> = [];

    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/v1/personal-workers/nodes') {
        return jsonResponse({
          nodes: [makeNode({ allowedRoots: ['/srv/repos/A', '/srv/repos/B'] })],
        });
      }
      if (
        path === '/v1/personal-workers/workspaces' &&
        init?.method === 'GET'
      ) {
        return jsonResponse({ workspaces: [] });
      }
      if (path === '/v1/personal-workers/probe-directory') {
        return probeResponse;
      }
      if (
        path === '/v1/personal-workers/workspaces' &&
        init?.method === 'POST'
      ) {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        createBodies.push(body);
        return jsonResponse({
          workspaceId: 'ws-current-path',
          nodeId: String(body['nodeId']),
          canonicalRoot: String(body['path']),
          virtualMountRoot: '/mnt/ws-current-path',
          aliasPath: '/mnt/ws-current-path',
          displayName: String(body['displayName'] || 'B'),
          isolationClass: 'session',
        });
      }
      return jsonResponse({}, 404);
    });

    await renderWithShell(<RemoteComputeNodesCard request={request} />);
    await vi.waitFor(() => {
      expect(findButtonByText(container, 'Bind workspace')).toBeDefined();
    });
    await act(async () => {
      findButtonByText(container, 'Bind workspace')!.click();
    });
    const dialog = portalRoot.querySelector(
      '[data-testid="worker-workspace-bind-dialog"]',
    )!;
    const pathInput = dialog.querySelector<HTMLInputElement>(
      '#worker-workspace-path',
    )!;

    // Probe A, then switch to root B before A's response arrives.
    await act(async () => {
      setInputValue(pathInput, '/srv/repos/A');
    });
    await act(async () => {
      findButtonByText(dialog, 'Probe directory')!.click();
    });
    expect(findButtonByText(dialog, 'Probing…')).toBeDefined();

    await act(async () => {
      findButtonByText(dialog, '/srv/repos/B')!.click();
    });
    expect(pathInput.value).toBe('/srv/repos/B');
    expect(findButtonByText(dialog, 'Probe directory')).toBeDefined();

    // Delayed A response arrives after the path changed and must be ignored.
    await act(async () => {
      resolveProbe(
        jsonResponse({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: '/srv/repos/A',
        }),
      );
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(
      dialog.querySelector('[data-testid="directory-probe-result"]'),
    ).toBeNull();

    // Create workspace must submit the current input path, not A's canonicalPath.
    await act(async () => {
      findButtonByText(dialog, 'Create workspace')!.click();
    });
    await vi.waitFor(() => {
      expect(createBodies).toHaveLength(1);
    });
    expect(createBodies[0]?.['path']).toBe('/srv/repos/B');
    expect(createBodies[0]?.['path']).not.toBe('/srv/repos/A');
  });

  it('falls back to the root estimate when a probe cannot report folder space', async () => {
    const node = makeNode({
      allowedRoots: ['/srv/repos'],
      resources: {
        singleRootFreeBytes: 12 * 1024 ** 3,
        sampledAt: new Date().toISOString(),
      },
    });
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/v1/personal-workers/nodes') {
        return jsonResponse({ nodes: [node] });
      }
      if (
        path === '/v1/personal-workers/workspaces' &&
        init?.method === 'GET'
      ) {
        return jsonResponse({ workspaces: [] });
      }
      if (path === '/v1/personal-workers/probe-directory') {
        return jsonResponse({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: '/srv/repos/app',
        });
      }
      return jsonResponse({}, 404);
    });
    await renderWithShell(<RemoteComputeNodesCard request={request} />);
    await vi.waitFor(() => {
      expect(findButtonByText(container, 'Bind workspace')).toBeDefined();
    });
    await act(async () => {
      findButtonByText(container, 'Bind workspace')!.click();
    });
    const dialog = portalRoot.querySelector(
      '[data-testid="worker-workspace-bind-dialog"]',
    )!;
    const pathInput = dialog.querySelector<HTMLInputElement>(
      '#worker-workspace-path',
    )!;
    await act(async () => {
      setInputValue(pathInput, '/srv/repos/app');
    });
    await act(async () => {
      findButtonByText(dialog, 'Probe directory')!.click();
    });
    expect(
      dialog.querySelector('[data-testid="directory-probe-result"]')
        ?.textContent,
    ).toContain('Root: 12.0 GiB free');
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

  it('keeps the loaded node list visible when a manual refresh fails with a network error', async () => {
    let calls = 0;
    const request = vi.fn(async (path: string) => {
      if (path === '/v1/personal-workers/nodes') {
        calls += 1;
        if (calls === 1) {
          return jsonResponse({ nodes: [makeNode()] });
        }
        throw new Error('offline');
      }
      if (path === '/v1/personal-workers/workspaces') {
        return jsonResponse({ workspaces: [] });
      }
      return jsonResponse({}, 404);
    });

    await renderWithShell(<RemoteComputeNodesCard request={request} />);
    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="compute-node-row-node-alpha"]'),
      ).not.toBeNull();
    });

    await act(async () => {
      findButtonByText(container, 'Refresh nodes')!.click();
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'Could not reach the worker gateway',
      );
    });
    expect(
      container.querySelector('[data-testid="compute-node-row-node-alpha"]'),
    ).not.toBeNull();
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

  it('keeps an explicitly edited Gateway URL in the enrollment command', async () => {
    const request = vi.fn(async (path: string) => {
      if (path === '/managed/local/ops/status') {
        return jsonResponse({
          workerGateway: { enabled: true, publicUrl: 'http://127.0.0.1:8780' },
        });
      }
      if (path === '/v1/personal-workers/enrollment-tokens') {
        return jsonResponse({
          pairingId: 'pair-manual',
          enrollmentToken: 'token-manual',
          expiresAt: Date.now() + 60_000,
        });
      }
      return jsonResponse({ node: null });
    });
    const client = createWorkerGatewayClient({ request });
    await renderWithShell(
      <WorkerPairingDialog
        open
        onOpenChange={() => {}}
        client={client}
        gatewayOrigin="http://127.0.0.1:8780"
      />,
    );
    const dialog = portalRoot;
    await act(async () => {
      setInputValue(
        dialog.querySelector<HTMLInputElement>('#worker-enrollment-root')!,
        '/srv/repos',
      );
      setInputValue(
        dialog.querySelector<HTMLInputElement>('#worker-enrollment-server')!,
        'https://public.example.com',
      );
    });
    await act(async () => {
      findButtonByText(dialog, 'Generate enrollment token')!.click();
    });
    await vi.waitFor(() => {
      const command = dialog.querySelector(
        '[data-testid="enrollment-command-value"]',
      )?.textContent;
      expect(command).toContain('--server https://public.example.com');
    });
  });

  it.each([200, 502])(
    'reports canonical-path workspace creation with HTTP %i',
    async (status) => {
      const bodies: Array<Record<string, unknown>> = [];
      const client = createWorkerGatewayClient({
        request: async (path, init) => {
          if (path.endsWith('/probe-directory')) {
            return jsonResponse({
              exists: true,
              isDirectory: true,
              allowed: true,
              canonicalPath: '/srv/repos',
            });
          }
          if (path.endsWith('/workspaces') && init?.method === 'POST') {
            bodies.push(JSON.parse(String(init.body)));
            return status === 200
              ? jsonResponse({
                  workspaceId: 'ws-canonical',
                  nodeId: 'node-alpha',
                  canonicalRoot: '/srv/repos',
                  virtualMountRoot: '/personal/ws-canonical',
                  aliasPath: '/personal/ws-canonical',
                  displayName: 'repo',
                  isolationClass: 'session',
                })
              : jsonResponse(
                  {
                    error: {
                      code: 'worker_gateway_request_failed',
                      message: 'Request failed',
                    },
                  },
                  502,
                );
          }
          return jsonResponse({}, 404);
        },
      });
      await renderWithShell(
        <WorkerWorkspaceBindDialog
          open
          onOpenChange={() => {}}
          node={makeNode({ allowedRoots: ['/srv/repos'] })}
          client={client}
        />,
      );
      const dialog = portalRoot.querySelector(
        '[data-testid="worker-workspace-bind-dialog"]',
      ) as HTMLElement;
      await act(async () => {
        setInputValue(
          dialog.querySelector<HTMLInputElement>('#worker-workspace-path')!,
          '/srv/repos/',
        );
      });
      await act(async () => {
        findButtonByText(dialog, 'Probe directory')!.click();
      });
      await vi.waitFor(() => {
        expect(findButtonByText(dialog, 'Create workspace')!.disabled).toBe(
          false,
        );
      });
      await act(async () => {
        findButtonByText(dialog, 'Create workspace')!.click();
      });
      await vi.waitFor(() => {
        if (status === 200) {
          expect(
            dialog.querySelector('[data-testid="workspace-created-result"]'),
          ).not.toBeNull();
        } else {
          expect(
            dialog.querySelector('[role="alert"]')?.textContent?.trim(),
          ).toBeTruthy();
        }
      });
      expect(bodies).toEqual([expect.objectContaining({ path: '/srv/repos' })]);
    },
  );
});
