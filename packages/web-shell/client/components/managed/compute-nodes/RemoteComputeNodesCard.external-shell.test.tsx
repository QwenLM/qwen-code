// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../i18n';
import { WebShellPortalRootContext } from '../../../portalRoot';
import {
  AppPersonalWorkerBindDialog,
  type AppPersonalWorkerBridge,
} from './AppPersonalWorkerBridge';
import { RemoteComputeNodesCard } from './RemoteComputeNodesCard';
import { WorkerWorkspaceBindDialog } from './WorkerWorkspaceBindDialog';
import {
  createWorkerGatewayClient,
  resolveEffectiveNodeWorkspaceMode,
  type WorkerGatewayNode,
  type WorkerGatewayRequester,
} from './worker-gateway-client';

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
    nodeId: 'node-mac-1',
    displayName: 'Mac Studio',
    platform: 'darwin-arm64',
    clientVersion: '0.32.0',
    status: 'ACTIVE',
    onlineState: 'ONLINE',
    online: true,
    tokenGeneration: 1,
    protocolVersion: 1,
    capabilities: ['files/1', 'fg-shell/1', 'terminal/1'],
    allowedRoots: ['/Users/alice/projects'],
    lastHeartbeatAt: Date.now(),
    revokedAt: null,
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now(),
    activeSessions: 0,
    draining: false,
    ...overrides,
  };
}

describe('RemoteComputeNodesCard & WorkerWorkspaceBindDialog effective Shell capabilities', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  async function renderInShell(element: React.ReactNode) {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={container}>
            {element}
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
  }

  it('keeps declarations separate from effective access without extra requests', async () => {
    const nodes = [
      makeNode({
        draining: true,
        capabilities: [
          'files/1',
          'workspace/files/1',
          'fg-shell/1',
          'terminal/1',
        ],
      }),
      makeNode({
        nodeId: 'draining-offline',
        draining: true,
        online: false,
        onlineState: 'OFFLINE',
      }),
      makeNode({ nodeId: 'revoked', status: 'REVOKED' }),
    ];
    const request = vi.fn(async (path: string) => {
      if (path === '/v1/personal-workers/nodes') {
        return jsonResponse({ nodes });
      }
      if (path === '/v1/personal-workers/workspaces') {
        return jsonResponse({ workspaces: [] });
      }
      if (path === '/managed/local/ops/status') {
        return jsonResponse({
          workerGateway: { enabled: true, externalShellEnabled: false },
        });
      }
      return jsonResponse({ error: 'Not found' }, 404);
    });
    await renderInShell(
      <RemoteComputeNodesCard request={request} pollingPaused />,
    );
    expect(
      container.querySelector(
        '[data-testid="compute-node-row-node-mac-1"] [data-node-execution-mode="files-only-server-disabled"]',
      ),
    ).not.toBeNull();
    const revoked = container.querySelector(
      '[data-testid="compute-node-row-revoked"]',
    )!;
    expect(revoked.textContent).not.toContain('Node capabilities');
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="compute-node-row-node-mac-1"] button[aria-expanded]',
    )!;
    expect(trigger.getAttribute('aria-label')).toContain('Mac Studio');
    expect(trigger.textContent).not.toContain('Mac Studio');
    expect(trigger.textContent).not.toContain('Last report');
    const offlineTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="compute-node-row-draining-offline"] button[aria-expanded]',
    )!;
    expect(offlineTrigger.textContent).toContain('Last report');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(request).toHaveBeenCalledTimes(3);
    await act(async () => trigger.click());
    expect(trigger.parentElement?.textContent).toContain(
      'Foreground ShellDeclared',
    );
    expect(trigger.parentElement?.textContent).toContain(
      'Workspace file previewDeclared',
    );
    expect(trigger.parentElement?.textContent).toContain(
      'workspace or session',
    );
    await act(async () => trigger.click());
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('classifies effective node workspace mode accurately across node and server states', () => {
    expect(
      resolveEffectiveNodeWorkspaceMode(['files/1', 'fg-shell/1'], true),
    ).toBe('files-and-shell');
    expect(
      resolveEffectiveNodeWorkspaceMode(['files/1', 'fg-shell/1'], false),
    ).toBe('files-only-server-disabled');
    expect(resolveEffectiveNodeWorkspaceMode(['files/1'], true)).toBe(
      'files-only-node-disabled',
    );
    expect(resolveEffectiveNodeWorkspaceMode(['files/1'], null)).toBe(
      'files-only-node-disabled',
    );
    expect(
      resolveEffectiveNodeWorkspaceMode(['files/1', 'fg-shell/1'], null),
    ).toBe('unknown');
    expect(
      resolveEffectiveNodeWorkspaceMode(
        ['files/1', 'fg-shell/1'],
        true,
        'workspace',
      ),
    ).toBe('files-only-workspace-isolation');
    expect(
      resolveEffectiveNodeWorkspaceMode(
        ['files/1', 'fg-shell/1'],
        true,
        'session',
      ),
    ).toBe('files-and-shell');
    expect(resolveEffectiveNodeWorkspaceMode([], false)).toBe('unknown');
    expect(resolveEffectiveNodeWorkspaceMode(undefined, false)).toBe('unknown');
    expect(
      resolveEffectiveNodeWorkspaceMode(undefined, true, 'workspace'),
    ).toBe('files-only-workspace-isolation');
  });

  it('shows Files only on node row, bound workspace, and bind dialog when server disables External Shell despite fg-shell/1', async () => {
    const node = makeNode();
    const request: WorkerGatewayRequester = vi.fn(async (path) => {
      if (path === '/v1/personal-workers/nodes') {
        return jsonResponse({ nodes: [node] });
      }
      if (path === '/v1/personal-workers/workspaces') {
        return jsonResponse({
          workspaces: [
            {
              workspaceId: 'pw_ws_1',
              nodeId: node.nodeId,
              displayName: 'Remote Repo',
              canonicalRoot: '/Users/alice/projects/repo',
              isolationClass: 'session',
              createdAt: '2026-12-26T00:00:00Z',
            },
          ],
        });
      }
      if (path === '/managed/local/ops/status') {
        return jsonResponse({
          workerGateway: {
            enabled: true,
            mode: 'spawn',
            healthy: true,
            externalShellEnabled: false,
            publicUrl: 'http://127.0.0.1:8780',
          },
        });
      }
      return jsonResponse({ error: 'Not found' }, 404);
    });

    await renderInShell(<RemoteComputeNodesCard request={request} />);

    await vi.waitFor(() => {
      const nodeBadge = container.querySelector(
        '[data-node-execution-mode="files-only-server-disabled"]',
      );
      expect(nodeBadge).not.toBeNull();
      expect(nodeBadge?.textContent).toBe('Files only');
      expect(nodeBadge?.getAttribute('title')).toContain(
        'QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL=true',
      );
    });

    const inlineCapNote = container.querySelector(
      `[data-testid="compute-node-shell-cap-note-${node.nodeId}"]`,
    );
    expect(inlineCapNote).not.toBeNull();
    expect(inlineCapNote?.textContent).toContain('Files only');
    expect(inlineCapNote?.textContent).toContain(
      'QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL=true',
    );

    const boundWsBadge = container.querySelector(
      '[data-bound-workspace-execution-mode="files-only-server-disabled"]',
    );
    expect(boundWsBadge?.textContent).toBe('Files only');

    const bindBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('Bind workspace'),
    );
    expect(bindBtn).toBeDefined();
    await act(async () => {
      bindBtn!.click();
    });

    const callout = container.querySelector(
      '[data-testid="bind-workspace-execution-mode"]',
    );
    expect(callout?.getAttribute('data-bind-workspace-execution-mode')).toBe(
      'files-only-server-disabled',
    );
    expect(callout?.textContent).toContain('Files only');
    expect(callout?.textContent).toContain(
      'QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL=true',
    );
  });

  it('shows Files + Shell when server enables External Shell and node supports fg-shell/1', async () => {
    const node = makeNode();
    const request: WorkerGatewayRequester = vi.fn(async (path) => {
      if (path === '/v1/personal-workers/nodes') {
        return jsonResponse({ nodes: [node] });
      }
      if (path === '/v1/personal-workers/workspaces') {
        return jsonResponse({ workspaces: [] });
      }
      if (path === '/managed/local/ops/status') {
        return jsonResponse({
          workerGateway: {
            enabled: true,
            mode: 'spawn',
            healthy: true,
            externalShellEnabled: true,
            publicUrl: 'http://127.0.0.1:8780',
          },
        });
      }
      return jsonResponse({ error: 'Not found' }, 404);
    });

    await renderInShell(<RemoteComputeNodesCard request={request} />);

    await vi.waitFor(() => {
      const nodeBadge = container.querySelector(
        '[data-node-execution-mode="files-and-shell"]',
      );
      expect(nodeBadge).not.toBeNull();
      expect(nodeBadge?.textContent).toBe('Files + Shell');
    });
  });

  it('shows workspaces and the node restriction while diagnostics are pending', async () => {
    const node = makeNode({ capabilities: ['files/1'] });
    let finish!: (response: Response) => void;
    const policy = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const request: WorkerGatewayRequester = async (path) => {
      if (path === '/managed/local/ops/status') return policy;
      if (path === '/v1/personal-workers/nodes')
        return jsonResponse({ nodes: [node] });
      return jsonResponse({
        workspaces: [
          {
            workspaceId: 'pw_existing',
            nodeId: node.nodeId,
            displayName: 'Repo',
            canonicalRoot: '/demo',
            isolationClass: 'session',
          },
        ],
      });
    };
    await renderInShell(<RemoteComputeNodesCard request={request} />);
    expect(
      container.querySelector('[data-testid="bound-external-workspaces"]')
        ?.textContent,
    ).toContain('/demo');
    expect(
      container.querySelector(
        `[data-testid="compute-node-shell-cap-note-${node.nodeId}"]`,
      )?.textContent,
    ).toContain('does not advertise Shell');
    await act(async () =>
      finish(
        jsonResponse({
          workerGateway: { enabled: true, externalShellEnabled: true },
        }),
      ),
    );
    expect(
      container.querySelector(
        '[data-node-execution-mode="files-only-node-disabled"]',
      ),
    ).not.toBeNull();
  });

  it.each([
    [true, 'files-and-shell'],
    [false, 'files-only-server-disabled'],
  ] as const)(
    'shows the server policy in Add workspace when external Shell is %s',
    async (enabled, mode) => {
      const client = createWorkerGatewayClient({
        request: async (path) =>
          path === '/managed/local/ops/status'
            ? jsonResponse({
                workerGateway: { enabled: true, externalShellEnabled: enabled },
              })
            : jsonResponse({}, 404),
      });
      const bridge = {
        pendingBindWorkerNode: makeNode(),
        catalog: { client },
        closeBindDialog: vi.fn(),
      } as unknown as AppPersonalWorkerBridge;
      await renderInShell(
        <AppPersonalWorkerBindDialog
          bridge={bridge}
          showAddWorkspaceDialog={false}
          onSelectManagedWorkspace={vi.fn()}
        />,
      );
      expect(
        container
          .querySelector('[data-bind-workspace-execution-mode]')
          ?.getAttribute('data-bind-workspace-execution-mode'),
      ).toBe(mode);
    },
  );

  it('shows Files only in WorkerWorkspaceBindDialog when node lacks fg-shell/1 even if server enables External Shell', async () => {
    const noShellNode = makeNode({ capabilities: ['files/1'] });
    const client = createWorkerGatewayClient({
      request: vi.fn(async () => jsonResponse({}, 404)),
    });

    await renderInShell(
      <WorkerWorkspaceBindDialog
        open={true}
        onOpenChange={vi.fn()}
        node={noShellNode}
        client={client}
        externalShellEnabled={true}
      />,
    );

    const callout = container.querySelector(
      '[data-testid="bind-workspace-execution-mode"]',
    );
    expect(callout?.getAttribute('data-bind-workspace-execution-mode')).toBe(
      'files-only-node-disabled',
    );
    expect(callout?.textContent).toContain('Files only');
    expect(callout?.textContent).toContain('fg-shell/1');
  });

  it('requires confirming the returned isolation for a reused binding and clears the result on edits', async () => {
    const node = makeNode();
    const request = vi.fn<WorkerGatewayRequester>(async () =>
      jsonResponse({
        workspaceId: 'pw_existing',
        nodeId: node.nodeId,
        virtualMountRoot: '/personal/pw_existing',
        isolationClass: 'session',
      }),
    );
    await renderInShell(
      <WorkerWorkspaceBindDialog
        open={true}
        onOpenChange={vi.fn()}
        node={node}
        client={createWorkerGatewayClient({ request })}
        externalShellEnabled={true}
      />,
    );
    const workspaceOption = container.querySelector<HTMLButtonElement>(
      '[data-isolation="workspace"]',
    )!;
    const sessionOption = container.querySelector<HTMLButtonElement>(
      '[data-isolation="session"]',
    )!;
    const submit = () =>
      container.querySelector<HTMLButtonElement>('button[type=submit]')!;
    await act(async () => workspaceOption.click());
    await act(async () => submit().click());
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toMatchObject({
      isolationClass: 'workspace',
    });
    const result = () =>
      container.querySelector('[data-testid="workspace-created-result"]');
    expect(result()).toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toMatch(
      /isolation/i,
    );

    await act(async () => sessionOption.click());
    await act(async () => submit().click());
    expect(JSON.parse(String(request.mock.calls[1]?.[1]?.body))).toMatchObject({
      isolationClass: 'session',
    });
    expect(result()?.textContent).toContain('pw_existing');
    expect(workspaceOption.getAttribute('aria-pressed')).toBe('false');
    expect(
      container.querySelector(
        '[data-bind-workspace-execution-mode="files-and-shell"]',
      ),
    ).not.toBeNull();
    await act(async () => workspaceOption.click());
    expect(result()).toBeNull();
  });

  it('shows Files only with session-isolation hint for workspace-isolated bindings even when External Shell is enabled', async () => {
    const node = makeNode();
    const request: WorkerGatewayRequester = vi.fn(async (path) => {
      if (path === '/v1/personal-workers/nodes') {
        return jsonResponse({ nodes: [node] });
      }
      if (path === '/v1/personal-workers/workspaces') {
        return jsonResponse({
          workspaces: [
            {
              workspaceId: 'pw_ws_shared',
              nodeId: node.nodeId,
              displayName: 'Shared Repo',
              canonicalRoot: '/Users/alice/projects/shared',
              isolationClass: 'workspace',
              createdAt: '2026-12-26T00:00:00Z',
            },
          ],
        });
      }
      if (path === '/managed/local/ops/status') {
        return jsonResponse({
          workerGateway: {
            enabled: true,
            mode: 'spawn',
            healthy: true,
            externalShellEnabled: true,
            publicUrl: 'http://127.0.0.1:8780',
          },
        });
      }
      return jsonResponse({ error: 'Not found' }, 404);
    });

    await renderInShell(<RemoteComputeNodesCard request={request} />);

    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-node-execution-mode="files-and-shell"]'),
      ).not.toBeNull();
    });
    const boundBadge = container.querySelector(
      '[data-bound-workspace-execution-mode="files-only-workspace-isolation"]',
    );
    expect(boundBadge?.textContent).toBe('Files only');
    expect(boundBadge?.getAttribute('title')).toContain('session isolation');
    expect(
      container.querySelector('[data-testid="bound-external-workspaces"]')
        ?.textContent,
    ).toContain('session isolation');

    const bindBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('Bind workspace'),
    );
    await act(async () => {
      bindBtn!.click();
    });

    expect(
      container
        .querySelector('[data-testid="bind-workspace-execution-mode"]')
        ?.getAttribute('data-bind-workspace-execution-mode'),
    ).toBe('files-and-shell');

    const workspaceBtn = Array.from(
      container.querySelectorAll('[role="group"] button'),
    ).find((btn) => btn.textContent?.trim() === 'workspace');
    expect(workspaceBtn).toBeDefined();
    await act(async () => {
      workspaceBtn!.click();
    });

    const callout = container.querySelector(
      '[data-testid="bind-workspace-execution-mode"]',
    );
    expect(callout?.getAttribute('data-bind-workspace-execution-mode')).toBe(
      'files-only-workspace-isolation',
    );
    expect(callout?.textContent).toContain('Files only');
    expect(callout?.textContent).toContain('session isolation');
  });

  it('keeps the previous Shell policy visible while a reload re-fetches an unchanged policy', async () => {
    const node = makeNode();
    const policyBody = {
      workerGateway: { enabled: true, externalShellEnabled: false },
    };
    const request1: WorkerGatewayRequester = vi.fn(async (path) => {
      if (path === '/v1/personal-workers/nodes')
        return jsonResponse({ nodes: [node] });
      if (path === '/v1/personal-workers/workspaces')
        return jsonResponse({ workspaces: [] });
      if (path === '/managed/local/ops/status') return jsonResponse(policyBody);
      return jsonResponse({ error: 'Not found' }, 404);
    });

    await renderInShell(<RemoteComputeNodesCard request={request1} />);
    await vi.waitFor(() => {
      expect(
        container.querySelector(
          '[data-node-execution-mode="files-only-server-disabled"]',
        ),
      ).not.toBeNull();
    });

    // A remount (new client instance) re-fetches the policy. Hold it pending to
    // observe the reload window: the badge must not flicker to unknown while
    // the unchanged policy is still being fetched.
    let resolvePolicy!: (response: Response) => void;
    const request2: WorkerGatewayRequester = vi.fn(async (path) => {
      if (path === '/v1/personal-workers/nodes')
        return jsonResponse({ nodes: [node] });
      if (path === '/v1/personal-workers/workspaces')
        return jsonResponse({ workspaces: [] });
      if (path === '/managed/local/ops/status') {
        return new Promise<Response>((resolve) => {
          resolvePolicy = resolve;
        });
      }
      return jsonResponse({ error: 'Not found' }, 404);
    });

    await renderInShell(
      <RemoteComputeNodesCard request={request2} refreshKey={1} />,
    );
    expect(
      container.querySelector(
        '[data-node-execution-mode="files-only-server-disabled"]',
      ),
    ).not.toBeNull();

    await act(async () => resolvePolicy(jsonResponse(policyBody)));
    expect(
      container.querySelector(
        '[data-node-execution-mode="files-only-server-disabled"]',
      ),
    ).not.toBeNull();
  });

  it('omits effective execution badge for fg-shell/1 node when /managed/local/ops/status returns 404 (unknown policy)', async () => {
    const node = makeNode();
    const request: WorkerGatewayRequester = vi.fn(async (path) => {
      if (path === '/v1/personal-workers/nodes') {
        return jsonResponse({ nodes: [node] });
      }
      if (path === '/v1/personal-workers/workspaces') {
        return jsonResponse({ workspaces: [] });
      }
      return jsonResponse({ error: 'Not found' }, 404);
    });

    await renderInShell(<RemoteComputeNodesCard request={request} />);

    await vi.waitFor(() => {
      expect(
        container.querySelector(
          `[data-testid="compute-node-row-${node.nodeId}"]`,
        ),
      ).not.toBeNull();
    });
    expect(container.querySelector('[data-node-execution-mode]')).toBeNull();
    expect(
      container.querySelector(
        `[data-testid="compute-node-shell-cap-note-${node.nodeId}"]`,
      ),
    ).toBeNull();
  });

  it('blocks the bind dialog after the live list revokes its selected worker and keeps the path', async () => {
    const online = makeNode();
    let current: WorkerGatewayNode = online;
    let failNodes = false;
    let probeCalls = 0;
    let createCalls = 0;
    const findButtonByText = (root: ParentNode, label: string) =>
      Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent?.trim() === label,
      );
    const request: WorkerGatewayRequester = vi.fn(async (path, init) => {
      if (path === '/v1/personal-workers/nodes') {
        return failNodes
          ? jsonResponse({ error: { message: 'HTTP 503' } }, 503)
          : jsonResponse({ nodes: [current] });
      }
      if (path === '/v1/personal-workers/workspaces') {
        if (init?.method === 'POST') {
          createCalls += 1;
          return jsonResponse({
            workspaceId: 'pw_new',
            nodeId: online.nodeId,
            canonicalRoot: '/Users/alice/projects/repo',
            isolationClass: 'session',
          });
        }
        return jsonResponse({ workspaces: [] });
      }
      if (path === '/managed/local/ops/status') {
        return jsonResponse({
          workerGateway: { enabled: true, externalShellEnabled: true },
        });
      }
      if (path === '/v1/personal-workers/probe-directory') {
        probeCalls += 1;
        return jsonResponse({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: '/Users/alice/projects/repo',
        });
      }
      return jsonResponse({ error: 'Not found' }, 404);
    });
    await renderInShell(<RemoteComputeNodesCard request={request} />);
    await vi.waitFor(() => {
      expect(findButtonByText(container, 'Bind workspace')).toBeDefined();
    });
    await act(async () => {
      findButtonByText(container, 'Bind workspace')!.click();
    });
    const dialog = container.querySelector<HTMLElement>(
      '[data-testid="worker-workspace-bind-dialog"]',
    )!;
    const input = dialog.querySelector<HTMLInputElement>(
      '#worker-workspace-path',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, '/Users/alice/projects/repo');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => findButtonByText(dialog, 'Probe directory')!.click());
    await vi.waitFor(() => {
      expect(findButtonByText(dialog, 'Create workspace')!.disabled).toBe(
        false,
      );
    });
    expect(probeCalls).toBe(1);

    current = {
      ...online,
      status: 'REVOKED',
      online: false,
      onlineState: 'OFFLINE',
      revokedAt: Date.now(),
    };
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await vi.waitFor(() => {
      expect(findButtonByText(dialog, 'Probe directory')!.disabled).toBe(true);
    });
    expect(findButtonByText(dialog, 'Create workspace')!.disabled).toBe(true);
    expect(input.value).toBe('/Users/alice/projects/repo');
    await act(async () => {
      findButtonByText(dialog, 'Probe directory')!.click();
      findButtonByText(dialog, 'Create workspace')!.form!.requestSubmit();
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(probeCalls).toBe(1);
    expect(createCalls).toBe(0);

    current = online;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await vi.waitFor(() => {
      expect(findButtonByText(dialog, 'Probe directory')!.disabled).toBe(false);
    });
    expect(input.value).toBe('/Users/alice/projects/repo');

    failNodes = true;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await vi.waitFor(() => {
      expect(findButtonByText(dialog, 'Probe directory')!.disabled).toBe(true);
    });
    expect(findButtonByText(dialog, 'Create workspace')!.disabled).toBe(true);
    expect(input.value).toBe('/Users/alice/projects/repo');
    await act(async () => {
      findButtonByText(dialog, 'Probe directory')!.click();
      findButtonByText(dialog, 'Create workspace')!.form!.requestSubmit();
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(probeCalls).toBe(1);
    expect(createCalls).toBe(0);

    failNodes = false;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await vi.waitFor(() => {
      expect(findButtonByText(dialog, 'Probe directory')!.disabled).toBe(false);
    });
    expect(input.value).toBe('/Users/alice/projects/repo');
  });
});
