// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../i18n';
import {
  AppPersonalWorkerBindDialog,
  type AppPersonalWorkerBridge,
} from './AppPersonalWorkerBridge';
import {
  directoryProbeReason,
  PersonalWorkerDirectoryBrowser,
} from './PersonalWorkerDirectoryBrowser';
import {
  COMPUTE_NODES_MESSAGES_EN,
  COMPUTE_NODES_MESSAGES_ZH,
} from './compute-nodes-messages';
import { makeWorkerNode, setInputValue } from './personal-worker-test-fixtures';
import { WorkerWorkspaceBindDialog } from './WorkerWorkspaceBindDialog';
import { WebShellPortalRootContext } from '../../../portalRoot';
import type {
  WorkerGatewayClient,
  WorkerGatewayNode,
} from './worker-gateway-client';

async function flush() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

describe('personal worker guard gaps', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('derives a reason for a disallowed probe and defaults missing paths to not_found', () => {
    expect(
      directoryProbeReason({
        exists: true,
        isDirectory: true,
        allowed: false,
        canonicalPath: '/root/app',
      }),
    ).toBeTruthy();
    expect(
      directoryProbeReason({
        exists: false,
        isDirectory: false,
        allowed: false,
      }),
    ).toBe('not_found');
  });

  it('localizes the client length code and keeps an unknown-code fallback', () => {
    const en = COMPUTE_NODES_MESSAGES_EN.workspaceProbeBlocked(
      'path_exceeds_1024_characters',
    );
    expect(en).not.toContain('path_exceeds_1024_characters');
    expect(en).toContain('1024');
    const zh = COMPUTE_NODES_MESSAGES_ZH.workspaceProbeBlocked(
      'path_exceeds_1024_characters',
    );
    expect(zh).not.toContain('path_exceeds_1024_characters');
    expect(zh).toMatch(/[\u4e00-\u9fff]/);
    expect(
      COMPUTE_NODES_MESSAGES_EN.workspaceProbeBlocked('mystery_code'),
    ).toBeTruthy();
    expect(
      COMPUTE_NODES_MESSAGES_ZH.workspaceProbeBlocked('mystery_code'),
    ).toBeTruthy();
  });

  it('disables probing and explains a path over 1024 characters inside the browser', async () => {
    const node = makeWorkerNode({
      capabilities: ['files/list-dir/1'],
      allowedRoots: ['/root'],
    });
    const client = {
      listDirectory: vi.fn(async (_id: string, p: string) => ({
        exists: true,
        isDirectory: true,
        allowed: true,
        canonicalPath: p,
        directories: [],
        truncated: false,
      })),
      probeDirectory: vi.fn(),
    };
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerDirectoryBrowser
            node={node}
            client={client}
            path={`/root/${'a'.repeat(1025)}`}
            onPathChange={() => {}}
            isolationClass="session"
            onIsolationClassChange={() => {}}
            onProbeErrorChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await act(flush);
    const probe = [...container.querySelectorAll('button')].find((b) =>
      ['Probe directory', 'Probe'].includes(b.textContent?.trim() ?? ''),
    )!;
    expect(probe.disabled).toBe(true);
    expect(container.textContent).toContain('1024');
  });

  it('keeps the root shortcut for an unsupported single-root browser', async () => {
    const node = makeWorkerNode({
      capabilities: ['files/1'],
      allowedRoots: ['/root/Work'],
    });
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerDirectoryBrowser
            node={node}
            client={{ listDirectory: vi.fn(), probeDirectory: vi.fn() }}
            path="/root/Work"
            onPathChange={() => {}}
            isolationClass="session"
            onIsolationClassChange={() => {}}
            onProbeErrorChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await act(flush);
    expect(container.textContent).toContain('Allowed roots');
  });

  it('still lists a node whose capability list is empty', async () => {
    const node = makeWorkerNode({
      capabilities: [],
      allowedRoots: ['/root/Work'],
    });
    const listDirectory = vi.fn(async (_id: string, p: string) => ({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: p,
      directories: [],
      truncated: false,
    }));
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerDirectoryBrowser
            node={node}
            client={{ listDirectory, probeDirectory: vi.fn() }}
            path="/root/Work"
            onPathChange={() => {}}
            isolationClass="session"
            onIsolationClassChange={() => {}}
            onProbeErrorChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await act(flush);
    expect(listDirectory).toHaveBeenCalledWith(
      node.nodeId,
      '/root/Work',
      expect.anything(),
    );
  });

  it('refuses to render directories from a disallowed listing', async () => {
    const node = makeWorkerNode({
      capabilities: ['files/list-dir/1'],
      allowedRoots: ['/root/Work'],
    });
    const client = {
      listDirectory: vi.fn(async () => ({
        exists: true,
        isDirectory: true,
        allowed: false,
        reason: 'outside_allowed_roots',
        canonicalPath: '/root/Work',
        directories: [{ name: 'secret', canonicalPath: '/root/Work/secret' }],
        truncated: false,
      })),
      probeDirectory: vi.fn(),
    };
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerDirectoryBrowser
            node={node}
            client={client}
            path="/root/Work"
            onPathChange={() => {}}
            isolationClass="session"
            onIsolationClassChange={() => {}}
            onProbeErrorChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await act(flush);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'outside the worker',
    );
    expect(container.textContent).not.toContain('secret');
  });

  it('drops a verified probe after switching away and back to the same node', async () => {
    const probeDirectory = vi.fn(async (_id: string, p: string) => ({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: p,
    }));
    const client = {
      listDirectory: vi.fn(async (_id: string, p: string) => ({
        exists: true,
        isDirectory: true,
        allowed: true,
        canonicalPath: p,
        directories: [],
        truncated: false,
      })),
      probeDirectory,
    };
    const nodeA = makeWorkerNode({
      nodeId: 'node-a',
      allowedRoots: ['/root/Work'],
    });
    const nodeB = makeWorkerNode({
      nodeId: 'node-b',
      allowedRoots: ['/root/Work'],
    });
    function Harness() {
      const [node, setNode] = useState(nodeA);
      return (
        <I18nProvider language="en">
          <button type="button" onClick={() => setNode(nodeA)}>
            use-a
          </button>
          <button type="button" onClick={() => setNode(nodeB)}>
            use-b
          </button>
          <PersonalWorkerDirectoryBrowser
            node={node}
            client={client}
            path="/root/Work"
            onPathChange={() => {}}
            isolationClass="session"
            onIsolationClassChange={() => {}}
            onProbeErrorChange={vi.fn()}
          />
        </I18nProvider>
      );
    }
    await act(async () => {
      root.render(<Harness />);
      await flush();
    });
    const probe = [...container.querySelectorAll('button')].find((b) =>
      ['Probe directory', 'Probe'].includes(b.textContent?.trim() ?? ''),
    )!;
    await act(async () => {
      probe.click();
      await flush();
    });
    expect(
      container.querySelector('[data-testid="remote-directory-probe-result"]'),
    ).not.toBeNull();

    const useB = () =>
      [...container.querySelectorAll('button')].find(
        (b) => b.textContent === 'use-b',
      )!;
    const useA = () =>
      [...container.querySelectorAll('button')].find(
        (b) => b.textContent === 'use-a',
      )!;
    await act(async () => {
      useB().click();
      await flush();
    });
    await act(async () => {
      useA().click();
      await flush();
    });
    expect(
      container.querySelector('[data-testid="remote-directory-probe-result"]'),
    ).toBeNull();
  });
});

describe('bind dialog retry guards', () => {
  let container: HTMLDivElement;
  let portal: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    portal = document.createElement('div');
    document.body.append(container, portal);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    portal.remove();
  });

  const node = () =>
    makeWorkerNode({
      displayName: 'orangepi6plus',
      allowedRoots: ['/root/Work'],
    });

  const renderDialog = async (
    client: WorkerGatewayClient,
    open = true,
    catalogNodes?: readonly WorkerGatewayNode[],
    fromWizard = false,
  ) => {
    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <WorkerWorkspaceBindDialog
              open={open}
              onOpenChange={() => {}}
              node={node()}
              catalogNodes={catalogNodes}
              fromWizard={fromWizard}
              client={client}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
      await flush();
    });
  };

  it('blocks stale App bindings and keeps the path until the same worker returns', async () => {
    const selected = node();
    const client = {
      probeDirectory: vi.fn().mockResolvedValue({
        exists: true,
        allowed: true,
        isDirectory: true,
        canonicalPath: '/root/Work/canonical',
      }),
      createWorkspace: vi.fn().mockRejectedValue(new Error('test')),
    };
    const show = (nodes: WorkerGatewayNode[]) =>
      act(async () => {
        const bridge = {
          pendingBindWorkerNode: selected,
          catalog: { client, nodes },
          closeBindDialog: vi.fn(),
        } as unknown as AppPersonalWorkerBridge;
        root.render(
          <WebShellPortalRootContext.Provider value={portal}>
            <I18nProvider language="en">
              <AppPersonalWorkerBindDialog
                bridge={bridge}
                showAddWorkspaceDialog={false}
                onSelectManagedWorkspace={vi.fn()}
              />
            </I18nProvider>
          </WebShellPortalRootContext.Provider>,
        );
      });
    await show([selected]);
    const input = portal.querySelector<HTMLInputElement>(
      '#worker-workspace-path',
    )!;
    const probe = portal.querySelector<HTMLButtonElement>(
      '[data-testid="worker-directory-probe"]',
    )!;
    const submit = portal.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;
    const dialogTitle = () =>
      portal.querySelector('[role="dialog"]')?.textContent ?? '';
    expect(dialogTitle()).toContain('Bind workspace on orangepi6plus');
    expect(dialogTitle()).not.toContain('(Unknown)');
    await act(async () => setInputValue(input, '/root/Work/project'));
    await act(async () => probe.click());
    expect(client.probeDirectory).toHaveBeenCalledOnce();
    for (const { nodes, suffix } of [
      {
        nodes: [{ ...selected, online: false, onlineState: 'UNKNOWN' }],
        suffix: '(Unknown)',
      },
      {
        nodes: [makeWorkerNode({ nodeId: 'other' })],
        suffix: '(Unknown)',
      },
      {
        nodes: [{ ...selected, draining: true }],
        suffix: '(Draining)',
      },
    ]) {
      await show(nodes);
      expect(probe.disabled).toBe(true);
      expect(submit.disabled).toBe(true);
      expect(dialogTitle()).toContain(
        `Bind workspace on orangepi6plus ${suffix}`,
      );
      await act(async () => {
        probe.click();
        submit.form!.requestSubmit();
      });
      expect(client.createWorkspace).not.toHaveBeenCalled();
      expect(client.probeDirectory).toHaveBeenCalledOnce();
    }
    await show([selected]);
    expect(input.value).toBe('/root/Work/project');
    expect(dialogTitle()).not.toContain('(Unknown)');
    expect(dialogTitle()).not.toContain('(Draining)');
    expect(probe.disabled).toBe(false);
    expect(submit.disabled).toBe(false);
    await act(async () => submit.click());
    expect(client.createWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ nodeId: selected.nodeId, path: input.value }),
      expect.anything(),
    );
  });

  it('cancels an in-flight probe on availability loss and requires a fresh probe', async () => {
    const selected = node();
    let resolveProbe!: (value: {
      exists: boolean;
      allowed: boolean;
      isDirectory: boolean;
      canonicalPath: string;
    }) => void;
    const probeDirectory = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveProbe = resolve;
          }),
      )
      .mockResolvedValue({
        exists: true,
        allowed: true,
        isDirectory: true,
        canonicalPath: '/root/Work',
      });
    const client = {
      probeDirectory,
      createWorkspace: vi.fn(),
    } as unknown as WorkerGatewayClient;
    await renderDialog(client, true, [selected], true);
    const probe = () =>
      portal.querySelector<HTMLButtonElement>(
        '[data-testid="worker-directory-probe"]',
      )!;
    const submit = () =>
      portal.querySelector<HTMLButtonElement>('form button[type="submit"]')!;
    await act(async () => {
      probe().click();
      await flush();
    });
    expect(probeDirectory).toHaveBeenCalledOnce();
    await renderDialog(
      client,
      true,
      [{ ...selected, online: false, onlineState: 'UNKNOWN' }],
      true,
    );
    expect(probe().disabled).toBe(true);
    await act(async () => {
      resolveProbe({
        exists: true,
        allowed: true,
        isDirectory: true,
        canonicalPath: '/root/Work',
      });
      await flush();
    });
    await renderDialog(client, true, [selected], true);
    expect(probe().disabled).toBe(false);
    expect(submit().disabled).toBe(true);
    expect(client.createWorkspace).not.toHaveBeenCalled();
    await act(async () => {
      probe().click();
      await flush();
    });
    expect(probeDirectory).toHaveBeenCalledTimes(2);
    expect(submit().disabled).toBe(false);
  });

  it('recovers after a failed probe request when a later probe succeeds', async () => {
    const client = {
      probeDirectory: vi
        .fn()
        .mockRejectedValueOnce(new Error('gateway down'))
        .mockResolvedValue({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: '/root/Work',
        }),
      createWorkspace: vi.fn(),
    } as unknown as WorkerGatewayClient;
    await renderDialog(client);
    const submit = portal.querySelector<HTMLButtonElement>(
      'form button[type="submit"]',
    )!;
    const probe = () =>
      [...portal.querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === 'Probe directory',
      )!;
    await act(async () => {
      probe().click();
      await flush();
    });
    expect(submit.disabled).toBe(true);
    await act(async () => {
      probe().click();
      await flush();
    });
    expect(submit.disabled).toBe(false);
  });

  it('clears the previous error when a retry probe starts', async () => {
    const client = {
      probeDirectory: vi
        .fn()
        .mockRejectedValueOnce(new Error('gateway down'))
        .mockImplementationOnce(() => new Promise<never>(() => {})),
      createWorkspace: vi.fn(),
    } as unknown as WorkerGatewayClient;
    await renderDialog(client);
    const probe = () =>
      [...portal.querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === 'Probe directory',
      )!;
    await act(async () => {
      probe().click();
      await flush();
    });
    expect(portal.textContent).toContain('gateway down');
    await act(async () => {
      probe().click();
      await flush();
    });
    expect(portal.textContent).not.toContain('gateway down');
  });

  it('submits the trimmed canonical path and previews it', async () => {
    const createWorkspace = vi.fn().mockResolvedValue({
      workspaceId: 'ws-trim',
      nodeId: 'node-mac-128',
      canonicalRoot: '/root/Work/app',
      virtualMountRoot: '/mnt/ws-trim',
      aliasPath: '/mnt/ws-trim',
      displayName: 'app',
      isolationClass: 'session',
    });
    const client = {
      probeDirectory: vi.fn(async (_id: string) => ({
        exists: true,
        isDirectory: true,
        allowed: true,
        canonicalPath: '/root/Work/app ',
      })),
      createWorkspace,
    } as unknown as WorkerGatewayClient;
    await renderDialog(client);
    await act(async () => {
      [...portal.querySelectorAll('button')]
        .find((b) => b.textContent?.trim() === 'Probe directory')!
        .click();
      await flush();
    });
    expect(
      portal.querySelector('[data-testid="workspace-create-summary"]')
        ?.textContent,
    ).toContain('/root/Work/app (');
    await act(async () => {
      portal
        .querySelector<HTMLButtonElement>('form button[type="submit"]')!
        .click();
      await flush();
    });
    expect(createWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/root/Work/app' }),
      expect.anything(),
    );
  });

  it('disables probing for a path over 1024 characters', async () => {
    const client = {
      probeDirectory: vi.fn(),
      createWorkspace: vi.fn(),
    } as unknown as WorkerGatewayClient;
    await renderDialog(client);
    const input = portal.querySelector<HTMLInputElement>(
      '#worker-workspace-path',
    )!;
    act(() => {
      setInputValue(input, `/${'a'.repeat(1025)}`);
    });
    const probe = [...portal.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Probe directory',
    )!;
    expect(probe.disabled).toBe(true);
  });

  it('resets a failed probe when the dialog is closed and reopened', async () => {
    const client = {
      probeDirectory: vi.fn().mockRejectedValue(new Error('gateway down')),
      createWorkspace: vi.fn(),
    } as unknown as WorkerGatewayClient;
    await renderDialog(client, true);
    await act(async () => {
      [...portal.querySelectorAll('button')]
        .find((b) => b.textContent?.trim() === 'Probe directory')!
        .click();
      await flush();
    });
    expect(
      portal.querySelector<HTMLButtonElement>('form button[type="submit"]')!
        .disabled,
    ).toBe(true);
    await renderDialog(client, false);
    await renderDialog(client, true);
    expect(
      portal.querySelector<HTMLButtonElement>('form button[type="submit"]')!
        .disabled,
    ).toBe(false);
  });
});
